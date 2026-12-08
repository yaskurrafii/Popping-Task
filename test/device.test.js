'use strict';
// The device app (local page + runner in one process) against a real hub, with a fake claude.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const { startHub } = require('./helpers');
const scheduler = require('../server/scheduler');
const config = require('../runner/config');
const folders = require('../runner/folders');
const runnerLib = require('../runner/index');
const device = require('../runner/device');

const ROOT = path.join(__dirname, '..');
const FAKE = path.join(__dirname, 'fixtures', 'fake-claude.js');
const PASSWORD = 'correct horse';
const REMOVED = 'This device was removed from the hub. Pair it again to continue.';

let base, dir, hub, cookie, cleanup;

beforeEach(async () => {
  cleanup = [];
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tp device-')));
  dir = path.join(base, 'runner');
  config.save(dir, { claude: { bin: process.execPath, prefixArgs: [FAKE] }, allowedRoots: [path.join(base, 'repos')] });
  hub = await startHub({ password: PASSWORD });
  cookie = await hub.login();
});

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()();
  await hub.close();
  delete process.env.FAKE_CLAUDE_SCRIPT;
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

async function until(fn, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for condition');
}

async function start(opts) {
  const app = await device.start({ dir, webDir: path.join(ROOT, 'web'), port: 0, pollWait: 1, backoff: [10, 20], log() {}, error() {}, ...opts });
  cleanup.push(() => app.stop());
  return app;
}

async function call(app, p, { method = 'GET', body } = {}) {
  const res = await fetch(app.url + p, {
    method, redirect: 'manual', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* not json */ }
  return { status: res.status, headers: res.headers, json };
}

const pair = (app, extra) => call(app, '/local/pair', { method: 'POST', body: { hubUrl: hub.url, password: PASSWORD, name: 'Laptop', ...extra } });
async function pairOk(app) {
  const res = await pair(app);
  assert.deepStrictEqual([res.status, res.json], [200, { ok: true }]);
}
const saved = () => JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
const lockFile = () => path.join(dir, 'data', 'runner.lock');
const hubDevices = async () => (await hub.fetchJson('/api/state', { cookie })).json.devices;
const online = async () => (await hubDevices()).some((d) => d.online);
const removeOnHub = async (id) => assert.strictEqual((await hub.fetchJson('/api/devices/' + id, { method: 'DELETE', cookie })).status, 200);

async function assertSetup(app) {
  assert.strictEqual(app.state(), 'setup');
  assert.strictEqual((await call(app, '/')).headers.get('location'), '/setup');
  assert.strictEqual((await call(app, '/setup')).status, 200);
}

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

// Records the runners the app starts; `before` runs ahead of each start.
function spyRunners(t, before = () => {}) {
  const real = runnerLib.startRunner;
  const started = [];
  t.mock.method(runnerLib, 'startRunner', async (opts) => {
    const entry = { onRemoved: opts.onRemoved, stops: 0 };
    started.push(entry);
    await before(started.length);
    const r = await real(opts);
    entry.runner = r;
    const stop = r.stop;
    r.stop = () => { entry.stops++; return stop.call(r); };
    return r;
  });
  return started;
}

function gate() {
  let open;
  const promise = new Promise((r) => { open = r; });
  return { promise, open };
}

test('fresh folder: state is setup and the hub has no device; after POST /local/pair state is running and the hub shows the device online', async () => {
  const app = await start();
  assert.match(app.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  await assertSetup(app);
  assert.deepStrictEqual(await hubDevices(), []);
  assert.strictEqual(fs.existsSync(lockFile()), false);

  await pairOk(app);
  assert.strictEqual(app.state(), 'running');
  await until(online);
  assert.deepStrictEqual((await hubDevices()).map((d) => d.name), ['Laptop']);
  assert.strictEqual((await call(app, '/api/state')).json.viewer.role, 'device');

  await app.stop();
  await app.stop(); // harmless
  assert.strictEqual(fs.existsSync(lockFile()), false);
  await assert.rejects(fetch(app.url));
  assert.ok(saved().token, 'stopping does not unpair');
});

test('the saved config has the token and not the password', async () => {
  const app = await start();
  await pairOk(app);
  const cfg = saved();
  assert.match(cfg.token, /^[0-9a-f]{64}$/);
  assert.strictEqual(cfg.deviceId, (await hubDevices())[0].id);
  assert.strictEqual(cfg.hubUrl, hub.url);
  assert.strictEqual(cfg.deviceName, 'Laptop');
  assert.deepStrictEqual(cfg.allowedRoots, [path.join(base, 'repos')]);
  await app.stop();
  for (const f of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (f.isFile()) assert.ok(!fs.readFileSync(path.join(f.parentPath || f.path, f.name), 'utf8').includes(PASSWORD), f.name);
  }
});

test('wrong password: the page gets "Wrong password" and state stays setup', async () => {
  const app = await start();
  const res = await pair(app, { password: 'nope' });
  assert.deepStrictEqual([res.status, res.json], [400, { error: 'Wrong password' }]);
  await assertSetup(app);
  assert.deepStrictEqual(await hubDevices(), []);
  await pairOk(app);
});

test('unreachable hub: the page gets "Cannot reach the hub at <hubUrl>"', async () => {
  const app = await start();
  const hubUrl = 'http://127.0.0.1:' + await freePort();
  const res = await pair(app, { hubUrl });
  assert.deepStrictEqual([res.status, res.json], [400, { error: 'Cannot reach the hub at ' + hubUrl }]);
  await assertSetup(app);
});

test('the password does not follow a redirect, and an answer without a token does not pair', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    if (req.url === '/runner/pair-login' && seen.length === 1) res.writeHead(307, { Location: '/elsewhere' });
    res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise((r) => { server.close(r); server.closeAllConnections(); }));
  const hubUrl = 'http://127.0.0.1:' + server.address().port;
  const app = await start();
  assert.deepStrictEqual((await pair(app, { hubUrl })).json, { error: 'The hub answered 307' });
  assert.deepStrictEqual((await pair(app, { hubUrl })).json, { error: 'There is no Taskpilot hub at ' + hubUrl });
  assert.deepStrictEqual(seen, ['/runner/pair-login', '/runner/pair-login']);
  await assertSetup(app);
});

