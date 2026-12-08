'use strict';
// Password login with in-memory cookie sessions.
const crypto = require('crypto');

const COOKIE = 'tp_session';
const MAX_AGE_SEC = 30 * 24 * 3600;
const MAX_FAILS = 10; // wrong passwords allowed per FAIL_WINDOW_MS
const FAIL_WINDOW_MS = 60 * 1000;

function digest(s) {
  return crypto.createHash('sha256').update(String(s)).digest();
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function createAuth(password) {
  const sessions = new Map(); // token -> expiry ms
  let fails = []; // times of recent wrong passwords
  const secure = (req) => String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  const cookie = (req, value, maxAge) =>
    COOKIE + '=' + value + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + maxAge + (secure(req) ? '; Secure' : '');

  return {
    passwordSet: !!password,
    // Throws 401 (wrong) or 429 (too many wrong). Login and pair-login both go through it.
    verify(given) {
      const now = Date.now();
      fails = fails.filter((at) => now - at < FAIL_WINDOW_MS);
      if (fails.length >= MAX_FAILS) {
        const err = new Error('Too many wrong passwords. Try again in a minute.');
        err.status = 429;
        throw err;
      }
      given = typeof given === 'string' ? given : '';
      if (!password || !crypto.timingSafeEqual(digest(given), digest(password))) {
        fails.push(now);
        const err = new Error('Wrong password');
        err.status = 401;
        throw err;
      }
    },
    login(req, res, body) {
      this.verify(body && body.password);
      const token = crypto.randomBytes(32).toString('hex');
      sessions.set(token, Date.now() + MAX_AGE_SEC * 1000);
      res.setHeader('Set-Cookie', cookie(req, token, MAX_AGE_SEC));
      return { ok: true };
    },
    check(req) {
      if (!password) return true;
      const token = parseCookies(req)[COOKIE];
      const exp = token && sessions.get(token);
      if (!exp) return false;
      if (exp < Date.now()) { sessions.delete(token); return false; }
      return true;
    },
    logout(req, res) {
      const token = parseCookies(req)[COOKIE];
      if (token) sessions.delete(token);
      res.setHeader('Set-Cookie', cookie(req, '', 0));
    }
  };
}

module.exports = { createAuth };
