'use strict';
// The runner runs agents (a fake claude) against a real hub and a temp git repo.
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

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude.js');
const silent = { log() {}, error() {} };
const HOW_TO_ALLOW = '. To allow more, change allowedRoots in config.json on the device and restart Taskpilot there';

async function until(fn, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting for condition');
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true }).toString().trim();

let base, hub, cookie, runner, device, paired;

function writeScript(steps) {
  const file = path.join(base, 'script-' + Math.random().toString(36).slice(2) + '.json');
  fs.writeFileSync(file, JSON.stringify(steps));
  process.env.FAKE_CLAUDE_SCRIPT = file;
}

const init = { line: { type: 'system', subtype: 'init', session_id: 's-1' } };
const result = (text) => ({ line: { type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: 0.01, session_id: 's-1' } });

beforeEach(async () => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-agent-')));
  const repo = path.join(base, 'repos', 'app');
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

  runner = await startRunner({
    dir: path.join(base, 'runner'),
    cfg: {
      hubUrl: hub.url, token: paired.token, deviceId: paired.deviceId, maxConcurrent: 2,
      allowedRoots: [path.join(base, 'repos')], githubToken: '', allowedTools: null,
      claude: { bin: process.execPath, prefixArgs: [FAKE] }
    },
    pollWait: 1, backoff: [10, 20], ...silent
  });
  await until(() => devices.isOnline(device));
});

afterEach(async () => {
  await runner.stop();
  await hub.close();
  delete process.env.FAKE_CLAUDE_SCRIPT;
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

async function newTask(title) {
  const r = await hub.fetchJson('/api/tasks', { method: 'POST', cookie, body: { boardId: 'b_1', title } });
  scheduler.tick();
  return hub.store.task(r.json.task.id);
}
const action = (t, name, body) => hub.fetchJson('/api/tasks/' + t.id + '/' + name, { method: 'POST', cookie, body: body || {} });
const texts = (t) => t.log.map((e) => e.text);
const repoDir = () => path.join(base, 'repos', 'app');

test('run command: task goes doing → review on the hub, with a commit on taskpilot/t-1-… and log entries', async () => {
  writeScript([
    init,
    { line: { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'u1', name: 'Write', input: { file_path: 'hello.txt', content: 'hi\n' } }] } } },
    { write: { file: 'hello.txt', text: 'hi\n' } },
    result('Added hello.txt'),
    { exit: 0 }
  ]);
  const seen = [];
  const onChange = () => { const s = t && t.status; if (s && seen[seen.length - 1] !== s) seen.push(s); };
  let t = null;
  hub.store.bus.on('change', onChange);
  try {
    t = await newTask('Add a hello file');
    await until(() => t.status === 'review');
  } finally { hub.store.bus.off('change', onChange); }

  assert.ok(seen.includes('doing'), 'saw doing: ' + seen.join(','));
  assert.strictEqual(t.branch, 'taskpilot/t-1-add-a-hello-file');
  assert.strictEqual(t.summary, 'Added hello.txt');
  assert.strictEqual(t.progress, 100);
  assert.strictEqual(t.dispatchedAt, undefined);
  assert.strictEqual(t.question, null);
  const log = texts(t);
  assert.ok(log.includes('Claude Code started working'), log.join(' | '));
  assert.ok(log.includes('Created a working copy of app'));
  assert.ok(log.includes('Wrote a file'));
  assert.ok(log.some((x) => /^Committed \w+ in app$/.test(x)));
  assert.ok(log.includes('app has no GitHub remote, so the commit stays on the local branch'));
  // the commit is on the task branch; the default branch is untouched
  assert.strictEqual(git(repoDir(), 'log', '-1', '--format=%s', 'taskpilot/t-1-add-a-hello-file'), 'T-1: Add a hello file');
  assert.strictEqual(git(repoDir(), 'show', 'taskpilot/t-1-add-a-hello-file:hello.txt'), 'hi');
  assert.strictEqual(git(repoDir(), 'rev-list', '--count', 'main'), '1');
  // the worktree lives under the runner's .taskpilot folder
  assert.ok(fs.existsSync(path.join(base, 'runner', '.taskpilot', 'worktrees', 'T-1', 'app', 'hello.txt')));
  // a second `run` for the same task (re-dispatch) is a no-op
  await runner.commands.handle({ id: 'c_again', type: 'run', taskId: t.id, payload: { task: { id: t.id, key: t.key, title: t.title, folderIds: ['f_1'], folders: [{ id: 'f_1', name: 'app', path: repoDir() }] } } });
  assert.strictEqual(runner.store.task(t.id).status, 'review');
});

