'use strict';
// The git wrappers, with a real repo. git fails now and then when two processes change the worktrees of one
// repo at the same moment ("failed to read .git/worktrees/app/commondir"), which two tasks that start
// together would do.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const git = require('../runner/git');

let base, repo, log;
const run = (...args) => childProcess.execFileSync('git', args, { cwd: repo, windowsHide: true }).toString().trim();
const slash = (p) => p.split(path.sep).join('/');

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-git-')));
  repo = path.join(base, 'app');
  log = path.join(base, 'hook.log');
  fs.mkdirSync(repo);
  run('init', '-q', '-b', 'main');
  run('config', 'user.email', 't@example.com');
  run('config', 'user.name', 'Test');
  run('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  run('add', '-A');
  run('commit', '-q', '-m', 'first');
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

async function until(fn, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for ' + fn);
}

// A checkout hook that takes `seconds`. Returns a function that removes it.
function slowHook(seconds) {
  const hook = path.join(repo, '.git', 'hooks', 'post-checkout');
  const to = ' >> "' + slash(log) + '"\n';
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\necho begin' + to + 'sleep ' + seconds + '\necho end' + to, { mode: 0o755 });
  return () => fs.rmSync(hook);
}
const hooks = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
const place = (key) => path.join(base, key, 'app');
const add = (key, opts, root = repo, branch = 'taskpilot/' + key.toLowerCase()) => git.addWorktree(root, place(key), branch, opts);
const outcome = (p) => p.then(() => 'added', (e) => e.message);

test('worktrees of one repo are added one after the other, also after one that failed', async () => {
  slowHook(1);
  const results = await Promise.allSettled([add('T-1'), add('T-2', {}, repo, 'not a branch'), add('T-3')]);
  assert.deepStrictEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled']);
  assert.deepStrictEqual(hooks(), ['begin', 'end', 'begin', 'end']);
});

test('a folder that is itself a linked worktree waits for its repo too', async () => {
  const linked = path.join(base, 'linked');
  run('worktree', 'add', '-q', '-b', 'mine', linked);
  slowHook(1);
  await Promise.all([add('T-1'), add('T-2', {}, linked)]);
  assert.deepStrictEqual(hooks(), ['begin', 'end', 'begin', 'end']);
});

test('a hanging hook: one that waits can be stopped at once and never runs, and a removal does not wait', async () => {
  await add('T-9');
  const removeHook = slowHook(60);
  const [first, second] = [new AbortController(), new AbortController()];
  const one = outcome(add('T-1', { signal: first.signal }));
  await until(() => hooks().length === 1);
  const two = outcome(add('T-2', { signal: second.signal }));
  const three = outcome(add('T-3'));
  await git.removeWorktree(repo, place('T-9'));
  assert.ok(!fs.existsSync(place('T-9')));
  second.abort();
  assert.match(await two, /stopped/);
  assert.deepStrictEqual(hooks(), ['begin'], 'the first one still runs');

  removeHook();
  first.abort();
  assert.notStrictEqual(await one, 'added');
  assert.strictEqual(await three, 'added');
  assert.ok(!fs.existsSync(place('T-2')));
});

for (const when of ['checkout hook', 'checkout']) {
  test('stopped during the ' + when + ': nothing is left of the worktree, and it can be added again', async () => {
    let restore;
    if (when === 'checkout') {
      fs.writeFileSync(path.join(repo, '.gitattributes'), 'a.txt filter=slow\n');
      run('add', '-A');
      run('commit', '-q', '-m', 'filter');
      run('config', 'filter.slow.smudge', 'echo begin >> "' + slash(log) + '"; sleep 60; cat');
      restore = () => run('config', '--unset', 'filter.slow.smudge');
    } else restore = slowHook(60);
    const stop = new AbortController();
    const one = outcome(add('T-1', { signal: stop.signal }));
    await until(() => hooks().length === 1);
    stop.abort();
    assert.notStrictEqual(await one, 'added');
    assert.ok(!fs.existsSync(place('T-1')));
    assert.strictEqual(run('worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);
    restore();
    await add('T-1');
    assert.strictEqual(fs.readFileSync(path.join(place('T-1'), 'a.txt'), 'utf8').trim(), 'a');
  });
}

test('one that takes too long is ended with a message that names the hook, and the next one goes on', async () => {
  const removeHook = slowHook(60);
  const one = outcome(add('T-1', { limit: 2000 }));
  await until(() => hooks().length === 1);
  removeHook();
  const two = outcome(add('T-2'));
  assert.match(await one, /post-checkout hook/);
  assert.strictEqual(await two, 'added');
  assert.ok(!fs.existsSync(place('T-1')));
});

// `git worktree remove` of the last worktree also deletes .git/worktrees, at times just when an add needs it.
test('an add that failed without creating anything is tried again', async (t) => {
  const real = childProcess.execFile;
  let adds = 0;
  t.mock.method(childProcess, 'execFile', (cmd, args, opts, done) => {
    if (args[0] === 'worktree' && ++adds === 1) args = ['not-a-command'];
    return real(cmd, args, opts, done);
  });
  const file = require.resolve('../runner/git');
  const loaded = require.cache[file];
  delete require.cache[file];
  t.after(() => { require.cache[file] = loaded; });
  await require('../runner/git').addWorktree(repo, place('T-1'), 'taskpilot/t-1');
  assert.strictEqual(adds, 2);
  assert.ok(fs.existsSync(place('T-1')));
});

// The GitHub token goes to git only through the environment, and only when there is one.
test('push, fetch and clone get the token header env only with a token, and never in an argument', async (t) => {
  const real = childProcess.execFile;
  const calls = [];
  t.mock.method(childProcess, 'execFile', (cmd, args, opts, done) => {
    calls.push({ args, env: opts.env });
    return real(cmd, args, opts, done);
  });
  const file = require.resolve('../runner/git');
  const loaded = require.cache[file];
  delete require.cache[file];
  t.after(() => { require.cache[file] = loaded; });
  const g = require('../runner/git');
  const remote = path.join(base, 'remote.git');
  run('init', '-q', '--bare', remote);
  run('remote', 'add', 'origin', remote);

  await g.push(repo, 'main');
  assert.strictEqual(calls.at(-1).args[0], 'push');
  assert.ok(!('GIT_CONFIG_COUNT' in calls.at(-1).env));

  const header = 'AUTHORIZATION: basic ' + Buffer.from('x-access-token:secret-tok').toString('base64');
  const expected = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: header };
  assert.deepStrictEqual(g.tokenEnv('secret-tok'), expected);
  await g.push(repo, 'main', undefined, { token: 'secret-tok' });
  await g.fetch(repo, 'origin', { token: 'secret-tok' });
  await g.clone(remote, path.join(base, 'copy'), { token: 'secret-tok' });
  for (const c of calls.slice(-3)) {
    for (const [k, v] of Object.entries(expected)) assert.strictEqual(c.env[k], v, c.args[0] + ' ' + k);
    assert.ok(c.env.TASKPILOT_PROC, 'still marked for killTree');
    assert.ok(!c.args.some((a) => /secret-tok|basic /.test(a)), c.args.join(' '));
  }
  assert.deepStrictEqual(calls.slice(-3).map((c) => c.args[0]), ['push', 'fetch', 'clone']);
  await g.fetch(repo, 'origin');
  assert.ok(!('GIT_CONFIG_COUNT' in calls.at(-1).env));
  assert.doesNotMatch(fs.readFileSync(path.join(base, 'copy', '.git', 'config'), 'utf8'), /secret-tok|extraheader/);
  // a failing git with a token does not echo it
  const err = await g.fetch(repo, 'nowhere', { token: 'secret-tok' }).then(() => null, (e) => e);
  assert.ok(err);
  assert.doesNotMatch(err.message, /secret-tok|basic /);
});
