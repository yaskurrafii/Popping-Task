'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { after } = require('node:test');
const assert = require('node:assert');
const home = require('../runner/home');
const { createHub } = require('../server/index');

// No test may use the real folder of the device app. A test that runs main() or the scripts sets its own
// TASKPILOT_HOME; one that forgets to ends up in `unset`, and its file fails.
const realHome = home.folder({ ...process.env, TASKPILOT_HOME: '' });
const realHomeExisted = fs.existsSync(realHome);
const unset = path.join(os.tmpdir(), 'taskpilot-home-not-set-' + process.pid);
process.env.TASKPILOT_HOME = unset;
after(() => {
  const used = fs.existsSync(unset);
  fs.rmSync(unset, { recursive: true, force: true });
  assert.ok(!used, 'a test ran the app without its own TASKPILOT_HOME');
  assert.ok(realHomeExisted || !fs.existsSync(realHome), 'a test created ' + realHome);
});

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

// Hold a file open the way another Windows program (OneDrive, a virus scanner) does: it cannot be
// replaced, and with share 'None' not be read either. Resolves to a function that lets go.
// While the app is still flushing the file it cannot be opened like that, so this tries for 30 s.
async function holdFile(file, share = 'Read') {
  const script = "for ($n = 0; -not $f; $n++) { try { $f = [IO.File]::Open($env:HOLD_FILE, 'Open', 'Read', '" + share + "') } " +
    "catch { if ($n -ge 600) { throw }; Start-Sleep -Milliseconds 50 } }; 'held'; [void][Console]::In.ReadLine(); $f.Close()";
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, HOLD_FILE: file }, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = new Promise((r) => child.on('close', r));
  await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('close', () => reject(new Error('could not hold ' + file))); });
  return () => { child.stdin.end('\n'); return exited; };
}

module.exports = { startHub, holdFile };