test('ask_user: hub task gets a question; answer command lets the run finish', async () => {
  writeScript([
    init,
    { ask: { question: 'Which colour?', options: ['Blue', 'Red'] } },
    { write: { file: 'colour.txt', text: '{{answer}}\n' } },
    result('Done'),
    { exit: 0 }
  ]);
  const t = await newTask('Pick a colour');
  await until(() => t.question);
  assert.strictEqual(t.question.text, 'Which colour?');
  assert.deepStrictEqual(t.question.options, ['Blue', 'Red']);
  assert.ok(texts(t).includes('Asked you: Which colour?'));
  assert.strictEqual(t.status, 'doing');

  const r = await action(t, 'answer', { text: 'Blue' });
  assert.strictEqual(r.status, 200);
  await until(() => t.status === 'review');
  assert.strictEqual(t.question, null);
  assert.ok(texts(t).includes('You answered: Blue'));
  assert.strictEqual(git(repoDir(), 'show', 'taskpilot/t-1-pick-a-colour:colour.txt'), 'The user answered: Blue');
});

test('the same approve command twice merges/marks done once', async () => {
  writeScript([init, { write: { file: 'a.txt', text: 'a\n' } }, result('ok'), { exit: 0 }]);
  const t = await newTask('Make a');
  await until(() => t.status === 'review');
  const wt = path.join(base, 'runner', '.taskpilot', 'worktrees', 'T-1', 'app');
  assert.ok(fs.existsSync(wt));

  // two tabs: both approves pass the hub's check before the runner reports back
  const [a, b] = await Promise.all([action(t, 'approve'), action(t, 'approve')]);
  assert.deepStrictEqual([a.status, b.status], [200, 200]);
  await until(() => t.status === 'done');
  await until(() => !(hub.store.db.commands[device.id] || []).length);
  await runner.client.flush();

  const log = texts(t);
  assert.strictEqual(log.filter((x) => x === 'Marked as done').length, 1, log.join(' | '));
  assert.ok(!t.log.some((e) => e.kind === 'Error'), log.join(' | '));
  assert.ok(!fs.existsSync(wt), 'worktree removed after approve');
  const handled = JSON.parse(fs.readFileSync(path.join(base, 'runner', 'data', 'handled.json'), 'utf8'));
  assert.strictEqual(handled.length, 3); // run + two approves

  // a resend of an already handled command id is skipped (nudge on a done task would throw)
  const nudge = { id: 'c_nudge', type: 'nudge', taskId: t.id, payload: {} };
  await assert.rejects(runner.commands.handle(nudge), /not working/);
  await runner.commands.handle(nudge);
});

test('delete command removes the worktree and the local record', async () => {
  writeScript([init, { sleep: 30000 }, result('never'), { exit: 0 }]);
  const t = await newTask('Long job');
  await until(() => t.status === 'doing' && runner.agent.isRunning(t.id));
  const wt = path.join(base, 'runner', '.taskpilot', 'worktrees', 'T-1', 'app');
  await until(() => fs.existsSync(wt));

  assert.strictEqual((await hub.fetchJson('/api/tasks/' + t.id, { method: 'DELETE', cookie })).status, 200);
  await until(() => !runner.store.task(t.id));
  assert.ok(!runner.agent.isRunning(t.id));
  assert.ok(!fs.existsSync(wt), 'worktree removed');
  assert.ok(!git(repoDir(), 'worktree', 'list').includes('T-1'));
  const saved = () => JSON.parse(fs.readFileSync(path.join(base, 'runner', 'data', 'tasks.json'), 'utf8'));
  await until(() => !saved().tasks.some((x) => x.id === t.id));

  // a late `run` for the deleted task is ignored
  await runner.commands.handle({ id: 'c_late', type: 'run', taskId: t.id, payload: { task: { id: t.id, key: t.key, title: t.title, folderIds: ['f_1'], folders: [{ id: 'f_1', name: 'app', path: repoDir() }] } } });
  assert.strictEqual(runner.store.task(t.id), null);
  assert.ok(!fs.existsSync(wt));
});