test('restart with a saved config goes straight to running', async () => {
  let app = await start();
  await pairOk(app);
  const before = saved();
  await app.stop();
  app = await start();
  assert.strictEqual(app.state(), 'running');
  assert.deepStrictEqual(saved(), before);
  await until(online);
  assert.strictEqual((await hubDevices()).length, 1);
});

test('started before the hub is up: it keeps running and connects when the hub answers', async () => {
  let app = await start();
  await pairOk(app);
  await app.stop();
  const known = hub.store.db.devices[0];
  const port = Number(new URL(hub.url).port);
  await hub.close();

  app = await start();
  assert.strictEqual(app.state(), 'running');
  assert.strictEqual((await call(app, '/api/state')).status, 502);

  hub = await startHub({ password: PASSWORD, port });
  hub.store.db.devices.push(Object.assign(known, { lastSeenAt: null }));
  cookie = await hub.login();
  await until(online);
  assert.strictEqual(app.state(), 'running');
});

test('removed on the hub: state becomes setup, the token is gone, deviceId is kept; pairing again gives the same device and its boards', async () => {
  const app = await start();
  await pairOk(app);
  await until(online);
  const { deviceId, token } = saved();
  hub.store.db.folders.push({ id: 'f_1', name: 'app', deviceId, path: path.join(base, 'repos') });
  assert.strictEqual((await call(app, '/api/boards', { method: 'POST', body: { name: 'Work', folderIds: ['f_1'] } })).status, 200);

  await removeOnHub(deviceId);
  await until(() => app.state() === 'setup'); // noticed by the runner alone
  await assertSetup(app);
  assert.deepStrictEqual([saved().token, saved().deviceId, saved().hubUrl, saved().deviceName], ['', deviceId, hub.url, 'Laptop']);
  assert.strictEqual((await call(app, '/api/state')).headers.get('x-taskpilot-setup'), '1');
  await until(() => !fs.existsSync(lockFile()));

  await pairOk(app);
  assert.strictEqual(app.state(), 'running');
  assert.strictEqual(saved().deviceId, deviceId);
  assert.notStrictEqual(saved().token, token);
  await until(online);
  const state = (await call(app, '/api/state')).json;
  assert.deepStrictEqual(state.devices.map((d) => d.id), [deviceId]);
  assert.deepStrictEqual(state.boards.map((b) => [b.name, b.deviceId, b.online]), [['Work', deviceId, true]]);
});

