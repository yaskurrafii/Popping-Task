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
const { startHub, holdFile } = require('./helpers');
const scheduler = require('../server/scheduler');
const config = require('../runner/config');
const folders = require('../runner/folders');
const gitLib = require('../runner/git');
const runnerLib = require('../runner/index');
const lock = require('../runner/lock');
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
  for (const k of ['FAKE_CLAUDE_SCRIPT', 'FAKE_CLAUDE_ARGV_LOG', 'FAKE_CLAUDE_PID_LOG', 'GITHUB_TOKEN']) delete process.env[k];
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

async function until(fn, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for ' + fn);
}

const WINDOWS = { skip: process.platform !== 'win32' && 'needs Windows file locks' };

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
    const entry = { refused: () => (opts.onRefused || opts.onRemoved)(), stops: 0 };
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

test('a hub from before password pairing: the page gets "Update the hub first"', async () => {
  const old = http.createServer((req, res) => { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"Not found"}'); });
  await new Promise((r) => old.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise((r) => { old.close(r); old.closeAllConnections(); }));
  const app = await start();
  const res = await pair(app, { hubUrl: 'http://127.0.0.1:' + old.address().port });
  assert.deepStrictEqual([res.status, res.json], [400, { error: 'Update the hub first' }]);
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
  await until(() => !saved().token);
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
  const rename = t.mock.method(fs, 'renameSync');
  await removeOnHub(saved().deviceId);
  await Promise.all([call(app, '/api/state'), call(app, '/api/state'), started[0].refused()]);
  await until(() => app.state() === 'setup' && !fs.existsSync(lockFile()));
  started[0].refused();
  await until(() => !saved().token);
  assert.strictEqual(rename.mock.calls.filter((c) => c.arguments[1] === path.join(dir, 'config.json')).length, 1);
  assert.strictEqual(started[0].stops, 1);

  await pairOk(app);
  const { token } = saved();
  started[0].refused(); // the old runner's signal arrives now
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
  await until(() => saved().token === '');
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
  const real = fs.renameSync;
  const rename = t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to) === 'config.json') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return real(from, to);
  });
  const res = await pair(app);
  assert.deepStrictEqual([res.status, res.json], [400, { error: 'Could not save config.json: disk full' }]);
  await assertSetup(app);
  assert.strictEqual(fs.existsSync(lockFile()), false);
  rename.mock.restore();
  await pairOk(app);
  assert.strictEqual(app.state(), 'running');
  assert.strictEqual((await hubDevices()).length, 1);
});

test('a runner that cannot start: the page gets the error, state stays setup without a token, and trying again works', async () => {
  const app = await start();
  const unlock = await lock.take(path.join(dir, 'data'));
  cleanup.push(unlock);
  const res = await pair(app);
  assert.strictEqual(res.status, 400);
  assert.match(res.json.error, /^Another Taskpilot runner is already running on this device/);
  await assertSetup(app);
  await until(() => saved().token === '');
  await unlock();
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
async function sendTask(app, repo, title = 'Say hi') {
  const post = async (p, body) => {
    const res = await call(app, p, { method: 'POST', body });
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    return res.json;
  };
  const { folder } = await post('/api/folders', { input: repo });
  const { board } = await post('/api/boards', { name: 'Work', folderIds: [folder.id] });
  const { task } = await post('/api/tasks', { boardId: board.id, title });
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
  cleanup.push(await lock.take(path.join(dir, 'data')));
  const port = await freePort();
  await assert.rejects(start({ port }), /Another Taskpilot runner is already running/);
  assert.strictEqual(saved().token, 'tok');
  await assert.rejects(fetch('http://127.0.0.1:' + port));
});

// A copy of the project, whose app keeps its files in `dir`.
function install(port) {
  const root = path.join(base, 'my install');
  const own = ['config.json', 'data', 'workspace', '.taskpilot'].map((f) => path.join(ROOT, 'runner', f));
  for (const d of ['runner', 'shared', 'web']) fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true, filter: (f) => !own.includes(f) });
  dir = path.join(base, 'home');
  config.save(dir, { uiPort: port, claude: { bin: process.execPath, prefixArgs: [FAKE] } });
  // Windows cannot send SIGINT to a child, so a message stands in for it.
  fs.writeFileSync(path.join(root, 'sigint.js'), "process.on('message', (m) => process.emit(m === 'stop' ? 'SIGINT' : m)); process.channel.unref();");
  return root;
}

