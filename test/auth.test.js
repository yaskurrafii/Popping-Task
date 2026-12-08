'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { startHub } = require('./helpers');
const { createHub } = require('../server/index');

test('no password: /api/state is open', async () => {
  const hub = await startHub();
  try {
    const res = await hub.fetchJson('/api/state');
    assert.strictEqual(res.status, 200);
    const me = await hub.fetchJson('/api/me');
    assert.deepStrictEqual(me.json, { authed: true, passwordSet: false, role: 'remote', deviceId: null });
  } finally { await hub.close(); }
});

test('with password: /api/state is 401 until POST /api/login with the right password, then 200 with the cookie', async () => {
  const hub = await startHub({ password: 'hunter2' });
  try {
    const denied = await hub.fetchJson('/api/state');
    assert.strictEqual(denied.status, 401);
    assert.deepStrictEqual(denied.json, { error: 'Log in first' });
    assert.deepStrictEqual((await hub.fetchJson('/api/me')).json, { authed: false, passwordSet: true, role: null, deviceId: null });

    const cookie = await hub.login();
    assert.match(cookie, /^tp_session=[0-9a-f]{64}$/);
    assert.strictEqual((await hub.fetchJson('/api/state', { cookie })).status, 200);
    assert.deepStrictEqual((await hub.fetchJson('/api/me', { cookie })).json, { authed: true, passwordSet: true, role: 'remote', deviceId: null });

    await hub.fetchJson('/api/logout', { method: 'POST', cookie });
    assert.strictEqual((await hub.fetchJson('/api/state', { cookie })).status, 401);

    const html = await fetch(hub.url + '/');
    assert.strictEqual(html.status, 200); // static files stay public
  } finally { await hub.close(); }
});

test('wrong password returns 401 {error:\'Wrong password\'}', async () => {
  const hub = await startHub({ password: 'hunter2' });
  try {
    const res = await hub.fetchJson('/api/login', { method: 'POST', body: { password: 'nope' } });
    assert.strictEqual(res.status, 401);
    assert.deepStrictEqual(res.json, { error: 'Wrong password' });
    assert.strictEqual(res.headers.get('set-cookie'), null);
  } finally { await hub.close(); }
});

test('createHub rejects host 0.0.0.0 without password', async () => {
  await assert.rejects(
    createHub({ dataDir: require('os').tmpdir(), host: '0.0.0.0', password: '' }),
    { message: 'Set HUB_PASSWORD before listening on 0.0.0.0' }
  );
});
