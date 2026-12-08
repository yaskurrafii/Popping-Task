'use strict';
// Folders on this device: only paths under the roots in config.json (or the runner's workspace) may be used.
const fs = require('fs');
const path = require('path');
const git = require('./git');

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

// workspace: the folders with cloned repos; new clones go to the first one.
// Inspect (or clone) a folder for the hub. Returns {name, path, repoRoot, remote, slug, defaultBranch}.
async function add(cfg, input, { workspace }) {
  input = String(input || '').trim().replace(/^"(.*)"$/, '$1');
  if (!input) throw new Error('Enter a folder path or a GitHub URL');
  let dir;
  if (git.isUrl(input)) {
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
  return { name: path.basename(dir), path: dir, repoRoot: info.root, remote: info.remote, slug: info.slug, defaultBranch: info.defaultBranch };
}

module.exports = { add, allowed, assertAllowed, isUnder };
