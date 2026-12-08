'use strict';
// GitHub REST calls for pull requests. Only used when the runner has a GitHub token.

let cfg = {};

// Read the token from the runner config (GITHUB_TOKEN in the environment still works).
function configure(c) { cfg = c || {}; }

function token() {
  return String(cfg.githubToken || process.env.GITHUB_TOKEN || '').trim();
}

async function call(method, url, body, signal) {
  const res = await fetch('https://api.github.com' + url, {
    method,
    signal,
    headers: {
      Authorization: 'Bearer ' + token(),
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
    throw new Error('GitHub ' + res.status + ': ' + ((data && data.message) || 'request failed') + (detail ? ' (' + detail + ')' : ''));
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

module.exports = { configure, token, createPR, getPR, mergePR };
