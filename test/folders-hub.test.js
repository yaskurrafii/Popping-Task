'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { startHub } = require('./helpers');

let hub, cookie;
beforeEach(async () => {
  hub = await startHub({ password: 'pw', folderTimeoutMs: 300 });
  cookie = await hub.login();
});
afterEach(async () => { await hub.close(); });

async function pairDevice(name) {
  const { code } = (await hub.fetchJson('/api/devices/pair-code', { method: 'POST', cookie })).json;
  const r = (await hub.fetchJson('/runner/pair', { method: 'POST', body: { code, name } })).json;
  const dev = hub.store.db.devices.find((d) => d.id === r.deviceId);
  dev.lastSeenAt = Date.now();
  return { dev, token: r.token, headers: { Authorization: 'Bearer ' + r.token, 'Content-Type': 'application/json' } };
}

// Plays the runner: fetches the addFolder command and answers with `reply(command)`.
let seq = 0;
async function runnerAnswers(r, reply) {
  const res = await fetch(hub.url + '/runner/commands?wait=5', { headers: r.headers });
  const cmd = (await res.json()).commands.find((c) => c.type === 'addFolder');
  const ev = Object.assign({ seq: ++seq, type: 'folder.result', reqId: cmd.payload.reqId }, reply(cmd));
  await fetch(hub.url + '/runner/events', { method: 'POST', headers: r.headers, body: JSON.stringify({ events: [ev], ack: [cmd.id] }) });
  return cmd;
}
// Folders are added from the device that owns them: the request carries its token.
const add = (r, input) => hub.fetchJson('/api/folders', { method: 'POST', device: r.token, body: { input } });
const info = (p) => ({ folder: { path: p, repoRoot: p, remote: 'git@x:a/b.git', slug: 'a/b', defaultBranch: 'main' } });

test('folder added when runner answers folder.result', async () => {
  const r = await pairDevice('Laptop');
  const [res, cmd] = await Promise.all([add(r, '  C:\\code\\app '), runnerAnswers(r, () => info('C:\\code\\app'))]);
  assert.strictEqual(cmd.payload.input, 'C:\\code\\app');
  assert.strictEqual(res.status, 200);
  const f = res.json.folder;
  assert.strictEqual(f.deviceId, r.dev.id);
  assert.strictEqual(f.name, 'app');
  assert.strictEqual(f.slug, 'a/b');
  assert.strictEqual(f.defaultBranch, 'main');
  assert.ok(f.id && f.addedAt);
  assert.strictEqual(hub.store.db.folders.length, 1);
  // a different path with the same base name gets a unique name
  const [res2] = await Promise.all([add(r, 'D:\\other\\app'), runnerAnswers(r, () => info('D:\\other\\app'))]);
  assert.strictEqual(res2.json.folder.name, 'app-2');
});

test('offline device rejected', async () => {
  const r = await pairDevice('Laptop');
  r.dev.lastSeenAt = Date.now() - 3600e3;
  const res = await add(r, 'C:\\code\\app');
  assert.strictEqual(res.status, 409);
  assert.strictEqual(res.json.error, 'Laptop is offline');
  assert.strictEqual(hub.store.db.folders.length, 0);
});

test('runner error passed through', async () => {
  const r = await pairDevice('Laptop');
  const [res] = await Promise.all([add(r, 'C:\\nope'), runnerAnswers(r, () => ({ error: 'Folder not found: C:\\nope' }))]);
  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.json.error, 'Folder not found: C:\\nope');
  assert.strictEqual(hub.store.db.folders.length, 0);
});

test('same path on same device returns existing folder', async () => {
  const r = await pairDevice('Laptop');
  const [a] = await Promise.all([add(r, 'C:\\code\\app'), runnerAnswers(r, () => info('C:\\code\\app'))]);
  const [b] = await Promise.all([add(r, 'c:\\code\\APP\\'), runnerAnswers(r, () => info('c:\\code\\APP\\'))]);
  assert.strictEqual(b.json.folder.id, a.json.folder.id);
  assert.strictEqual(hub.store.db.folders.length, 1);
});

test('same path on another device is a separate folder', async () => {
  const r1 = await pairDevice('Laptop');
  const r2 = await pairDevice('Desktop');
  await Promise.all([add(r1, 'C:\\code\\app'), runnerAnswers(r1, () => info('C:\\code\\app'))]);
  const [b] = await Promise.all([add(r2, 'C:\\code\\app'), runnerAnswers(r2, () => info('C:\\code\\app'))]);
  assert.strictEqual(hub.store.db.folders.length, 2);
  assert.strictEqual(b.json.folder.deviceId, r2.dev.id);
});

test('no answer in time gives 504', async () => {
  const r = await pairDevice('Laptop');
  const res = await add(r, 'C:\\code\\app');
  assert.strictEqual(res.status, 504);
  assert.strictEqual(res.json.error, 'The device did not answer in time');
});

test('unknown device token rejected', async () => {
  const res = await add({ token: 'nope' }, 'C:\\code\\app');
  assert.strictEqual(res.status, 401);
});