test('a folder outside the allowed roots fails the task', async () => {
  writeScript([init, result('ok'), { exit: 0 }]);
  const outside = path.join(base, 'elsewhere');
  fs.mkdirSync(outside);
  hub.store.db.folders[0].path = outside;
  const t = await newTask('Sneaky');
  await until(() => t.status === 'failed');
  assert.strictEqual(t.error, 'That folder is outside the folders this device allows (' + path.join(base, 'repos') + ')' + HOW_TO_ALLOW);
});

test('addFolder command: the runner inspects the folder and the hub records it', async () => {
  const other = path.join(base, 'repos', 'other');
  fs.mkdirSync(other);
  git(other, 'init', '-q', '-b', 'main');
  const ok = await hub.fetchJson('/api/folders', { method: 'POST', device: paired.token, body: { input: other } });
  assert.strictEqual(ok.status, 200, JSON.stringify(ok.json));
  assert.strictEqual(ok.json.folder.name, 'other');
  assert.strictEqual(ok.json.folder.deviceId, device.id);
  assert.strictEqual(ok.json.folder.defaultBranch, 'main');
  await until(() => fs.existsSync(path.join(base, 'runner', 'data', 'folders.json')));
  const local = JSON.parse(fs.readFileSync(path.join(base, 'runner', 'data', 'folders.json'), 'utf8'));
  assert.ok(local.some((f) => f.path.toLowerCase() === other.toLowerCase()));

  const bad = await hub.fetchJson('/api/folders', { method: 'POST', device: paired.token, body: { input: path.join(base, 'elsewhere') } });
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(bad.json.error, 'That folder is outside the folders this device allows (' + path.join(base, 'repos') + ')' + HOW_TO_ALLOW);
});

// A task as the hub stores it, with fields the hub could have got wrong (or been made to send).
function hubTask(title, extra) {
  const t = Object.assign({ id: 't_h', key: 'T-1', boardId: 'b_1', title, details: '', folderIds: ['f_1'], deviceId: device.id,
    model: 'default', agent: 'claude', status: 'queue', createdAt: Date.now(), log: [] }, extra);
  hub.store.db.tasks.push(t);
  scheduler.tick();
  return t;
}

test('hostile worktrees and branch "main" from the hub are ignored', async () => {
  writeScript([init, { write: { file: 'safe.txt', text: 'ok\n' } }, result('ok'), { exit: 0 }]);
  const evil = path.join(base, 'evil');
  fs.mkdirSync(evil);
  git(evil, 'init', '-q', '-b', 'main');
  git(evil, 'config', 'user.email', 't@example.com');
  git(evil, 'config', 'user.name', 'Test');
  git(evil, 'commit', '-q', '--allow-empty', '-m', 'first');
  const t = hubTask('Be safe', {
    branch: 'main',
    worktrees: [
      { repoRoot: repoDir(), path: path.join(base, 'runner', '.taskpilot', 'worktrees', 'T-2', 'app') }, // another task's checkout
      { repoRoot: evil, path: evil, label: 'evil' }, // repo not allowed
      { repoRoot: repoDir(), path: evil, label: 'app' }, // allowed repo, path outside the runner's worktrees
      { repoRoot: repoDir(), path: repoDir(), label: 'app' } // the repo itself
    ]
  });
  await until(() => t.status === 'review' || t.status === 'failed');
  assert.strictEqual(t.status, 'review', t.error);
  assert.strictEqual(t.branch, 'taskpilot/t-1-be-safe');
  assert.strictEqual(t.worktrees.length, 1);
  assert.ok(t.worktrees[0].path.startsWith(path.join(base, 'runner', '.taskpilot', 'worktrees')), t.worktrees[0].path);
  assert.strictEqual(git(repoDir(), 'show', 'taskpilot/t-1-be-safe:safe.txt'), 'ok');
  assert.strictEqual(git(repoDir(), 'rev-list', '--count', 'main'), '1');
  assert.strictEqual(git(repoDir(), 'status', '--porcelain'), '');
  assert.strictEqual(git(evil, 'rev-list', '--count', 'main'), '1');
  assert.ok(!fs.existsSync(path.join(evil, 'safe.txt')));
  assert.ok(!fs.existsSync(path.join(base, 'runner', '.taskpilot', 'worktrees', 'T-2')));

  // delete only removes the runner's own worktree, never the hub-supplied paths
  runner.store.task(t.id).worktrees.push({ repoRoot: evil, path: evil });
  await runner.commands.handle({ id: 'c_del', type: 'delete', taskId: t.id, payload: {} });
  assert.ok(fs.existsSync(path.join(evil, '.git')));
  assert.ok(fs.existsSync(repoDir()));
});

