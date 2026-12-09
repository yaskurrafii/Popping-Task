'use strict';
const { test, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { startHub } = require('./helpers');
const localui = require('../runner/localui');
const config = require('../runner/config');

const WEB = path.join(__dirname, '..', 'web');
const cleanup = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()(); });

async function hubWith(opts) {
  const hub = await startHub(Object.assign({ password: 'pw' }, opts));
  cleanup.push(() => hub.close());
  return hub;
}

// The local page for `cfg`; calls to onPair and onRejected are recorded.
async function startUi(cfg, opts = {}) {
  const seen = { pair: [], rejected: 0 };
  const ui = await localui.create(Object.assign({
    port: 0,
    webDir: WEB,
    getConfig: () => cfg,
    onPair: async (p) => { seen.pair.push(p); },
    onRejected: () => { seen.rejected++; }
  }, opts));
  cleanup.push(() => ui.close());
  return Object.assign(ui, { seen });
}

async function paired(hubOpts) {
  const hub = await hubWith(hubOpts);
  const device = await hub.pairDevice('Laptop');
  const cfg = { hubUrl: hub.url, token: device.token, deviceId: device.deviceId, deviceName: 'Laptop' };
  return { hub, device, cfg, ui: await startUi(cfg) };
}

// A stand-in hub that records what reaches it.
async function fakeHub(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    const entry = { method: req.method, url: req.url, headers: req.headers, closed: false };
    res.on('close', () => { entry.closed = true; });
    requests.push(entry);
    for await (const c of req) body += c;
    entry.body = body;
    handler(req, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise((r) => { server.close(r); server.closeAllConnections(); }));
  return { url: 'http://127.0.0.1:' + server.address().port, requests };
}