function run(root, args = []) {
  const child = spawn(process.execPath, ['-r', './sigint.js', 'runner/index.js', ...args], { cwd: root, env: { ...process.env, TASKPILOT_HOME: dir }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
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

// ---------- the old runner's work ends before a new runner starts ----------

const RESULT = { line: { type: 'result', subtype: 'success', is_error: false, result: 'Done', total_cost_usd: 0, session_id: 's-1' } };
const localTasks = () => JSON.parse(fs.readFileSync(path.join(dir, 'data', 'tasks.json'), 'utf8')).tasks;
const texts = (t) => t.log.map((e) => e.text);

// A repo whose origin looks like GitHub; pushes go to a local bare repo. `hook` is slow: it writes a
// line to hook.log when it starts and, 13 s later (more than the old 10 s limit), when it ends.
function repoWithSlowHook(hook) {
  const { repo, git } = makeRepo();
  const bare = path.join(base, 'remote.git');
  git('init', '-q', '--bare', bare);
  git('remote', 'add', 'origin', 'https://github.com/acme/app.git');
  git('config', 'url.' + bare.split(path.sep).join('/') + '.pushInsteadOf', 'https://github.com/acme/app.git');
  const log = path.join(base, 'hook.log');
  const file = path.join(repo, '.git', 'hooks', hook);
  fs.writeFileSync(file, '#!/bin/sh\nlog="' + log.split(path.sep).join('/') + '"\necho start >> "$log"\nsleep 13\necho end >> "$log"\n', { mode: 0o755 });
  return {
    repo, git, log,
    hookStarted: () => fs.existsSync(log),
    removeHook: () => fs.rmSync(file),
    pushed: () => execFileSync('git', ['for-each-ref', '--format=%(refname:short)'], { cwd: bare, windowsHide: true }).toString().trim()
  };
}

test('removed during a slow commit: the commit and the push stop, a new pairing does not mix with it, Retry continues it', async () => {
  const r = repoWithSlowHook('pre-commit');
  fakeClaude([{ write: { file: 'hello.txt', text: 'hi' } }, RESULT, { exit: 0 }]);
  process.env.FAKE_CLAUDE_ARGV_LOG = path.join(base, 'argv.log');
  const app = await start();
  await pairOk(app);
  await until(online);
  const one = await sendTask(app, r.repo);
  await until(r.hookStarted);
  const { deviceId } = saved();
  await removeOnHub(deviceId);
  await until(() => app.state() === 'setup');
  await pairOk(app);
  r.removeHook();
  await until(online);
  fakeClaude([{ sleep: 60000 }]);
  const two = await sendTask(app, r.repo, 'Second');
  await until(() => localTasks().some((t) => t.id === two.id && t.sessionId));
  await new Promise((done) => setTimeout(done, 15000)); // the hook would have ended by now

  assert.strictEqual(fs.readFileSync(r.log, 'utf8').trim(), 'start');
  assert.strictEqual(r.pushed(), '');
  assert.deepStrictEqual(localTasks().map((t) => [t.key, t.status, t.error]), [['T-1', 'failed', 'Device removed'], ['T-2', 'doing', null]]);
  assert.deepStrictEqual([one.status, one.error, two.status], ['failed', 'Device removed', 'doing']);
  assert.ok(!texts(one).some((x) => /^(Committed|Pushed|Opened|Branch is)/.test(x)), texts(one).join(' | '));
  const outbox = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'outbox.json'), 'utf8'));
  assert.deepStrictEqual(outbox.events, []);
  assert.strictEqual(hub.store.db.devices[0].lastSeq, outbox.nextSeq - 1);

  fakeClaude([RESULT, { exit: 0 }]);
  assert.strictEqual((await call(app, '/api/tasks/' + one.id + '/retry', { method: 'POST', body: {} })).status, 200);
  await until(() => one.status === 'review');
  const last = JSON.parse(fs.readFileSync(process.env.FAKE_CLAUDE_ARGV_LOG, 'utf8').trim().split('\n').pop());
  assert.strictEqual(last[last.indexOf('--resume') + 1], 's-1');
  assert.strictEqual(r.pushed(), 'taskpilot/t-1-say-hi');
});