test('an agent that switches branches gets the task failed, nothing is committed', async () => {
  writeScript([init, { write: { file: 'x.txt', text: 'x\n' } }, { git: ['checkout', '-q', '-b', 'other'] }, result('ok'), { exit: 0 }]);
  const t = await newTask('Switch');
  await until(() => t.status === 'failed' || t.status === 'review');
  assert.strictEqual(t.status, 'failed');
  assert.match(t.error, /is on branch "other", not "taskpilot\/t-1-switch"/);
  assert.strictEqual(git(repoDir(), 'rev-list', '--count', 'other'), '1');
  assert.strictEqual(git(repoDir(), 'rev-list', '--count', 'taskpilot/t-1-switch'), '1');
});

test('a folder whose repo root is outside the allowed roots fails the task', async () => {
  writeScript([init, result('ok'), { exit: 0 }]);
  const big = path.join(base, 'big');
  fs.mkdirSync(path.join(big, 'sub'), { recursive: true });
  git(big, 'init', '-q', '-b', 'main');
  git(big, 'config', 'user.email', 't@example.com');
  git(big, 'config', 'user.name', 'Test');
  git(big, 'commit', '-q', '--allow-empty', '-m', 'first');
  runner.cfg.allowedRoots.push(path.join(big, 'sub'));
  hub.store.db.folders[0].path = path.join(big, 'sub');
  const t = await newTask('Too wide');
  await until(() => t.status === 'failed');
  assert.strictEqual(t.error, 'That folder is outside the folders this device allows (' + path.join(base, 'repos') + ', ' + path.join(big, 'sub') + ')' + HOW_TO_ALLOW);
  assert.ok(!fs.existsSync(path.join(base, 'runner', '.taskpilot', 'worktrees', 'T-1')));
});

test('answer without a waiting agent keeps the question and logs nothing', async () => {
  writeScript([init, result('ok'), { exit: 0 }]);
  const t = await newTask('Q');
  await until(() => t.status === 'review');
  const local = runner.store.task(t.id);
  local.question = { id: 'q_stale', text: '?' };
  assert.throws(() => runner.agent.answer(local, 'Yes'), /no longer waiting/);
  assert.deepStrictEqual(local.question, { id: 'q_stale', text: '?' });
  await runner.client.flush();
  assert.ok(!texts(t).includes('You answered: Yes'));
});

test('a task key that is not T-<number> is refused', async () => {
  writeScript([init, result('ok'), { exit: 0 }]);
  const t = hubTask('Bad key', { key: '..\..\evil' });
  await until(() => t.status === 'failed');
  assert.match(t.error, /^The hub sent an invalid task key/);
  assert.ok(texts(t).includes('The agent stopped'));
  assert.strictEqual(runner.store.task(t.id), null);
  assert.ok(!fs.existsSync(path.join(base, 'runner', 'evil')));
  assert.ok(!fs.existsSync(path.join(base, 'evil')));
  assert.ok(!fs.existsSync(path.join(base, 'runner', '.taskpilot', 'mcp')));
});