// http.request sends the path and the headers exactly as given (fetch would normalize them).
function raw(ui, p, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    // Node does not add a length to a DELETE body by itself.
    if (body !== undefined && !headers['Transfer-Encoding']) headers = { ...headers, 'Content-Length': Buffer.byteLength(body) };
    const req = http.request({ host: '127.0.0.1', port: ui.port, path: p, method, headers, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('error', reject);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

const sendJson = (ui, p, body, { method = 'POST', headers } = {}) =>
  raw(ui, p, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers), body: JSON.stringify(body) });

async function until(fn, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out');
}

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

test('unpaired: / redirects to /setup; paired: /setup redirects to /', async () => {
  const cfg = { hubUrl: '', token: '', deviceName: '' };
  const ui = await startUi(cfg);
  assert.match(ui.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  let res = await raw(ui, '/');
  assert.strictEqual(res.status, 302);
  assert.strictEqual(res.headers.location, '/setup');
  res = await raw(ui, '/setup');
  assert.strictEqual(res.status, 200);
  assert.match(res.headers['content-type'], /^text\/html/);
  assert.match(res.text, /Set up this device/);

  cfg.token = 'tok'; // the same server, after pairing
  res = await raw(ui, '/setup');
  assert.strictEqual(res.status, 302);
  assert.strictEqual(res.headers.location, '/');
  res = await raw(ui, '/');
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.text, fs.readFileSync(path.join(WEB, 'index.html'), 'utf8'));
  assert.strictEqual(res.headers['x-frame-options'], 'DENY');
  assert.match((await raw(ui, '/app.css')).headers['content-type'], /^text\/css/);
});

test('/local/status has the defaults, then the config, and never the token', async () => {
  const cfg = { hubUrl: '', token: '', deviceName: '' };
  const ui = await startUi(cfg);
  assert.deepStrictEqual((await raw(ui, '/local/status')).json, { paired: false, hubUrl: 'http://localhost:4321', deviceName: os.hostname(), canPick: false });
  Object.assign(cfg, { hubUrl: 'https://pc.ts.net', token: 'secret-token', deviceName: 'Laptop' });
  assert.deepStrictEqual((await raw(ui, '/local/status')).json, { paired: true, hubUrl: 'https://pc.ts.net', deviceName: 'Laptop', canPick: false });
});

test('/local/pair calls onPair with a clean hub address; errors are 400; paired is 409', async () => {
  const cfg = { hubUrl: '', token: '', deviceName: 'PC' };
  let fail = null;
  const calls = [];
  const ui = await startUi(cfg, { onPair: async (p) => { calls.push(p); if (fail) throw fail; } });
  let res = await sendJson(ui, '/local/pair', { hubUrl: ' localhost:4999/ ', password: ' pw ', name: ' Laptop ' });
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(res.json, { ok: true });
  assert.deepStrictEqual(calls, [{ hubUrl: 'http://localhost:4999', password: ' pw ', name: 'Laptop' }]);

  fail = new Error('Wrong password');
  res = await sendJson(ui, '/local/pair', { hubUrl: 'localhost:4999', password: 'x', name: 'Laptop' });
  assert.strictEqual(res.status, 400);
  assert.deepStrictEqual(res.json, { error: 'Wrong password' });

  res = await sendJson(ui, '/local/pair', { hubUrl: 'ftp://x', password: 'x', name: 'Laptop' });
  assert.strictEqual(res.status, 400);
  assert.deepStrictEqual(res.json, { error: 'Enter the hub address, for example http://localhost:4321' });
  for (const body of ['null', '{']) {
    res = await raw(ui, '/local/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    assert.strictEqual(res.status, 400);
  }
  assert.strictEqual(calls.length, 2);

  cfg.token = 'tok';
  res = await sendJson(ui, '/local/pair', { hubUrl: 'localhost:4999', password: 'x', name: 'Laptop' });
  assert.strictEqual(res.status, 409);
  assert.deepStrictEqual(res.json, { error: 'Already set up' });
  assert.strictEqual(calls.length, 2);
});

test('a second /local/pair while one is running does not pair twice', async () => {
  let finish;
  let calls = 0;
  const ui = await startUi({ token: '' }, { onPair: () => { calls++; return new Promise((r) => { finish = r; }); } });
  const body = { hubUrl: 'localhost:4999', password: 'x', name: 'Laptop' };
  const first = sendJson(ui, '/local/pair', body);
  await until(() => calls === 1);
  assert.strictEqual((await sendJson(ui, '/local/pair', body)).status, 409);
  finish();
  assert.strictEqual((await first).status, 200);
  assert.strictEqual(calls, 1);
});

test('/api/state through the proxy has viewer.role device, and a board can be created', async () => {
  const { hub, device, ui } = await paired();
  const state = await raw(ui, '/api/state');
  assert.strictEqual(state.status, 200);
  assert.deepStrictEqual(state.json.viewer, { role: 'device', deviceId: device.deviceId });
  hub.store.db.folders.push({ id: 'f1', name: 'app', deviceId: device.deviceId, path: 'C:/app', addedAt: 1 });
  const made = await sendJson(ui, '/api/boards', { name: 'Work', folderIds: ['f1'] }, { headers: { Origin: 'http://localhost:' + ui.port } });
  assert.strictEqual(made.status, 200, made.text);
  assert.strictEqual(hub.store.db.boards.length, 1);
  assert.strictEqual(hub.store.db.boards[0].deviceId, device.deviceId);
});

test('a token, cookie or Bearer header sent by the browser is replaced, and no answer contains the token or a Set-Cookie', async () => {
  const { hub, device, ui } = await paired();
  const other = await hub.pairDevice('Other');
  const headers = { 'X-Taskpilot-Device': other.token, Cookie: await hub.login(), Authorization: 'Bearer ' + other.token };
  const answers = [await raw(ui, '/api/state', { headers }), await raw(ui, '/api/me', { headers }), await raw(ui, '/local/status'), await raw(ui, '/')];
  assert.deepStrictEqual(answers[0].json.viewer, { role: 'device', deviceId: device.deviceId });
  // The hub answers a login with a session cookie; it must not reach the browser.
  answers.push(await sendJson(ui, '/api/login', { password: 'pw' }));
  assert.strictEqual(answers[4].status, 200);
  for (const a of answers) {
    assert.ok(!(a.text + JSON.stringify(a.headers)).includes(device.token));
    assert.strictEqual(a.headers['set-cookie'], undefined);
  }

  const fake = await fakeHub((req, res) => res.end('{}'));
  const ui2 = await startUi({ hubUrl: fake.url, token: 'own-token' });
  await sendJson(ui2, '/api/x?a=1', { a: 1 }, { headers: Object.assign({ Origin: ui2.url }, headers) });
  const got = fake.requests[0];
  assert.strictEqual(got.url, '/api/x?a=1');
  assert.strictEqual(got.body, '{"a":1}');
  assert.strictEqual(got.headers['x-taskpilot-device'], 'own-token');
  assert.strictEqual(got.headers.host, fake.url.slice('http://'.length));
  for (const h of ['cookie', 'authorization', 'origin']) assert.strictEqual(got.headers[h], undefined, h);
});

test('the token in the config is read for every request', async () => {
  const fake = await fakeHub((req, res) => res.end('{}'));
  const cfg = { hubUrl: fake.url, token: 'one' };
  const ui = await startUi(cfg);
  await raw(ui, '/api/me');
  cfg.token = 'two';
  await raw(ui, '/api/me');
  assert.deepStrictEqual(fake.requests.map((r) => r.headers['x-taskpilot-device']), ['one', 'two']);
  cfg.token = '';
  const res = await raw(ui, '/api/me');
  assert.strictEqual(res.status, 401);
  assert.strictEqual(res.headers['x-taskpilot-setup'], '1');
  assert.strictEqual(fake.requests.length, 2);
  assert.strictEqual(ui.seen.rejected, 0);
});

test('the request target cannot change where the token goes or reach /runner/*', async () => {
  const hub = await fakeHub((req, res) => res.end('{}'));
  const evil = await fakeHub((req, res) => res.end('{}'));
  const evilHost = evil.url.slice('http://'.length);
  const ui = await startUi({ hubUrl: hub.url, token: 'tok' });
  const targets = [
    evil.url + '/api/state', '//' + evilHost + '/api/state', '/\\' + evilHost + '/api/state', '\\\\' + evilHost + '/api/state',
    '@' + evilHost + '/api/state', '/runner/ping', '/api/../runner/ping', '/api/%2e%2e/runner/ping', '/api/..\\runner/ping', '/api'
  ];
  for (const t of targets) {
    const res = await raw(ui, t);
    assert.ok(res.status === 400 || res.status === 404, t + ' ' + res.status);
  }
  assert.strictEqual(hub.requests.length, 0);
  assert.strictEqual(evil.requests.length, 0);
});

test('a redirect from the hub is not followed', async () => {
  const evil = await fakeHub((req, res) => res.end('{}'));
  const hub = await fakeHub((req, res) => { res.writeHead(302, { Location: evil.url + '/api/state' }); res.end(); });
  const ui = await startUi({ hubUrl: hub.url, token: 'tok' });
  assert.strictEqual((await raw(ui, '/api/state')).status, 302);
  assert.strictEqual(evil.requests.length, 0);
});

test('a chunked DELETE body stays one request on the hub connection', async () => {
  const hub = await fakeHub((req, res) => res.end('{}'));
  const ui = await startUi({ hubUrl: hub.url, token: 'tok' });
  const body = 'GET /runner/ping HTTP/1.1\r\nHost: x\r\n\r\n';
  const res = await raw(ui, '/api/boards/b1', { method: 'DELETE', headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' }, body });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(hub.requests.length, 1);
  assert.strictEqual(hub.requests[0].body, body);
});

test('/api/events delivers a second state event within 2 s of a change', async () => {
  const { hub, device, ui } = await paired();
  let text = '';
  const count = () => text.split('event: state\n').length - 1;
  const req = http.get(ui.url + '/api/events', { agent: false }, (res) => { res.setEncoding('utf8'); res.on('data', (c) => { text += c; }); res.on('error', () => {}); });
  req.on('error', () => {});
  try {
    await until(() => count() === 1);
    hub.store.bus.emit('change');
    await until(() => count() === 2, 2000);
    assert.ok(text.includes('"deviceId":"' + device.deviceId + '"'));
  } finally {
    req.destroy();
  }
});

test("closing the browser connection ends the hub's stream", async () => {
  const hub = await fakeHub((req, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write('data: 1\n\n'); });
  const ui = await startUi({ hubUrl: hub.url, token: 'tok' });
  let got = false;
  const req = http.get(ui.url + '/api/events', { agent: false }, (res) => { res.on('data', () => { got = true; }); res.on('error', () => {}); });
  req.on('error', () => {});
  await until(() => got);
  assert.strictEqual(hub.requests[0].closed, false);
  req.destroy();
  await until(() => hub.requests[0].closed, 2000);
});

test('closing the browser connection before the hub answers aborts the hub request', async () => {
  const hub = await fakeHub(() => { /* never answers */ });
  const ui = await startUi({ hubUrl: hub.url, token: 'tok' });
  const req = http.get(ui.url + '/api/state', { agent: false });
  req.on('error', () => {});
  await until(() => hub.requests.length === 1);
  req.destroy();
  await until(() => hub.requests[0].closed, 2000);
});

test('a hub that dies in the middle of an answer ends the browser connection', async () => {
  const hub = await fakeHub((req, res) => { res.write('data: 1\n\n'); setTimeout(() => res.destroy(), 50); });
  const ui = await startUi({ hubUrl: hub.url, token: 'tok' });
  await assert.rejects(raw(ui, '/api/events'));
});

test('Host evil.example gets 403; Origin https://evil.example on POST gets 403; text/plain POST gets 415', async () => {
  const hub = await fakeHub((req, res) => res.end('{}'));
  const ui = await startUi({ hubUrl: hub.url, token: 'tok' });
  const type = { 'Content-Type': 'application/json' };
  for (const host of ['evil.example', 'evil.example:' + ui.port, 'localhost', '127.0.0.1:1', 'localhost:' + ui.port + '.evil.example']) {
    for (const p of ['/', '/api/state', '/local/status', '/app.css']) {
      assert.strictEqual((await raw(ui, p, { headers: { Host: host } })).status, 403, host + p);
    }
  }
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
    for (const p of ['/api/boards', '/local/pair']) {
      for (const origin of ['https://evil.example', 'null', 'http://localhost:1', 'https://localhost:' + ui.port]) {
        assert.strictEqual((await raw(ui, p, { method, headers: { ...type, Origin: origin } })).status, 403, method + p + origin);
      }
      assert.strictEqual((await raw(ui, p, { method, headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
      assert.strictEqual((await raw(ui, p, { method })).status, 415);
    }
  }
  assert.strictEqual(hub.requests.length, 0);
  for (const host of ['localhost:', '127.0.0.1:']) {
    const headers = { ...type, Host: host + ui.port, Origin: 'http://' + host + ui.port };
    assert.strictEqual((await raw(ui, '/api/boards', { method: 'POST', headers, body: '{}' })).status, 200);
  }
});

test('/..%2f..%2frunner%2fconfig.json and /%2e%2e/runner/config.json do not return the file', async () => {
  // A copy of the layout in a temp folder, so the file is really there to be found.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'taskpilot-ui-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const d of ['web', 'web-old', 'runner']) fs.mkdirSync(path.join(root, d));
  fs.writeFileSync(path.join(root, 'web', 'ok.js'), 'ok');
  fs.writeFileSync(path.join(root, 'web-old', 'a.js'), 'SECRET');
  fs.writeFileSync(path.join(root, 'runner', 'config.json'), 'SECRET');
  const ui = await startUi({ hubUrl: 'http://localhost:1', token: 'tok' }, { webDir: path.join(root, 'web') });
  assert.strictEqual((await raw(ui, '/ok.js')).text, 'ok');
  const paths = [
    '/..%2f..%2frunner%2fconfig.json', '/..%2frunner%2fconfig.json', '/%2e%2e/runner/config.json', '/../runner/config.json',
    '/..%5crunner%5cconfig.json', '/%2e%2e%2frunner/config.json', '/%252e%252e%252frunner/config.json', '/..%2fweb-old%2fa.js',
    '/' + encodeURIComponent(path.join(root, 'runner', 'config.json')), '/runner/config.json', '/%00', '/%', '/.'
  ];
  for (const p of paths) {
    const res = await raw(ui, p);
    assert.ok(!res.text.includes('SECRET'), p);
    if (p !== '/.') assert.ok(res.status === 404 || res.status === 400, p + ' ' + res.status);
  }
});

test('hub down: 502 with the hub address; after the hub starts on the same port the next call works', async () => {
  const port = await freePort();
  const hubUrl = 'http://127.0.0.1:' + port;
  const cfg = { hubUrl, token: 'tok' };
  const ui = await startUi(cfg);
  const down = await raw(ui, '/api/state');
  assert.strictEqual(down.status, 502);
  assert.deepStrictEqual(down.json, { error: 'Cannot reach the hub at ' + hubUrl });
  assert.strictEqual((await raw(ui, '/')).status, 200);
  assert.strictEqual(ui.seen.rejected, 0);
  const hub = await hubWith({ port });
  cfg.token = (await hub.pairDevice('Laptop')).token;
  assert.strictEqual((await raw(ui, '/api/state')).status, 200);
});

test('removed device: 401 with X-Taskpilot-Setup, onRejected called', async () => {
  const { hub, device, ui } = await paired();
  await hub.fetchJson('/api/devices/' + device.deviceId, { method: 'DELETE', cookie: await hub.login() });
  const res = await raw(ui, '/api/state');
  assert.strictEqual(res.status, 401);
  assert.strictEqual(res.headers['x-taskpilot-setup'], '1');
  assert.deepStrictEqual(res.json, { error: 'Unknown or removed device' });
  assert.strictEqual(ui.seen.rejected, 1);
});

test('a wrong password on /api/login is not a removed device', async () => {
  const { ui } = await paired();
  const res = await sendJson(ui, '/api/login', { password: 'bad' });
  assert.strictEqual(res.status, 401);
  assert.deepStrictEqual(res.json, { error: 'Wrong password' });
  assert.strictEqual(res.headers['x-taskpilot-setup'], undefined);
  assert.strictEqual(ui.seen.rejected, 0);
});

test('a late 401 for an old token does not reject the new one', async () => {
  const cfg = { token: 'old' };
  const hub = await fakeHub((req, res) => {
    cfg.token = 'new'; // paired again while the request was on its way
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end('{"error":"Unknown or removed device"}');
  });
  cfg.hubUrl = hub.url;
  const ui = await startUi(cfg);
  const res = await raw(ui, '/api/state');
  assert.strictEqual(res.status, 401);
  assert.strictEqual(res.headers['x-taskpilot-setup'], '1');
  assert.strictEqual(ui.seen.rejected, 0);
});

test('normalizeHubUrl', () => {
  const ok = {
    'localhost:4321': 'http://localhost:4321',
    '127.0.0.1:4321/': 'http://127.0.0.1:4321',
    ' pc.tail1234.ts.net/ ': 'https://pc.tail1234.ts.net',
    'localhost.example': 'https://localhost.example',
    'http://10.0.0.5:4321/board': 'http://10.0.0.5:4321',
    'HTTPS://PC.ts.net//': 'https://pc.ts.net'
  };
  for (const [text, url] of Object.entries(ok)) assert.strictEqual(localui.normalizeHubUrl(text), url);
  for (const text of ['ftp://x', '', '  ', 'javascript:alert(1)', 'file:///c:/x', 'http://', 'a b', undefined, null, 5]) {
    assert.throws(() => localui.normalizeHubUrl(text), { message: 'Enter the hub address, for example http://localhost:4321' }, String(text));
  }
});

test('the default port of the local page is 4320', () => {
  assert.strictEqual(config.defaults().uiPort, 4320);
});

test('device names with a colon do not lead out of the web folder', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'taskpilot-ui-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const d of ['web/sub', 'runner']) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.writeFileSync(path.join(root, 'runner', 'config.json'), 'SECRET');
  const ui = await startUi({ hubUrl: 'http://localhost:1', token: 'tok' }, { webDir: path.join(root, 'web') });
  for (const p of ['/CON:%2f..%2f..%2frunner%2fconfig.json', '/COM1:..%5c..%5c..%5crunner%5cconfig.json', '/sub%5cNUL:%5c..%5c..%5c..%5crunner%5cconfig.json']) {
    const res = await raw(ui, p);
    assert.ok(!res.text.includes('SECRET'), p);
    assert.strictEqual(res.status, 404, p);
  }
});

test('every answer has X-Frame-Options: DENY, also when the hub sends another value', async () => {
  const hub = await fakeHub((req, res) => { res.writeHead(req.url === '/api/no' ? 401 : 200, { 'X-Frame-Options': 'ALLOWALL' }); res.end('{}'); });
  const cfg = { hubUrl: hub.url, token: 'tok' };
  const ui = await startUi(cfg);
  const check = async (status, p, opts) => {
    const res = await raw(ui, p, opts);
    assert.strictEqual(res.status, status, p);
    assert.strictEqual(res.headers['x-frame-options'], 'DENY', p);
  };
  await check(200, '/');
  await check(302, '/setup');
  await check(200, '/local/status');
  await check(404, '/missing');
  await check(403, '/', { headers: { Host: 'evil.example' } });
  await check(200, '/api/state');
  await check(401, '/api/no');
  cfg.hubUrl = 'http://127.0.0.1:' + await freePort();
  await check(502, '/api/state');
  cfg.token = '';
  await check(401, '/api/state');
  await check(200, '/setup');
});

test('only plain /api/ paths are forwarded', async () => {
  const hub = await fakeHub((req, res) => res.end('{}'));
  const ui = await startUi({ hubUrl: hub.url, token: 'tok' });
  const bad = ['/api/..%2f/index.html', '/api/..%2findex.html', '/api/%2F', '/api/a%5cb', '/api/a\\b', '/api/%2e%2e/index.html', '/api/%2E/state',
    '/api/../index.html', '/api/x/../state', '/api/./state', '/x/../api/state', '/api/..%252findex.html', '/api/..', '/api//state'];
  for (const p of bad) assert.strictEqual((await raw(ui, p)).status, 400, p);
  assert.strictEqual(hub.requests.length, 0);
  for (const p of ['/api/state', '/api/tasks/t_1-a/answer', '/api/x?next=..%2f&b=%5c']) assert.strictEqual((await raw(ui, p)).status, 200, p);
  assert.deepStrictEqual(hub.requests.map((r) => r.url), ['/api/state', '/api/tasks/t_1-a/answer', '/api/x?next=..%2f&b=%5c']);
});

test('/local/pair refuses when the device was paired while the body was arriving', async () => {
  const cfg = { token: '' };
  const ui = await startUi(cfg);
  const status = new Promise((resolve, reject) => {
    const req = http.request(ui.url + '/local/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, agent: false }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.write('{"hubUrl":"localhost:4999",');
    setTimeout(() => { cfg.token = 'tok'; req.end('"password":"x","name":"Laptop"}'); }, 100);
  });
  assert.strictEqual(await status, 409);
  assert.strictEqual(ui.seen.pair.length, 0);
});

const ODD_ANSWERS = {
  'status 099': 'HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\n',
  'an upgrade': 'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
  '101 without an upgrade': 'HTTP/1.1 101 Switching Protocols\r\n\r\n',
  'no HTTP at all': 'hello\r\n\r\n'
};
for (const [name, answer] of Object.entries(ODD_ANSWERS)) {
  test('a hub that answers with ' + name + ' gives a 502', { timeout: 5000 }, async () => {
    const sockets = new Set();
    const server = net.createServer((s) => { sockets.add(s); s.on('error', () => {}); s.once('data', () => s.write(answer)); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    cleanup.push(() => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(r); }));
    const hubUrl = 'http://127.0.0.1:' + server.address().port;
    const ui = await startUi({ hubUrl, token: 'tok' });
    const res = await raw(ui, '/api/state');
    assert.strictEqual(res.status, 502);
    assert.deepStrictEqual(res.json, { error: 'Cannot reach the hub at ' + hubUrl });
    assert.strictEqual((await raw(ui, '/local/status')).status, 200);
  });
}

for (const [name, onRejected] of Object.entries({
  throws: () => { throw new Error('boom'); },
  rejects: async () => { throw new Error('boom'); }
})) {
  test('the browser still gets the 401 when onRejected ' + name, async (t) => {
    const log = t.mock.method(console, 'error', () => {});
    const hub = await fakeHub((req, res) => { res.writeHead(401); res.end('{"error":"Unknown or removed device"}'); });
    const ui = await startUi({ hubUrl: hub.url, token: 'tok' }, { onRejected });
    const res = await raw(ui, '/api/state');
    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.headers['x-taskpilot-setup'], '1');
    assert.strictEqual(log.mock.callCount(), 1);
    assert.match(String(log.mock.calls[0].arguments), /boom/);
  });
}

// The rest of the body must be read, or the next request on the connection gets no answer.
const HUBS_THAT_LEAVE_THE_BODY = {
  'the hub is unreachable': async () => 'http://127.0.0.1:' + await freePort(),
  'the hub answers without reading it': async () => {
    const server = net.createServer((s) => {
      s.on('error', () => {});
      s.once('data', () => { s.pause(); s.end('HTTP/1.1 413 Too Large\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}', () => s.destroy()); });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    cleanup.push(() => new Promise((r) => server.close(r)));
    return 'http://127.0.0.1:' + server.address().port;
  }
};
for (const [name, start] of Object.entries(HUBS_THAT_LEAVE_THE_BODY)) {
  test('a large body when ' + name + ': the next request on the same connection is answered', async () => {
    const ui = await startUi({ hubUrl: await start(), token: 'tok' });
    const socket = net.connect(ui.port, '127.0.0.1');
    cleanup.push(() => socket.destroy());
    let text = '';
    socket.on('error', () => {});
    socket.on('data', (d) => { text += d; });
    const host = 'Host: 127.0.0.1:' + ui.port + '\r\n';
    socket.write('POST /api/tasks HTTP/1.1\r\n' + host + 'Content-Type: application/json\r\nContent-Length: 5000000\r\n\r\n' + 'x'.repeat(5e6));
    socket.write('GET /local/status HTTP/1.1\r\n' + host + '\r\n');
    await until(() => text.includes('"paired":true'));
    assert.match(text, /^HTTP\/1\.1 (502|413) /);
  });
}

// Fakes for the folder dialog and the GitHub login.
function fakeLocal(over = {}) {
  const calls = [];
  const status = { login: 'octo', source: 'login', pending: null, error: '', clientId: 'cid' };
  return {
    calls,
    picker: { pick: async (dir) => { calls.push(['pick', dir]); return 'C:\\picked'; }, busy: () => false },
    githubLogin: {
      status: () => status,
      start: async () => { calls.push(['start']); return { userCode: 'AB-12', verificationUri: 'https://x/device', expiresAt: 5 }; },
      logout: (err) => { calls.push(['logout', err]); }
    },
    listRepos: async (q) => { calls.push(['repos', q]); return [{ slug: 'o/r' }]; },
    ...over
  };
}

test('local routes: folder dialog and GitHub answers', async () => {
  const fake = fakeLocal();
  const cfg = { hubUrl: 'http://h', token: 't', allowedRoots: ['C:\\repos', 'D:\\other'] };
  const ui = await startUi(cfg, { picker: fake.picker, githubLogin: fake.githubLogin, listRepos: fake.listRepos });
  assert.deepStrictEqual((await sendJson(ui, '/local/pick-folder', undefined)).json, { path: 'C:\\picked' });
  assert.deepStrictEqual(fake.calls.shift(), ['pick', 'C:\\repos']);
  assert.strictEqual((await raw(ui, '/local/github')).json.login, 'octo');
  const login = await sendJson(ui, '/local/github/login', undefined);
  assert.deepStrictEqual(login.json, { userCode: 'AB-12', verificationUri: 'https://x/device', expiresAt: 5 });
  const out = await sendJson(ui, '/local/github/logout', undefined);
  assert.strictEqual(out.json.login, 'octo');
  assert.deepStrictEqual(fake.calls.slice(-1)[0], ['logout', undefined]);
  const repos = await raw(ui, '/local/github/repos?q=ab%20c');
  assert.deepStrictEqual(repos.json, { repos: [{ slug: 'o/r' }] });
  assert.deepStrictEqual(fake.calls.slice(-1)[0], ['repos', 'ab c']);
});

test('local routes: a null pick, a busy dialog, and errors', async () => {
  const busy = Object.assign(new Error('The folder dialog is already open'), { status: 409 });
  const fake = fakeLocal({
    picker: { pick: async () => { throw busy; }, busy: () => true },
    githubLogin: { status: () => ({}), start: async () => { throw Object.assign(new Error('GitHub login is not set up on this device'), { status: 400 }); }, logout() {} }
  });
  const ui = await startUi({ token: 't', allowedRoots: ['C:\\repos'] }, { picker: fake.picker, githubLogin: fake.githubLogin, listRepos: async () => { throw new Error('boom secret-token'); } });
  let res = await sendJson(ui, '/local/pick-folder', undefined);
  assert.deepStrictEqual([res.status, res.json], [409, { error: 'The folder dialog is already open' }]);
  res = await sendJson(ui, '/local/github/login', undefined);
  assert.deepStrictEqual([res.status, res.json], [400, { error: 'GitHub login is not set up on this device' }]);
  res = await raw(ui, '/local/github/repos');
  assert.strictEqual(res.status, 502);
  assert.ok(!res.text.includes('secret-token'));
  const nul = await startUi({ token: 't', allowedRoots: ['C:\\repos'] }, { picker: { pick: async () => null }, githubLogin: fake.githubLogin, listRepos: async () => [] });
  assert.deepStrictEqual((await sendJson(nul, '/local/pick-folder', undefined)).json, { path: null });
});

test('local routes: repos 401 logs out and answers 401', async () => {
  const fake = fakeLocal({ listRepos: async () => { throw Object.assign(new Error('Bad credentials'), { unauthorized: true }); } });
  const ui = await startUi({ token: 't', allowedRoots: ['C:\\repos'] }, { picker: fake.picker, githubLogin: fake.githubLogin, listRepos: fake.listRepos });
  const res = await raw(ui, '/local/github/repos?q=x');
  assert.deepStrictEqual([res.status, res.json], [401, { error: 'GitHub login expired. Log in again.' }]);
  assert.deepStrictEqual(fake.calls.slice(-1)[0], ['logout', 'GitHub login expired. Log in again.']);
});

test('local routes: a rejected GITHUB_TOKEN answers 401 and changes nothing', async () => {
  const fake = fakeLocal({ listRepos: async () => { throw Object.assign(new Error('Bad credentials'), { unauthorized: true }); } });
  fake.githubLogin.status = () => ({ login: '', source: 'env', pending: null, error: '', clientId: true });
  const ui = await startUi({ token: 't' }, { picker: fake.picker, githubLogin: fake.githubLogin, listRepos: fake.listRepos });
  const res = await raw(ui, '/local/github/repos?q=x');
  assert.deepStrictEqual([res.status, res.json], [401, { error: 'GITHUB_TOKEN was rejected by GitHub.' }]);
  assert.ok(!fake.calls.some((c) => c[0] === 'logout'));
});

test('local routes: an expired login token signs out with the expired message (real GitHub login)', async () => {
  const github = require('../runner/github');
  const ghlogin = require('../runner/ghlogin');
  const env = process.env.GITHUB_TOKEN;
  delete process.env.GITHUB_TOKEN;
  const cfg = { token: 't', githubToken: 'old-tok', githubLogin: 'me', githubClientId: 'cid' };
  github.configure(cfg);
  cleanup.push(() => { github.configure({}); if (env !== undefined) process.env.GITHUB_TOKEN = env; });
  let saves = 0;
  const githubLogin = ghlogin.create({ cfg, save: () => { saves++; } });
  cleanup.push(() => githubLogin.stop());
  const ui = await startUi(cfg, { picker: {}, githubLogin, listRepos: async () => { throw Object.assign(new Error('GitHub 401: Bad credentials'), { unauthorized: true, githubStatus: 401 }); } });
  const res = await raw(ui, '/local/github/repos');
  assert.deepStrictEqual([res.status, res.json], [401, { error: 'GitHub login expired. Log in again.' }]);
  assert.strictEqual(saves, 1);
  assert.strictEqual(cfg.githubToken, undefined);
  const s = (await raw(ui, '/local/github')).json;
  assert.deepStrictEqual([s.source, s.login, s.error], ['', '', 'GitHub login expired. Log in again.']);
});

test('/local/status tells whether the folder dialog can open here', async () => {
  const yes = await startUi({ token: 't' }, { picker: { available: () => true } });
  assert.strictEqual((await raw(yes, '/local/status')).json.canPick, true);
  const no = await startUi({ token: 't' }, { picker: { available: () => false } });
  assert.strictEqual((await raw(no, '/local/status')).json.canPick, false);
});

test('local routes: a folder dialog that cannot open says why', async () => {
  const failed = Object.assign(new Error('The folder dialog could not open: exit code 1'), { status: 500 });
  const ui = await startUi({ token: 't' }, { picker: { pick: async () => { throw failed; } }, githubLogin: fakeLocal().githubLogin });
  const res = await sendJson(ui, '/local/pick-folder', undefined);
  assert.deepStrictEqual([res.status, res.json], [500, { error: 'The folder dialog could not open: exit code 1' }]);
});

test('local routes: POST refuses a foreign Origin, GET pick-folder is 404, unpaired is 404', async () => {
  const fake = fakeLocal();
  const opts = { picker: fake.picker, githubLogin: fake.githubLogin, listRepos: fake.listRepos };
  const cfg = { token: 't', allowedRoots: ['C:\\repos'] };
  const ui = await startUi(cfg, opts);
  for (const p of ['/local/pick-folder', '/local/github/login', '/local/github/logout']) {
    const res = await sendJson(ui, p, undefined, { headers: { Origin: 'http://evil.example' } });
    assert.strictEqual(res.status, 403, p);
  }
  assert.strictEqual((await raw(ui, '/local/pick-folder')).status, 404);
  assert.strictEqual(fake.calls.length, 0);
  cfg.token = '';
  for (const p of ['/local/pick-folder', '/local/github/login', '/local/github/logout']) assert.strictEqual((await sendJson(ui, p, undefined)).status, 404, p);
  for (const p of ['/local/github', '/local/github/repos']) assert.strictEqual((await raw(ui, p)).status, 404, p);
  assert.strictEqual(fake.calls.length, 0);
});

test('local routes: GitHub errors reach the page', async () => {
  const net = fakeLocal({ githubLogin: { status: () => ({}), start: async () => { throw Object.assign(new Error('Could not reach GitHub. Check the connection and try again.'), { status: 502 }); }, logout() {} } });
  const ui = await startUi({ token: 't', allowedRoots: ['C:\repos'] }, { picker: net.picker, githubLogin: net.githubLogin, listRepos: async () => { throw new TypeError('fetch failed'); } });
  let res = await sendJson(ui, '/local/github/login', undefined);
  assert.deepStrictEqual([res.status, res.json], [502, { error: 'Could not reach GitHub. Check the connection and try again.' }]);
  res = await raw(ui, '/local/github/repos');
  assert.deepStrictEqual([res.status, res.json], [502, { error: 'Could not reach GitHub. Check the connection and try again.' }]);
  const limited = await startUi({ token: 't' }, {
    picker: net.picker, githubLogin: net.githubLogin,
    listRepos: async () => { throw Object.assign(new Error('GitHub 403: API rate limit exceeded'), { githubStatus: 403 }); }
  });
  res = await raw(limited, '/local/github/repos');
  assert.deepStrictEqual([res.status, res.json], [502, { error: 'GitHub answered: API rate limit exceeded' }]);
});
