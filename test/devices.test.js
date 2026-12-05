'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const devices = require('../server/devices');
const { startHub } = require('./helpers');

let hub, cookie, clock;
beforeEach(async () => {
  clock = 1000000;
  devices.setNow(() => clock);
  hub = await startHub({ password: 'pw' });
  cookie = await hub.login();
});
afterEach(async () => {
  devices.setNow(null);
  await hub.close();
});

const pairCode = async () => (await hub.fetchJson('/api/devices/pair-code', { method: 'POST', cookie })).json;
const pair = (code, name) => hub.fetchJson('/runner/pair', { method: 'POST', body: { code, name } });
const bearer = (token) => ({ headers: { authorization: 'Bearer ' + token } });

test('pair-code requires a session and returns an 8-digit code', async () => {
  const anon = await hub.fetchJson('/api/devices/pair-code', { method: 'POST' });
  assert.strictEqual(anon.status, 401);
  const { code, expiresAt } = await pairCode();
  assert.match(code, /^\d{8}$/);
  assert.strictEqual(expiresAt, clock + 10 * 60 * 1000);
});

test('pair-code then /runner/pair returns a token that authRunner accepts', async () => {
  const { code } = await pairCode();
  const res = await pair(code, 'Laptop');
  assert.strictEqual(res.status, 200);
  const { deviceId, token } = res.json;
  assert.match(token, /^[0-9a-f]{64}$/);
  const dev = devices.authRunner(bearer(token));
  assert.strictEqual(dev.id, deviceId);
  assert.strictEqual(dev.name, 'Laptop');
  assert.notStrictEqual(dev.tokenHash, token);
  assert.match(dev.tokenHash, /^[0-9a-f]{64}$/);
  assert.strictEqual(devices.authRunner(bearer('nope')), null);
  assert.strictEqual(devices.authRunner({ headers: {} }), null);
});

test('a code works once', async () => {
  const { code } = await pairCode();
  assert.strictEqual((await pair(code, 'A')).status, 200);
  assert.strictEqual((await pair(code, 'B')).status, 400);
});

test('a code expires after 10 minutes', async () => {
  const { code } = await pairCode();
  clock += 10 * 60 * 1000 + 1;
  assert.strictEqual((await pair(code, 'A')).status, 400);
});

test('5 wrong codes lock pairing for 60 s', async () => {
  const { code } = await pairCode();
  for (let i = 0; i < 5; i++) assert.strictEqual((await pair('00000000', 'x')).status, 400);
  assert.strictEqual((await pair(code, 'A')).status, 429);
  clock += 60 * 1000 + 1;
  assert.strictEqual((await pair(code, 'A')).status, 200);
});

test('removed device token is rejected with 401', async () => {
  const { code } = await pairCode();
  const { deviceId, token } = (await pair(code, 'A')).json;
  const ping = () => fetch(hub.url + '/runner/ping', { headers: { authorization: 'Bearer ' + token } });
  assert.strictEqual((await ping()).status, 200);
  const del = await hub.fetchJson('/api/devices/' + deviceId, { method: 'DELETE', cookie });
  assert.strictEqual(del.status, 200);
  assert.strictEqual((await ping()).status, 401);
  assert.strictEqual(devices.authRunner(bearer(token)), null);
  const rec = hub.store.db.devices.find((d) => d.id === deviceId);
  assert.strictEqual(rec.removed, true);
  assert.ok(!rec.tokenHash);
});

test('device name defaults to "Device N" when empty, max 40 chars', async () => {
  const a = (await pair((await pairCode()).code, '  ')).json;
  const b = (await pair((await pairCode()).code, 'x'.repeat(60))).json;
  const list = (await hub.fetchJson('/api/devices', { cookie })).json;
  assert.strictEqual(list.find((d) => d.id === a.deviceId).name, 'Device 1');
  assert.strictEqual(list.find((d) => d.id === b.deviceId).name, 'x'.repeat(40));
});

test('GET /api/devices reports online within 30 s of last contact', async () => {
  const { token, deviceId } = (await pair((await pairCode()).code, 'A')).json;
  let d = (await hub.fetchJson('/api/devices', { cookie })).json[0];
  assert.deepStrictEqual(d, { id: deviceId, name: 'A', online: false, lastSeenAt: null, maxConcurrent: 2, running: 0, claudeOk: null, limit: null });
  devices.authRunner(bearer(token));
  d = (await hub.fetchJson('/api/devices', { cookie })).json[0];
  assert.strictEqual(d.online, true);
  clock += 31000;
  d = (await hub.fetchJson('/api/devices', { cookie })).json[0];
  assert.strictEqual(d.online, false);
  assert.strictEqual(devices.isOnline(hub.store.db.devices[0], clock - 20000), true);
});

test('hub pushes SSE state when a device flips from online to offline', async () => {
  await hub.close();
  hub = await startHub({ password: 'pw', watchMs: 20 });
  cookie = await hub.login();
  const { code } = await pairCode();
  const { token, deviceId } = (await pair(code, 'Laptop')).json;
  devices.authRunner(bearer(token)); // seen at the fake clock
  const res = await fetch(hub.url + '/api/events', { headers: { Cookie: cookie } });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const nextState = async () => {
    for (;;) {
      const i = buf.indexOf('\n\n');
      if (i >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        if (chunk.startsWith('event: state')) return JSON.parse(chunk.split('data: ')[1]);
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('stream ended');
      buf += dec.decode(value);
    }
  };
  const first = await nextState();
  assert.strictEqual(first.devices.find((d) => d.id === deviceId).online, true);
  clock += 31 * 1000; // past the 30 s online window
  const next = await Promise.race([nextState(), new Promise((_, rej) => setTimeout(() => rej(new Error('no push after the flip')), 3000))]);
  assert.strictEqual(next.devices.find((d) => d.id === deviceId).online, false);
  await reader.cancel();
});
