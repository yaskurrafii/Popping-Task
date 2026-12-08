'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createHub } = require('../server/index');
const devices = require('../server/devices');
const config = require('../runner/config');
const outboxLib = require('../runner/outbox');
const hubclient = require('../runner/hubclient');

const tempDirs = [];
const tmp = (p) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), p));
  tempDirs.push(dir);
  return dir;
};
after(() => { for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 }); });
const silent = { log() {}, error() {} };
const FAST = [10, 20];

async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('timed out waiting for condition');
}

async function startTestHub(dataDir, port) {
  return createHub({ dataDir, password: '', port });
}
const portOf = (hub) => Number(new URL(hub.url).port);

async function pair(hub, name) {
  const { code } = await (await fetch(hub.url + '/api/devices/pair-code', { method: 'POST', headers: { 'Content-Type': 'application/json' } })).json();
  const r = await fetch(hub.url + '/runner/pair', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, name })
  });
  return r.json();
}

function ownTask(hub, deviceId) {
  const t = { id: 't_x', key: 'TP-1', title: 'T', status: 'doing', deviceId, log: [] };
  hub.store.db.tasks.push(t);
  return t;
}
const logEv = (text) => ({ type: 'task.log', taskId: 't_x', entry: { kind: 'Note', text } });

test('config: defaults, save and load round trip', () => {
  const dir = tmp('tp-cfg-');
  const cfg = config.load(dir);
  assert.strictEqual(cfg.token, '');
  assert.strictEqual(cfg.maxConcurrent, 2);
  assert.deepStrictEqual(cfg.allowedRoots, [os.homedir()]);
  assert.deepStrictEqual(cfg.claude, { bin: 'claude', prefixArgs: [] });
  assert.strictEqual(cfg.allowedTools, null);
  cfg.hubUrl = 'http://h:1';
  cfg.token = 'abc';
  config.save(dir, cfg);
  const again = config.load(dir);
  assert.strictEqual(again.hubUrl, 'http://h:1');
  assert.strictEqual(again.token, 'abc');
  assert.strictEqual(again.maxConcurrent, 2);
});

test('outbox: seq increases, survives restart, ackUpTo drops delivered events', async () => {
  const file = path.join(tmp('tp-ob-'), 'sub', 'outbox.json');
  const a = outboxLib.create(file);
  assert.strictEqual(a.push({ type: 'task.log' }), 1);
  assert.strictEqual(a.push({ type: 'task.log' }), 2);
  a.ackUpTo(2);
  assert.strictEqual(a.size, 0);
  await a.files.saved();
  const b = outboxLib.create(file);
  assert.strictEqual(b.push({ type: 'task.log' }), 3);
  assert.deepStrictEqual(b.pending().map((e) => e.seq), [3]);
});

test('pairs and receives a queued command', async () => {
  const hub = await startTestHub(tmp('tp-hub-'));
  try {
    const paired = await pair(hub, 'Laptop');
    assert.ok(paired.deviceId && paired.token);
    devices.enqueue(paired.deviceId, { type: 'nudge', taskId: 't_1', payload: { a: 1 } });
    const got = [];
    const client = hubclient.create({
      cfg: { hubUrl: hub.url, token: paired.token },
      outbox: outboxLib.create(path.join(tmp('tp-ob-'), 'outbox.json')),
      onCommand: async (cmd) => { got.push(cmd); },
      onRemoved() {}, pollWait: 1, backoff: FAST, ...silent
    });
    client.start();
    await until(() => got.length === 1 && devices.get(paired.deviceId) && !(hub.store.db.commands[paired.deviceId] || []).length);
    await client.stop();
    assert.strictEqual(got[0].type, 'nudge');
    assert.strictEqual(got[0].taskId, 't_1');
    assert.deepStrictEqual(got[0].payload, { a: 1 });
  } finally { await hub.close(); }
});

