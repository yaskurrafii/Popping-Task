'use strict';
// Hub hardening: what runners may write, cross-site requests, login throttling and crash-safe storage.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { startHub } = require('./helpers');
const { createHub } = require('../server/index');

// Raw request, so tests can set Host and Content-Type freely.
function raw(url, { method = 'GET', headers = {}, body } = {}) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method, headers }, (res) => {
      let s = '';
      res.on('data', (c) => { s += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(s); } catch (e) { /* not json */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function pairedHub(opts) {
  const hub = await startHub(opts);
  const cookie = opts && opts.password ? await hub.login() : undefined;
  const { code } = (await hub.fetchJson('/api/devices/pair-code', { method: 'POST', cookie })).json;
  const dev = (await hub.fetchJson('/runner/pair', { method: 'POST', body: { code, name: 'A' } })).json;
  const postAs = async (body) => {
    const r = await fetch(hub.url + '/runner/events', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + dev.token }, body: JSON.stringify(body)
    });
    return { status: r.status, json: await r.json() };
  };
  return { hub, cookie, dev, postAs };
}

function addTask(hub, deviceId) {
  const t = { id: 't_h', key: 'T-1', title: 'T', status: 'doing', deviceId, log: [], folderIds: [] };
  hub.store.db.tasks.push(t);
  return t;
}

test('runner events are sanitized: numbers, log keys, question, todos and pause', async () => {
  const { hub, dev, postAs } = await pairedHub({ password: 'pw' });
  try {
    const t = addTask(hub, dev.deviceId);
    const evil = '<img src=x onerror=alert(1)>';
    const r = await postAs({ events: [
      { seq: 1, type: 'task.update', taskId: t.id, patch: {
        progress: '50%"><script>x</script>', costUsd: { toFixed: 1 }, startedAt: 'yesterday', finishedAt: 12, doneAt: [5],
        lastActivityAt: null, summary: 42, error: 'boom', hold: 'yes',
        todos: [{ text: 'a', status: 'pending', html: evil }],
        pause: { kind: 'limit', until: 99, note: 'n', extra: evil },
        worktrees: [{ label: 'app', prNumber: '7"><b>', prUrl: 'https://github.com/a/b/pull/1', onclick: evil }]
      } },
      { seq: 2, type: 'task.log', taskId: t.id, entry: { kind: 'Edit', text: 'ok', mono: 'm', add: '1<b>', del: 3, at: 'x', style: evil, html: evil } },
      { seq: 3, type: 'task.update', taskId: t.id, patch: { todos: [{ text: 1 }], pause: { kind: 'evil' }, progress: 250 } },
      { seq: 4, type: 'task.question', taskId: t.id, question: { id: 'q1', text: 'Pick', why: 'w', options: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], onclick: evil } },
      { seq: 5, type: 'device.status', claudeOk: 'yes', maxConcurrent: '9', running: -1, limit: { until: 'soon', note: 5 } }
    ] });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(t.progress, 100); // clamped; the string was dropped
    assert.strictEqual(t.costUsd, undefined);
    assert.strictEqual(t.startedAt, undefined);
    assert.strictEqual(t.finishedAt, 12);
    assert.strictEqual(t.doneAt, undefined);
    assert.strictEqual(t.summary, undefined);
    assert.strictEqual(t.error, 'boom');
    assert.strictEqual(t.hold, undefined);
    assert.deepStrictEqual(t.todos, [{ text: 'a', status: 'pending' }]); // the bad list in seq 3 was dropped
    assert.deepStrictEqual(t.pause, { kind: 'limit', until: 99, note: 'n' });
    assert.deepStrictEqual(t.worktrees, [{ label: 'app', prUrl: 'https://github.com/a/b/pull/1' }]);
    const e = t.log[t.log.length - 1];
    assert.deepStrictEqual(Object.keys(e).sort(), ['at', 'del', 'kind', 'mono', 'text']);
    assert.strictEqual(e.del, 3);
    assert.strictEqual(typeof e.at, 'number');
    assert.deepStrictEqual(t.question.options, ['a', 'b', 'c', 'd', 'e', 'f']);
    assert.strictEqual(t.question.onclick, undefined);
    const d = hub.store.db.devices[0];
    assert.strictEqual(d.claudeOk, null);
    assert.strictEqual(d.maxConcurrent, 2);
    assert.strictEqual(d.running, undefined);
    assert.deepStrictEqual(d.limit, { until: null, note: '' });

    // a question that is not {text, options: [strings]} is ignored
    await postAs({ events: [{ seq: 6, type: 'task.question', taskId: t.id, question: { text: 'x', options: [{}] } }] });
    assert.strictEqual(t.question.id, 'q1');
    await postAs({ events: [{ seq: 7, type: 'task.question', taskId: t.id, question: null }] });
    assert.strictEqual(t.question, null);
  } finally { await hub.close(); }
});