for (const hook of ['pre-commit', 'post-commit']) {
  test('stopped during a slow ' + hook + ' hook: it stops soon, and a plain restart finishes the job without the agent', async () => {
    const r = repoWithSlowHook(hook);
    fakeClaude([{ write: { file: 'hello.txt', text: 'hi' } }, RESULT, { exit: 0 }]);
    let app = await start();
    await pairOk(app);
    await until(online);
    const task = await sendTask(app, r.repo);
    await until(r.hookStarted);
    const from = Date.now();
    await app.stop();
    assert.ok(Date.now() - from < 8000, 'took ' + (Date.now() - from) + ' ms');
    assert.deepStrictEqual(localTasks().map((t) => [t.status, t.finishing]), [['doing', true]]);
    assert.strictEqual(r.pushed(), '');

    r.removeHook();
    fakeClaude([{ fail: 'the agent must not run again' }]);
    app = await start();
    await until(() => task.status === 'review' || task.status === 'failed');
    assert.strictEqual(task.status, 'review', task.error);
    assert.strictEqual(r.pushed(), 'taskpilot/t-1-say-hi');
    assert.strictEqual(r.git('show', 'taskpilot/t-1-say-hi:hello.txt'), 'hi');
    assert.strictEqual(r.git('rev-list', '--count', 'main..taskpilot/t-1-say-hi'), '1');
  });
}

test('stopped while a pull request is being opened: the request is aborted and no link is recorded', async (t) => {
  const r = repoWithSlowHook('unused');
  fakeClaude([{ write: { file: 'hello.txt', text: 'hi' } }, RESULT, { exit: 0 }]);
  process.env.GITHUB_TOKEN = 'test-token';
  const calls = [];
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, opts) => {
    if (!String(url).startsWith('https://api.github.com')) return realFetch(url, opts);
    calls.push(String(url));
    return new Promise((resolve, reject) => { if (opts.signal) opts.signal.addEventListener('abort', () => reject(opts.signal.reason)); });
  });
  const app = await start();
  await pairOk(app);
  await until(online);
  await sendTask(app, r.repo);
  await until(() => calls.length === 1);
  const from = Date.now();
  await app.stop();
  assert.ok(Date.now() - from < 5000);
  assert.deepStrictEqual(localTasks().map((x) => [x.status, x.finishing, x.worktrees[0].pushed, x.worktrees[0].prNumber]), [['doing', true, true, undefined]]);
});

test('the token is cleared as soon as the runner is refused, also when its agents stop slowly', async (t) => {
  const started = spyRunners(t);
  const app = await start();
  await pairOk(app);
  await until(online);
  const slow = gate();
  cleanup.push(slow.open);
  const { agent } = started[0].runner;
  const shutdown = agent.shutdown;
  agent.shutdown = async () => { await slow.promise; return shutdown(); };
  await removeOnHub(saved().deviceId);
  await until(() => !saved().token, 3000);
  await assertSetup(app);
});

// Starts a process that outlives its parent, keeps the parent's output open and cannot be found by
// its parent id. The cleanup ends it.
function leaveBehind() {
  const pidFile = path.join(base, 'left.pid');
  const file = path.join(base, 'leave-behind.js');
  fs.writeFileSync(file, "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'] });\n" +
    'require(\'fs\').writeFileSync(' + JSON.stringify(pidFile) + ', String(c.pid)); c.unref();\n');
  cleanup.push(() => { try { process.kill(Number(fs.readFileSync(pidFile, 'utf8'))); } catch (e) { /* not started or gone */ } });
  const alive = () => { try { return process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0); } catch (e) { return false; } };
  return { file, started: () => fs.existsSync(pidFile), alive };
}