test('the runner and the page notice the removal together: one change to setup, and late signals do not undo a new pairing', async (t) => {
  const started = spyRunners(t);
  const app = await start();
  await pairOk(app);
  await until(online);
  const save = t.mock.method(config, 'save');
  await removeOnHub(saved().deviceId);
  await Promise.all([call(app, '/api/state'), call(app, '/api/state'), started[0].onRemoved()]);
  await until(() => app.state() === 'setup' && !fs.existsSync(lockFile()));
  await started[0].onRemoved();
  assert.strictEqual(save.mock.callCount(), 1);
  assert.strictEqual(started[0].stops, 1);

  await pairOk(app);
  const { token } = saved();
  await started[0].onRemoved(); // the old runner's signal arrives now
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(app.state(), 'running');
  assert.strictEqual(saved().token, token);
  assert.strictEqual(started[1].stops, 0);
});

test('pairing again while the old runner is still stopping waits for it', async (t) => {
  const started = spyRunners(t);
  const app = await start();
  await pairOk(app);
  await until(online);
  // A command that is being handled holds up the runner's stop.
  const busy = gate();
  const add = t.mock.method(folders, 'add', async () => { await busy.promise; throw new Error('too late'); });
  const adding = call(app, '/api/folders', { method: 'POST', body: { input: 'x' } }).catch(() => {});
  cleanup.push(busy.open);
  await until(() => add.mock.callCount() === 1);
  await removeOnHub(saved().deviceId);
  await call(app, '/api/state');
  await until(() => started[0].stops === 1);
  await assertSetup(app);

  let answered = false;
  const pairing = pairOk(app).then(() => { answered = true; });
  await until(() => saved().token);
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(answered, false);
  assert.strictEqual(app.state(), 'setup');
  assert.strictEqual(started.length, 1);
  busy.open();
  await pairing;
  assert.strictEqual(app.state(), 'running');
  assert.strictEqual(started.length, 2);
  await app.stop();
  await adding;
});

test('removed while the runner is starting: it is stopped again and the page gets the reason', async (t) => {
  const starting = gate();
  const started = spyRunners(t, () => starting.promise);
  cleanup.push(starting.open);
  const app = await start();
  const pairing = pair(app);
  await until(() => started.length === 1);
  assert.strictEqual(app.state(), 'setup');
  await removeOnHub(saved().deviceId);
  assert.strictEqual((await call(app, '/api/state')).status, 401);
  starting.open();
  const res = await pairing;
  assert.deepStrictEqual([res.status, res.json], [400, { error: REMOVED }]);
  await until(() => started[0].stops === 1 && !fs.existsSync(lockFile()));
  await assertSetup(app);
  assert.strictEqual(saved().token, '');
});

test('stopping while the runner is starting leaves no runner and keeps the pairing', async (t) => {
  const starting = gate();
  const started = spyRunners(t, () => starting.promise);
  cleanup.push(starting.open);
  const app = await start();
  const pairing = pair(app).catch(() => {}); // the page goes away
  await until(() => started.length === 1);
  const stopping = app.stop();
  starting.open();
  await stopping;
  await pairing;
  assert.strictEqual(started[0].stops, 1);
  assert.strictEqual(fs.existsSync(lockFile()), false);
  assert.ok(saved().token);
});

