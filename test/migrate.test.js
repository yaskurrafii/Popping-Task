'use strict';
// Tasks from the single-process Taskpilot (no device, worktrees under the old .taskpilot folder) keep
// working after the first runner pairs: the runner adopts them from the snapshot in each command.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { startHub } = require('./helpers');
const devices = require('../server/devices');
const scheduler = require('../server/scheduler');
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

let base, repo, legacy, hub, cookie, runner, device;

// A review task the old install left behind, with its worktree under <legacy>/<key>/app.
function legacyTask(n, extra) {
  const key = 'T-' + n;
  const branch = 'taskpilot/t-' + n + '-old';
  const wtPath = path.join(legacy, key, 'app');
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', branch, wtPath);
  const t = Object.assign({
    id: 't_' + n, key, boardId: 'b_1', title: 'Old job ' + n, details: '', folderIds: ['f_1'], model: 'default', agent: 'claude',
    status: 'review', branch, sessionId: 'abcdef12-0000', createdAt: Date.now(), log: [], question: { id: 'q', text: 'stale?' },
    worktrees: [{ repoRoot: repo, path: wtPath, slug: '', base: 'main', label: 'app', committed: true, folders: [{ id: 'f_1', name: 'app', rel: '' }] }]
  }, extra);
  hub.store.db.tasks.push(t);
  return { t, wtPath };
}

beforeEach(async () => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-migrate-')));
  repo = path.join(base, 'repos', 'app');
  legacy = path.join(base, 'old-install', '.taskpilot', 'worktrees');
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
  // the old single-process data: no deviceId anywhere
  hub.store.db.folders.push({ id: 'f_1', name: 'app', path: repo });
  hub.store.db.boards.push({ id: 'b_1', name: 'B', folderIds: ['f_1'] });
});

async function pairAndStart() {
  const { code } = (await hub.fetchJson('/api/devices/pair-code', { method: 'POST', cookie })).json;
  const paired = (await hub.fetchJson('/runner/pair', { method: 'POST', body: { code, name: 'PC' } })).json;
  device = devices.get(paired.deviceId);
  runner = await startRunner({
    dir: path.join(base, 'runner'),
    legacyWorktrees: legacy,
    cfg: {
      hubUrl: hub.url, token: paired.token, deviceId: paired.deviceId, maxConcurrent: 2,
      allowedRoots: [path.join(base, 'repos')], githubToken: '', allowedTools: null,
      claude: { bin: process.execPath, prefixArgs: [FAKE] }
    },
    pollWait: 1, backoff: [10, 20], ...silent
  });
  await until(() => devices.isOnline(device));
}