test('state-changing calls need Content-Type application/json (415 otherwise)', async () => {
  const { hub, dev } = await pairedHub({});
  try {
    for (const [method, p] of [['POST', '/api/devices/pair-code'], ['DELETE', '/api/devices/' + dev.deviceId], ['PATCH', '/api/boards/b_1'], ['POST', '/runner/events']]) {
      const r = await raw(hub.url + p, { method, headers: { 'Content-Type': 'text/plain' }, body: '{}' });
      assert.strictEqual(r.status, 415, method + ' ' + p);
      const none = await raw(hub.url + p, { method });
      assert.strictEqual(none.status, 415, method + ' ' + p + ' without a type');
    }
    assert.strictEqual(hub.store.db.devices[0].removed, false);
    const ok = await raw(hub.url + '/api/devices/pair-code', { method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' } });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual((await raw(hub.url + '/api/state')).status, 200); // reads need no type
  } finally { await hub.close(); }
});

test('without a password, only localhost Host names are answered, and tailscale-relayed requests are refused', async () => {
  const hub = await startHub();
  try {
    const port = new URL(hub.url).port;
    for (const host of ['localhost', 'localhost:' + port, '127.0.0.1:' + port, '[::1]:' + port]) {
      assert.strictEqual((await raw(hub.url + '/api/state', { headers: { Host: host } })).status, 200, host);
    }
    for (const host of ['evil.example', 'evil.example:' + port, 'pc.tailnet.ts.net', '127.0.0.1.evil.example']) {
      const r = await raw(hub.url + '/api/state', { headers: { Host: host } });
      assert.strictEqual(r.status, 403, host);
    }
    const ts = await raw(hub.url + '/api/state', { headers: { Host: 'localhost:' + port, 'Tailscale-User-Login': 'me@example.com' } });
    assert.strictEqual(ts.status, 403);
    assert.match(ts.json.error, /HUB_PASSWORD/);
  } finally { await hub.close(); }

  const locked = await startHub({ password: 'pw' });
  try {
    const r = await raw(locked.url + '/api/me', { headers: { Host: 'pc.tailnet.ts.net', 'Tailscale-User-Login': 'me@example.com' } });
    assert.strictEqual(r.status, 200); // with a password, the login protects the hub
  } finally { await locked.close(); }
});

test('10 wrong passwords in a minute lock the login with 429', async () => {
  const hub = await startHub({ password: 'pw' });
  try {
    for (let i = 0; i < 10; i++) {
      assert.strictEqual((await hub.fetchJson('/api/login', { method: 'POST', body: { password: 'no' } })).status, 401);
    }
    const r = await hub.fetchJson('/api/login', { method: 'POST', body: { password: 'pw' } });
    assert.strictEqual(r.status, 429);
    assert.strictEqual(r.json.error, 'Too many wrong passwords. Try again in a minute.');
  } finally { await hub.close(); }
});

test('an unreadable db.json is kept aside and db.json.bak is restored', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-store-'));
  const origError = console.error;
  const errors = [];
  console.error = (...a) => errors.push(a.join(' '));
  try {
    let hub = await createHub({ dataDir: dir, password: '' });
    hub.store.db.boards.push({ id: 'b_1', name: 'Keep me', folderIds: [] });
    hub.store.flush();
    await hub.close();
    assert.ok(fs.existsSync(path.join(dir, 'db.json.bak')), 'a flush writes db.json.bak');
    assert.strictEqual(fs.existsSync(path.join(dir, 'db.json.tmp')), false);

    fs.writeFileSync(path.join(dir, 'db.json'), '{"boards": [ {"id": "b_1", "na'); // torn write
    hub = await createHub({ dataDir: dir, password: '' });
    try {
      assert.deepStrictEqual(hub.store.db.boards.map((b) => b.name), ['Keep me']);
      const aside = fs.readdirSync(dir).filter((f) => f.startsWith('db.json.corrupt-'));
      assert.strictEqual(aside.length, 1);
      assert.match(fs.readFileSync(path.join(dir, aside[0]), 'utf8'), /"na$/);
      assert.ok(errors.some((e) => /Restored the last good copy/.test(e)), errors.join('|'));
    } finally { await hub.close(); }

    // both unreadable: start empty, keep the bad file
    fs.writeFileSync(path.join(dir, 'db.json'), 'garbage');
    fs.writeFileSync(path.join(dir, 'db.json.bak'), 'null');
    hub = await createHub({ dataDir: dir, password: '' });
    try {
      assert.deepStrictEqual(hub.store.db.boards, []);
      assert.strictEqual(fs.readdirSync(dir).filter((f) => f.startsWith('db.json.corrupt-')).length, 2);
    } finally { await hub.close(); }
  } finally {
    console.error = origError;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('/runner/events writes db.json before it acknowledges the events', async () => {
  const { hub, dev, postAs } = await pairedHub({});
  try {
    const t = addTask(hub, dev.deviceId);
    hub.store.flush();
    const r = await postAs({ events: [{ seq: 1, type: 'task.update', taskId: t.id, patch: { summary: 'on disk' } }] });
    assert.strictEqual(r.json.ackSeq, 1);
    // read the file right away: no debounce timer has fired yet
    const disk = JSON.parse(fs.readFileSync(path.join(hub.dataDir, 'db.json'), 'utf8'));
    assert.strictEqual(disk.tasks.find((x) => x.id === t.id).summary, 'on disk');
    assert.strictEqual(disk.devices[0].lastSeq, 1);
  } finally { await hub.close(); }
});

test('files that can hold the device token or a GitHub token are ignored by git and left out of the Docker image', () => {
  const root = path.join(__dirname, '..');
  const secret = ['.env', 'runner/config.json', 'runner/config.json.tmp', 'runner/config.json.corrupt-1765170000000', 'runner/data/outbox.json.tmp', 'runner/.taskpilot/mcp/T-1.json'];
  const out = require('child_process').spawnSync('git', ['check-ignore', '--no-index', ...secret], { cwd: root, windowsHide: true }).stdout.toString();
  assert.deepStrictEqual(out.trim().split(/\r?\n/), secret);
  const docker = fs.readFileSync(path.join(root, '.dockerignore'), 'utf8').split(/\r?\n/).map((l) => l.trim());
  assert.ok(docker.some((l) => /^\/?runner\/?$/.test(l)), docker.join(' | '));
  assert.ok(!docker.some((l) => /^!.*runner/.test(l)));
});