test('a process left behind by a commit hook does not hold up pairing again, and the old finish does nothing more', async () => {
  const r = repoWithSlowHook('unused');
  const left = leaveBehind();
  const slash = (p) => p.split(path.sep).join('/');
  const hook = path.join(r.repo, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(hook, '#!/bin/sh\n"' + slash(process.execPath) + '" "' + slash(left.file) + '"\nsleep 40\n', { mode: 0o755 });
  fakeClaude([{ write: { file: 'hello.txt', text: 'hi' } }, RESULT, { exit: 0 }]);
  const app = await start();
  await pairOk(app);
  await until(online);
  const task = await sendTask(app, r.repo);
  await until(left.started);
  await removeOnHub(saved().deviceId);
  await until(() => app.state() === 'setup');
  const from = Date.now();
  await pairOk(app);
  assert.ok(Date.now() - from < 18000, 'took ' + (Date.now() - from) + ' ms');
  assert.ok(left.alive(), 'the process was really left behind');
  await until(() => localTasks()[0].status === 'failed'); // saved in the background
  const before = localTasks();
  await new Promise((done) => setTimeout(done, 2000));
  assert.deepStrictEqual(localTasks(), before);
  assert.deepStrictEqual([task.status, task.error], ['failed', 'Device removed']);
  assert.strictEqual(r.git('rev-list', '--count', 'main..taskpilot/t-1-say-hi'), '0');
  assert.strictEqual(r.pushed(), '');
});

test('a process left behind by an agent does not hold up pairing again', async () => {
  const { repo } = makeRepo();
  const left = leaveBehind();
  const claude = path.join(base, 'claude.js');
  fs.writeFileSync(claude, "if (process.argv[2] === 'auth') console.log('{\"loggedIn\": true}'); else { require('child_process').spawnSync(process.execPath, [" + JSON.stringify(left.file) + "], { stdio: 'inherit', windowsHide: true }); setTimeout(() => {}, 60000); }");
  config.save(dir, Object.assign(saved(), { claude: { bin: process.execPath, prefixArgs: [claude] } }));
  const app = await start();
  await pairOk(app);
  await until(online);
  await sendTask(app, repo);
  await until(left.started);
  await removeOnHub(saved().deviceId);
  await until(() => app.state() === 'setup');
  const from = Date.now();
  await pairOk(app);
  assert.ok(Date.now() - from < 18000, 'took ' + (Date.now() - from) + ' ms');
  assert.ok(left.alive(), 'the process was really left behind');
});

// ---------- removing a device stops its work ----------

// Local tasks as a runner left them when it was cut off.
function seedTasks() {
  const { repo } = makeRepo();
  const task = (n, extra) => ({ id: 't_' + n, key: 'T-' + n, title: 'Job', details: '', branch: null, worktrees: [], folderIds: ['f_1'], sessionId: 's-old', ...extra });
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'data', 'folders.json'), JSON.stringify([{ id: 'f_1', name: 'app', path: repo }]));
  const tasks = [
    task(1, { status: 'doing' }), task(2, { status: 'paused', pause: { kind: 'network', until: null, note: 'Reconnecting' } }),
    task(3, { status: 'doing', finishing: true }), task(4, { status: 'review' }), task(5, { status: 'failed', error: 'Other' })
  ];
  fs.writeFileSync(path.join(dir, 'data', 'tasks.json'), JSON.stringify({ tasks, deleted: [] }));
}
const outcome = () => localTasks().map((t) => [t.key, t.status, t.error || null, !!t.finishing]);

test('a new pairing fails unfinished tasks with "Device removed", also when the app died right after the removal', async () => {
  let app = await start();
  await pairOk(app);
  await until(online);
  await app.stop();
  seedTasks();
  config.save(dir, Object.assign(saved(), { token: '' })); // all that the removal got done
  fakeClaude([{ fail: 'nothing may be resumed' }]);
  process.env.FAKE_CLAUDE_ARGV_LOG = path.join(base, 'argv.log');

  app = await start();
  assert.strictEqual(localTasks()[0].status, 'doing');
  await pairOk(app);
  const failed = [['T-1', 'failed', 'Device removed', false], ['T-2', 'failed', 'Device removed', false], ['T-3', 'failed', 'Device removed', false], ['T-4', 'review', null, false], ['T-5', 'failed', 'Other', false]];
  await until(() => outcome()[0][1] === 'failed'); // saved in the background
  await app.stop();
  assert.deepStrictEqual(outcome(), failed);
  assert.strictEqual(localTasks()[0].sessionId, 's-old');
  assert.ok(!fs.readFileSync(process.env.FAKE_CLAUDE_ARGV_LOG, 'utf8').includes('--resume'));
  app = await start(); // the same pairing again
  await app.stop();
  assert.deepStrictEqual(outcome(), failed);
});

test('a plain restart does not fail unfinished tasks as removed', async () => {
  let app = await start();
  await pairOk(app);
  await app.stop();
  seedTasks();
  app = await start();
  assert.ok(!outcome().some((t) => t[2] === 'Device removed'), JSON.stringify(outcome()));
  assert.strictEqual(localTasks()[1].status, 'paused');
});

// ---------- files locked by another program ----------

