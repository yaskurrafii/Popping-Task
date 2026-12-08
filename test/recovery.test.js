'use strict';
// Restart recovery: a runner that starts with unfinished local tasks picks them up again.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { startHub } = require('./helpers');
const devices = require('../server/devices');
const { startRunner } = require('../runner/index');

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude.js');
const silent = { log() {}, error() {} };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true }).toString().trim();

async function until(fn, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting for condition');
}

let base, hub, paired, device, runner, repo, argvLog;
const runnerDir = () => path.join(base, 'runner');

function writeScript(steps) {
  const file = path.join(base, 'script-' + Math.random().toString(36).slice(2) + '.json');
  fs.writeFileSync(file, JSON.stringify(steps));
  process.env.FAKE_CLAUDE_SCRIPT = file;
}
const invocations = () => (fs.existsSync(argvLog) ? fs.readFileSync(argvLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

// Local state the runner left behind before it was killed: one task with a real worktree.
function seedTask(extra, { worktree = true } = {}) {
  const wtPath = path.join(runnerDir(), '.taskpilot', 'worktrees', 'T-1', 'app');
  if (worktree) {
    fs.mkdirSync(path.dirname(wtPath), { recursive: true });
    git(repo, 'worktree', 'add', '-q', '-b', 'taskpilot/t-1-job', wtPath);
  }
  const t = Object.assign({
    id: 't_1', key: 'T-1', title: 'Job', details: '', status: 'doing', branch: 'taskpilot/t-1-job',
    sessionId: 's-old', folderIds: ['f_1'], progress: 40,
    worktrees: [{ repoRoot: repo, path: wtPath, slug: '', base: 'main', label: 'app', folders: [{ id: 'f_1', name: 'app', rel: '' }] }]
  }, extra);
  fs.mkdirSync(path.join(runnerDir(), 'data'), { recursive: true });
  fs.writeFileSync(path.join(runnerDir(), 'data', 'tasks.json'), JSON.stringify({ tasks: [t], deleted: [] }));
  fs.writeFileSync(path.join(runnerDir(), 'data', 'folders.json'), JSON.stringify([{ id: 'f_1', name: 'app', path: repo }]));
  return wtPath;
}

async function startRunnerNow() {
  runner = await startRunner({
    dir: runnerDir(),
    cfg: {
      hubUrl: hub.url, token: paired.token, deviceId: paired.deviceId, maxConcurrent: 3,
      allowedRoots: [path.join(base, 'repos')], githubToken: '', allowedTools: null,
      claude: { bin: process.execPath, prefixArgs: [FAKE] }
    },
    pollWait: 1, backoff: [10, 20], ...silent
  });
  return runner;
}

beforeEach(async () => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-recovery-')));
  repo = path.join(base, 'repos', 'app');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'README.md'), '# app\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'first');

  hub = await startHub({ password: 'pw' });
  const cookie = await hub.login();
  const { code } = (await hub.fetchJson('/api/devices/pair-code', { method: 'POST', cookie })).json;
  paired = (await hub.fetchJson('/runner/pair', { method: 'POST', body: { code, name: 'Laptop' } })).json;
  device = devices.get(paired.deviceId);
  argvLog = path.join(base, 'argv.log');
  process.env.FAKE_CLAUDE_ARGV_LOG = argvLog;
});

