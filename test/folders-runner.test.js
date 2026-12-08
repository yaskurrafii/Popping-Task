'use strict';
// The runner checks folders against the roots this device allows before it uses them.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const folders = require('../runner/folders');

let base, allowed, outside, workspace, cfg;

function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: dir, windowsHide: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(dir, 'README.md'), 'x\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
}

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-folders-')));
  allowed = path.join(base, 'allowed');
  outside = path.join(base, 'outside');
  workspace = path.join(base, 'workspace');
  fs.mkdirSync(allowed);
  makeRepo(outside);
  cfg = { allowedRoots: [allowed] };
});
afterEach(() => { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }); });

const HOW_TO_ALLOW = '. To allow more, change allowedRoots in config.json on the device and restart Taskpilot there';
const outsideMessage = () => 'That folder is outside the folders this device allows (' + allowed + ')' + HOW_TO_ALLOW;

test('repo under allowed root is accepted', async () => {
  const repo = path.join(allowed, 'app');
  makeRepo(repo);
  const f = await folders.add(cfg, repo, { workspace });
  assert.strictEqual(f.name, 'app');
  assert.strictEqual(f.path.toLowerCase(), repo.toLowerCase());
  assert.strictEqual(path.resolve(f.repoRoot).toLowerCase(), repo.toLowerCase());
  assert.strictEqual(f.defaultBranch, 'main');
  assert.strictEqual(f.slug, '');
  // a different case and a trailing separator still count as inside the root (Windows)
  if (process.platform === 'win32') {
    const again = await folders.add(cfg, repo.toUpperCase() + '\\', { workspace });
    assert.strictEqual(again.path.toLowerCase(), repo.toLowerCase());
  }
});

test('C:\\allowed\\..\\outside is rejected', async () => {
  await assert.rejects(folders.add(cfg, path.join(allowed, '..', 'outside'), { workspace }), { message: outsideMessage() });
  await assert.rejects(folders.add(cfg, allowed + path.sep + '..' + path.sep + 'outside', { workspace }), { message: outsideMessage() });
  // a sibling whose name starts with the root's name is not inside it
  makeRepo(allowed + '-evil');
  await assert.rejects(folders.add(cfg, allowed + '-evil', { workspace }), { message: outsideMessage() });
});

test('a junction inside the root pointing outside is rejected', async (t) => {
  const link = path.join(allowed, 'link');
  try {
    fs.symlinkSync(outside, link, 'junction');
  } catch (e) {
    return t.skip('junctions/symlinks are not available: ' + e.message);
  }
  await assert.rejects(folders.add(cfg, link, { workspace }), { message: outsideMessage() });
  assert.ok(!folders.allowed(cfg, workspace, link));
  assert.ok(folders.allowed(cfg, workspace, allowed));
});

test('non-repo folder gives today\'s message', async () => {
  const plain = path.join(allowed, 'plain');
  fs.mkdirSync(plain);
  await assert.rejects(folders.add(cfg, plain, { workspace }),
    { message: '"' + plain + '" is not a git repo. Each folder needs its own repo (run git init, or use the repo folder).' });
  await assert.rejects(folders.add(cfg, path.join(allowed, 'missing'), { workspace }),
    { message: 'Folder not found: ' + path.join(allowed, 'missing') });
  await assert.rejects(folders.add(cfg, '  ', { workspace }), { message: 'Enter a folder path or a GitHub URL' });
});

test('a repo under the runner workspace is accepted', async () => {
  const repo = path.join(workspace, 'cloned');
  makeRepo(repo);
  const f = await folders.add(cfg, repo, { workspace });
  assert.strictEqual(f.name, 'cloned');
});

test('a folder inside the root whose repo root is outside is rejected', async () => {
  const sub = path.join(outside, 'sub');
  fs.mkdirSync(sub);
  const narrow = { allowedRoots: [sub] };
  await assert.rejects(folders.add(narrow, sub, { workspace }),
    { message: 'That folder is outside the folders this device allows (' + sub + ')' + HOW_TO_ALLOW });
});
