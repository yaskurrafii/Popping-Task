'use strict';
const { test, afterEach } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { startHub } = require('./helpers');

let hub;
afterEach(async () => { if (hub) await hub.close(); hub = null; });

// Open /api/events and collect the parsed state events.
function listen(headers) {
  const events = [];
  let req;
  const ready = new Promise((resolve) => {
    req = http.get(hub.url + '/api/events', { headers }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const m = /^data: (.*)$/m.exec(block);
          if (m) events.push(JSON.parse(m[1]));
        }
      });
      resolve();
    });
  });
  return { events, ready, close: () => req.destroy() };
}

const until = async (fn) => {
  for (let i = 0; i < 100; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error('timed out');
};

test('device header: /api/state answers without a cookie, viewer is {role:device, deviceId}', async () => {
  hub = await startHub({ password: 'pw' });
  const { deviceId, token } = await hub.pairDevice('Laptop');
  const res = await hub.fetchJson('/api/state', { device: token });
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(res.json.viewer, { role: 'device', deviceId });
  const me = await hub.fetchJson('/api/me', { device: token });
  assert.deepStrictEqual(me.json, { authed: true, passwordSet: true, role: 'device', deviceId });
});

test('session cookie: viewer is {role:remote, deviceId:null}', async () => {
  hub = await startHub({ password: 'pw' });
  const cookie = await hub.login();
  const res = await hub.fetchJson('/api/state', { cookie });
  assert.deepStrictEqual(res.json.viewer, { role: 'remote', deviceId: null });
  const me = await hub.fetchJson('/api/me', { cookie });
  assert.deepStrictEqual(me.json, { authed: true, passwordSet: true, role: 'remote', deviceId: null });
  const anon = await hub.fetchJson('/api/me');
  assert.deepStrictEqual(anon.json, { authed: false, passwordSet: true, role: null, deviceId: null });
});

test('without a password, a request with no device header is remote', async () => {
  hub = await startHub();
  const res = await hub.fetchJson('/api/state');
  assert.deepStrictEqual(res.json.viewer, { role: 'remote', deviceId: null });
});

test('unknown or removed token gets 401 even with a valid cookie', async () => {
  hub = await startHub({ password: 'pw' });
  const cookie = await hub.login();
  const bad = await hub.fetchJson('/api/state', { cookie, device: 'nope' });
  assert.strictEqual(bad.status, 401);
  assert.strictEqual(bad.json.error, 'Unknown or removed device');
  const { deviceId, token } = await hub.pairDevice('Laptop');
  assert.strictEqual((await hub.fetchJson('/api/state', { cookie, device: token })).status, 200);
  assert.strictEqual((await hub.fetchJson('/api/devices/' + deviceId, { method: 'DELETE', cookie })).status, 200);
  const gone = await hub.fetchJson('/api/state', { cookie, device: token });
  assert.strictEqual(gone.status, 401);
  assert.strictEqual(gone.json.error, 'Unknown or removed device');
});

test('Authorization: Bearer <device token> does not open /api/state', async () => {
  hub = await startHub({ password: 'pw' });
  const { token } = await hub.pairDevice('Laptop');
  const res = await fetch(hub.url + '/api/state', { headers: { authorization: 'Bearer ' + token } });
  assert.strictEqual(res.status, 401);
});

test('device header does not change lastSeenAt', async () => {
  hub = await startHub({ password: 'pw' });
  const { deviceId, token } = await hub.pairDevice('Laptop');
  const dev = require('../server/devices').get(deviceId);
  assert.strictEqual(dev.lastSeenAt, null);
  await hub.fetchJson('/api/state', { device: token });
  await hub.fetchJson('/api/me', { device: token });
  assert.strictEqual(dev.lastSeenAt, null);
});

test('two /api/events clients with different roles each get their own viewer after a change', async () => {
  hub = await startHub({ password: 'pw' });
  const cookie = await hub.login();
  const { deviceId, token } = await hub.pairDevice('Laptop');
  const remote = listen({ Cookie: cookie });
  const device = listen({ 'X-Taskpilot-Device': token });
  try {
    await Promise.all([remote.ready, device.ready]);
    await until(() => remote.events.length >= 1 && device.events.length >= 1);
    hub.store.save();
    hub.store.bus.emit('change');
    await until(() => remote.events.length >= 2 && device.events.length >= 2);
    assert.deepStrictEqual(remote.events[1].viewer, { role: 'remote', deviceId: null });
    assert.deepStrictEqual(device.events[1].viewer, { role: 'device', deviceId });
    assert.deepStrictEqual(remote.events[1].folders, device.events[1].folders);
  } finally {
    remote.close();
    device.close();
  }
});

const pairLogin = (body) => hub.fetchJson('/runner/pair-login', { method: 'POST', body });

test('pair-login: right password returns a token that works; wrong password 401', async () => {
  hub = await startHub({ password: 'pw' });
  assert.strictEqual((await pairLogin({ password: 'bad', name: 'Laptop' })).status, 401);
  const res = await pairLogin({ password: 'pw', name: 'Laptop' });
  assert.strictEqual(res.status, 200);
  assert.match(res.json.token, /^[0-9a-f]{64}$/);
  const state = await hub.fetchJson('/api/state', { device: res.json.token });
  assert.deepStrictEqual(state.json.viewer, { role: 'device', deviceId: res.json.deviceId });
  const ping = await fetch(hub.url + '/runner/ping', { headers: { authorization: 'Bearer ' + res.json.token } });
  assert.strictEqual(ping.status, 200);
});

test('pair-login and /api/login share the limit: 10 wrong passwords, then 429 on both', async () => {
  hub = await startHub({ password: 'pw' });
  for (let i = 0; i < 5; i++) {
    assert.strictEqual((await pairLogin({ password: 'bad', name: 'x' })).status, 401);
    assert.strictEqual((await hub.fetchJson('/api/login', { method: 'POST', body: { password: 'bad' } })).status, 401);
  }
  assert.strictEqual((await pairLogin({ password: 'pw', name: 'x' })).status, 429);
  assert.strictEqual((await hub.fetchJson('/api/login', { method: 'POST', body: { password: 'pw' } })).status, 429);
});

test('pair-login on a hub without a password: 400 "Set HUB_PASSWORD on the hub first"', async () => {
  hub = await startHub();
  const res = await pairLogin({ password: '', name: 'Laptop' });
  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.json.error, 'Set HUB_PASSWORD on the hub first');
});

test('pair-login with a known deviceId keeps the id and replaces the token', async () => {
  hub = await startHub({ password: 'pw' });
  const first = await pairLogin({ password: 'pw', name: 'Laptop' });
  const second = await pairLogin({ password: 'pw', name: 'Laptop', deviceId: first.json.deviceId });
  assert.strictEqual(second.json.deviceId, first.json.deviceId);
  assert.notStrictEqual(second.json.token, first.json.token);
  assert.strictEqual((await hub.fetchJson('/api/state', { device: first.json.token })).status, 401);
  assert.strictEqual((await hub.fetchJson('/api/state', { device: second.json.token })).status, 200);
});
