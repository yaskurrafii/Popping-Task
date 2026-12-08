'use strict';
// "Move to...": a task never runs on two devices. The old device is offline when its boards are moved, and
// lets go of the tasks when it is back.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { startHub } = require('./helpers');
const devices = require('../server/devices');
const scheduler = require('../server/scheduler');
const { startRunner } = require('../runner/index');

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude.js');
const INIT = { line: { type: 'system', subtype: 'init', session_id: 's-1' } };
const RESULT = { line: { type: 'result', subtype: 'success', is_error: false, result: 'Done', total_cost_usd: 0, session_id: 's-1' } };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true }).toString().trim();

let base, repo, hub, cookie, pc, laptop, link, runner, errors;

async function until(fn, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for ' + fn + '\n' + JSON.stringify({
    devices: devices.publicList(), commands: hub.store.db.commands, hub: hub.store.db.tasks,
    running: runner && runner.agent.runningIds(), laptop: runner && runner.store.db.tasks, errors
  }, null, 1));
}

// The laptop's connection to the hub, which can be cut.
async function connection(url) {
  const sockets = new Set();
  let up = true;
  const server = net.createServer((a) => {
    if (!up) return a.destroy();
    const b = net.connect(Number(new URL(url).port), '127.0.0.1');
    for (const [x, y] of [[a, b], [b, a]]) {
      sockets.add(x);
      x.on('error', () => {});
      x.pipe(y);
    }
    // The hub still reads what was sent before the laptop's side closed, and then closes its own side.
    a.on('close', () => { sockets.delete(a); b.unpipe(a); b.resume(); b.end(); });
    b.on('close', () => { sockets.delete(b); a.destroy(); });
    a.hub = b;
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    // Resolves when the hub has handled every request that was on its way: one that it handles later
    // would make the laptop count as online again.
    async cut() {
      up = false;
      for (const s of sockets) if (s.hub) s.destroy();
      await until(() => !sockets.size);
    },
    restore() { up = true; },
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(r); })
  };
}

