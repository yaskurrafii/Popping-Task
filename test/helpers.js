'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHub } = require('../server/index');

async function startHub(opts = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'taskpilot-test-'));
  const hub = await createHub(Object.assign({ dataDir, password: '' }, opts));
  const password = opts.password || '';

  async function fetchJson(p, { method = 'GET', body, cookie, device } = {}) {
    const headers = {};
    // The hub only accepts JSON for state-changing calls, as the web UI sends them.
    if (body !== undefined || method !== 'GET') headers['Content-Type'] = 'application/json';
    if (cookie) headers.Cookie = cookie;
    if (device) headers['X-Taskpilot-Device'] = device;
    const res = await fetch(hub.url + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) { /* not json */ }
    return { status: res.status, json, headers: res.headers };
  }

  async function login() {
    const res = await fetchJson('/api/login', { method: 'POST', body: { password } });
    if (res.status !== 200) throw new Error('login failed: ' + res.status);
    return res.headers.get('set-cookie').split(';')[0];
  }

  // Pair a device with a pairing code, as the runner does.
  async function pairDevice(name) {
    const cookie = password ? await login() : undefined;
    const code = (await fetchJson('/api/devices/pair-code', { method: 'POST', cookie })).json.code;
    const res = await fetchJson('/runner/pair', { method: 'POST', body: { code, name } });
    if (res.status !== 200) throw new Error('pair failed: ' + res.status);
    return res.json;
  }

  async function close() {
    await hub.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  return { url: hub.url, store: hub.store, dataDir, close, fetchJson, login, pairDevice };
}

module.exports = { startHub };
