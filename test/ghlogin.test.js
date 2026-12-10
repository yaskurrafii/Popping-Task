'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { startFakeGithub } = require('./fakegithub');
const github = require('../runner/github');
const ghlogin = require('../runner/ghlogin');

// These tests set the Client ID themselves, so they do not depend on the one this build ships with.
require('../shared/github-app').clientId = '';

function fakeClock(start) {
  let now = start;
  let timers = [];
  return {
    now: () => now,
    setTimeout(fn, ms) { const h = { at: now + ms, fn }; timers.push(h); return h; },
    pending: () => timers.length,
    clearTimeout(h) { timers = timers.filter((x) => x !== h); },
    advance(ms) {
      now += ms;
      for (;;) {
        const due = timers.filter((x) => x.at <= now).sort((a, b) => a.at - b.at)[0];
        if (!due) return;
        timers = timers.filter((x) => x !== due);
        due.fn();
      }
    }
  };
}

const settle = () => new Promise((r) => setTimeout(r, 60));
const polls = () => fake.requests.filter((r) => r.url === '/web/login/oauth/access_token').length;

let fake, cfg, clock, saves, login, savedEnv;
beforeEach(async () => {
  savedEnv = process.env.GITHUB_TOKEN;
  delete process.env.GITHUB_TOKEN;
  fake = await startFakeGithub({ user: { login: 'me' } });
  cfg = { githubClientId: 'cid', githubApi: fake.api, githubWeb: fake.web };
  github.configure(cfg);
  clock = fakeClock(1000000);
  saves = 0;
  login = ghlogin.create({ cfg, save: () => { saves++; }, clock });
});
afterEach(async () => {
  login.stop();
  await fake.close();
  if (savedEnv === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = savedEnv;
});

test('start asks for the code, pending twice, then the token logs in', async () => {
  fake.state.accessToken.push({ error: 'authorization_pending' }, { error: 'authorization_pending' }, { access_token: 'tok-1' });
  const p = await login.start();
  assert.strictEqual(p.userCode, 'ABCD-1234');
  assert.strictEqual(p.verificationUri, 'https://github.com/login/device');
  assert.strictEqual(p.expiresAt, 1000000 + 900e3);
  const req = fake.requests[0];
  assert.strictEqual(req.url, '/web/login/device/code');
  assert.strictEqual(req.body.client_id, 'cid');
  assert.strictEqual(req.body.scope, 'repo read:org workflow');
  assert.strictEqual(req.headers.accept, 'application/json');
  assert.strictEqual(login.status().pending.userCode, 'ABCD-1234');
  for (let i = 0; i < 3; i++) { clock.advance(5000); await settle(); }
  const s = login.status();
  assert.strictEqual(s.login, 'me');
  assert.strictEqual(s.source, 'login');
  assert.strictEqual(s.pending, null);
  assert.strictEqual(s.error, '');
  assert.strictEqual(cfg.githubToken, 'tok-1');
  assert.strictEqual(cfg.githubLogin, 'me');
  assert.strictEqual(saves, 1);
  const poll = fake.requests.find((r) => r.url === '/web/login/oauth/access_token');
  assert.strictEqual(poll.body.grant_type, 'urn:ietf:params:oauth:grant-type:device_code');
  assert.strictEqual(poll.body.device_code, 'dc-1');
  assert.strictEqual(polls(), 3);
});

test('slow_down delays the next poll by 5 s', async () => {
  fake.state.accessToken.push({ error: 'slow_down' }, { access_token: 'tok-2' });
  await login.start();
  clock.advance(5000); await settle();
  assert.strictEqual(polls(), 1);
  clock.advance(5000); await settle();
  assert.strictEqual(polls(), 1);
  clock.advance(5000); await settle();
  assert.strictEqual(polls(), 2);
  assert.strictEqual(login.status().login, 'me');
});

test('expired_token and access_denied end with their copy', async () => {
  fake.state.accessToken.push({ error: 'expired_token' });
  await login.start();
  clock.advance(5000); await settle();
  assert.strictEqual(login.status().error, 'GitHub login expired. Try again.');
  assert.strictEqual(login.status().pending, null);
  assert.strictEqual(clock.pending(), 0);
  fake.state.accessToken.push({ error: 'access_denied' });
  await login.start();
  assert.strictEqual(login.status().error, '');
  clock.advance(5000); await settle();
  assert.strictEqual(login.status().error, 'GitHub login was cancelled.');
  assert.strictEqual(login.status().pending, null);
  assert.strictEqual(cfg.githubToken, undefined);
  assert.strictEqual(saves, 0);
});

test('a network error retries at the next interval', async () => {
  fake.state.accessToken.push('destroy', { access_token: 'tok-3' });
  await login.start();
  clock.advance(5000); await settle();
  assert.strictEqual(login.status().error, '');
  assert.ok(login.status().pending);
  clock.advance(5000); await settle();
  assert.strictEqual(login.status().login, 'me');
  assert.strictEqual(cfg.githubToken, 'tok-3');
});

test('start twice makes one device-code request and returns the same code', async () => {
  const a = await login.start();
  const b = await login.start();
  assert.deepStrictEqual(a, b);
  assert.strictEqual(fake.requests.filter((r) => r.url === '/web/login/device/code').length, 1);
});

test('logout while pending stops polling and ignores a later grant', async () => {
  fake.state.accessToken.push({ access_token: 'late' });
  await login.start();
  login.logout();
  assert.strictEqual(login.status().pending, null);
  assert.strictEqual(clock.pending(), 0);
  clock.advance(60000); await settle();
  assert.strictEqual(polls(), 0);
  assert.ok(!cfg.githubToken);
  assert.strictEqual(login.status().login, '');
});

test('logout clears the saved token and login and saves', () => {
  cfg.githubToken = 'x'; cfg.githubLogin = 'me';
  login.logout();
  assert.ok(!cfg.githubToken);
  assert.ok(!cfg.githubLogin);
  assert.strictEqual(saves, 1);
  assert.strictEqual(login.status().source, '');
});

test('logout with an error keeps that error in status', () => {
  login.logout('GitHub login expired. Log in again.');
  assert.strictEqual(login.status().error, 'GitHub login expired. Log in again.');
});

test('an empty client ID rejects start and status.clientId is false', async () => {
  cfg.githubClientId = '';
  const l = ghlogin.create({ cfg, save() {}, clock });
  assert.strictEqual(l.status().clientId, false);
  await assert.rejects(l.start(), { message: 'GitHub login is not set up on this device' });
  assert.strictEqual(fake.requests.length, 0);
  l.stop();
});

test('status reports the env token source without a login', () => {
  process.env.GITHUB_TOKEN = 'envtok';
  const s = login.status();
  assert.strictEqual(s.source, 'env');
  assert.strictEqual(s.login, '');
  assert.strictEqual(s.clientId, true);
});

test('start() tags its errors with a status the page can show', async () => {
  const dead = http.createServer(() => {});
  await new Promise((r) => dead.listen(0, '127.0.0.1', r));
  const port = dead.address().port;
  await new Promise((r) => dead.close(r)); // nothing listens on this port now
  const c = { githubClientId: 'cid', githubWeb: 'http://127.0.0.1:' + port };
  github.configure(c);
  const l = ghlogin.create({ cfg: c, save() {} });
  await assert.rejects(l.start(), { status: 502, message: 'Could not reach GitHub. Check the connection and try again.' });
  const none = ghlogin.create({ cfg: {}, save() {} });
  github.configure({});
  await assert.rejects(none.start(), { status: 400, message: 'GitHub login is not set up on this device' });
});

test('a saved token without a login name gets the name from GitHub once', async () => {
  cfg.githubToken = 'seeded';
  assert.strictEqual(login.status().login, '');
  await login.fillLogin();
  assert.strictEqual(cfg.githubLogin, 'me');
  assert.strictEqual(saves, 1);
  assert.strictEqual(login.status().login, 'me');
  await login.fillLogin();
  assert.strictEqual(fake.requests.filter((r) => r.url === '/api/user').length, 1);
  assert.strictEqual(saves, 1);
});

test('status() starts the name lookup by itself; a rejected token is not logged out by it', async () => {
  cfg.githubToken = 'seeded';
  login.status();
  await settle();
  assert.strictEqual(cfg.githubLogin, 'me');
  const c = { githubToken: 'bad', githubApi: fake.api, githubWeb: fake.web };
  github.configure(c);
  fake.state.unauthorized = true;
  let n = 0;
  const l = ghlogin.create({ cfg: c, save: () => { n++; }, clock });
  await l.fillLogin();
  assert.strictEqual(c.githubToken, 'bad');
  assert.strictEqual(c.githubLogin, undefined);
  assert.strictEqual(n, 0);
  l.stop();
});
