'use strict';
// The git wrappers, with a real repo.
const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const git = require('../runner/git');

// git fails now and then when two processes change the worktrees of one repo at the same moment
// ("failed to read .git/worktrees/app/commondir"), which two tasks that start together would do.
test('worktrees of one repo are added one after the other, also after one that failed', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-git-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const repo = path.join(base, 'app');
  fs.mkdirSync(repo);
  const run = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true });
  run('init', '-q', '-b', 'main');
  run('-c', 'user.email=t@example.com', '-c', 'user.name=Test', 'commit', '-q', '--allow-empty', '-m', 'first');
  const log = path.join(base, 'hook.log');
  const hook = path.join(repo, '.git', 'hooks', 'post-checkout');
  const to = ' >> "' + log.split(path.sep).join('/') + '"\n';
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\necho begin' + to + 'sleep 1\necho end' + to, { mode: 0o755 });

  const add = (key, branch) => git.addWorktree(repo, path.join(base, key, 'app'), branch);
  const results = await Promise.allSettled([add('T-1', 'taskpilot/t-1'), add('T-2', 'not a branch'), add('T-3', 'taskpilot/t-3')]);
  assert.deepStrictEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled']);
  assert.deepStrictEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['begin', 'end', 'begin', 'end']);
});
