'use strict';
// Thin wrappers around the git CLI.
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { marked, killTree } = require('./proc');

// The GitHub token as environment-only git config: an auth header for https://github.com/ that is never in
// an argument, a URL or a file.
function tokenEnv(token) {
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic ' + Buffer.from('x-access-token:' + token).toString('base64')
  };
}

// opts.signal: when aborted, git and its hooks are killed. The promise settles when they are gone
// (see killTree for a process a hook left behind). opts.token: the GitHub token, see tokenEnv.
function git(args, cwd, { signal, token, ...opts } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('git ' + args[0] + ' was stopped'));
    const { env, mark } = marked(token ? { ...process.env, ...tokenEnv(token) } : process.env);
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

function clone(url, dest, { token } = {}) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  return git(['clone', url, dest], path.dirname(dest), { timeout: 10 * 60 * 1000, token });
}

function fetch(repoRoot, remote, { token, signal } = {}) {
  return git(['fetch', remote], repoRoot, { timeout: 5 * 60 * 1000, token, signal });
}

// git can fail when two processes add a worktree to the same repo at the same moment, so adds wait for
// each other. Removing one does not wait: a checkout hook can take long.
const ADD_LIMIT_MS = 10 * 60 * 1000;
const ADD_TRIES = 3;
const adding = new Map(); // git dir of the repo -> promise of its last add

// `signal` ends the wait at once; the turn is then skipped.
function inTurn(key, signal, add) {
  const stopped = () => new Error('git worktree was stopped');
  let begun = false;
  const run = (adding.get(key) || Promise.resolve()).then(() => {
    if (signal && signal.aborted) throw stopped();
    begun = true;
    return add();
  });
  const ended = run.then(() => {}, () => {}).then(() => { if (adding.get(key) === ended) adding.delete(key); });
  adding.set(key, ended);
  return new Promise((resolve, reject) => {
    const leave = () => { if (!begun) reject(stopped()); };
    if (signal) signal.addEventListener('abort', leave, { once: true });
    if (signal && signal.aborted) leave(); // the event does not come again
    run.then(resolve, reject);
  });
}

// When aborted, or after `limit` ms, git and its hooks are killed and what they made is removed.
// A new branch starts at `startPoint` (default: the repo's HEAD). It may be an async function that returns
// one: it runs in the repo's turn, before the add and outside its time limit (to fetch, for example).
async function addWorktree(repoRoot, wtPath, branch, { signal, limit = ADD_LIMIT_MS, startPoint } = {}) {
  // Not the root: a linked worktree has its own, and shares the list with its repo.
  const common = fs.realpathSync.native(path.resolve(repoRoot, await git(['rev-parse', '--git-common-dir'], repoRoot)));
  return inTurn(common.toLowerCase(), signal, async () => {
    if (typeof startPoint === 'function') startPoint = await startPoint();
    if (signal && signal.aborted) throw new Error('git worktree was stopped');
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    if (signal) signal.addEventListener('abort', onAbort);
    let late = false;
    const timer = setTimeout(() => { late = true; stop.abort(); }, limit);
    try {
      return await tryAdd(repoRoot, wtPath, branch, startPoint, stop.signal);
    } catch (e) {
      if (!stop.signal.aborted) throw e;
      await dropWorktree(repoRoot, wtPath, path.join(common, 'refs', 'heads', branch + '.lock'));
      if (late) throw new Error('Creating the working copy took more than ' + Math.round(limit / 60000) + ' minutes, so it was stopped. The likely cause is a post-checkout hook that does not end, or a very large repo: ' + repoRoot);
      throw e;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  });
}

// Removing the repo's last worktree also deletes .git/worktrees, at times just when an add needs it. The
// add then fails before it has made anything, and is tried again.
async function tryAdd(repoRoot, wtPath, branch, startPoint, signal) {
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  const make = startPoint ? ['--no-track', '-b', branch, wtPath, startPoint] : ['-b', branch, wtPath, 'HEAD'];
  for (let n = 1; ; n++) {
    const exists = await git(['rev-parse', '--verify', '--quiet', 'refs/heads/' + branch], repoRoot).then(() => true, () => false);
    try {
      return await git(['worktree', 'add'].concat(exists ? [wtPath, branch] : make), repoRoot, { signal });
    } catch (e) {
      if (signal.aborted || n === ADD_TRIES || fs.existsSync(wtPath)) throw e;
    }
  }
}

// A worktree whose add was killed: git may still have it locked, which takes --force twice.
async function dropWorktree(repoRoot, wtPath, branchLock) {
  try {
    await fs.promises.rm(wtPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await fs.promises.rm(branchLock, { force: true });
    await git(['worktree', 'remove', '--force', '--force', wtPath], repoRoot).catch(() => {}); // not in the list yet
  } catch (e) {
    console.error('[runner] could not remove the unfinished working copy', wtPath, e.message);
  }
}

// Fast-forwards the repo's `branch` to origin/<branch> when that is safe: the root has it checked out, with no
// changes to tracked files. Returns false when it was not done.
async function fastForward(repoRoot, branch, signal) {
  try {
    if ((await git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot)) !== branch) return false;
    if (await git(['status', '--porcelain', '--untracked-files=no'], repoRoot)) return false;
    await git(['merge', '--ff-only', '--quiet', 'origin/' + branch], repoRoot, { signal });
    return true;
  } catch (e) {
    if (signal && signal.aborted) throw e;
    return false;
  }
}

async function removeWorktree(repoRoot, wtPath) {
  if (!fs.existsSync(wtPath)) {
    await git(['worktree', 'prune'], repoRoot).catch(() => {});
    return;
  }
  await git(['worktree', 'remove', '--force', wtPath], repoRoot);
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

function push(wt, branch, signal, { token } = {}) {
  return git(['push', '-u', 'origin', branch], wt, { timeout: 5 * 60 * 1000, signal, token });
}

// Remove the lock files a killed git left in a worktree that nothing else uses.
async function clearLocks(wt, branch) {
  const own = path.resolve(wt, await git(['rev-parse', '--git-dir'], wt));
  const common = path.resolve(wt, await git(['rev-parse', '--git-common-dir'], wt));
  for (const f of [path.join(own, 'index.lock'), path.join(own, 'HEAD.lock'), path.join(common, 'refs', 'heads', branch + '.lock')]) {
    fs.rmSync(f, { force: true });
  }
}

module.exports = { git, tokenEnv, isUrl, parseSlug, inspect, clone, fetch, addWorktree, fastForward, removeWorktree, commitAll, push, clearLocks };
