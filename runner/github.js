'use strict';
// GitHub REST calls: pull requests, repos and forks. Only used when the runner has a GitHub token.
const git = require('./git');

let cfg = {};

// Read the token from the runner config (GITHUB_TOKEN in the environment still works).
function configure(c) { cfg = c || {}; }

function token() {
  return String(cfg.githubToken || process.env.GITHUB_TOKEN || '').trim();
}

// 'login' for the token saved by Login with GitHub, 'env' for GITHUB_TOKEN, '' for none.
function tokenSource() {
  if (String(cfg.githubToken || '').trim()) return 'login';
  return String(process.env.GITHUB_TOKEN || '').trim() ? 'env' : '';
}

// cfg.githubApi and cfg.githubWeb are for tests: they replace GitHub's addresses.
const apiBase = () => cfg.githubApi || 'https://api.github.com';
const webBase = () => cfg.githubWeb || 'https://github.com';

// `tok` replaces the saved token (to check one that is not saved yet).
async function call(method, url, body, signal, tok) {
  const res = await fetch(apiBase() + url, {
    method,
    signal,
    headers: {
      Authorization: 'Bearer ' + (tok === undefined ? token() : tok),
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'taskpilot',
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = { message: text }; }
  if (!res.ok) {
    const detail = data && data.errors && data.errors[0] && (data.errors[0].message || data.errors[0].code);
    const err = new Error('GitHub ' + res.status + ': ' + ((data && data.message) || 'request failed') + (detail ? ' (' + detail + ')' : ''));
    err.githubStatus = res.status;
    if (res.status === 401) err.unauthorized = true;
    throw err;
  }
  return data;
}

async function createPR(slug, head, base, title, body, signal) {
  try {
    const pr = await call('POST', '/repos/' + slug + '/pulls', { title, head, base, body }, signal);
    return { number: pr.number, url: pr.html_url };
  } catch (e) {
    // A PR for this branch may already exist (e.g. after "ask for changes").
    if (/already exists/i.test(e.message)) {
      const owner = slug.split('/')[0];
      const list = await call('GET', '/repos/' + slug + '/pulls?state=open&head=' + encodeURIComponent(owner + ':' + head), undefined, signal);
      if (list && list[0]) return { number: list[0].number, url: list[0].html_url };
    }
    throw e;
  }
}

// {number, url, head: {ref, repo}, base: {ref}} where head.repo is "owner/repo" (or '' if the fork is gone).
async function getPR(slug, number, signal) {
  const pr = await call('GET', '/repos/' + slug + '/pulls/' + Number(number), undefined, signal);
  return {
    number: pr.number, url: pr.html_url,
    head: { ref: pr.head && pr.head.ref, repo: (pr.head && pr.head.repo && pr.head.repo.full_name) || '' },
    base: { ref: pr.base && pr.base.ref }
  };
}

function mergePR(slug, number) {
  return call('PUT', '/repos/' + slug + '/pulls/' + number + '/merge', { merge_method: 'squash' });
}

const user = (tok) => call('GET', '/user', undefined, undefined, tok).then((u) => ({ login: u.login }));

function repoShape(r) {
  return {
    slug: r.full_name,
    private: !!r.private,
    fork: !!r.fork,
    canPush: !!(r.permissions && r.permissions.push),
    defaultBranch: r.default_branch || 'main',
    description: r.description || '',
    pushedAt: r.pushed_at || '',
    parent: (r.parent && r.parent.full_name) || ''
  };
}

const getRepo = (slug) => call('GET', '/repos/' + slug).then(repoShape);

async function listRepos(q) {
  q = String(q || '').trim();
  const all = await call('GET', '/user/repos?affiliation=owner,collaborator,organization_member&sort=pushed&per_page=100');
  const needle = q.toLowerCase();
  const list = (all || []).map(repoShape).filter((r) => !needle || r.slug.toLowerCase().includes(needle));
  const slug = /^[\w.-]+\/[\w.-]+$/.test(q) ? q : git.parseSlug(q);
  if (!slug) return list;
  let found;
  try { found = await getRepo(slug); } catch (e) {
    if (e.unauthorized) throw e;
    return list; // not found, or not visible: the list stands
  }
  return [found].concat(list.filter((r) => r.slug.toLowerCase() !== found.slug.toLowerCase()));
}

// Forks `slug` into the user's account and waits until the fork can be cloned. GitHub shows the new repo at
// once but copies its git data later: until then its commits answer 409 (empty) or 404.
async function fork(slug, opts) {
  const pollMs = (opts && opts.pollMs) || 3000;
  const waitMs = (opts && opts.waitMs) || 120000;
  const made = await call('POST', '/repos/' + slug + '/forks');
  const end = Date.now() + waitMs;
  for (;;) {
    try {
      await call('GET', '/repos/' + made.full_name + '/commits?per_page=1');
      break;
    } catch (e) {
      if (e.githubStatus !== 404 && e.githubStatus !== 409) throw e;
    }
    if (Date.now() + pollMs > end) throw new Error('GitHub is still creating the fork. Try again in a minute.');
    await new Promise((r) => setTimeout(r, pollMs));
  }
  const r = await getRepo(made.full_name);
  return { slug: r.slug, defaultBranch: r.defaultBranch };
}

// Brings the fork's branch up to date with its parent. Throws GitHub's message (409: conflicts, 422: no parent).
async function syncFork(slug, branch, signal) {
  await call('POST', '/repos/' + slug + '/merge-upstream', { branch }, signal);
}

module.exports = { configure, token, tokenSource, webBase, user, getRepo, listRepos, fork, syncFork, createPR, getPR, mergePR };