test('a throwing onCommand is acked and reported as a task.log Error', async () => {
  const hub = await startTestHub(tmp('tp-hub-'));
  try {
    const paired = await pair(hub, 'Laptop');
    const t = ownTask(hub, paired.deviceId);
    devices.enqueue(paired.deviceId, { type: 'run', taskId: 't_x', payload: {} });
    const client = hubclient.create({
      cfg: { hubUrl: hub.url, token: paired.token },
      outbox: outboxLib.create(path.join(tmp('tp-ob-'), 'outbox.json')),
      onCommand: async () => { throw new Error('boom'); },
      onRemoved() {}, pollWait: 1, backoff: FAST, ...silent
    });
    client.start();
    await until(() => t.log.length === 1);
    await until(() => !(hub.store.db.commands[paired.deviceId] || []).length);
    await client.stop();
    assert.strictEqual(t.log[0].kind, 'Error');
    assert.match(t.log[0].text, /boom/);
  } finally { await hub.close(); }
});

test('events survive a runner restart and are delivered once', async () => {
  const hub = await startTestHub(tmp('tp-hub-'));
  try {
    const paired = await pair(hub, 'Laptop');
    const t = ownTask(hub, paired.deviceId);
    const file = path.join(tmp('tp-ob-'), 'outbox.json');
    const first = outboxLib.create(file);
    ['a', 'b', 'c'].forEach((x) => first.push(logEv(x)));
    await first.files.saved();
    const restarted = outboxLib.create(file); // runner restarted before anything was sent
    assert.strictEqual(restarted.size, 3);
    const client = hubclient.create({
      cfg: { hubUrl: hub.url, token: paired.token }, outbox: restarted,
      onCommand: async () => {}, onRemoved() {}, backoff: FAST, ...silent
    });
    await client.flush();
    await client.flush(); // nothing left, nothing duplicated
    assert.deepStrictEqual(t.log.map((e) => e.text), ['a', 'b', 'c']);
    assert.strictEqual(restarted.size, 0);
    await restarted.files.saved();
    assert.strictEqual(outboxLib.create(file).size, 0);
  } finally { await hub.close(); }
});

test('hub down then up: events are delivered after reconnect', async () => {
  const dataDir = tmp('tp-hub-');
  let hub = await startTestHub(dataDir);
  const port = portOf(hub);
  const paired = await pair(hub, 'Laptop');
  ownTask(hub, paired.deviceId);
  hub.store.flush();
  await hub.close();

  const outbox = outboxLib.create(path.join(tmp('tp-ob-'), 'outbox.json'));
  const client = hubclient.create({
    cfg: { hubUrl: 'http://127.0.0.1:' + port, token: paired.token }, outbox,
    onCommand: async () => {}, onRemoved() {}, pollWait: 1, backoff: FAST, ...silent
  });
  client.start();
  outbox.push(logEv('while down 1'));
  outbox.push(logEv('while down 2'));
  await new Promise((r) => setTimeout(r, 150)); // several failed attempts
  assert.strictEqual(outbox.size, 2);

  hub = await startTestHub(dataDir, port);
  try {
    await until(() => outbox.size === 0);
    await client.stop();
    const t = hub.store.task('t_x');
    assert.deepStrictEqual(t.log.map((e) => e.text), ['while down 1', 'while down 2']);
  } finally { await hub.close(); }
});

test('events are sent in batches of at most 100', async () => {
  const batches = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      const body = JSON.parse(b || '{}');
      batches.push(body.events.length);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ackSeq: body.events.length ? body.events[body.events.length - 1].seq : 0 }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const outbox = outboxLib.create(path.join(tmp('tp-ob-'), 'outbox.json'));
    for (let i = 0; i < 250; i++) outbox.push(logEv('e' + i));
    await outbox.files.saved();
    const client = hubclient.create({
      cfg: { hubUrl: 'http://127.0.0.1:' + srv.address().port, token: 'x' }, outbox,
      onCommand: async () => {}, onRemoved() {}, backoff: FAST, ...silent
    });
    await client.flush();
    assert.deepStrictEqual(batches, [100, 100, 50]);
    assert.strictEqual(outbox.size, 0);
  } finally { srv.closeAllConnections(); srv.close(); }
});

