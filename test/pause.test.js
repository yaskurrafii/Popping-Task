'use strict';
// Usage limit and lost connections: tasks pause instead of failing, and resume on their own.
// The runner gets a fake clock (timers fire when the test advances it) and a fake network check.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { startHub } = require('./helpers');
const scheduler = require('../server/scheduler');
const devices = require('../server/devices');
const { startRunner } = require('../runner/index');
const gitLib = require('../runner/git');

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude.js');
const silent = { log() {}, error() {} };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true }).toString().trim();
const MIN = 60e3;

async function until(fn, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting for condition');
}

function fakeClock(start) {
  let now = start;
  let timers = [];
  return {
    now: () => now,
    setTimeout(fn, ms) { const h = { at: now + ms, fn }; timers.push(h); return h; },
    pending: () => timers.length,
    clearTimeout(h) { timers = timers.filter((x) => x !== h); },
    advance(ms) {
      now += ms;
      for (;;) {
        const due = timers.filter((x) => x.at <= now).sort((a, b) => a.at - b.at)[0];
        if (!due) return;
        timers = timers.filter((x) => x !== due);
        due.fn();
      }
    }
  };
}

let base, hub, cookie, runner, device, repo, clock, argvLog, stdinLog, netUp, netChecks, paired;

function writeScript(steps) {
  const file = path.join(base, 'script-' + Math.random().toString(36).slice(2) + '.json');
  fs.writeFileSync(file, JSON.stringify(steps));
  process.env.FAKE_CLAUDE_SCRIPT = file;
}
const lines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const isCheck = (a) => a.includes('Reply with OK');
const agentRuns = () => lines(argvLog).filter((a) => a[0] !== 'auth' && !isCheck(a));
const checks = () => lines(argvLog).filter(isCheck);
const prompts = () => lines(stdinLog);

const init = { line: { type: 'system', subtype: 'init', session_id: 's-1' } };
const errorResult = (text) => [init, { line: { type: 'result', subtype: 'success', is_error: true, result: text, session_id: 's-1', total_cost_usd: 0 } }, { exit: 1 }];
const okResult = [init, { line: { type: 'result', subtype: 'success', is_error: false, result: 'Done', session_id: 's-1', total_cost_usd: 0 } }, { exit: 0 }];
const OK_CHECK = JSON.stringify([{ line: { type: 'result', subtype: 'success', is_error: false, result: 'OK' } }, { exit: 0 }]);
const LIMIT_CHECK = JSON.stringify([{ line: { type: 'result', subtype: 'success', is_error: true, result: 'Claude AI usage limit reached' } }, { exit: 1 }]);
const NET_ERROR = 'API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)';
const hhmm = (ts) => { const d = new Date(ts); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };

beforeEach(async () => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-pause-')));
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
  cookie = await hub.login();
  const { code } = (await hub.fetchJson('/api/devices/pair-code', { method: 'POST', cookie })).json;
  paired = (await hub.fetchJson('/runner/pair', { method: 'POST', body: { code, name: 'Laptop' } })).json;
  device = devices.get(paired.deviceId);
  hub.store.db.folders.push({ id: 'f_1', name: 'app', deviceId: device.id, path: repo });
  hub.store.db.boards.push({ id: 'b_1', name: 'B', deviceId: device.id, folderIds: ['f_1'] });

  argvLog = path.join(base, 'argv.log');
  stdinLog = path.join(base, 'stdin.log');
  process.env.FAKE_CLAUDE_ARGV_LOG = argvLog;
  process.env.FAKE_CLAUDE_STDIN_LOG = stdinLog;
  clock = fakeClock(Date.now());
  netUp = true;
  netChecks = 0;
  await startRunnerNow();
  await until(() => devices.isOnline(device));
});

async function startRunnerNow() {
  runner = await startRunner({
    dir: path.join(base, 'runner'),
    cfg: {
      hubUrl: hub.url, token: paired.token, deviceId: paired.deviceId, deviceName: 'Laptop', maxConcurrent: 2,
      allowedRoots: [path.join(base, 'repos')], githubToken: '', allowedTools: null,
      claude: { bin: process.execPath, prefixArgs: [FAKE] }
    },
    clock,
    netCheck: async () => { netChecks++; return netUp; },
    pollWait: 1, backoff: [10, 20], ...silent
  });
}

