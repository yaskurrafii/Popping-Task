'use strict';
// The folder with the device's own files, and the move out of the project folder of earlier versions.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const { startHub } = require('./helpers');
const scheduler = require('../server/scheduler');
const home = require('../runner/home');
const lock = require('../runner/lock');
const { startRunner } = require('../runner/index');

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude.js');
let base, from, dir;

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tp home-')));
  from = path.join(base, 'project', 'runner');
  dir = path.join(base, 'home');
  fs.mkdirSync(path.join(from, 'data'), { recursive: true });
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

async function until(fn, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for condition');
}

test('the folder: TASKPILOT_HOME first, then the place of the system for such files', () => {
  assert.strictEqual(home.folder({ TASKPILOT_HOME: dir, LOCALAPPDATA: base, XDG_DATA_HOME: base }), dir);
  const own = home.folder({ LOCALAPPDATA: base, XDG_DATA_HOME: base });
  assert.strictEqual(own, path.join(base, process.platform === 'win32' ? 'Taskpilot' : 'taskpilot'));
});

test('move: settings and data go to the new folder once, and an existing config there always wins', async () => {
  write(path.join(from, 'config.json'), { token: 'a', deviceId: 'd_1' });
  write(path.join(from, 'data', 'tasks.json'), { tasks: [] });
  assert.strictEqual(home.settings(from, dir).deviceId, 'd_1');
  await home.move(from, dir);
  assert.deepStrictEqual(read(path.join(dir, 'config.json')), { token: 'a', deviceId: 'd_1' });
  assert.deepStrictEqual(read(path.join(dir, 'data', 'tasks.json')), { tasks: [] });
  assert.deepStrictEqual([fs.existsSync(path.join(from, 'config.json')), fs.existsSync(path.join(from, 'data'))], [false, false]);

  write(path.join(from, 'config.json'), { token: 'b', deviceId: 'd_2' });
  await home.move(from, dir);
  assert.strictEqual(read(path.join(dir, 'config.json')).token, 'a');
  assert.strictEqual(read(path.join(from, 'config.json')).token, 'b'); // another device's: not ours to delete
});

test('move: a copy that was cut off is done again, and left-overs of a finished one are removed', async () => {
  write(path.join(from, 'config.json'), { token: 'a', deviceId: 'd_1' });
  write(path.join(from, 'data', 'tasks.json'), { tasks: [1, 2] });
  write(path.join(dir, 'data', 'tasks.json'), { tasks: [1] });
  await home.move(from, dir);
  assert.deepStrictEqual(read(path.join(dir, 'data', 'tasks.json')), { tasks: [1, 2] });

  write(path.join(from, 'config.json'), { token: 'a', deviceId: 'd_1' });
  write(path.join(dir, 'config.json'), { token: 'new', deviceId: 'd_1' });
  await home.move(from, dir);
  assert.ok(!fs.existsSync(path.join(from, 'config.json')));
  assert.strictEqual(read(path.join(dir, 'config.json')).token, 'new');
});

test('move: refused while a runner uses the old folder, also one that only has the old pid file', async () => {
  write(path.join(from, 'config.json'), { token: 'a' });
  const refused = { code: 'RUNNER_RUNNING' };
  const unlock = await lock.take(path.join(from, 'data'));
  await assert.rejects(home.move(from, dir), refused);
  await unlock();
  const pidFile = path.join(from, 'data', 'runner.lock');
  fs.writeFileSync(pidFile, String(process.pid));
  await assert.rejects(home.move(from, dir), refused);
  assert.ok(fs.existsSync(path.join(from, 'config.json')) && !fs.existsSync(path.join(dir, 'config.json')));
  if (process.platform === 'win32') fs.utimesSync(pidFile, 1e9, 1e9); // the pid was used again
  else fs.rmSync(pidFile);
  await home.move(from, dir);
  assert.ok(fs.existsSync(path.join(dir, 'config.json')));
});