test('401 calls onRemoved once, prints the message and stops polling', async () => {
  let hits = 0;
  const srv = http.createServer((req, res) => {
    hits++;
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end('{"error":"Unknown or removed device"}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    let removed = 0;
    const printed = [];
    const client = hubclient.create({
      cfg: { hubUrl: 'http://127.0.0.1:' + srv.address().port, token: 'gone' },
      outbox: outboxLib.create(path.join(tmp('tp-ob-'), 'outbox.json')),
      onCommand: async () => {}, onRemoved: () => { removed++; },
      pollWait: 1, backoff: FAST, log() {}, error: (m) => printed.push(m)
    });
    client.start();
    await until(() => removed === 1);
    const after = hits;
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(hits, after, 'no more requests after 401');
    assert.strictEqual(removed, 1);
    assert.ok(printed.includes('This device was removed from the hub. Pair it again to continue.'));
    await client.stop();
  } finally { srv.closeAllConnections(); srv.close(); }
});

test('removing the device on a real hub triggers onRemoved', async () => {
  const hub = await startTestHub(tmp('tp-hub-'));
  try {
    const paired = await pair(hub, 'Laptop');
    let removed = 0;
    const client = hubclient.create({
      cfg: { hubUrl: hub.url, token: paired.token },
      outbox: outboxLib.create(path.join(tmp('tp-ob-'), 'outbox.json')),
      onCommand: async () => {}, onRemoved: () => { removed++; }, pollWait: 5, backoff: FAST, ...silent
    });
    client.start();
    await new Promise((r) => setTimeout(r, 100));
    await fetch(hub.url + '/api/devices/' + paired.deviceId, { method: 'DELETE', headers: { 'Content-Type': 'application/json' } });
    await until(() => removed === 1, 8000);
    await client.stop();
  } finally { await hub.close(); }
});

test('outbox lost: a new outbox has a new epoch, and the hub applies its events from seq 1 again', async () => {
  const hub = await startTestHub(tmp('tp-hub-'));
  try {
    const paired = await pair(hub, 'Laptop');
    const t = ownTask(hub, paired.deviceId);
    const file = path.join(tmp('tp-ob-'), 'outbox.json');
    const first = outboxLib.create(file);
    assert.match(first.epoch, /^[0-9a-f]{16}$/);
    await first.files.saved();
    assert.strictEqual(outboxLib.create(file).epoch, first.epoch, 'the epoch is kept with the outbox');
    ['a', 'b', 'c'].forEach((x) => first.push(logEv(x)));
    await first.files.saved();
    const opts = { cfg: { hubUrl: hub.url, token: paired.token }, onCommand: async () => {}, onRemoved() {}, backoff: FAST, ...silent };
    await hubclient.create(Object.assign({ outbox: first }, opts)).flush();
    assert.strictEqual(devices.get(paired.deviceId).lastSeq, 3);
    await first.files.saved();

    fs.rmSync(file); // the runner's data folder was wiped; the runner restarts
    const fresh = outboxLib.create(file);
    assert.notStrictEqual(fresh.epoch, first.epoch);
    assert.strictEqual(fresh.push(logEv('after restart')), 1);
    await fresh.files.saved();
    await hubclient.create(Object.assign({ outbox: fresh }, opts)).flush();
    assert.deepStrictEqual(t.log.map((e) => e.text), ['a', 'b', 'c', 'after restart']);
    assert.strictEqual(devices.get(paired.deviceId).lastSeq, 1);
    await fresh.files.saved();

    // a corrupted outbox starts a new epoch too
    fs.writeFileSync(file, '{not json');
    const origError = console.error;
    console.error = () => {};
    let broken;
    try { broken = outboxLib.create(file); } finally { console.error = origError; }
    assert.notStrictEqual(broken.epoch, fresh.epoch);
    broken.push(logEv('after corruption'));
    await broken.files.saved();
    await hubclient.create(Object.assign({ outbox: broken }, opts)).flush();
    assert.strictEqual(t.log[t.log.length - 1].text, 'after corruption');
  } finally { await hub.close(); }
});

test('a slow command does not hold up another task\'s command, same-task commands keep their order, and the device stays online', async () => {
  const hub = await startTestHub(tmp('tp-hub-'));
  let client;
  try {
    const paired = await pair(hub, 'Laptop');
    const device = devices.get(paired.deviceId);
    const order = [];
    let releaseClone;
    const cloned = new Promise((r) => { releaseClone = r; });
    let releaseFirst;
    const firstDone = new Promise((r) => { releaseFirst = r; });
    client = hubclient.create({
      cfg: { hubUrl: hub.url, token: paired.token },
      outbox: outboxLib.create(path.join(tmp('tp-ob-'), 'outbox.json')),
      onCommand: async (cmd) => {
        order.push('start ' + cmd.type + (cmd.payload && cmd.payload.n ? cmd.payload.n : ''));
        if (cmd.type === 'addFolder') await cloned; // a long clone
        if (cmd.type === 'nudge' && cmd.payload.n === 1) await firstDone;
        order.push('end ' + cmd.type + (cmd.payload && cmd.payload.n ? cmd.payload.n : ''));
      },
      onRemoved() {}, pollWait: 1, backoff: FAST, ...silent
    });
    client.start();
    devices.enqueue(device.id, { type: 'addFolder', payload: { reqId: 'r1', input: 'https://github.com/a/b' } });
    await until(() => order.includes('start addFolder'));
    devices.enqueue(device.id, { type: 'answer', taskId: 't_2', payload: { text: 'yes' } });
    await until(() => order.includes('end answer'), 3000);
    assert.ok(!order.includes('end addFolder'), 'the answer did not wait for the clone');

    // two commands for one task run one after the other
    devices.enqueue(device.id, { type: 'nudge', taskId: 't_3', payload: { n: 1 } });
    devices.enqueue(device.id, { type: 'nudge', taskId: 't_3', payload: { n: 2 } });
    await until(() => order.includes('start nudge1'));
    await new Promise((r) => setTimeout(r, 1500)); // more than one poll round
    assert.ok(!order.includes('start nudge2'), 'the second nudge waits for the first: ' + order.join(','));
    // still long-polling while the clone runs: online even long after the last contact
    assert.ok(devices.isOnline(device, Date.now() + 120e3), 'a long-poll is open');
    releaseFirst();
    await until(() => order.includes('end nudge2'));
    assert.ok(order.indexOf('end nudge1') < order.indexOf('start nudge2'));

    // the handled commands are acked; the clone's is not (it is still running) and is not handled twice
    await until(() => hub.store.db.commands[device.id].length === 1);
    assert.strictEqual(hub.store.db.commands[device.id][0].type, 'addFolder');
    releaseClone();
    await until(() => hub.store.db.commands[device.id].length === 0);
    assert.strictEqual(order.filter((x) => x === 'start addFolder').length, 1);
  } finally {
    if (client) await client.stop();
    await hub.close();
  }
});

test('only one runner per data folder: a second start fails with the pid, a stale lock is taken over', async () => {
  const { startRunner } = require('../runner/index');
  const hub = await startTestHub(tmp('tp-hub-'));
  const dir = tmp('tp-lock-');
  const opts = () => ({
    dir,
    cfg: { hubUrl: hub.url, token: 'x', deviceId: 'd', maxConcurrent: 1, allowedRoots: [dir], githubToken: '', allowedTools: null, claude: null },
    pollWait: 1, backoff: FAST, ...silent
  });
  let first, second;
  try {
    first = await startRunner(opts());
    assert.strictEqual(fs.readFileSync(path.join(dir, 'data', 'runner.lock'), 'utf8'), String(process.pid));
    await assert.rejects(startRunner(opts()), { message: 'Another Taskpilot runner is already running on this device (pid ' + process.pid + ').' });
    await first.stop();
    first = null;
    assert.ok(!fs.existsSync(path.join(dir, 'data', 'runner.lock')), 'stop releases the lock');

    // a lock left by a process that is gone (a crash, a power cut)
    const { execFileSync } = require('child_process');
    const deadPid = Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).toString());
    fs.writeFileSync(path.join(dir, 'data', 'runner.lock'), String(deadPid));
    second = await startRunner(opts());
    assert.strictEqual(fs.readFileSync(path.join(dir, 'data', 'runner.lock'), 'utf8'), String(process.pid));
  } finally {
    if (first) await first.stop();
    if (second) await second.stop();
    await hub.close();
  }
});