function script(...steps) {
  process.env.FAKE_CLAUDE_SCRIPT = path.join(base, 'script.json');
  fs.writeFileSync(process.env.FAKE_CLAUDE_SCRIPT, JSON.stringify([INIT, ...steps]));
}
const argv = () => fs.readFileSync(path.join(base, 'argv.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((a) => a[0] !== 'auth');

async function startLaptop() {
  runner = await startRunner({
    dir: path.join(base, 'laptop'),
    cfg: {
      hubUrl: link.url, token: laptop.token, deviceId: laptop.deviceId, maxConcurrent: 2, allowedRoots: [path.join(base, 'repos')],
      githubToken: '', allowedTools: null, claude: { bin: process.execPath, prefixArgs: [FAKE] }
    },
    pollWait: 1, backoff: [10, 20], log() {}, error: (m) => errors.push(m)
  });
  await until(() => devices.isOnline(devices.get(laptop.deviceId)));
}
const stopLaptop = async () => { if (runner) await runner.stop(); runner = null; };
const localTasks = () => JSON.parse(fs.readFileSync(path.join(base, 'laptop', 'data', 'tasks.json'), 'utf8')).tasks;
const queued = (d) => (hub.store.db.commands[d.deviceId] || []).map((c) => [c.type, c.taskId]);

const post = (p, body = {}) => hub.fetchJson(p, { method: 'POST', cookie, body });
async function move(from, to) {
  devices.get(from.deviceId).lastSeenAt = null;
  await until(() => !devices.isOnline(devices.get(from.deviceId)));
  const res = await post('/api/devices/' + from.deviceId + '/move-to', { targetDeviceId: to.deviceId });
  assert.strictEqual(res.status, 200, JSON.stringify(res.json));
}

beforeEach(async () => {
  errors = [];
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-move-')));
  repo = path.join(base, 'repos', 'app');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'first');
  process.env.FAKE_CLAUDE_ARGV_LOG = path.join(base, 'argv.log');
  hub = await startHub({ password: 'pw' });
  cookie = await hub.login();
  laptop = await hub.pairDevice('Laptop');
  pc = await hub.pairDevice('PC');
  hub.store.db.folders.push({ id: 'f_1', name: 'app', deviceId: laptop.deviceId, path: repo });
  hub.store.db.boards.push({ id: 'b_1', name: 'B', deviceId: laptop.deviceId, folderIds: ['f_1'] });
  link = await connection(hub.url);
  await startLaptop();
});
afterEach(async () => {
  await stopLaptop();
  await link.close();
  await hub.close();
  for (const k of ['FAKE_CLAUDE_SCRIPT', 'FAKE_CLAUDE_ARGV_LOG']) delete process.env[k];
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function newTask(title) {
  const t = hub.store.task((await post('/api/tasks', { boardId: 'b_1', title })).json.task.id);
  scheduler.tick();
  return t;
}
const worktree = (t) => path.join(base, 'laptop', '.taskpilot', 'worktrees', t.key, 'app');

test('the old device stops a moved task and keeps its worktree; a restart does not resume it; moved back, Retry continues it', async () => {
  script({ write: { file: 'half.txt', text: 'half' } }, { sleep: 60000 });
  const t = await newTask('Job');
  await until(() => t.status === 'doing' && t.branch && fs.existsSync(path.join(worktree(t), 'half.txt')));
  const other = { id: 't_gone' };
  await link.cut();
  devices.enqueue(laptop.deviceId, { type: 'nudge', taskId: t.id, payload: {} });
  devices.enqueue(laptop.deviceId, { type: 'delete', taskId: other.id, payload: {} });
  await move(laptop, pc);
  assert.deepStrictEqual(queued(laptop), [['delete', other.id], ['release', null]]);
  assert.deepStrictEqual([t.deviceId, t.status, t.error], [pc.deviceId, 'failed', 'Moved from Laptop. Click Retry to run it on PC']);
  assert.ok(runner.agent.isRunning(t.id));

  link.restore();
  await until(() => !queued(laptop).length);
  assert.ok(!runner.agent.isRunning(t.id));
  assert.strictEqual(fs.readFileSync(path.join(worktree(t), 'half.txt'), 'utf8'), 'half');
  assert.strictEqual(git(repo, 'rev-list', '--count', 'main..' + t.branch), '0');
  assert.deepStrictEqual([t.status, t.error], ['failed', 'Moved from Laptop. Click Retry to run it on PC']);

  await stopLaptop();
  await startLaptop();
  assert.strictEqual(argv().length, 1, 'not resumed');
  assert.strictEqual(localTasks()[0].status, 'failed');

  await move(pc, laptop);
  script({ write: { file: 'rest.txt', text: 'rest' } }, RESULT, { exit: 0 });
  assert.strictEqual((await post('/api/tasks/' + t.id + '/retry')).status, 200);
  await until(() => t.status === 'review' || (t.status === 'failed' && !/^Moved/.test(t.error)));
  assert.strictEqual(t.status, 'review', t.error);
  assert.strictEqual(argv()[1][argv()[1].indexOf('--resume') + 1], 's-1');
  assert.strictEqual(git(repo, 'show', t.branch + ':half.txt') + git(repo, 'show', t.branch + ':rest.txt'), 'halfrest');
});

test('a moved task that is being committed is not committed or pushed, and a restart does not finish it', async () => {
  const started = path.join(base, 'hook.log');
  const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\necho x > "' + started.split(path.sep).join('/') + '"\nsleep 60\n', { mode: 0o755 });
  script({ write: { file: 'a.txt', text: 'a' } }, RESULT, { exit: 0 });
  const t = await newTask('Job');
  await until(() => t.branch && fs.existsSync(started));
  await link.cut();
  await move(laptop, pc);
  link.restore();
  await until(() => !queued(laptop).length);
  fs.rmSync(hook);
  assert.deepStrictEqual(localTasks().map((x) => [x.status, x.finishing]), [['failed', undefined]]);
  await stopLaptop();
  await startLaptop();
  await new Promise((r) => setTimeout(r, 1000));
  assert.strictEqual(git(repo, 'rev-list', '--count', 'main..' + t.branch), '0');
  assert.ok(fs.existsSync(path.join(worktree(t), 'a.txt')));
});

test('a task that the old device finished unseen, or the new one finished, is the hub\'s version when it comes back', async () => {
  const go = path.join(base, 'go');
  script({ write: { file: 'a.txt', text: 'a' } }, { waitFor: go }, RESULT, { exit: 0 });
  const one = await newTask('One');
  const two = await newTask('Two');
  await until(() => [one, two].every((t) => t.status === 'doing' && fs.existsSync(worktree(t))));
  await link.cut();
  await move(laptop, pc);
  fs.writeFileSync(go, '');
  await until(() => [one, two].every((t) => runner.store.task(t.id).status === 'review'));
  link.restore();
  await until(() => !queued(laptop).length);
  assert.deepStrictEqual([one.status, two.status], ['failed', 'failed'], 'the events of the old device do not count');

  two.status = 'review'; // done on the PC
  await move(pc, laptop);
  assert.strictEqual((await post('/api/tasks/' + two.id + '/approve')).status, 200);
  await until(() => two.status === 'done');
  script(RESULT, { exit: 0 });
  assert.strictEqual((await post('/api/tasks/' + one.id + '/retry')).status, 200);
  await until(() => one.status === 'review');
  assert.strictEqual(argv().length, 3);
});

test('moved away and back before the old device was online again: it stops, and Retry comes after that', async () => {
  script({ sleep: 60000 });
  const t = await newTask('Job');
  await until(() => t.status === 'doing' && runner.store.task(t.id).sessionId);
  await link.cut();
  await move(laptop, pc);
  await move(pc, laptop);
  link.restore();
  await until(() => devices.isOnline(devices.get(laptop.deviceId)));
  script(RESULT, { exit: 0 });
  assert.strictEqual((await post('/api/tasks/' + t.id + '/retry')).status, 200);
  await until(() => t.status === 'review');
  assert.strictEqual(argv().length, 2);
});

test('moved away before the hub knew its branch: the hub gets the branch and worktree when the task is back', async () => {
  const go = path.join(base, 'go');
  const hook = path.join(repo, '.git', 'hooks', 'post-checkout'); // holds up the new worktree
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\nfor i in $(seq 300); do [ -f "' + go.split(path.sep).join('/') + '" ] && exit 0; sleep 0.1; done\n', { mode: 0o755 });
  script({ sleep: 60000 });
  const t = await newTask('Job');
  await until(() => t.status === 'doing');
  await link.cut();
  fs.writeFileSync(go, '');
  await until(() => runner.store.task(t.id).sessionId);
  await move(laptop, pc);
  link.restore();
  await until(() => !queued(laptop).length);
  assert.deepStrictEqual([t.branch, t.worktrees], [undefined, undefined], 'the events of the old device do not count');

  await move(pc, laptop);
  script(RESULT, { exit: 0 });
  assert.strictEqual((await post('/api/tasks/' + t.id + '/retry')).status, 200);
  await until(() => t.status === 'review');
  assert.strictEqual(t.branch, git(worktree(t), 'rev-parse', '--abbrev-ref', 'HEAD'));
  assert.deepStrictEqual(t.worktrees.map((w) => w.path), [worktree(t)]);
});

test('a command that this device app does not know is acked, and the app goes on', async () => {
  devices.enqueue(laptop.deviceId, { type: 'from-the-future', payload: { taskIds: ['t_1'] } });
  await until(() => !queued(laptop).length);
  script(RESULT, { exit: 0 });
  const t = await newTask('Job');
  await until(() => t.status === 'review');
});

test('a removed device gets no release command; its queue is gone', async () => {
  const t = await newTask('Job');
  await hub.fetchJson('/api/devices/' + laptop.deviceId, { method: 'DELETE', cookie });
  await move(laptop, pc);
  assert.deepStrictEqual(queued(laptop), []);
  assert.strictEqual(t.deviceId, pc.deviceId);
});
