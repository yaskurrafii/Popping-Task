'use strict';
// Login with GitHub (OAuth device flow). The token ends up in the runner config (config.json).
const github = require('./github');
const app = require('../shared/github-app');
const { realClock } = require('./limits');

const GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
// workflow: pushes that touch .github/workflows, and fork syncs that bring such changes in, need it.
const SCOPE = 'repo read:org workflow';
const EXPIRED = 'GitHub login expired. Try again.';
const UNREACHABLE = 'Could not reach GitHub. Check the connection and try again.';
const CANCELLED = 'GitHub login was cancelled.';

// `save` writes the runner config after githubToken/githubLogin change.
function create({ cfg, save, clock = realClock }) {
  let pending = null; // { userCode, verificationUri, expiresAt, deviceCode, interval, timer }
  let error = '';
  let starting = null;
  let seq = 0;
  let naming = null; // { tok, done }: the lookup of the saved token's login name

  const clientId = () => String(cfg.githubClientId || app.clientId || '').trim();

  // Errors here carry a status and a message the local page shows as they are.
  const failure = (status, message) => Object.assign(new Error(message), { status });

  async function post(path, params) {
    let res, text;
    try {
      res = await fetch(github.webBase() + path, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'taskpilot' },
        body: JSON.stringify(params)
      });
      text = await res.text();
    } catch (e) {
      throw failure(502, UNREACHABLE);
    }
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { /* not JSON */ }
    if (!data) throw failure(502, 'GitHub answered ' + res.status);
    return data;
  }

  function cancel() {
    seq++;
    if (pending && pending.timer) clock.clearTimeout(pending.timer);
    pending = null;
  }

  function schedule(p) {
    p.timer = clock.setTimeout(() => poll(p), p.interval * 1000);
  }

  async function poll(p) {
    p.timer = null;
    if (pending !== p) return;
    if (clock.now() >= p.expiresAt) { pending = null; error = EXPIRED; return; }
    let r = null;
    try {
      r = await post('/login/oauth/access_token', { client_id: clientId(), device_code: p.deviceCode, grant_type: GRANT });
    } catch (e) { /* network error: try again at the next interval */ }
    if (pending !== p) return;
    if (r && r.access_token) {
      let who;
      try { who = await github.user(r.access_token); } catch (e) {
        if (pending !== p) return;
        pending = null;
        error = 'GitHub login failed: ' + (e.unauthorized ? 'GitHub rejected the new token.' : 'could not read your GitHub account.');
        return;
      }
      if (pending !== p) return;
      pending = null;
      error = '';
      cfg.githubToken = r.access_token;
      cfg.githubLogin = who.login;
      save();
      return;
    }
    if (r && r.error === 'expired_token') { pending = null; error = EXPIRED; return; }
    if (r && r.error === 'access_denied') { pending = null; error = CANCELLED; return; }
    if (r && r.error === 'slow_down') p.interval += 5;
    else if (r && r.error && r.error !== 'authorization_pending') { pending = null; error = 'GitHub login failed: ' + r.error; return; }
    schedule(p);
  }

  const view = (p) => ({ userCode: p.userCode, verificationUri: p.verificationUri, expiresAt: p.expiresAt });

  function start() {
    if (!clientId()) return Promise.reject(failure(400, 'GitHub login is not set up on this device'));
    if (pending) return Promise.resolve(view(pending));
    if (starting) return starting;
    const id = ++seq;
    error = '';
    starting = (async () => {
      let d;
      try { d = await post('/login/device/code', { client_id: clientId(), scope: SCOPE }); } finally { starting = null; }
      if (!d.device_code || !d.user_code) throw failure(502, 'GitHub did not start the login' + (d.error ? ': ' + d.error : ''));
      if (id !== seq) throw failure(409, 'GitHub login was cancelled.');
      const p = {
        userCode: d.user_code,
        verificationUri: d.verification_uri,
        expiresAt: clock.now() + (Number(d.expires_in) || 900) * 1000,
        deviceCode: d.device_code,
        interval: Number(d.interval) || 5,
        timer: null
      };
      pending = p;
      schedule(p);
      return view(p);
    })();
    return starting;
  }

  // A token put in config.json by hand (or from .env) has no login name: ask GitHub once and save it.
  // A failure leaves it unknown; a network error lets the next status() try again.
  function fillLogin() {
    const tok = String(cfg.githubToken || '').trim();
    if (!tok || cfg.githubLogin) return Promise.resolve();
    if (naming && naming.tok === tok) return naming.done;
    const n = { tok };
    naming = n;
    n.done = github.user(tok).then((who) => {
      if (String(cfg.githubToken || '').trim() !== tok || cfg.githubLogin) return;
      cfg.githubLogin = who.login;
      save();
    }, (e) => {
      if (!e.githubStatus && naming === n) naming = null;
    });
    return n.done;
  }

  function status() {
    const source = github.tokenSource();
    if (source === 'login' && !cfg.githubLogin) fillLogin();
    return {
      login: source === 'login' ? String(cfg.githubLogin || '') : '',
      source,
      pending: pending ? view(pending) : null,
      error,
      clientId: !!clientId()
    };
  }

  // Cancels a pending login and forgets the saved token. `err` shows in status (e.g. when GitHub rejected the token).
  function logout(err) {
    cancel();
    error = err || '';
    delete cfg.githubToken;
    delete cfg.githubLogin;
    save();
  }

  function stop() { cancel(); }

  return { start, status, logout, stop, fillLogin };
}

module.exports = { create };