test('a first config.json is seeded from the old .env runner settings', () => {
  const root = tmp('tp-env-');
  const dir = path.join(root, 'runner');
  fs.writeFileSync(path.join(root, '.env'), [
    '# old single-process settings', 'GITHUB_TOKEN=ghp_test123', 'MAX_CONCURRENT=4', 'CLAUDE_BIN="C:\\Tools\\claude.cmd"',
    'CLAUDE_ALLOWED_TOOLS=Read,Edit', 'PORT=4321'
  ].join('\r\n'));
  const cfg = config.load(dir, { envFile: path.join(root, '.env') });
  assert.strictEqual(cfg.githubToken, 'ghp_test123');
  assert.strictEqual(cfg.maxConcurrent, 4);
  assert.strictEqual(cfg.claude.bin, 'C:\\Tools\\claude.cmd');
  assert.strictEqual(cfg.allowedTools, 'Read,Edit');
  // once config.json exists, it wins over .env
  config.save(dir, Object.assign(cfg, { maxConcurrent: 1 }));
  assert.strictEqual(config.load(dir, { envFile: path.join(root, '.env') }).maxConcurrent, 1);
  // no .env: defaults
  assert.strictEqual(config.load(tmp('tp-env2-'), { envFile: path.join(root, 'missing.env') }).githubToken, '');
});