test('a locked outbox.json does not end the app; no event is sent before it is on disk, and none is lost', WINDOWS, async (t) => {
  const started = spyRunners(t);
  const errors = [];
  const app = await start({ error: (...a) => errors.push(a.join(' ')) });
  await pairOk(app);
  await until(online);
  const { repo } = makeRepo();
  fakeClaude([{ write: { file: 'hello.txt', text: 'hi' } }, RESULT, { exit: 0 }]);
  const task = await sendTask(app, repo);
  await until(() => task.status === 'review');
  const { store, client } = started[0].runner;
  const local = store.task(task.id);
  await client.flush();

  const release = await holdFile(path.join(dir, 'data', 'outbox.json'));
  cleanup.push(release);
  const before = fs.readFileSync(path.join(dir, 'data', 'outbox.json'), 'utf8');
  const from = performance.now();
  for (let i = 1; i <= 20; i++) store.log(local, 'Note', 'locked ' + i);
  assert.ok(performance.now() - from < 500, 'logging does not wait for the file');
  // a command is handled meanwhile, and acked only when its result is on disk
  assert.strictEqual((await call(app, '/api/tasks/' + task.id + '/approve', { method: 'POST', body: {} })).status, 200);
  await until(() => local.status === 'done');
  await until(() => errors.some((e) => /could not write outbox.json/.test(e)));
  assert.strictEqual(app.state(), 'running');
  assert.ok(!texts(task).some((x) => /^locked/.test(x)));
  assert.strictEqual(hub.store.db.commands[saved().deviceId].length, 1);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'data', 'outbox.json'), 'utf8'), before);
  assert.notStrictEqual(localTasks()[0].status, 'done', 'tasks.json does not get ahead of the outbox');

  await release();
  await until(() => task.status === 'done');
  assert.deepStrictEqual(texts(task).filter((x) => /^locked/.test(x)), Array.from({ length: 20 }, (_, i) => 'locked ' + (i + 1)));
  await until(() => !hub.store.db.commands[saved().deviceId].length);
  assert.strictEqual(localTasks()[0].status, 'done');
});

for (const name of ['outbox.json', 'tasks.json', 'handled.json', 'pairing.json']) {
  test('a ' + name + ' that cannot be read at log-on: the app stays up, starts the runner later, keeps the data and resumes the agent once', WINDOWS, async (t) => {
    const { repo } = makeRepo();
    fakeClaude([{ sleep: 60000 }]);
    process.env.FAKE_CLAUDE_ARGV_LOG = path.join(base, 'argv.log');
    const resumes = () => fs.readFileSync(process.env.FAKE_CLAUDE_ARGV_LOG, 'utf8').split('\n').filter((l) => l.includes('"--resume"')).length;
    let app = await start();
    await pairOk(app);
    await until(online);
    const task = await sendTask(app, repo);
    await until(() => localTasks().some((x) => x.sessionId));
    await app.stop();
    const file = path.join(dir, 'data', 'outbox.json');
    const outbox = JSON.parse(fs.readFileSync(file, 'utf8'));
    outbox.events = [{ type: 'device.status', maxConcurrent: 7, seq: outbox.nextSeq++ }];
    fs.writeFileSync(file, JSON.stringify(outbox));
    const release = await holdFile(path.join(dir, 'data', name), 'None');
    cleanup.push(release);
    const started = spyRunners(t);
    app = await start();
    assert.strictEqual(app.state(), 'setup');
    await new Promise((r) => setTimeout(r, 5000));
    assert.strictEqual(resumes(), 0, 'no agent starts before every file could be read');
    assert.ok(started.length <= 4, started.length + ' starts');
    assert.strictEqual((await call(app, '/local/status')).json.paired, true);
    let seen = 0;
    const bus = () => { if (hub.store.db.devices[0].maxConcurrent === 7) seen++; };
    hub.store.bus.on('change', bus);
    cleanup.push(() => hub.store.bus.off('change', bus));
    await release();
    await until(() => app.state() === 'running');
    await until(() => seen);
    await until(resumes);
    await new Promise((r) => setTimeout(r, 1000));
    assert.strictEqual(resumes(), 1);
    assert.deepStrictEqual(localTasks().map((x) => [x.id, x.status]), [[task.id, 'doing']]);
  });
}

