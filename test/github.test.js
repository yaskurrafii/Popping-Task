'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const github = require('../runner/github');
const { startFakeGithub } = require('./fakegithub');

const REPOS = [
  { full_name: 'me/app', private: true, permissions: { push: true }, default_branch: 'main', description: 'mine', pushed_at: '2026-02-01T00:00:00Z' },
  { full_name: 'org/tool', permissions: { push: false }, default_branch: 'dev' }
];
const OTHERS = [{ full_name: 'vercel/next.js', permissions: { push: false }, default_branch: 'canary' }];

let fake;
const setup = async (opts) => {
  fake = await startFakeGithub({ repos: REPOS, others: OTHERS, ...opts });
  const cfg = { githubToken: 'tok-secret' };
  Object.defineProperty(cfg, 'githubApi', { value: fake.api, enumerable: false });
  Object.defineProperty(cfg, 'githubWeb', { value: fake.web, enumerable: false });
  github.configure(cfg);
};
beforeEach(() => setup());
afterEach(async () => { await fake.close(); github.configure({}); });

test('listRepos with no query returns the repos with canPush', async () => {
  const list = await github.listRepos('');
  assert.deepStrictEqual(list.map((r) => [r.slug, r.canPush, r.private, r.defaultBranch]),
    [['me/app', true, true, 'main'], ['org/tool', false, false, 'dev']]);
  assert.match(fake.requests[0].url, /affiliation=owner,collaborator,organization_member&sort=pushed&per_page=100/);
});

test('listRepos filters by a case-insensitive substring', async () => {
  assert.deepStrictEqual((await github.listRepos('TOOL')).map((r) => r.slug), ['org/tool']);
});

test('listRepos puts an owner/name or URL lookup first', async () => {
  for (const q of ['vercel/next.js', 'https://github.com/vercel/next.js']) {
    const list = await github.listRepos(q);
    assert.strictEqual(list[0].slug, 'vercel/next.js');
    assert.strictEqual(list[0].canPush, false);
    assert.strictEqual(list[0].defaultBranch, 'canary');
  }
});

test('fork waits until the fork has its git data, then returns it', async () => {
  fake.state.forkMisses = 2;
  const r = await github.fork('vercel/next.js', { pollMs: 5, waitMs: 5000 });
  assert.deepStrictEqual(r, { slug: 'me/next.js', defaultBranch: 'canary' });
  // GET /repos/<fork> answers at once; its commits tell when the copy is done (409 while it is empty)
  assert.strictEqual(fake.requests.filter((q) => q.url === '/api/repos/me/next.js/commits?per_page=1').length, 3);
});

test('fork gives up with a clear message', async () => {
  fake.state.forkNever = true;
  await assert.rejects(github.fork('vercel/next.js', { pollMs: 5, waitMs: 50 }),
    { message: 'GitHub is still creating the fork. Try again in a minute.' });
});

test('fork does not wait out an error other than 404 or 409', async () => {
  fake.state.forkMisses = 5;
  fake.state.commitsStatus = 500;
  await assert.rejects(github.fork('vercel/next.js', { pollMs: 5, waitMs: 5000 }), (e) => e.githubStatus === 500);
});

test('syncFork posts the branch and throws GitHub message on 409', async () => {
  await github.syncFork('me/next.js', 'canary');
  const q = fake.requests[fake.requests.length - 1];
  assert.strictEqual(q.url, '/api/repos/me/next.js/merge-upstream');
  assert.deepStrictEqual(q.body, { branch: 'canary' });
  fake.state.mergeUpstream = { status: 409, message: 'There are merge conflicts' };
  await assert.rejects(github.syncFork('me/next.js', 'canary'), /merge conflicts/);
});

test('a 401 sets unauthorized', async () => {
  fake.state.unauthorized = true;
  for (const fn of [() => github.user(), () => github.listRepos(''), () => github.getRepo('me/app')]) {
    await assert.rejects(fn(), (e) => e.unauthorized === true);
  }
});

test('user returns the login', async () => {
  assert.deepStrictEqual(await github.user(), { login: 'me' });
});

test('token prefers the login token over the environment', () => {
  const saved = process.env.GITHUB_TOKEN;
  try {
    process.env.GITHUB_TOKEN = 'env-tok';
    github.configure({ githubToken: 'login-tok' });
    assert.strictEqual(github.token(), 'login-tok');
    assert.strictEqual(github.tokenSource(), 'login');
    github.configure({});
    assert.strictEqual(github.token(), 'env-tok');
    assert.strictEqual(github.tokenSource(), 'env');
    delete process.env.GITHUB_TOKEN;
    assert.strictEqual(github.token(), '');
    assert.strictEqual(github.tokenSource(), '');
  } finally {
    if (saved === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = saved;
  }
});

test('no request URL contains the token, and errors do not either', async () => {
  await github.listRepos('vercel/next.js');
  await github.user();
  fake.state.unauthorized = true;
  const e = await github.user().catch((x) => x);
  assert.ok(!e.message.includes('tok-secret'));
  for (const q of fake.requests) assert.ok(!q.url.includes('tok-secret'));
});