test('a config that cannot be saved: the page gets the error, state stays setup, and trying again gives the same device', async (t) => {
  const app = await start();
  const save = t.mock.method(config, 'save', () => { throw new Error('disk full'); });
  const res = await pair(app);
  assert.deepStrictEqual([res.status, res.json], [400, { error: 'disk full' }]);
  await assertSetup(app);
  assert.strictEqual(fs.existsSync(lockFile()), false);
  save.mock.restore();
  await pairOk(app);
  assert.strictEqual(app.state(), 'running');
  assert.strictEqual((await hubDevices()).length, 1);
});

test('a runner that cannot start: the page gets the error, state stays setup without a token, and trying again works', async () => {
  const app = await start();
  fs.mkdirSync(path.dirname(lockFile()), { recursive: true });
  fs.writeFileSync(lockFile(), String(process.pid));
  const res = await pair(app);
  assert.strictEqual(res.status, 400);
  assert.match(res.json.error, /^Another Taskpilot runner is already running on this device/);
  await assertSetup(app);
  assert.strictEqual(saved().token, '');
  fs.unlinkSync(lockFile());
  await pairOk(app);
  assert.strictEqual(app.state(), 'running');
  assert.strictEqual((await hubDevices()).length, 1);
});

function makeRepo() {
  const repo = path.join(base, 'repos', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true }).toString().trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'Test');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  return { repo, git };
}

// What the fake claude does after it has started its session.
function fakeClaude(steps) {
  process.env.FAKE_CLAUDE_SCRIPT = path.join(base, 'script.json');
  fs.writeFileSync(process.env.FAKE_CLAUDE_SCRIPT, JSON.stringify([{ line: { type: 'system', subtype: 'init', session_id: 's-1' } }, ...steps]));
}

// Connect the repo, make a board and send a task, all on the local page. Returns the hub's task.
async function sendTask(app, repo) {
  const post = async (p, body) => {
    const res = await call(app, p, { method: 'POST', body });
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    return res.json;
  };
  const { folder } = await post('/api/folders', { input: repo });
  const { board } = await post('/api/boards', { name: 'Work', folderIds: [folder.id] });
  const { task } = await post('/api/tasks', { boardId: board.id, title: 'Say hi' });
  scheduler.tick();
  return hub.store.task(task.id);
}

test('a board created on the local page runs its task on this device and reaches review', async () => {
  const { repo, git } = makeRepo();
  fakeClaude([
    { write: { file: 'hello.txt', text: 'hi' } },
    { line: { type: 'result', subtype: 'success', is_error: false, result: 'Added hello.txt', total_cost_usd: 0.01, session_id: 's-1' } },
    { exit: 0 }
  ]);
  const app = await start();
  await pairOk(app);
  await until(online);
  const t = await sendTask(app, repo);
  await until(() => t.status === 'review' || t.status === 'failed');
  assert.strictEqual(t.status, 'review', t.error);
  assert.strictEqual(t.deviceId, saved().deviceId);
  assert.strictEqual(git('show', 'taskpilot/t-1-say-hi:hello.txt'), 'hi');
});

test('when the page notices the removal, agents stop at once, also while the runner is busy with a command', async (t) => {
  const { repo } = makeRepo();
  fakeClaude([{ sleep: 60000 }]);
  const started = spyRunners(t);
  const app = await start({ pollWait: 20 }); // the runner's open poll does not notice it meanwhile
  await pairOk(app);
  await until(online);
  const task = await sendTask(app, repo);
  const { agent, store } = started[0].runner;
  await until(() => agent.isRunning(task.id) && store.task(task.id).sessionId);
  const busy = gate();
  cleanup.push(busy.open);
  const add = t.mock.method(folders, 'add', async () => { await busy.promise; throw new Error('too late'); });
  const adding = call(app, '/api/folders', { method: 'POST', body: { input: 'x' } }).catch(() => {});
  await until(() => add.mock.callCount() === 1);

  hub.store.db.devices[0].tokenHash = '';
  assert.strictEqual((await call(app, '/api/state')).status, 401);
  await until(() => !agent.runningIds().length, 5000);
  assert.ok(fs.existsSync(path.join(dir, '.taskpilot', 'worktrees', 'T-1', 'app')), 'the working copy stays');
  busy.open();
  await app.stop();
  await adding;
});