// GitHub pull requests: the repo's origin looks like GitHub, pushes go to a local bare repo,
// and the GitHub API calls are stubbed.
const github = require('../runner/github');
async function withGithub(stubs, fn) {
  const bare = path.join(base, 'remote.git');
  git(base, 'init', '-q', '--bare', bare);
  git(repoDir(), 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
  git(repoDir(), 'config', 'url.' + bare + '.pushInsteadOf', 'https://github.com/acme/app.git');
  runner.cfg.githubToken = 'test-token';
  const saved = { getPR: github.getPR, createPR: github.createPR, mergePR: github.mergePR };
  Object.assign(github, stubs);
  try { await fn(); } finally { Object.assign(github, saved); }
}
const prOf = (n, ref, repo) => ({ number: n, url: 'https://github.com/acme/app/pull/' + n, head: { ref, repo: repo || 'acme/app' }, base: { ref: 'main' } });

test('a PR number from the hub is checked before finish relies on it', async () => {
  writeScript([init, { write: { file: 'p.txt', text: 'p\n' } }, result('ok'), { exit: 0 }]);
  const looked = [], merged = [];
  await withGithub({
    getPR: async (slug, n) => { looked.push(n); return prOf(n, 'someone-else'); },
    createPR: async () => ({ number: 7, url: 'https://github.com/acme/app/pull/7' }),
    mergePR: async (slug, n) => { merged.push([slug, n]); }
  }, async () => {
    const t = hubTask('Use PR', { worktrees: [{ repoRoot: repoDir(), path: path.join(base, 'runner', '.taskpilot', 'worktrees', 'T-1', 'app'), prNumber: 99, prUrl: 'x', merged: false }] });
    await until(() => t.status === 'review' || t.status === 'failed');
    assert.strictEqual(t.status, 'review', t.error);
    assert.deepStrictEqual(looked, [99]);
    assert.strictEqual(t.worktrees[0].prNumber, 7);
    assert.ok(texts(t).includes('Pull request #99 in acme/app is not the pull request of this task, so it is ignored'), texts(t).join(' | '));
    assert.ok(texts(t).includes('Opened pull request #7 in acme/app'));
    assert.strictEqual(git(path.join(base, 'remote.git'), 'rev-parse', 'taskpilot/t-1-use-pr'), git(repoDir(), 'rev-parse', 'taskpilot/t-1-use-pr'));

    assert.strictEqual((await action(t, 'approve')).status, 200);
    await until(() => t.status === 'done');
    assert.deepStrictEqual(merged, [['acme/app', 7]]); // created here, so no second lookup
    assert.deepStrictEqual(looked, [99]);
  });
});

test('approve refuses to merge a PR that is not the task\'s, and merges one that is', async () => {
  writeScript([init, { write: { file: 'q.txt', text: 'q\n' } }, result('ok'), { exit: 0 }]);
  const looked = [], merged = [];
  let t;
  await withGithub({
    getPR: async (slug, n) => { looked.push(n); return n === 43 ? prOf(n, t.branch) : prOf(n, t.branch, 'mallory/app'); },
    createPR: async () => ({ number: 7, url: 'u' }),
    mergePR: async (slug, n) => { merged.push([slug, n]); }
  }, async () => {
    t = await newTask('Merge me');
    await until(() => t.status === 'review');
    const local = runner.store.task(t.id);
    local.worktrees[0].prNumber = 42; // e.g. a number that was not created by this process
    assert.strictEqual((await action(t, 'approve')).status, 200);
    await until(() => texts(t).includes('Could not merge'));
    assert.deepStrictEqual(merged, []);
    assert.deepStrictEqual(looked, [42]);
    assert.strictEqual(local.status, 'review');
    assert.ok(texts(t).includes('Pull request #42 in acme/app is not the pull request of this task, so it is ignored'));

    local.worktrees[0].prNumber = 43;
    assert.strictEqual((await action(t, 'approve')).status, 200);
    await until(() => t.status === 'done');
    assert.deepStrictEqual(merged, [['acme/app', 43]]);
    assert.deepStrictEqual(looked, [42, 43]);
  });
});

test('a failed PR lookup keeps the number: approve waits, then merges when GitHub answers', async () => {
  writeScript([init, { write: { file: 'r.txt', text: 'r\n' } }, result('ok'), { exit: 0 }]);
  const merged = [];
  let failNext = true;
  let t;
  await withGithub({
    getPR: async (slug, n) => {
      if (failNext) { failNext = false; throw new Error('GitHub 503: unavailable'); }
      return prOf(n, t.branch);
    },
    createPR: async () => ({ number: 7, url: 'u' }),
    mergePR: async (slug, n) => { merged.push([slug, n]); }
  }, async () => {
    t = await newTask('Flaky');
    await until(() => t.status === 'review');
    const local = runner.store.task(t.id);
    local.worktrees[0].prNumber = 50; // recorded before a restart: not known to this process
    assert.strictEqual((await action(t, 'approve')).status, 200);
    await until(() => texts(t).includes('Could not merge'));
    assert.deepStrictEqual(merged, []);
    assert.strictEqual(local.status, 'review');
    assert.strictEqual(local.worktrees[0].prNumber, 50);
    assert.ok(texts(t).includes('Could not check pull request #50 in acme/app'));
    assert.ok(!texts(t).some((x) => /#50 .*is not the pull request/.test(x)));

    assert.strictEqual((await action(t, 'approve')).status, 200);
    await until(() => t.status === 'done');
    assert.deepStrictEqual(merged, [['acme/app', 50]]);
  });
});

// ---------- a checkout hook that hangs ----------

// Returns {started, remove}: how many hooks have started, and a function that removes the hook.
function hangingHook() {
  const log = path.join(base, 'hook.log');
  const hook = path.join(repoDir(), '.git', 'hooks', 'post-checkout');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\necho x >> "' + log.split(path.sep).join('/') + '"\nsleep 60\n', { mode: 0o755 });
  return { started: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length : 0), remove: () => fs.rmSync(hook) };
}
const del = (t) => hub.fetchJson('/api/tasks/' + t.id, { method: 'DELETE', cookie });
const DONE = [init, result('Done'), { exit: 0 }];

test('a checkout hook that hangs holds up no delete or approve, and its task can be requeued, started again and deleted', async () => {
  writeScript(DONE);
  const [idle, ready] = [await newTask('Idle'), await newTask('Ready')];
  await until(() => idle.status === 'review' && ready.status === 'review');
  const hook = hangingHook();
  const t = await newTask('Hangs');
  await until(() => t.status === 'doing' && hook.started() === 1);
  await del(idle);
  await action(ready, 'approve');
  await until(() => !runner.store.task(idle.id) && ready.status === 'done');
  assert.ok(runner.agent.isRunning(t.id));

  const statuses = [];
  const onChange = () => statuses.push(t.status);
  hub.store.bus.on('change', onChange);
  assert.strictEqual((await action(t, 'requeue')).status, 200);
  await until(() => t.status === 'queue');
  hub.store.bus.off('change', onChange);
  assert.ok(!statuses.includes('failed'));
  assert.ok(!t.error && t.hold);
  hook.remove();
  assert.strictEqual((await action(t, 'start')).status, 200);
  await until(() => t.status === 'review');

  const again = hangingHook();
  const before = again.started();
  const last = await newTask('Deleted');
  await until(() => last.status === 'doing' && again.started() === before + 1);
  await del(last);
  await until(() => runner.store.isDeleted(last.id));
  assert.ok(!fs.existsSync(path.join(base, 'runner', '.taskpilot', 'worktrees', last.key)));
});

for (const type of ['delete', 'release']) {
  test('run and ' + type + ' that arrive together: the ' + type + ' does not wait for the checkout hook', async () => {
    hangingHook();
    const task = { id: 't_x', key: 'T-7', title: 'Job', folderIds: ['f_1'], folders: [{ id: 'f_1', name: 'app', path: repoDir() }] };
    hub.store.db.commands[device.id] = [{ id: 'c_run', type: 'run', taskId: 't_x', payload: { task } }];
    devices.enqueue(device.id, type === 'delete' ? { type, taskId: 't_x', payload: { task } } : { type, payload: { taskIds: ['t_x'] } });
    await until(() => !hub.store.db.commands[device.id].length);
    assert.ok(!runner.agent.isRunning('t_x'));
    if (type === 'delete') assert.ok(runner.store.isDeleted('t_x'));
    else assert.ok(runner.store.task('t_x').released);
  });
}

for (const type of ['delete', 'requeue']) {
  test('run and ' + type + ' that arrive together do not wait for another task whose checkout hook hangs', async () => {
    const hook = hangingHook();
    const other = await newTask('Hangs');
    await until(() => other.status === 'doing' && hook.started() === 1);
    const task = { id: 't_x', key: 'T-7', title: 'Job', folderIds: ['f_1'], folders: [{ id: 'f_1', name: 'app', path: repoDir() }] };
    const payload = { task };
    hub.store.db.commands[device.id].push({ id: 'c_run', type: 'run', taskId: 't_x', payload });
    devices.enqueue(device.id, { type, taskId: 't_x', payload });
    await until(() => !hub.store.db.commands[device.id].some((c) => c.taskId === 't_x'));
    assert.ok(runner.agent.isRunning(other.id), 'the other one still hangs');
    assert.strictEqual(hook.started(), 1);
    if (type === 'delete') assert.ok(runner.store.isDeleted('t_x'));
    else assert.deepStrictEqual([runner.store.task('t_x').status, runner.store.task('t_x').hold], ['queue', true]);
  });
}

test('stop with a hanging checkout and a task that waits for its turn: the second checkout never runs', async () => {
  const hook = hangingHook();
  const [one, two] = [await newTask('One'), await newTask('Two')];
  await until(() => one.status === 'doing' && two.status === 'doing' && hook.started() === 1);
  await runner.stop();
  assert.strictEqual(hook.started(), 1);
  assert.ok(!fs.existsSync(path.join(base, 'runner', '.taskpilot', 'worktrees', one.key, 'app')));
  assert.ok(!fs.existsSync(path.join(base, 'runner', '.taskpilot', 'worktrees', two.key, 'app')));
});