test('an unfinished task of an earlier version, in a cloned repo, resumes after the move with its uncommitted work', async () => {
  const hub = await startHub({ password: 'pw' });
  let runner = null;
  const script = path.join(base, 'script.json');
  process.env.FAKE_CLAUDE_SCRIPT = script;
  const init = { line: { type: 'system', subtype: 'init', session_id: 's-1' } };
  try {
    const paired = await hub.pairDevice('PC');
    const cfg = {
      hubUrl: hub.url, token: paired.token, deviceId: paired.deviceId, maxConcurrent: 2, allowedRoots: [],
      githubToken: '', allowedTools: null, claude: { bin: process.execPath, prefixArgs: [FAKE] }
    };
    write(path.join(from, 'config.json'), cfg);
    const start = async (folder) => {
      runner = await startRunner({ dir: folder, cfg: read(path.join(folder, 'config.json')), pollWait: 1, backoff: [10, 20], log() {}, error() {} });
    };
    const repo = path.join(from, 'workspace', 'app');
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true }).toString().trim();
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 'Test');
    git('commit', '-q', '--allow-empty', '-m', 'first');

    fs.writeFileSync(script, JSON.stringify([init, { write: { file: 'half.txt', text: 'half' } }, { sleep: 60000 }]));
    await start(from);
    const post = async (p, body) => {
      const res = await hub.fetchJson(p, { method: 'POST', device: paired.token, body });
      assert.strictEqual(res.status, 200, JSON.stringify(res.json));
      return res.json;
    };
    await until(async () => (await hub.fetchJson('/api/state', { device: paired.token })).json.devices.some((d) => d.online));
    const { folder } = await post('/api/folders', { input: repo });
    const { board } = await post('/api/boards', { name: 'B', folderIds: [folder.id] });
    const { task } = await post('/api/tasks', { boardId: board.id, title: 'Go on' });
    scheduler.tick();
    const worktree = path.join(from, '.taskpilot', 'worktrees', 'T-1', 'app');
    await until(() => fs.existsSync(path.join(worktree, 'half.txt')));
    await runner.stop();

    fs.writeFileSync(script, JSON.stringify([init, { write: { file: 'rest.txt', text: 'rest' } },
      { line: { type: 'result', subtype: 'success', is_error: false, result: 'Done', total_cost_usd: 0, session_id: 's-1' } }, { exit: 0 }]));
    await home.move(from, dir);
    await start(dir);
    const t = hub.store.task(task.id);
    await until(() => t.status === 'review' || t.status === 'failed');
    assert.strictEqual(t.status, 'review', t.error);
    assert.strictEqual(git('show', t.branch + ':half.txt') + git('show', t.branch + ':rest.txt'), 'halfrest');

    // New work goes to the new folder, and the old worktree is cleaned up with its task.
    const second = (await post('/api/tasks', { boardId: board.id, title: 'Another' })).task;
    scheduler.tick();
    await until(() => ['review', 'failed'].includes(hub.store.task(second.id).status));
    assert.ok(hub.store.task(second.id).worktrees[0].path.startsWith(dir + path.sep), hub.store.task(second.id).error);
    assert.strictEqual((await hub.fetchJson('/api/tasks/' + t.id, { method: 'DELETE', device: paired.token })).status, 200);
    await until(() => !fs.existsSync(path.dirname(worktree)));
  } finally {
    if (runner) await runner.stop();
    delete process.env.FAKE_CLAUDE_SCRIPT;
    await hub.close();
  }
});

test('node runner/index.js moves the files before it starts; node runner/home.js only tells', async () => {
  const root = path.join(__dirname, '..');
  const own = /^(config\.json.*|data|workspace|\.taskpilot)$/;
  for (const d of ['runner', 'shared', 'web']) {
    fs.cpSync(path.join(root, d), path.join(base, 'project', d), { recursive: true, filter: (f) => path.dirname(f) !== path.join(root, 'runner') || !own.test(path.basename(f)) });
  }
  const uiPort = 20000 + Math.floor(Math.random() * 20000);
  write(path.join(from, 'config.json'), { uiPort, deviceId: 'd_1', claude: { bin: process.execPath, prefixArgs: [FAKE] } });
  const env = { ...process.env, TASKPILOT_HOME: path.join(base, 'h\u00f6me') };
  const told = JSON.parse(execFileSync(process.execPath, ['runner/home.js'], { cwd: path.join(base, 'project'), env, windowsHide: true }));
  assert.deepStrictEqual(told, { home: env.TASKPILOT_HOME, uiPort });
  assert.ok(!fs.existsSync(env.TASKPILOT_HOME));

  const child = spawn(process.execPath, ['runner/index.js'], { cwd: path.join(base, 'project'), env, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((r) => child.on('close', r));
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  try {
    await until(() => out.includes('127.0.0.1:' + uiPort));
    assert.strictEqual(read(path.join(env.TASKPILOT_HOME, 'config.json')).deviceId, 'd_1');
    assert.ok(!fs.existsSync(path.join(from, 'config.json')));
  } finally {
    child.kill();
    await exited;
  }
});

test('move: old data that could not be deleted is deleted at the next start, and copies of a damaged config move along', async (t) => {
  write(path.join(from, 'config.json'), { token: 'a', deviceId: 'd_1' });
  write(path.join(from, 'config.json.corrupt-1'), { token: 'older' });
  write(path.join(from, 'data', 'tasks.json'), { tasks: [1] });
  const left = () => fs.readdirSync(from).sort();
  const rm = fs.rmSync;
  const locked = t.mock.method(fs, 'rmSync', (f, o) => {
    if (f === path.join(from, 'data')) throw Object.assign(new Error('held'), { code: 'EIO' });
    return rm(f, o);
  });
  const errors = t.mock.method(console, 'error', () => {});
  await home.move(from, dir);
  assert.strictEqual(errors.mock.callCount(), 1);
  assert.deepStrictEqual(left(), ['config.json.moved', 'data']);
  assert.strictEqual(read(path.join(dir, 'config.json.corrupt-1')).token, 'older');

  locked.mock.restore();
  await home.move(from, dir);
  assert.deepStrictEqual(left(), []);
  assert.deepStrictEqual(read(path.join(dir, 'data', 'tasks.json')), { tasks: [1] });

  // Data that was not moved from here is left alone.
  write(path.join(from, 'data', 'tasks.json'), { tasks: [2] });
  await home.move(from, dir);
  assert.deepStrictEqual(left(), ['data']);
});

test('settings: those of the folder that will be replaced come before the project\'s own', () => {
  const old = path.join(base, 'old', 'runner');
  write(path.join(old, 'config.json'), { deviceId: 'd_old' });
  write(path.join(from, 'config.json'), { deviceId: 'd_project' });
  assert.strictEqual(home.settings(from, dir, old).deviceId, 'd_old');
  assert.strictEqual(home.settings(from, dir).deviceId, 'd_project');
  write(path.join(dir, 'config.json'), { deviceId: 'd_home' });
  assert.strictEqual(home.settings(from, dir, old).deviceId, 'd_home');
});
