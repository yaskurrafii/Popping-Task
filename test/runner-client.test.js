'use strict';
const { test } = require('node:test');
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

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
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

test('outbox: seq increases, survives restart, ackUpTo drops delivered events', () => {
  const file = path.join(tmp('tp-ob-'), 'sub', 'outbox.json');
  const a = outboxLib.create(file);
  assert.strictEqual(a.push({ type: 'task.log' }), 1);
  assert.strictEqual(a.push({ type: 'task.log' }), 2);
  a.ackUpTo(2);
  assert.strictEqual(a.size, 0);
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
