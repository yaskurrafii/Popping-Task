'use strict';
// Thin wrappers around the git CLI.
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

function git(args, cwd, opts) {
  return new Promise((resolve, reject) => {
    execFile('git', args, Object.assign({ cwd, windowsHide: true, maxBuffer: 20 * 1024 * 1024 }, opts || {}), (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr || err.message || '').toString().trim().split('\n').slice(-3).join(' ');
        const e = new Error(msg || 'git ' + args[0] + ' failed');
        e.stderr = stderr;
        return reject(e);
      }
      resolve(stdout.toString().trim());
    });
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

async function addWorktree(repoRoot, wtPath, branch) {
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  const exists = await git(['rev-parse', '--verify', '--quiet', 'refs/heads/' + branch], repoRoot).then(() => true, () => false);
  if (exists) return git(['worktree', 'add', wtPath, branch], repoRoot);
  return git(['worktree', 'add', '-b', branch, wtPath, 'HEAD'], repoRoot);
}

async function removeWorktree(repoRoot, wtPath) {
  if (!fs.existsSync(wtPath)) {
    await git(['worktree', 'prune'], repoRoot).catch(() => {});
    return;
  }
  await git(['worktree', 'remove', '--force', wtPath], repoRoot);
}

// Commit everything in the worktree. Returns null when there is nothing to commit.
async function commitAll(wt, message) {
  await git(['add', '-A'], wt);
  const status = await git(['status', '--porcelain'], wt);
  if (!status) return null;
  await git(['commit', '-m', message], wt);
  const sha = await git(['rev-parse', '--short', 'HEAD'], wt);
  const stat = await git(['diff', '--shortstat', 'HEAD~1', 'HEAD'], wt).catch(() => '');
  return { sha, stat };
}

function push(wt, branch) {
  return git(['push', '-u', 'origin', branch], wt, { timeout: 5 * 60 * 1000 });
}

module.exports = { git, isUrl, parseSlug, inspect, clone, addWorktree, removeWorktree, commitAll, push };