test('a second start on the same port fails with the message and starts no runner', async () => {
  const app = await start();
  const port = Number(new URL(app.url).port);
  const other = path.join(base, 'other');
  config.save(other, { hubUrl: hub.url, token: 'tok' });
  await assert.rejects(start({ dir: other, port }), { message: 'Taskpilot is already running on this device, or port ' + port + ' is in use' });
  assert.strictEqual(fs.existsSync(path.join(other, 'data')), false);
  await assertSetup(app);
});

test('a saved pairing whose runner cannot start: start fails, frees the port and keeps the pairing', async () => {
  config.save(dir, Object.assign(saved(), { hubUrl: hub.url, token: 'tok' }));
  fs.mkdirSync(path.dirname(lockFile()), { recursive: true });
  fs.writeFileSync(lockFile(), String(process.pid));
  const port = await freePort();
  await assert.rejects(start({ port }), /Another Taskpilot runner is already running/);
  assert.strictEqual(saved().token, 'tok');
  await assert.rejects(fetch('http://127.0.0.1:' + port));
});

// A copy of the install, so that index.js uses a temp folder for its config and data.
function install(port) {
  const root = path.join(base, 'my install');
  const own = ['config.json', 'data', 'workspace', '.taskpilot'].map((f) => path.join(ROOT, 'runner', f));
  for (const d of ['runner', 'shared', 'web']) fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true, filter: (f) => !own.includes(f) });
  dir = path.join(root, 'runner');
  config.save(dir, { uiPort: port, claude: { bin: process.execPath, prefixArgs: [FAKE] } });
  // Windows cannot send SIGINT to a child, so a message stands in for it.
  fs.writeFileSync(path.join(root, 'sigint.js'), "process.on('message', () => process.emit('SIGINT')); process.channel.unref();");
  return root;
}

function run(root, args = []) {
  const child = spawn(process.execPath, ['-r', './sigint.js', 'runner/index.js', ...args], { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const p = { child, out: '', code: null };
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { p.out += d; });
  p.exited = new Promise((r) => child.on('close', (code) => { p.code = code; r(code); }));
  cleanup.push(async () => { child.kill(); await p.exited; });
  return p;
}

test('node runner/index.js: prints its address without asking, a second copy exits, SIGINT stops everything', async () => {
  const port = await freePort();
  const url = 'http://127.0.0.1:' + port;
  const root = install(port);
  const first = run(root);
  await until(() => first.out.includes(url) || first.code !== null);
  assert.strictEqual(first.code, null, first.out);
  await pairOk({ url });
  await until(online);
  const before = saved();

  for (const args of [[], ['--pair']]) {
    const second = run(root, args);
    assert.strictEqual(await second.exited, 1);
    assert.match(second.out, /already running on this device/);
    assert.doesNotMatch(second.out, /Hub URL/);
  }
  assert.deepStrictEqual(saved(), before);
  assert.strictEqual((await call({ url }, '/api/state')).status, 200);

  first.child.send('stop');
  assert.strictEqual(await first.exited, 0, first.out);
  assert.strictEqual(fs.existsSync(lockFile()), false);
});

test('node runner/index.js --pair asks in the terminal, but not while a copy waits for setup', async () => {
  const port = await freePort();
  const root = install(port);
  const waiting = run(root);
  await until(() => waiting.out.includes(String(port)));
  const refused = run(root, ['--pair']);
  assert.strictEqual(await refused.exited, 1);
  assert.match(refused.out, new RegExp('Taskpilot is already running on this device, or port ' + port + ' is in use'));
  assert.doesNotMatch(refused.out, /Hub URL/);
  waiting.child.send('stop');
  await waiting.exited;

  const asking = run(root, ['--pair']);
  await until(() => asking.out.includes('Hub URL') || asking.code !== null);
  assert.match(asking.out, /Hub URL/);
});
