'use strict';
// Folders on this device: only paths under the roots in config.json (or the runner's workspace) may be used.
const fs = require('fs');
const path = require('path');
const git = require('./git');
const github = require('./github');

// Resolve symlinks and junctions when the path exists, so a link cannot point out of a root.
function real(p) {
  const abs = path.resolve(p);
  try { return fs.realpathSync.native(abs); } catch (e) { return abs; }
}

function norm(p) {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function isUnder(child, root) {
  const rel = path.relative(norm(root), norm(child));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function roots(cfg, workspace) {
  return (cfg.allowedRoots || []).concat(workspace || []);
}

// True when `p` is inside an allowed root, both as written and after resolving links.
function allowed(cfg, workspace, p) {
  const all = roots(cfg, workspace);
  const inside = (x) => all.some((r) => isUnder(x, r) || isUnder(x, real(r)));
  return inside(path.resolve(p)) && inside(real(p));
}

function outsideError(cfg) {
  return new Error('That folder is outside the folders this device allows (' + (cfg.allowedRoots || []).join(', ') + ')' +
    '. To allow more, change allowedRoots in ' + (cfg.file || 'config.json') + ' on the device and restart Taskpilot there');
}

function assertAllowed(cfg, workspace, p) {
  if (!allowed(cfg, workspace, p)) throw outsideError(cfg);
}

// "owner/name", with no part that is only dots (it becomes a folder name).
const validSlug = (s) => typeof s === 'string' && /^[\w.-]+\/[\w.-]+$/.test(s) && !s.split('/').some((x) => /^\.+$/.test(x));

// cfg.githubGitBase is for tests: it replaces https://github.com in clone URLs.
const gitUrl = (cfg, slug) => (cfg.githubGitBase || 'https://github.com') + '/' + slug + '.git';

// Folder names for a clone of `slug`: <name>, <owner>-<name>, <owner>-<name>-2, ...
function* cloneNames(slug) {
  const [owner, name] = slug.split('/');
  yield name;
  yield owner + '-' + name;
  for (let n = 2; ; n++) yield owner + '-' + name + '-' + n;
}

// A GitHub repo as a folder: cloned when the user can push to it, else forked and the fork cloned, with the
// original as remote `upstream`. A folder that already holds a clone of the target is used as it is; one that
// holds anything else (a clone of the original too) is skipped, so pushes never go to a repo the user does not
// own. Returns the folder and the original's slug for a fork ('' otherwise), or null when `typed` (the user typed
// the URL) and GitHub does not show the repo to this login: git's own login may still reach it.
async function fromGithub(cfg, slug, workspace, typed) {
  if (!validSlug(slug)) throw new Error('Pick a GitHub repo as owner/name');
  let repo;
  try { repo = await github.getRepo(slug); } catch (e) {
    if (typed && e.githubStatus === 404) return null;
    throw e;
  }
  let target = repo.slug;
  let original = '';
  if (!repo.canPush) {
    target = (await github.fork(repo.slug)).slug;
    original = repo.slug;
  }
  if (!validSlug(target)) throw new Error('GitHub sent an invalid repo name: ' + target);
  const first = [].concat(workspace)[0];
  let dir;
  for (const name of cloneNames(target)) {
    dir = path.join(first, name);
    const existing = await git.inspect(dir);
    if (!existing.exists) {
      const url = gitUrl(cfg, target);
      try { await git.clone(url, dir, { token: github.token() }); } catch (e) { throw new Error('Could not clone ' + url + ': ' + e.message); }
      break;
    }
    if (existing.isRepo && norm(existing.root) === norm(real(dir)) && existing.slug.toLowerCase() === target.toLowerCase()) break;
  }
  if (original) {
    await git.git(['remote', 'add', 'upstream', gitUrl(cfg, original)], dir).catch((e) => {
      if (!/already exists/i.test(e.message)) throw e;
    });
  }
  return { dir, fork: original };
}

// workspace: the folders with cloned repos; new clones go to the first one.
// opts.github: "owner/name" to add that GitHub repo (a typed GitHub URL counts too while there is a token, and
// is cloned the plain way when GitHub does not show that repo to the token).
// Inspect (or clone) a folder for the hub. Returns {name, path, repoRoot, remote, slug, defaultBranch}, plus
// github: {login, fork} for a repo added through GitHub.
async function add(cfg, input, { workspace, github: slug } = {}) {
  input = String(input || '').trim().replace(/^"(.*)"$/, '$1');
  const typed = !slug && git.isUrl(input) && !!github.token();
  if (typed) slug = git.parseSlug(input);
  if (!slug && !input) throw new Error('Enter a folder path or a GitHub URL');
  let dir;
  let fromGh = null;
  if (slug) fromGh = await fromGithub(cfg, slug, workspace, typed);
  if (fromGh) {
    dir = fromGh.dir;
  } else if (git.isUrl(input)) {
    const slug = git.parseSlug(input);
    const name = (slug ? slug.split('/')[1] : path.basename(input).replace(/\.git$/, '')) || 'repo';
    const places = [].concat(workspace).map((w) => path.join(w, name));
    dir = places.find((p) => fs.existsSync(p)) || places[0];
    const existing = await git.inspect(dir);
    if (!existing.exists) {
      try { await git.clone(input, dir); } catch (e) { throw new Error('Could not clone ' + input + ': ' + e.message); }
    } else if (!existing.isRepo) {
      throw new Error('workspace/' + name + ' already exists and is not a git repo');
    }
  } else {
    dir = path.resolve(input);
  }
  // Checked before existence too, so the hub cannot probe for paths outside the roots.
  assertAllowed(cfg, workspace, dir);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error('Folder not found: ' + dir);
  dir = real(dir);
  const info = await git.inspect(dir);
  if (!info.isRepo) throw new Error('"' + dir + '" is not a git repo. Each folder needs its own repo (run git init, or use the repo folder).');
  // Agents get a checkout of the whole repo, so its root must be allowed too.
  assertAllowed(cfg, workspace, info.root);
  const folder = { name: path.basename(dir), path: dir, repoRoot: info.root, remote: info.remote, slug: info.slug, defaultBranch: info.defaultBranch };
  if (fromGh) folder.github = { login: cfg.githubLogin || '', fork: fromGh.fork };
  return folder;
}

module.exports = { add, validSlug, allowed, assertAllowed, isUnder };
