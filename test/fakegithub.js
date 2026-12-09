'use strict';
// A fake GitHub on a local port: the REST API under /api, the device-flow pages under /web.
// state.token: the only bearer token the API accepts (any when empty); state.unauthorized: answer 401 to all.
// A new fork's GET /repos/<fork> answers at once, like GitHub's, while its git data is still being copied:
// state.forkMisses: how many times its /commits answers 409 (or state.commitsStatus) first; state.forkNever: it always does.
// state.mergeUpstream: {status, message} for merge-upstream, or {hang: true}. A new pull request is always #1.
// Device flow: state.deviceCode is the answer of /login/device/code, state.accessToken is a queue of answers to /login/oauth/access_token, each an object
// ({error} or {access_token}) or the string 'destroy' to drop the connection.
const http = require('http');

const shape = (r) => ({
  full_name: r.full_name,
  private: !!r.private,
  fork: !!r.fork,
  permissions: { push: !!(r.permissions && r.permissions.push) },
  default_branch: r.default_branch || 'main',
  description: r.description || '',
  pushed_at: r.pushed_at || '2026-01-01T00:00:00Z',
  parent: r.parent ? { full_name: r.parent } : undefined
});

function startFakeGithub({ repos = [], others = [], user = { login: 'me' }, onRequest } = {}) {
  const state = {
    token: '', unauthorized: false, forkMisses: 0, forkNever: false, mergeUpstream: null,
    deviceCode: { device_code: 'dc-1', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 },
    accessToken: []
  };
  const requests = [];
  const forks = new Map(); // fork slug -> GETs answered so far
  const find = (slug) => repos.concat(others).find((r) => r.full_name.toLowerCase() === slug.toLowerCase());

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      let body = raw;
      try { body = raw ? JSON.parse(raw) : undefined; } catch (e) { /* keep the text */ }
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (onRequest) onRequest(requests[requests.length - 1]);
      const send = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      const u = new URL(req.url, 'http://x');
      const p = u.pathname;
      if (p.startsWith('/web/')) {
        if (req.method === 'POST' && p === '/web/login/device/code') return send(200, state.deviceCode);
        if (req.method === 'POST' && p === '/web/login/oauth/access_token') {
          const next = state.accessToken.length ? state.accessToken.shift() : { error: 'authorization_pending' };
          if (next === 'destroy') return req.socket.destroy();
          return send(200, next);
        }
        return send(404, { message: 'Not Found' });
      }
      if (!p.startsWith('/api/')) return send(404, { message: 'Not Found' });
      const route = p.slice(4);
      const bearer = String(req.headers.authorization || '').replace(/^Bearer /, '');
      if (state.unauthorized || (state.token && bearer !== state.token)) return send(401, { message: 'Bad credentials' });
      let m;
      if (req.method === 'GET' && route === '/user') return send(200, user);
      if (req.method === 'GET' && route === '/user/repos') return send(200, repos.map(shape));
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/forks$/.exec(route)) && req.method === 'POST') {
        const src = find(m[1]);
        if (!src) return send(404, { message: 'Not Found' });
        const slug = user.login + '/' + src.full_name.split('/')[1];
        if (!forks.has(slug)) forks.set(slug, 0);
        return send(202, { full_name: slug });
      }
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/merge-upstream$/.exec(route)) && req.method === 'POST') {
        const r = state.mergeUpstream || { status: 200, message: 'Successfully fetched and fast-forwarded from upstream.' };
        if (r.hang) return; // never answers
        return send(r.status, { message: r.message });
      }
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/pulls$/.exec(route)) && req.method === 'POST') {
        return send(201, { number: 1, html_url: 'https://github.com/' + m[1] + '/pull/1' });
      }
      if ((m = /^\/repos\/([^/]+\/[^/]+)\/commits$/.exec(route)) && req.method === 'GET') {
        if (forks.has(m[1])) {
          if (state.forkNever || forks.get(m[1]) < state.forkMisses) {
            forks.set(m[1], forks.get(m[1]) + 1);
            return send(state.commitsStatus || 409, { message: 'Git Repository is empty.' });
          }
          return send(200, [{ sha: 'abc' }]);
        }
        return find(m[1]) ? send(200, [{ sha: 'abc' }]) : send(404, { message: 'Not Found' });
      }
      if ((m = /^\/repos\/([^/]+\/[^/]+)$/.exec(route)) && req.method === 'GET') {
        if (forks.has(m[1])) {
          const name = m[1].split('/')[1];
          const src = repos.concat(others).find((r) => r.full_name.split('/')[1] === name) || {};
          return send(200, shape({ full_name: m[1], fork: true, permissions: { push: true }, default_branch: src.default_branch, parent: src.full_name }));
        }
        const r = find(m[1]);
        return r ? send(200, shape(r)) : send(404, { message: 'Not Found' });
      }
      send(404, { message: 'Not Found' });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const origin = 'http://127.0.0.1:' + server.address().port;
      resolve({
        api: origin + '/api', web: origin + '/web', requests, state,
        close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); })
      });
    });
  });
}

module.exports = { startFakeGithub };
