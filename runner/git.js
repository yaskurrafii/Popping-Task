'use strict';
// Thin wrappers around the git CLI.
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { marked, killTree } = require('./proc');

// opts.signal: when aborted, git and its hooks are killed. The promise settles when they are gone
// (see killTree for a process a hook left behind).
function git(args, cwd, { signal, ...opts } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('git ' + args[0] + ' was stopped'));
    const { env, mark } = marked();
    const child = execFile('git', args, Object.assign({ cwd, env, windowsHide: true, maxBuffer: 20 * 1024 * 1024 }, opts), (err, stdout, stderr) => {
      if (signal) signal.removeEventListener('abort', kill);
      if (err) {
        const msg = (stderr || err.message || '').toString().trim().split('\n').slice(-3).join(' ');
        const e = new Error(msg || 'git ' + args[0] + ' failed');
        e.git = true;
        e.stderr = stderr;
        return reject(e);
      }
      resolve(stdout.toString().trim());
    });
    const kill = () => killTree(child, mark);
    if (signal) signal.addEventListener('abort', kill);
  });
}

function isUrl(input) {
  return /^(https?:\/\/|git@|ssh:\/\/)/i.test(input);
}

// "owner/repo" from a GitHub remote URL, or '' when it is not GitHub.
function parseSlug(remote) {
  const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(remote || '');
  return m ? m[1] + '/' + m[2] : '';
}

async function inspect(dir) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return { exists: false };
  }
  let root;
  try {
    root = path.resolve(await git(['rev-parse', '--show-toplevel'], dir));
  } catch (e) {
    return { exists: true, isRepo: false };
  }
  const remote = await git(['remote', 'get-url', 'origin'], root).catch(() => '');
  let defaultBranch = await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], root).catch(() => '');
  defaultBranch = defaultBranch.replace(/^origin\//, '');
  if (!defaultBranch) defaultBranch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], root).catch(() => 'main');
  const hasCommits = await git(['rev-parse', '--verify', 'HEAD'], root).then(() => true, () => false);
  return { exists: true, isRepo: true, root, remote, slug: parseSlug(remote), defaultBranch, hasCommits };
}

function clone(url, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  return git(['clone', url, dest], path.dirname(dest), { timeout: 10 * 60 * 1000 });
}

// git can fail when another process changes the list of worktrees of the same repo, so those changes
// wait for each other.
const changing = new Map(); // repo root -> promise of its last change
function inTurn(repoRoot, change) {
  const key = path.resolve(repoRoot).toLowerCase();
  const run = (changing.get(key) || Promise.resolve()).then(change);
  const ended = run.then(() => {}, () => {}).then(() => { if (changing.get(key) === ended) changing.delete(key); });
  changing.set(key, ended);
  return run;
}

function addWorktree(repoRoot, wtPath, branch) {
  return inTurn(repoRoot, async () => {
    fs.mkdirSync(path.dirname(wtPath), { recursive: true });
    const exists = await git(['rev-parse', '--verify', '--quiet', 'refs/heads/' + branch], repoRoot).then(() => true, () => false);
    if (exists) return git(['worktree', 'add', wtPath, branch], repoRoot);
    return git(['worktree', 'add', '-b', branch, wtPath, 'HEAD'], repoRoot);
  });
}

function removeWorktree(repoRoot, wtPath) {
  return inTurn(repoRoot, async () => {
    if (!fs.existsSync(wtPath)) {
      await git(['worktree', 'prune'], repoRoot).catch(() => {});
      return;
    }
    await git(['worktree', 'remove', '--force', wtPath], repoRoot);
  });
}

// Commit everything in the worktree. Returns null when there is nothing to commit.
async function commitAll(wt, message, signal) {
  await git(['add', '-A'], wt, { signal });
  const status = await git(['status', '--porcelain'], wt, { signal });
  if (!status) return null;
  await git(['commit', '-m', message], wt, { signal });
  const sha = await git(['rev-parse', '--short', 'HEAD'], wt);
  const stat = await git(['diff', '--shortstat', 'HEAD~1', 'HEAD'], wt).catch(() => '');
  return { sha, stat };
}

function push(wt, branch, signal) {
  return git(['push', '-u', 'origin', branch], wt, { timeout: 5 * 60 * 1000, signal });
}

// Remove the lock files a killed git left in a worktree that nothing else uses.
async function clearLocks(wt, branch) {
  const own = path.resolve(wt, await git(['rev-parse', '--git-dir'], wt));
  const common = path.resolve(wt, await git(['rev-parse', '--git-common-dir'], wt));
  for (const f of [path.join(own, 'index.lock'), path.join(own, 'HEAD.lock'), path.join(common, 'refs', 'heads', branch + '.lock')]) {
    fs.rmSync(f, { force: true });
  }
}

module.exports = { git, isUrl, parseSlug, inspect, clone, addWorktree, removeWorktree, commitAll, push, clearLocks };
