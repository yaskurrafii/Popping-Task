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

// ---------- a GitHub repo as a folder ----------
// The fake GitHub answers the API; clones come from bare repos under <base>/github.com/<owner>/<name>.git, so
// the clone URLs still read as GitHub ones and no network is used.
const { pathToFileURL } = require('url');
const github = require('../runner/github');
const { startFakeGithub } = require('./fakegithub');

const run = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true }).toString().trim();

// A bare repo at <base>/github.com/<slug>.git with one commit.
function bareRepo(slug) {
  const seed = path.join(base, 'seed', slug);
  makeRepo(seed);
  const bare = path.join(base, 'github.com', slug + '.git');
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  run(base, 'clone', '-q', '--bare', seed, bare);
  return bare;
}

// repos: the user's own; others: visible but not the user's.
async function withGithub(t, repos, others = []) {
  const gh = await startFakeGithub({ repos, others, user: { login: 'me' } });
  t.after(() => gh.close());
  cfg.githubApi = gh.api;
  cfg.githubToken = 'tok-1';
  cfg.githubLogin = 'me';
  cfg.githubGitBase = pathToFileURL(path.join(base, 'github.com')).href;
  github.configure(cfg);
  t.after(() => github.configure({}));
  return gh;
}
const gitUrl = (slug) => cfg.githubGitBase + '/' + slug + '.git';

test('a repo the user can push to is cloned to workspace/<name>', async (t) => {
  await withGithub(t, [{ full_name: 'alice/app', permissions: { push: true } }]);
  bareRepo('alice/app');
  const f = await folders.add(cfg, '', { workspace, github: 'alice/app' });
  assert.strictEqual(f.path.toLowerCase(), path.join(workspace, 'app').toLowerCase());
  assert.strictEqual(f.slug, 'alice/app');
  assert.strictEqual(f.remote, gitUrl('alice/app'));
  assert.deepStrictEqual(f.github, { login: 'me', fork: '' });
  assert.ok(fs.existsSync(path.join(workspace, 'app', 'README.md')));
  // the token is in no git config on disk
  assert.doesNotMatch(fs.readFileSync(path.join(workspace, 'app', '.git', 'config'), 'utf8'), /extraheader|tok-1/i);
});

test('a repo the user cannot push to is forked, cloned with an upstream remote, and named in github.fork', async (t) => {
  const gh = await withGithub(t, [], [{ full_name: 'alice/app', permissions: { push: false } }]);
  bareRepo('me/app');
  const f = await folders.add(cfg, '', { workspace, github: 'alice/app' });
  assert.ok(gh.requests.some((r) => r.method === 'POST' && r.url === '/api/repos/alice/app/forks'));
  assert.strictEqual(f.path.toLowerCase(), path.join(workspace, 'app').toLowerCase());
  assert.strictEqual(f.slug, 'me/app');
  assert.deepStrictEqual(f.github, { login: 'me', fork: 'alice/app' });
  assert.strictEqual(run(f.path, 'remote', 'get-url', 'upstream'), gitUrl('alice/app'));
});

test('a fork does not reuse a clone of the original: it goes to <owner>-<name>', async (t) => {
  await withGithub(t, [], [{ full_name: 'alice/app' }]);
  bareRepo('alice/app');
  bareRepo('me/app');
  run(base, 'clone', '-q', gitUrl('alice/app'), path.join(workspace, 'app'));
  const f = await folders.add(cfg, '', { workspace, github: 'alice/app' });
  assert.strictEqual(f.path.toLowerCase(), path.join(workspace, 'me-app').toLowerCase());
  assert.strictEqual(f.slug, 'me/app');
  assert.strictEqual(run(path.join(workspace, 'app'), 'remote', 'get-url', 'origin'), gitUrl('alice/app'), 'the original clone is left alone');
  // a folder there that is not the fork pushes it on to <owner>-<name>-2
  fs.rmSync(path.join(workspace, 'me-app'), { recursive: true, force: true });
  fs.mkdirSync(path.join(workspace, 'me-app'));
  const g = await folders.add(cfg, '', { workspace, github: 'alice/app' });
  assert.strictEqual(g.path.toLowerCase(), path.join(workspace, 'me-app-2').toLowerCase());
});

test('an existing folder whose origin is the repo is reused without a clone', async (t) => {
  await withGithub(t, [{ full_name: 'alice/app', permissions: { push: true } }]);
  bareRepo('alice/app');
  run(base, 'clone', '-q', gitUrl('alice/app'), path.join(workspace, 'app'));
  fs.writeFileSync(path.join(workspace, 'app', 'mine.txt'), 'local work\n');
  const f = await folders.add(cfg, '', { workspace, github: 'alice/app' });
  assert.strictEqual(f.path.toLowerCase(), path.join(workspace, 'app').toLowerCase());
  assert.ok(fs.existsSync(path.join(workspace, 'app', 'mine.txt')), 'not cloned again');
  assert.deepStrictEqual(f.github, { login: 'me', fork: '' });
});

test('a typed GitHub URL while a token is set goes the GitHub way', async (t) => {
  const gh = await withGithub(t, [{ full_name: 'alice/app', permissions: { push: true } }]);
  bareRepo('alice/app');
  const f = await folders.add(cfg, 'https://github.com/alice/app.git', { workspace });
  assert.ok(gh.requests.some((r) => r.method === 'GET' && r.url === '/api/repos/alice/app'));
  assert.strictEqual(f.slug, 'alice/app');
  assert.deepStrictEqual(f.github, { login: 'me', fork: '' });
});

test('a typed GitHub URL that GitHub does not show to the login falls back to a plain clone', async (t) => {
  await withGithub(t, []);
  const git = require('../runner/git');
  const clones = [];
  t.mock.method(git, 'clone', async (url, dir, opts) => { clones.push([url, opts]); makeRepo(dir); });
  const url = 'https://github.com/hidden/app.git';
  const f = await folders.add(cfg, url, { workspace });
  assert.deepStrictEqual(clones, [[url, undefined]], "git's own login: no token");
  assert.strictEqual(f.path.toLowerCase(), path.join(workspace, 'app').toLowerCase());
  assert.strictEqual(f.github, undefined);
  // a repo picked from the list still reports the 404
  await assert.rejects(folders.add(cfg, '', { workspace, github: 'hidden/other' }), (e) => e.githubStatus === 404);
});
