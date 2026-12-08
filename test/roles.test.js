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
  const state = { ended: false };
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
      res.on('end', () => { state.ended = true; });
      res.on('close', () => { state.ended = true; });
      resolve();
    });
  });
  return { events, state, ready, close: () => req.destroy() };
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

// A stream whose access is gone ends and gets nothing more, even when nothing else changes.
async function assertEnds(stream) {
  const seen = stream.events.length;
  await until(() => stream.state.ended);
  hub.store.bus.emit('change');
  await new Promise((r) => setTimeout(r, 500));
  assert.strictEqual(stream.events.length, seen);
}

test('/api/events ends when the device is removed', async () => {
  hub = await startHub({ password: 'pw' });
  const cookie = await hub.login();
  const { deviceId, token } = await hub.pairDevice('Laptop');
  const s = listen({ 'X-Taskpilot-Device': token });
  await s.ready;
  await until(() => s.events.length === 1);
  await hub.fetchJson('/api/devices/' + deviceId, { method: 'DELETE', cookie });
  await assertEnds(s);
  s.close();
});

test('/api/events ends when the device is paired again with a new token', async () => {
  hub = await startHub({ password: 'pw' });
  const first = await pairLogin({ password: 'pw', name: 'Laptop' });
  const s = listen({ 'X-Taskpilot-Device': first.json.token });
  await s.ready;
  await until(() => s.events.length === 1);
  await pairLogin({ password: 'pw', name: 'Laptop', deviceId: first.json.deviceId });
  await assertEnds(s);
  s.close();
});

test('/api/events ends when the session logs out', async () => {
  hub = await startHub({ password: 'pw' });
  const cookie = await hub.login();
  const s = listen({ Cookie: cookie });
  await s.ready;
  await until(() => s.events.length === 1);
  await hub.fetchJson('/api/logout', { method: 'POST', cookie });
  await assertEnds(s);
  s.close();
});

test('a null JSON body on pair-login and /runner/pair is a normal error, not a 500', async () => {
  hub = await startHub({ password: 'pw' });
  for (const p of ['/runner/pair-login', '/runner/pair']) {
    const res = await fetch(hub.url + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'null' });
    assert.ok(res.status === 400 || res.status === 401, p + ' ' + res.status);
  }
});

test('pair-login adopts folders and tasks without a device for the first device', async () => {
  hub = await startHub({ password: 'pw' });
  hub.store.db.folders.push({ id: 'f1', name: 'old', path: 'C:/x', addedAt: 1 });
  const res = await pairLogin({ password: 'pw', name: 'Laptop' });
  assert.strictEqual(hub.store.db.folders[0].deviceId, res.json.deviceId);
});

// ---------- nothing a device did before its removal gives it access afterwards ----------

test('only a logged-in remote can create pairing codes, and removing a device discards the open ones', async () => {
  hub = await startHub({ password: 'pw' });
  const cookie = await hub.login();
  const pc = await hub.pairDevice('PC');
  const laptop = await hub.pairDevice('Laptop');
  const pairCode = (o) => hub.fetchJson('/api/devices/pair-code', { method: 'POST', ...o });
  for (const o of [{ device: laptop.token }, { device: laptop.token, cookie }]) {
    const refused = await pairCode(o);
    assert.deepStrictEqual([refused.status, refused.json], [403, { error: 'Create pairing codes on the hub page' }]);
  }
  const { code } = (await pairCode({ cookie })).json;
  await hub.fetchJson('/api/devices/' + laptop.deviceId, { method: 'DELETE', cookie });
  for (const deviceId of [laptop.deviceId, pc.deviceId]) {
    assert.strictEqual((await hub.fetchJson('/runner/pair', { method: 'POST', body: { code, name: 'x', deviceId } })).status, 400);
  }
  assert.strictEqual((await hub.fetchJson('/api/state', { device: pc.token })).status, 200);
  const next = (await pairCode({ cookie })).json.code; // made after the removal: works
  assert.strictEqual((await hub.fetchJson('/runner/pair', { method: 'POST', body: { code: next, name: 'x' } })).status, 200);
});

test('a request whose body arrives after the device was removed does nothing', async () => {
  hub = await startHub({ password: 'pw' });
  const cookie = await hub.login();
  const pc = await hub.pairDevice('PC');
  const laptop = await hub.pairDevice('Laptop');
  await fetch(hub.url + '/runner/ping', { headers: { authorization: 'Bearer ' + pc.token } });
  hub.store.db.folders.push({ id: 'f_1', name: 'app', deviceId: pc.deviceId, path: '/app' });
  hub.store.db.boards.push({ id: 'b_1', name: 'PC board', deviceId: pc.deviceId, folderIds: ['f_1'] });
  hub.store.db.tasks.push({ id: 't_1', key: 'T-1', boardId: 'b_1', title: 'x', status: 'failed', deviceId: laptop.deviceId, log: [] });
  // Sends the headers now and the body when finish() is called.
  const open = (p, headers) => {
    const req = http.request(hub.url + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } });
    const answer = new Promise((resolve, reject) => {
      req.on('error', reject);
      req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
    });
    req.write('{');
    return (rest) => { req.end(rest); return answer; };
  };
  const task = open('/api/tasks', { 'X-Taskpilot-Device': laptop.token });
  const events = open('/runner/events', { Authorization: 'Bearer ' + laptop.token });
  await new Promise((r) => setTimeout(r, 200));
  await hub.fetchJson('/api/devices/' + laptop.deviceId, { method: 'DELETE', cookie });
  assert.strictEqual(await task('"boardId":"b_1","title":"run this on the PC"}'), 401);
  assert.strictEqual(await events('"events":[{"seq":1,"type":"task.update","taskId":"t_1","patch":{"status":"doing"}}]}'), 401);
  assert.deepStrictEqual(hub.store.db.tasks.map((t) => [t.id, t.status]), [['t_1', 'failed']]);
});