test('a config.json that is locked at the start is waited for, not replaced by defaults', WINDOWS, async () => {
  let app = await start();
  await pairOk(app);
  const before = saved();
  await app.stop();
  const release = await holdFile(path.join(dir, 'config.json'), 'None');
  cleanup.push(release);
  const starting = start();
  await new Promise((r) => setTimeout(r, 300));
  await release();
  app = await starting;
  assert.strictEqual(app.state(), 'running');
  assert.deepStrictEqual(saved(), before);
});

test('a damaged config.json is kept once as a copy, and the setup page says so until the device is paired', async (t) => {
  t.mock.method(console, 'error', () => {});
  const damaged = '{"token": "abc", "allowedRoots": [';
  fs.writeFileSync(path.join(dir, 'config.json'), damaged);
  let app = await start();
  await app.stop();
  app = await start();
  const copies = fs.readdirSync(dir).filter((f) => /^config\.json\.corrupt-\d+$/.test(f));
  assert.strictEqual(copies.length, 1);
  assert.strictEqual(fs.readFileSync(path.join(dir, copies[0]), 'utf8'), damaged);
  const problem = 'config.json is damaged, so this device must be set up again. The old file was kept as ' + copies[0] + '.';
  assert.strictEqual((await call(app, '/local/status')).json.problem, problem);
  t.mock.method(runnerLib, 'startRunner', async () => ({ stop: async () => {} })); // the defaults name the real claude
  await pairOk(app);
  assert.strictEqual((await call(app, '/local/status')).json.problem, undefined);
  assert.strictEqual(saved().problem, undefined);
});

// ---------- one runner per data folder ----------

test('a stale lock file that names a live process of something else does not block the start', WINDOWS, async () => {
  const app = await start();
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.writeFileSync(lockFile(), String(process.ppid));
  await pairOk(app);
  assert.strictEqual(app.state(), 'running');
  assert.strictEqual(fs.readFileSync(lockFile(), 'utf8'), String(process.pid));
});