afterEach(async () => {
  await runner.stop();
  await hub.close();
  for (const k of ['FAKE_CLAUDE_SCRIPT', 'FAKE_CLAUDE_ARGV_LOG', 'FAKE_CLAUDE_STDIN_LOG', 'FAKE_CLAUDE_CHECK']) delete process.env[k];
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

async function newTask(title) {
  const r = await hub.fetchJson('/api/tasks', { method: 'POST', cookie, body: { boardId: 'b_1', title } });
  scheduler.tick();
  return r.json.task.id;
}

test('limit → paused with note, device.status limit, no new run, resumes after until', async () => {
  const resetAt = Math.floor((clock.now() + 60 * MIN) / 1000) * 1000;
  writeScript(errorResult('Claude AI usage limit reached|' + resetAt / 1000));
  const id = await newTask('First job');
  await until(() => runner.store.task(id) && runner.store.task(id).status === 'paused');
  const t = runner.store.task(id);
  const note = 'Claude limit reached on Laptop, resumes at ' + hhmm(resetAt);
  assert.deepStrictEqual(t.pause, { kind: 'limit', until: resetAt, note });
  assert.strictEqual(t.error, null);
  await until(() => hub.store.task(id).status === 'paused' && device.limit);
  // the hub is told when the runner will really resume (reset + 60 s), so it dispatches nothing before
  assert.deepStrictEqual(device.limit, { until: resetAt + 60e3, note });
  assert.deepStrictEqual(hub.store.task(id).pause, { kind: 'limit', until: resetAt, note });

  // no new run: a `run` that still arrives is acked and handed back to the queue
  const second = await hub.fetchJson('/api/tasks', { method: 'POST', cookie, body: { boardId: 'b_1', title: 'Second job' } });
  const id2 = second.json.task.id;
  scheduler.tick();
  assert.strictEqual(hub.store.task(id2).status, 'queue'); // the hub does not dispatch to a limited device
  const payload = { task: { id: id2, key: hub.store.task(id2).key, title: 'Second job', folderIds: ['f_1'], folders: [{ id: 'f_1', name: 'app', path: repo }] } };
  hub.store.task(id2).dispatchedAt = Date.now(); // as if the hub had sent it
  await runner.commands.handle({ id: 'c-run-2', type: 'run', taskId: id2, payload });
  assert.ok(!runner.agent.isRunning(id2));
  await until(() => hub.store.task(id2).dispatchedAt === undefined);
  assert.strictEqual(hub.store.task(id2).status, 'queue');
  assert.strictEqual(agentRuns().length, 1);

  // nothing happens before until + 60 s
  process.env.FAKE_CLAUDE_CHECK = OK_CHECK;
  writeScript(okResult);
  clock.advance(resetAt - clock.now() + 59e3);
  await new Promise((r) => setTimeout(r, 200));
  assert.strictEqual(checks().length, 0);
  assert.strictEqual(t.status, 'paused');

  // then the cheap check runs, the limit clears, and the task resumes with --resume
  clock.advance(1e3);
  await until(() => t.status === 'review');
  assert.strictEqual(checks().length, 1);
  const check = checks()[0];
  for (const a of ['-p', 'Reply with OK', '--model', 'haiku', '--output-format', 'json']) assert.ok(check.includes(a), check.join(' '));
  const resumed = agentRuns().filter((a) => a.includes('--resume'));
  assert.strictEqual(resumed.length, 1);
  assert.strictEqual(resumed[0][resumed[0].indexOf('--resume') + 1], 's-1');
  assert.ok(prompts().includes("Claude's usage limit was reached and has reset. Check your worktree, then continue."), prompts().join('|'));
  assert.strictEqual(t.pause, null);
  await until(() => device.limit === null);
  await until(() => hub.store.task(id).status === 'review' && hub.store.task(id).pause === null);
  // with the limit gone, the hub dispatches the queued task again
  await until(() => hub.store.task(id2).status === 'review');
  assert.strictEqual(agentRuns().length, 3);
});

test('limit without reset → retries every 15 min', async () => {
  writeScript(errorResult('Claude AI usage limit reached'));
  const id = await newTask('Job');
  await until(() => runner.store.task(id) && runner.store.task(id).status === 'paused');
  const t = runner.store.task(id);
  assert.strictEqual(t.pause.kind, 'limit');
  assert.strictEqual(t.pause.until, null);
  assert.strictEqual(t.pause.note, 'Claude limit reached on Laptop, resumes at ' + hhmm(clock.now() + 15 * MIN));
  await until(() => device.limit && device.limit.until === null);

  process.env.FAKE_CLAUDE_CHECK = LIMIT_CHECK;
  clock.advance(15 * MIN - 1e3);
  await new Promise((r) => setTimeout(r, 200));
  assert.strictEqual(checks().length, 0);
  clock.advance(1e3);
  await until(() => checks().length === 1);
  await new Promise((r) => setTimeout(r, 200)); // the failed check re-arms its timer
  assert.strictEqual(t.status, 'paused');
  clock.advance(15 * MIN);
  await until(() => checks().length === 2);
  await new Promise((r) => setTimeout(r, 200));
  assert.strictEqual(t.status, 'paused');
  assert.strictEqual(agentRuns().length, 1);

  process.env.FAKE_CLAUDE_CHECK = OK_CHECK;
  writeScript(okResult);
  clock.advance(15 * MIN);
  await until(() => t.status === 'review');
  assert.strictEqual(checks().length, 3);
  assert.strictEqual(agentRuns().length, 2);
  await until(() => device.limit === null);
});

test('network → Reconnecting, resumes when check passes', async () => {
  writeScript(errorResult(NET_ERROR));
  netUp = false;
  const id = await newTask('Job');
  await until(() => runner.store.task(id) && runner.store.task(id).status === 'paused');
  const t = runner.store.task(id);
  assert.deepStrictEqual(t.pause, { kind: 'network', until: null, note: 'Reconnecting' });
  await until(() => hub.store.task(id).status === 'paused');
  assert.deepStrictEqual(hub.store.task(id).pause, { kind: 'network', until: null, note: 'Reconnecting' });
  assert.strictEqual(device.limit, null);

  // back-off: 30 s, then 1 min
  clock.advance(29e3);
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(netChecks, 0);
  clock.advance(1e3);
  await until(() => netChecks === 1);
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(t.status, 'paused');
  clock.advance(59e3);
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(netChecks, 1);

  netUp = true;
  writeScript(okResult);
  clock.advance(1e3);
  await until(() => t.status === 'review');
  assert.strictEqual(netChecks, 2);
  const runs = agentRuns();
  assert.strictEqual(runs.length, 2);
  assert.strictEqual(runs[1][runs[1].indexOf('--resume') + 1], 's-1');
  assert.strictEqual(prompts().pop(), 'The network connection dropped. Check your worktree, then continue.');
  assert.strictEqual(t.pause, null);
});

test('5 quick deaths → failed', async () => {
  writeScript(errorResult(NET_ERROR));
  const id = await newTask('Job');
  await until(() => runner.store.task(id) && runner.store.task(id).status === 'paused');
  const t = runner.store.task(id);
  // the back-off keeps climbing across quick deaths: 30 s, 1, 2, 5, 5 min
  const waits = [30e3, 60e3, 120e3, 300e3, 300e3];
  for (let i = 1; i <= 5; i++) {
    if (i > 1) {
      clock.advance(30e3);
      await new Promise((r) => setTimeout(r, 100));
      assert.strictEqual(netChecks, i - 1, 'checked too early before resume ' + i);
    }
    clock.advance(waits[i - 1] - (i > 1 ? 30e3 : 0)); // the network check passes, the resumed agent dies at once
    await until(() => agentRuns().length === i + 1 && !runner.agent.isRunning(id) && (t.status === 'paused' || t.status === 'failed'));
  }
  assert.strictEqual(t.status, 'failed');
  assert.match(t.error, /5 times in a row/);
  assert.strictEqual(t.pause, null);
  assert.strictEqual(agentRuns().length, 6);
  clock.advance(10 * MIN);
  await new Promise((r) => setTimeout(r, 200));
  assert.strictEqual(agentRuns().length, 6);
});

test('a resume that keeps working for 2 minutes resets the quick-death count', async () => {
  writeScript(errorResult(NET_ERROR));
  const id = await newTask('Job');
  const t = () => runner.store.task(id);
  await until(() => t() && t().status === 'paused');
  const waits = [30e3, 60e3, 120e3, 300e3, 300e3];
  for (let i = 1; i <= 4; i++) {
    clock.advance(waits[i - 1]);
    await until(() => agentRuns().length === i + 1 && !runner.agent.isRunning(id) && t().status === 'paused');
  }
  // the 5th resume runs for over 2 minutes before the connection drops again
  writeScript([init, { sleep: 400 }, ...errorResult(NET_ERROR).slice(1)]);
  clock.advance(waits[4]);
  await until(() => runner.agent.isRunning(id) && agentRuns().length === 6);
  clock.advance(3 * MIN);
  await until(() => !runner.agent.isRunning(id) && t().status === 'paused');
  assert.strictEqual(t().pause.note, 'Reconnecting');
  // a new episode: no quick deaths counted, back-off from 30 s again
  assert.strictEqual(t().reconnect.quick, 0);
  assert.strictEqual(t().reconnect.attempt, 0);
});

test('push network error retried without rerunning agent', async () => {
  // origin is "on GitHub", but git really pushes to a local bare repo
  const bare = path.join(base, 'remote.git');
  git(base, 'init', '-q', '--bare', bare);
  git(repo, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
  git(repo, 'config', 'url.' + bare.split(path.sep).join('/') + '.pushInsteadOf', 'https://github.com/acme/app.git');

  const realPush = gitLib.push;
  let pushes = 0;
  gitLib.push = (...args) => {
    pushes++;
    if (pushes === 1) return Promise.reject(new Error("fatal: unable to access 'https://github.com/acme/app.git/': Could not resolve host: github.com"));
    return realPush(...args);
  };
  try {
    writeScript([init, { write: { file: 'new.txt', text: 'hi\n' } }, ...okResult.slice(1)]);
    const id = await newTask('Job');
    await until(() => pushes === 1);
    const t = runner.store.task(id);
    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(t.status, 'doing');
    clock.advance(30e3);
    await until(() => t.status === 'review');
    assert.strictEqual(pushes, 2);
    assert.strictEqual(agentRuns().length, 1);
    assert.ok(t.worktrees[0].pushed);
    assert.ok(!t.worktrees[0].error);
    assert.strictEqual(git(bare, 'show', t.branch + ':new.txt'), 'hi');
  } finally {
    gitLib.push = realPush;
  }
});

test('resume command runs the check, then resumes at once', async () => {
  writeScript(errorResult('Claude AI usage limit reached|' + Math.floor((clock.now() + 3 * 3600e3) / 1000)));
  const id = await newTask('Job');
  await until(() => runner.store.task(id) && runner.store.task(id).status === 'paused');
  const t = runner.store.task(id);

  // still limited: stays paused
  process.env.FAKE_CLAUDE_CHECK = LIMIT_CHECK;
  await runner.commands.handle({ id: 'r1', type: 'resume', taskId: id, payload: {} });
  assert.strictEqual(checks().length, 1);
  assert.strictEqual(t.status, 'paused');
  assert.strictEqual(agentRuns().length, 1);

  process.env.FAKE_CLAUDE_CHECK = OK_CHECK;
  writeScript(okResult);
  await runner.commands.handle({ id: 'r2', type: 'resume', taskId: id, payload: {} });
  assert.strictEqual(checks().length, 2);
  await until(() => t.status === 'review');
  assert.strictEqual(agentRuns().length, 2);
  await until(() => device.limit === null);
});

test('a limit pause survives a runner restart', async () => {
  const resetAt = Math.floor((clock.now() + 2 * 3600e3) / 1000) * 1000;
  writeScript(errorResult('Claude AI usage limit reached|' + resetAt / 1000));
  const id = await newTask('Job');
  await until(() => runner.store.task(id) && runner.store.task(id).status === 'paused' && device.limit);
  await runner.stop();
  device.limit = null; // the restarted runner must report it again

  await startRunnerNow();
  const t = runner.store.task(id);
  assert.strictEqual(t.status, 'paused');
  await until(() => device.limit && device.limit.until === resetAt + 60e3);
  assert.strictEqual(agentRuns().length, 1);

  process.env.FAKE_CLAUDE_CHECK = OK_CHECK;
  writeScript(okResult);
  clock.advance(resetAt - clock.now() + 60e3);
  await until(() => t.status === 'review');
  assert.strictEqual(agentRuns().length, 2);
  await until(() => device.limit === null);
});

test('shutdown during the push back-off: the push is retried after a restart, the agent is not rerun', async () => {
  const bare = path.join(base, 'remote.git');
  git(base, 'init', '-q', '--bare', bare);
  git(repo, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
  git(repo, 'config', 'url.' + bare.split(path.sep).join('/') + '.pushInsteadOf', 'https://github.com/acme/app.git');
  const realPush = gitLib.push;
  let pushes = 0;
  gitLib.push = (...args) => {
    pushes++;
    if (pushes === 1) return Promise.reject(new Error("fatal: unable to access 'https://github.com/acme/app.git/': Could not resolve host: github.com"));
    return realPush(...args);
  };
  try {
    writeScript([init, { write: { file: 'new.txt', text: 'hi\n' } }, ...okResult.slice(1)]);
    const id = await newTask('Job');
    await until(() => pushes === 1);
    await new Promise((r) => setTimeout(r, 100));
    await runner.stop(); // shutdown while waiting to retry the push

    const saved = JSON.parse(fs.readFileSync(path.join(base, 'runner', 'data', 'tasks.json'), 'utf8')).tasks.find((x) => x.id === id);
    assert.strictEqual(saved.status, 'doing');
    assert.strictEqual(saved.finishing, true);
    assert.ok(!saved.worktrees[0].error);

    writeScript([{ fail: 'the agent must not run again' }]);
    await startRunnerNow();
    const t = runner.store.task(id);
    await until(() => t.status === 'review');
    assert.strictEqual(pushes, 2);
    assert.strictEqual(agentRuns().length, 1);
    assert.ok(t.worktrees[0].pushed);
    assert.strictEqual(git(bare, 'show', t.branch + ':new.txt'), 'hi');
    assert.strictEqual(git(repo, 'rev-list', '--count', t.branch), '2'); // committed once
  } finally {
    gitLib.push = realPush;
  }
});

test('5 limit resumes that hit the limit again within 2 minutes → failed', async () => {
  writeScript(errorResult('Claude AI usage limit reached'));
  process.env.FAKE_CLAUDE_CHECK = OK_CHECK; // the check passes, but every run hits the limit again
  const id = await newTask('Job');
  await until(() => runner.store.task(id) && runner.store.task(id).status === 'paused');
  const t = runner.store.task(id);
  for (let i = 1; i <= 5; i++) {
    clock.advance(15 * MIN);
    await until(() => agentRuns().length === i + 1 && !runner.agent.isRunning(id) && (t.status === 'paused' || t.status === 'failed'));
  }
  assert.strictEqual(t.status, 'failed');
  assert.match(t.error, /usage limit 5 times in a row within 2 minutes of resuming/);
  assert.strictEqual(t.pause, null);
  clock.advance(60 * MIN);
  await new Promise((r) => setTimeout(r, 200));
  assert.strictEqual(agentRuns().length, 6);
});

test('a second Resume now while one is running says so', async () => {
  writeScript(errorResult('Claude AI usage limit reached'));
  const id = await newTask('Job');
  await until(() => runner.store.task(id) && runner.store.task(id).status === 'paused');
  const t = runner.store.task(id);
  process.env.FAKE_CLAUDE_CHECK = JSON.stringify([{ sleep: 300 }, { line: { type: 'result', subtype: 'success', is_error: false, result: 'OK' } }, { exit: 0 }]);
  writeScript(okResult);
  await Promise.all([
    runner.commands.handle({ id: 'r1', type: 'resume', taskId: id, payload: {} }),
    runner.commands.handle({ id: 'r2', type: 'resume', taskId: id, payload: {} })
  ]);
  assert.strictEqual(checks().length, 1);
  await until(() => t.status === 'review');
  await until(() => hub.store.task(id).log.some((e) => e.text === 'A resume is already in progress on this device'));
  assert.strictEqual(agentRuns().length, 2);
});

test('after stop() no limit or network timer is armed', () => {
  const { createPauser } = require('../runner/recovery');
  const c = fakeClock(Date.now());
  const tasks = [{ id: 'a', status: 'doing' }, { id: 'b', status: 'doing' }];
  const store = { db: { tasks }, task: (id) => tasks.find((x) => x.id === id), save() {}, log() {} };
  const agent = { runningIds: () => [], isRunning: () => false, fail() {} };
  const p = createPauser({ store, agent, cfg: { deviceName: 'Laptop' }, clock: c, netCheck: async () => true });
  p.stop();
  p.limit(tasks[0], null);
  p.network(tasks[1]);
  p.restore();
  assert.strictEqual(c.pending(), 0);
  assert.strictEqual(tasks[0].status, 'paused');
  assert.strictEqual(tasks[1].status, 'paused');
});

test('a network check that breaks is tried again', async (t) => {
  t.mock.method(console, 'error', () => {});
  writeScript(errorResult(NET_ERROR));
  const id = await newTask('Job');
  await until(() => runner.store.task(id) && runner.store.task(id).status === 'paused');
  const local = runner.store.task(id);
  let broken = 0;
  netUp = { then() { broken++; throw new Error('boom'); } }; // makes netCheck() reject
  writeScript(okResult);
  clock.advance(30e3);
  await until(() => broken === 1);
  await until(() => clock.pending() > 0);
  assert.strictEqual(local.status, 'paused');
  netUp = true;
  clock.advance(5 * MIN);
  await until(() => local.status === 'review');
});

test('a limit check that breaks is tried again', async (t) => {
  t.mock.method(console, 'error', () => {});
  writeScript(errorResult('Claude AI usage limit reached'));
  const id = await newTask('Job');
  await until(() => runner.store.task(id) && runner.store.task(id).status === 'paused');
  const local = runner.store.task(id);
  process.env.FAKE_CLAUDE_CHECK = OK_CHECK;
  writeScript(okResult);
  const { bin } = runner.cfg.claude;
  runner.cfg.claude.bin = 5; // execFile throws
  clock.advance(16 * MIN);
  await until(() => clock.pending() > 0);
  assert.strictEqual(local.status, 'paused');
  runner.cfg.claude.bin = bin;
  clock.advance(16 * MIN);
  await until(() => local.status === 'review');
});

test('a run that fails because of the login is checked at once, then every 10 minutes until Claude Code is logged in', async () => {
  await until(() => device.claudeOk === true);
  const checks = () => lines(argvLog).filter((a) => a[0] === 'auth').length;
  process.env.FAKE_CLAUDE_AUTH = '{"loggedIn": false}';
  try {
    writeScript([{ line: { type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login', session_id: 's-1' } }, { exit: 1 }]);
    const t = hub.store.task(await newTask('Job'));
    await until(() => device.claudeOk === false);
    assert.strictEqual(t.status, 'failed');
    assert.strictEqual(checks(), 2);

    await clock.advance(9 * 60e3);
    assert.strictEqual(checks(), 2);
    await clock.advance(60e3);
    await until(() => checks() === 3);
    await new Promise((r) => setTimeout(r, 300)); // the answer is still "no"
    assert.strictEqual(device.claudeOk, false);

    process.env.FAKE_CLAUDE_AUTH = '{"loggedIn": true}';
    await clock.advance(10 * 60e3);
    await until(() => device.claudeOk === true);
    await clock.advance(60 * 60e3);
    assert.strictEqual(checks(), 4, 'no more checks once it is logged in');
  } finally {
    delete process.env.FAKE_CLAUDE_AUTH;
  }
});