afterEach(async () => {
  if (runner) await runner.stop();
  runner = null;
  await hub.close();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

const action = (t, name, body) => hub.fetchJson('/api/tasks/' + t.id + '/' + name, { method: 'POST', cookie, body: body || {} });

test('approve and delete of migrated review tasks work through a real runner and remove the old worktrees', async () => {
  const a = legacyTask(1, {});
  a.t.worktrees[0].prNumber = 7;
  a.t.worktrees[0].prUrl = 'https://github.com/acme/app/pull/7';
  const b = legacyTask(2);
  await pairAndStart();
  assert.strictEqual(a.t.deviceId, device.id);
  assert.strictEqual(a.t.question, null, 'migration drops the stale question');
  assert.strictEqual(runner.store.task(a.t.id), null, 'the runner has never seen it');

  // approve: adopted, checked, marked done; with no GitHub token the open PR is left to the user
  assert.strictEqual((await action(a.t, 'approve')).status, 200);
  await until(() => a.t.status === 'done');
  await until(() => !fs.existsSync(a.wtPath)); // the old worktree is removed after the task is done
  await until(() => !fs.existsSync(path.join(legacy, 'T-1')));
  const texts = a.t.log.map((e) => e.text);
  assert.ok(texts.includes('Merge pull request #7 on GitHub'), texts.join(' | '));
  assert.ok(texts.includes('Marked as done. Merge the branch on GitHub if you have not yet'), texts.join(' | '));
  assert.strictEqual(a.t.worktrees[0].prUrl, 'https://github.com/acme/app/pull/7', 'the PR link stays on the card');
  assert.ok(!a.t.log.some((e) => e.kind === 'Error'), texts.join(' | '));
  assert.strictEqual(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');

  // delete: the runner adopts it from the delete command and cleans up
  assert.strictEqual((await hub.fetchJson('/api/tasks/' + b.t.id, { method: 'DELETE', cookie })).status, 200);
  await until(() => !fs.existsSync(b.wtPath));
  await until(() => runner.store.isDeleted(b.t.id));
  assert.strictEqual(runner.store.task(b.t.id), null);
  assert.ok(fs.existsSync(path.join(repo, 'README.md')), 'the repo itself is untouched');
});

test('changes on a migrated task resume its old worktree; retry on a migrated failed task runs', async () => {
  const a = legacyTask(3);
  const f = legacyTask(4, { status: 'failed', error: 'old failure' });
  const script = path.join(base, 'script.json');
  fs.writeFileSync(script, JSON.stringify([
    { line: { type: 'system', subtype: 'init', session_id: 'abcdef12-0000' } },
    { write: { file: 'more.txt', text: 'more\n' } },
    { line: { type: 'result', subtype: 'success', is_error: false, result: 'Changed', session_id: 'abcdef12-0000' } },
    { exit: 0 }
  ]));
  process.env.FAKE_CLAUDE_SCRIPT = script;
  try {
    await pairAndStart();
    assert.strictEqual((await action(a.t, 'changes', { text: 'one more file' })).status, 200);
    await until(() => a.t.status === 'review' && a.t.summary === 'Changed');
    assert.strictEqual(git(repo, 'show', a.t.branch + ':more.txt'), 'more');
    assert.ok(fs.existsSync(path.join(a.wtPath, 'more.txt')), 'the old worktree was reused');

    assert.strictEqual((await action(f.t, 'retry')).status, 200);
    await until(() => f.t.status === 'review');
    assert.strictEqual(f.t.error, null);
  } finally {
    delete process.env.FAKE_CLAUDE_SCRIPT;
  }
});

test('an adopted snapshot cannot point cleanup or approve at paths that are not task worktrees', async () => {
  const a = legacyTask(5);
  await pairAndStart();
  // A hub snapshot naming the repo itself (and a folder outside the allowed roots) as worktrees.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-outside-'));
  try {
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'x');
    const snap = scheduler.taskSnapshot(a.t);
    const evil = Object.assign({}, snap, { id: 't_evil', key: 'T-50', status: 'review', worktrees: [
      { repoRoot: repo, path: repo, prNumber: 1 }, { repoRoot: outside, path: outside }
    ] });
    await runner.commands.handle({ id: 'c_evil', type: 'delete', taskId: 't_evil', payload: { task: evil } });
    assert.ok(fs.existsSync(path.join(repo, 'README.md')));
    assert.ok(fs.existsSync(path.join(outside, 'keep.txt')));
    assert.ok(runner.store.isDeleted('t_evil'));

    // a bad key is refused outright
    await assert.rejects(runner.commands.handle({ id: 'c_key', type: 'approve', taskId: 't_k', payload: { task: Object.assign({}, evil, { id: 't_k', key: '../x' }) } }),
      /invalid task key/);
    // a snapshot for another task id is not adopted
    await assert.rejects(runner.commands.handle({ id: 'c_other', type: 'approve', taskId: 't_x', payload: { task: Object.assign({}, evil, { id: 't_y' }) } }),
      /no record of the task/);
    // approve of an adopted task drops worktree records that are not its own before anything else
    const sneaky = Object.assign({}, snap, { id: 't_sneaky', key: 'T-51', worktrees: [{ repoRoot: repo, path: repo, prNumber: 3 }] });
    await runner.commands.handle({ id: 'c_s', type: 'approve', taskId: 't_sneaky', payload: { task: sneaky } });
    const t = runner.store.task('t_sneaky');
    assert.strictEqual(t.status, 'done');
    assert.deepStrictEqual(t.worktrees, []);
    assert.ok(fs.existsSync(path.join(repo, 'README.md')));
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