test('the runner keeps only a known model and its own (or a well-formed) session id from the hub', () => {
  const localstore = require('../runner/localstore');
  const store = localstore.create(tmp('tp-ls-'), outboxLib.create(path.join(tmp('tp-ob-'), 'outbox.json')));
  const t = store.upsert({ id: 't_1', key: 'T-1', title: 'x', model: '--dangerously-skip-permissions', sessionId: '--resume x; rm -rf' });
  assert.strictEqual(t.model, 'default');
  assert.strictEqual(t.sessionId, null);
  store.upsert({ id: 't_1', key: 'T-1', title: 'x', model: 'opus', sessionId: '0f8fad5b-d9cb-469f-a165-70867728950e' });
  assert.strictEqual(t.model, 'opus');
  assert.strictEqual(t.sessionId, '0f8fad5b-d9cb-469f-a165-70867728950e');
  t.sessionId = 'aaaaaaaa-1111';
  store.upsert({ id: 't_1', key: 'T-1', title: 'x', model: 'haiku', sessionId: 'bbbbbbbb-2222' });
  assert.strictEqual(t.sessionId, 'aaaaaaaa-1111', 'the runner\'s own session id wins');
});

test('a 401 that is not the hub\'s own (a proxy in front) is an unreachable hub, not a removed device', async () => {
  let proxy = true;
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(401, { 'Content-Type': proxy ? 'text/html' : 'application/json' });
    res.end(proxy ? '<h1>Log in</h1>' : '{"error":"Unknown or removed device"}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const calls = [];
  const logs = [];
  const client = hubclient.create({
    cfg: { hubUrl: 'http://127.0.0.1:' + server.address().port, token: 'x' },
    outbox: outboxLib.create(path.join(tmp('tp-ob-'), 'outbox.json')),
    onCommand() {}, onRefused: () => calls.push('refused'), onRemoved: () => calls.push('removed'),
    pollWait: 1, backoff: FAST, log: (m) => logs.push(m), error() {}
  });
  client.start();
  try {
    await until(() => logs.some((m) => m.includes('Hub answered 401')));
    await new Promise((r) => setTimeout(r, 100));
    assert.deepStrictEqual(calls, []);
    proxy = false;
    await until(() => calls.length === 2);
    assert.deepStrictEqual(calls, ['refused', 'removed']);
  } finally {
    await client.stop();
    await new Promise((r) => { server.close(r); server.closeAllConnections(); });
  }
});