test('a second real process on the same data folder is refused with the pid of the first; a killed one leaves no lock', async () => {
  const script = "require(process.argv[1]).startRunner({ dir: process.argv[2], cfg: { hubUrl: 'http://127.0.0.1:1', token: 'x' }, log() {}, error() {} })" +
    ".then(() => console.log('started'), (e) => { console.log(e.message); process.exit(3); })";
  const runIt = (folder) => {
    const child = spawn(process.execPath, ['-e', script, path.join(ROOT, 'runner', 'index.js'), folder], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
    const p = { child, out: '', exited: new Promise((r) => child.on('close', r)) };
    child.stdout.on('data', (d) => { p.out += d; });
    cleanup.push(async () => { child.kill('SIGKILL'); await p.exited; });
    return p;
  };
  const first = runIt(dir);
  await until(() => first.out.includes('started'));
  const second = runIt(process.platform === 'win32' ? dir.toUpperCase() : dir);
  assert.strictEqual(await second.exited, 3);
  assert.strictEqual(second.out.trim(), 'Another Taskpilot runner is already running on this device (pid ' + first.child.pid + ').');
  first.child.kill('SIGKILL');
  await first.exited;
  const third = runIt(dir);
  await until(() => third.out.includes('started'));
});

test('SIGINT while the runner is still starting stops cleanly', async () => {
  const port = await freePort();
  const root = install(port);
  const slow = path.join(base, 'slow-claude.js');
  fs.writeFileSync(slow, "setTimeout(() => console.log('{\"loggedIn\": true}'), 2000);");
  config.save(dir, Object.assign(saved(), { hubUrl: hub.url, token: 'tok', claude: { bin: process.execPath, prefixArgs: [slow] } }));
  const p = run(root);
  await until(() => fs.existsSync(lockFile()));
  p.child.send('stop');
  assert.strictEqual(await p.exited, 0, p.out);
  assert.match(p.out, /Stopping\.\.\./);
  assert.doesNotMatch(p.out, /Taskpilot is running at/);
  assert.strictEqual(fs.existsSync(lockFile()), false);
  assert.strictEqual(saved().token, 'tok');
});

test('a runner that cannot start at log-on for another reason is tried again, and the page stays up', async (t) => {
  let app = await start();
  await pairOk(app);
  await app.stop();
  const real = runnerLib.startRunner;
  let calls = 0;
  t.mock.method(runnerLib, 'startRunner', async (opts) => {
    if (++calls === 1) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return real(opts);
  });
  app = await start();
  assert.strictEqual(app.state(), 'setup');
  await until(() => app.state() === 'running');
  assert.strictEqual(calls, 2);
});

test('a data file that is locked for a moment while pairing does not fail the setup', WINDOWS, async () => {
  let app = await start();
  await pairOk(app);
  await app.stop();
  config.save(dir, Object.assign(saved(), { token: '' }));
  app = await start();
  const release = await holdFile(path.join(dir, 'data', 'outbox.json'), 'None');
  cleanup.push(release);
  const pairing = pairOk(app);
  await new Promise((r) => setTimeout(r, 500));
  await release();
  await pairing;
  assert.strictEqual(app.state(), 'running');
});

// ---------- sign-out and shutdown of Windows ----------

for (const signal of ['SIGHUP', 'SIGBREAK']) {
  test(signal + ' stops the app like Ctrl+C', { skip: !os.constants.signals[signal] && 'not on this system' }, async () => {
    const port = await freePort();
    const p = run(install(port));
    await until(() => p.out.includes(String(port)));
    p.child.send(signal);
    assert.strictEqual(await p.exited, 0, p.out);
    assert.match(p.out, /Stopping/);
  });
}

// The app as a process of its own with a task at work. Returns the hub's task.
async function realAppAtWork(root, url, repo) {
  const p = run(root);
  await until(() => p.out.includes(url));
  await pairOk({ url });
  await until(online);
  return { p, t: await sendTask({ url }, repo) };
}

async function kill(p) {
  p.child.kill('SIGKILL');
  await p.exited;
}

test('claude ended and then the app, as at sign-out: the task is resumed at the next start', async () => {
  const { repo } = makeRepo();
  const pids = process.env.FAKE_CLAUDE_PID_LOG = path.join(base, 'pids');
  const agents = () => (fs.existsSync(pids) ? fs.readFileSync(pids, 'utf8').trim().split('\n').map(Number) : []);
  fakeClaude([{ sleep: 60000 }]);
  const port = await freePort();
  const root = install(port);
  config.save(dir, { ...saved(), allowedRoots: [base] });
  const { p, t } = await realAppAtWork(root, 'http://127.0.0.1:' + port, repo);
  await until(() => agents().length === 1 && localTasks()[0].sessionId === 's-1');

  process.kill(agents()[0], 'SIGKILL');
  await new Promise((r) => setTimeout(r, 2000));
  assert.strictEqual(localTasks()[0].status, 'doing');
  await kill(p);

  fakeClaude([RESULT, { exit: 0 }]);
  run(root);
  await until(() => t.status === 'review' || t.status === 'failed');
  assert.strictEqual(t.status, 'review', t.error);
  assert.strictEqual(agents().length, 2);
  assert.ok(texts(t).includes('The device restarted. Resuming the agent.'));
});

test('git ended during a finish and then the app: the finish is done again at the next start', async () => {
  const { repo, git } = makeRepo();
  const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
  const ran = path.join(base, 'hook.log');
  fs.writeFileSync(hook, '#!/bin/sh\necho x > "' + ran.split(path.sep).join('/') + '"\nexit 1\n', { mode: 0o755 });
  fakeClaude([{ write: { file: 'hello.txt', text: 'hi' } }, RESULT, { exit: 0 }]);
  const port = await freePort();
  const root = install(port);
  config.save(dir, { ...saved(), allowedRoots: [base] });
  const { p, t } = await realAppAtWork(root, 'http://127.0.0.1:' + port, repo);
  await until(() => fs.existsSync(ran));
  await new Promise((r) => setTimeout(r, 2000));
  assert.deepStrictEqual([localTasks()[0].status, localTasks()[0].finishing], ['doing', true]);
  await kill(p);

  fs.rmSync(hook);
  fakeClaude([{ fail: 'the agent must not run again' }]);
  run(root);
  await until(() => t.status === 'review' || t.status === 'failed');
  assert.strictEqual(git('show', t.branch + ':hello.txt'), 'hi');
  assert.ok(!texts(t).some((x) => x.startsWith('Could not finish')));
});

test('a plain crash of claude fails the task after the wait, with its message; stopping or deleting ends the wait', async () => {
  const { repo } = makeRepo();
  fakeClaude([{ exit: 3 }]);
  const app = await start({ exitWait: 1500 });
  await pairOk(app);
  await until(online);
  const t = await sendTask(app, repo);
  await until(() => { try { return localTasks()[0].sessionId === 's-1'; } catch (e) { return false; } }); // claude exits right after
  const at = Date.now();
  assert.strictEqual(t.status, 'doing');
  await until(() => t.status === 'failed');
  assert.ok(Date.now() - at > 1000);
  assert.strictEqual(t.error, 'claude exited with code 3');
  await app.stop();

  const again = await start({ exitWait: 60000 });
  await until(online);
  assert.strictEqual((await call(again, '/api/tasks/' + t.id + '/retry', { method: 'POST', body: {} })).status, 200);
  await until(() => localTasks()[0].status === 'doing');
  await new Promise((r) => setTimeout(r, 1500)); // claude has exited by now
  const stopAt = Date.now();
  await again.stop();
  assert.ok(Date.now() - stopAt < 5000);
  assert.strictEqual(localTasks()[0].status, 'doing');

  const last = await start({ exitWait: 60000 });
  await until(online);
  await new Promise((r) => setTimeout(r, 1500));
  assert.strictEqual((await call(last, '/api/tasks/' + t.id, { method: 'DELETE', body: {} })).status, 200);
  await until(() => localTasks().length === 0, 5000);
});

test('git ended while a run is prepared, and then the app: the task is not failed; a plain git error fails it after the wait', async (t) => {
  const { repo } = makeRepo();
  fakeClaude([{ sleep: 60000 }]);
  const ended = t.mock.method(gitLib, 'addWorktree', (root, wt) => gitLib.git(['not-a-command'], root));
  let app = await start({ exitWait: 60000 });
  await pairOk(app);
  await until(online);
  const task = await sendTask(app, repo);
  await until(() => ended.mock.callCount() === 1);
  await new Promise((r) => setTimeout(r, 500));
  await app.stop();
  assert.strictEqual(localTasks()[0].status, 'doing');
  assert.strictEqual(task.status, 'doing');

  app = await start({ exitWait: 300 });
  await until(() => task.status === 'failed'); // it had no session to resume yet
  assert.strictEqual((await call(app, '/api/tasks/' + task.id + '/retry', { method: 'POST', body: {} })).status, 200);
  await until(() => task.status === 'failed' && /not-a-command/.test(task.error));
});

test('after a removal the setup page says why it appeared, also after a restart, until the device is paired again', async () => {
  const problem = async (app) => (await call(app, '/local/status')).json.problem;
  let app = await start();
  assert.strictEqual(await problem(app), undefined);
  await pairOk(app);
  await until(online);
  await removeOnHub(saved().deviceId);
  await until(() => app.state() === 'setup');
  const text = 'This device was removed from the hub. Connect it again to continue.';
  assert.strictEqual(await problem(app), text);
  await app.stop();
  app = await start();
  assert.strictEqual(await problem(app), text);
  await pairOk(app);
  assert.strictEqual(await problem(app), undefined);
  await until(() => saved().removed === undefined);
});

test('a folder that is not allowed: the error names the setting and the settings file', async () => {
  const app = await start();
  await pairOk(app);
  await until(online);
  const res = await call(app, '/api/folders', { method: 'POST', body: { input: base } });
  assert.strictEqual(res.status, 400);
  assert.ok(res.json.error.includes('change allowedRoots in ' + path.join(dir, 'config.json')), res.json.error);
});

test('the console output of the app is also in device.log, without the token and the password', async () => {
  const port = await freePort();
  const root = install(port);
  const file = path.join(dir, 'device.log');
  const log = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  const app = run(root);
  const url = 'http://127.0.0.1:' + port;
  await until(() => app.out.includes(url));
  await until(() => log().includes('Taskpilot is running at ' + url)); // printed first, then logged
  await pairOk({ url });
  await until(online);
  const { token, deviceId } = saved();
  await removeOnHub(deviceId);
  await until(() => log().includes(REMOVED));
  // A second copy: its reason to stop is what a user looks for.
  await run(root).exited;
  assert.match(log(), /already running on this device/);
  assert.ok(!log().includes(token) && !log().includes(PASSWORD));
});

test('a paired device app answers /local/github, set up from cfg.githubClientId', async () => {
  config.save(dir, { claude: { bin: process.execPath, prefixArgs: [FAKE] }, allowedRoots: [path.join(base, 'repos')], githubClientId: 'Iv1.test' });
  const app = await start();
  assert.strictEqual((await call(app, '/local/github')).status, 404); // not paired yet
  await pairOk(app);
  const res = await call(app, '/local/github');
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.json.clientId, true);
  assert.strictEqual(res.json.login, '');
});