afterEach(async () => {
  if (runner) await runner.stop();
  runner = null;
  await hub.close();
  for (const k of ['FAKE_CLAUDE_SCRIPT', 'FAKE_CLAUDE_ARGV_LOG', 'FAKE_CLAUDE_AUTH']) delete process.env[k];
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

test('doing task with sessionId is resumed and reaches review', async () => {
  const wt = seedTask();
  writeScript([
    { line: { type: 'system', subtype: 'init', session_id: 's-old' } },
    { write: { file: 'after.txt', text: 'x\n' } },
    { line: { type: 'result', subtype: 'success', is_error: false, result: 'Finished', total_cost_usd: 0, session_id: 's-old' } },
    { exit: 0 }
  ]);
  await startRunnerNow();
  const t = runner.store.task('t_1');
  await until(() => t.status === 'review');

  const runs = invocations().filter((a) => a[0] !== 'auth');
  assert.strictEqual(runs.length, 1);
  assert.strictEqual(runs[0][runs[0].indexOf('--resume') + 1], 's-old');
  assert.ok(fs.existsSync(path.join(wt, 'after.txt')));
  assert.strictEqual(git(repo, 'show', 'taskpilot/t-1-job:after.txt'), 'x');
  assert.strictEqual(t.finishing, undefined);
});

test('the resume message tells the agent the device restarted', async () => {
  seedTask();
  writeScript([{ line: { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's-old' } }, { exit: 0 }]);
  const prompts = [];
  const agentLib = require('../runner/agent');
  const orig = agentLib.create;
  agentLib.create = (o) => {
    const a = orig(o);
    const start = a.start;
    a.start = (t, opts) => { prompts.push(opts && opts.message); return start(t, opts); };
    return a;
  };
  try { await startRunnerNow(); } finally { agentLib.create = orig; }
  await until(() => runner.store.task('t_1').status === 'review');
  assert.strictEqual(prompts[0], 'You were interrupted (the device restarted). Check the state of your worktree, then continue the task.');
});

test('finishing task only re-runs commit/push', async () => {
  const wt = seedTask({ finishing: true, summary: 'Did it' });
  fs.writeFileSync(path.join(wt, 'left.txt'), 'uncommitted\n');
  writeScript([{ fail: 'claude must not be called for a finishing task' }]);
  await startRunnerNow();
  const t = runner.store.task('t_1');
  await until(() => t.status === 'review');

  assert.deepStrictEqual(invocations().filter((a) => a[0] !== 'auth'), []);
  assert.strictEqual(git(repo, 'show', 'taskpilot/t-1-job:left.txt'), 'uncommitted');
  assert.strictEqual(t.finishing, undefined);
});

test('missing worktree → failed with reason', async () => {
  seedTask({}, { worktree: false });
  await startRunnerNow();
  const t = runner.store.task('t_1');
  await until(() => t.status === 'failed');
  assert.match(t.error, /^Could not resume after a restart: .*working copy/);
  assert.deepStrictEqual(invocations().filter((a) => a[0] !== 'auth'), []);
});

test('doing task without a sessionId → failed with reason', async () => {
  seedTask({ sessionId: null });
  await startRunnerNow();
  const t = runner.store.task('t_1');
  await until(() => t.status === 'failed');
  assert.strictEqual(t.error, 'Could not resume after a restart: the agent had not started a session yet. Click Retry to start it again.');
});

test('paused tasks are left alone', async () => {
  seedTask({ status: 'paused' });
  await startRunnerNow();
  assert.strictEqual(runner.store.task('t_1').status, 'paused');
  assert.deepStrictEqual(invocations().filter((a) => a[0] !== 'auth'), []);
});

test('startup pushes device.status with claudeOk from claude auth status', async () => {
  await startRunnerNow();
  await until(() => device.claudeOk === true);
  assert.strictEqual(device.maxConcurrent, 3);
  assert.strictEqual(device.running, 0);
  assert.deepStrictEqual(invocations()[0], ['auth', 'status']);
});

test('not logged in → claudeOk false and a console message', async () => {
  process.env.FAKE_CLAUDE_AUTH = '{"loggedIn": false}';
  const lines = [];
  runner = await startRunner({
    dir: runnerDir(),
    cfg: {
      hubUrl: hub.url, token: paired.token, deviceId: paired.deviceId, maxConcurrent: 2,
      allowedRoots: [path.join(base, 'repos')], githubToken: '', allowedTools: null,
      claude: { bin: process.execPath, prefixArgs: [FAKE] }
    },
    pollWait: 1, backoff: [10, 20], log() {}, error: (m) => lines.push(m)
  });
  await until(() => device.claudeOk === false);
  assert.ok(lines.includes('Claude Code is not logged in on this device. Run: claude auth login'), lines.join('|'));
});

// Start the runner with agent.<name> replaced (the rest of the agent is real).
async function startWithAgentOverride(over) {
  const agentLib = require('../runner/agent');
  const orig = agentLib.create;
  agentLib.create = (o) => Object.assign(orig(o), over);
  try { await startRunnerNow(); } finally { agentLib.create = orig; }
}

test('a command during a slow finishing re-run starts nothing; device.running counts it; marker never reaches the hub', async () => {
  const wt = seedTask({ finishing: true, summary: 'Did it' });
  fs.writeFileSync(path.join(wt, 'left.txt'), 'uncommitted\n');
  // a slow pre-commit hook keeps finish busy
  const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\nnode -e "setTimeout(function(){}, 2000)"\n');
  writeScript([{ fail: 'claude must not be called' }]);

  const pushed = [];
  const outboxLib = require('../runner/outbox');
  const origCreate = outboxLib.create;
  outboxLib.create = (f) => { const o = origCreate(f); const p = o.push; o.push = (ev) => { pushed.push(ev); return p(ev); }; return o; };
  try { await startRunnerNow(); } finally { outboxLib.create = origCreate; }

  const t = runner.store.task('t_1');
  assert.strictEqual(t.status, 'doing');
  assert.ok(runner.agent.isRunning('t_1'));
  assert.deepStrictEqual(runner.agent.runningIds(), ['t_1']);
  await until(() => device.running === 1 || pushed.some((e) => e.type === 'device.status' && e.running === 1));
  assert.strictEqual(pushed.find((e) => e.type === 'device.status').running, 1);
  // the marker is on disk (for recovery) while finish runs ...
  const onDisk = JSON.parse(fs.readFileSync(path.join(runnerDir(), 'data', 'tasks.json'), 'utf8')).tasks[0];
  assert.strictEqual(onDisk.finishing, true);

  // ... and commands arriving now do nothing
  const payload = { task: { id: 't_1', key: 'T-1', title: 'Job', folderIds: ['f_1'], folders: [{ id: 'f_1', name: 'app', path: repo }] } };
  await runner.commands.handle({ id: 'c1', type: 'run', taskId: 't_1', payload });
  await runner.commands.handle({ id: 'c2', type: 'resume', taskId: 't_1', payload: {} });
  await runner.commands.handle({ id: 'c3', type: 'nudge', taskId: 't_1', payload: {} });
  assert.strictEqual(t.status, 'doing');

  await until(() => t.status === 'review');
  assert.deepStrictEqual(invocations().filter((a) => a[0] !== 'auth'), []);
  assert.strictEqual(git(repo, 'rev-list', '--count', 'taskpilot/t-1-job'), '2'); // one commit, made once
  assert.ok(!runner.agent.isRunning('t_1'));
  // nothing sent to the hub ever mentioned the marker
  assert.ok(!JSON.stringify(pushed).includes('finishing'), 'finishing leaked to the hub');
});

test('delete during the finishing re-run waits for it', async () => {
  const wt = seedTask({ finishing: true, summary: 'Did it' });
  fs.writeFileSync(path.join(wt, 'left.txt'), 'x\n');
  const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\nnode -e "setTimeout(function(){}, 1000)"\n');
  await startRunnerNow();
  await runner.commands.handle({ id: 'd1', type: 'delete', taskId: 't_1', payload: {} });
  assert.strictEqual(runner.store.task('t_1'), null);
  assert.ok(!fs.existsSync(wt));
  assert.ok(!runner.agent.isRunning('t_1'));
});

test('a failing finishing re-run marks the task failed', async () => {
  seedTask({ finishing: true });
  await startWithAgentOverride({ finish: () => Promise.reject(new Error('push exploded')) });
  const t = runner.store.task('t_1');
  await until(() => t.status === 'failed');
  assert.strictEqual(t.error, 'push exploded');
});

test('agent.start throwing marks the task failed with the reason', async () => {
  seedTask();
  await startWithAgentOverride({ start: () => { throw new Error('boom'); } });
  const t = runner.store.task('t_1');
  assert.strictEqual(t.status, 'failed');
  assert.strictEqual(t.error, 'Could not resume after a restart: boom');
});

test('a login check that cannot be run does not undo the start', async () => {
  runner = await startRunner({
    dir: runnerDir(),
    cfg: { hubUrl: hub.url, token: paired.token, deviceId: paired.deviceId, maxConcurrent: 1, allowedRoots: [], claude: { bin: 5 } },
    pollWait: 1, backoff: [10, 20], ...silent
  });
  await until(() => devices.isOnline(device));
  assert.strictEqual(device.claudeOk, null);
});
