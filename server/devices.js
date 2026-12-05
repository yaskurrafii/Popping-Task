'use strict';
// Devices: pairing with one-time codes, runner token auth, online status.
const crypto = require('crypto');
const store = require('./store');

const CODE_TTL_MS = 10 * 60 * 1000;
const ONLINE_MS = 30 * 1000;
const MAX_FAILS = 5;
const LOCK_MS = 60 * 1000;

let now = () => Date.now();
let codes = new Map(); // code -> expiresAt
let fails = 0;
let lockedUntil = 0;

function setNow(fn) { now = fn || (() => Date.now()); }

// Forget pending codes and lockout state (a fresh hub starts clean).
function reset() { codes = new Map(); fails = 0; lockedUntil = 0; }

function hash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function list() {
  if (!store.db.devices) store.db.devices = [];
  return store.db.devices;
}

function createPairCode() {
  for (const [c, exp] of codes) if (exp <= now()) codes.delete(c);
  let code;
  do { code = String(crypto.randomInt(0, 1e8)).padStart(8, '0'); } while (codes.has(code));
  const expiresAt = now() + CODE_TTL_MS;
  codes.set(code, expiresAt);
  return { code, expiresAt };
}

function pair(code, name) {
  if (now() < lockedUntil) throw httpError(429, 'Too many wrong codes. Try again in a minute.');
  code = typeof code === 'string' ? code.trim() : '';
  const exp = codes.get(code);
  if (!exp || exp <= now()) {
    codes.delete(code);
    if (++fails >= MAX_FAILS) { lockedUntil = now() + LOCK_MS; fails = 0; }
    throw httpError(400, 'Invalid or expired pairing code');
  }
  codes.delete(code);
  fails = 0;
  name = typeof name === 'string' ? name.trim().slice(0, 40) : '';
  if (!name) name = 'Device ' + (list().length + 1);
  const token = crypto.randomBytes(32).toString('hex');
  const device = {
    id: store.id('d'), name, tokenHash: hash(token), createdAt: now(), lastSeenAt: null,
    maxConcurrent: 2, claudeOk: null, limit: null, removed: false
  };
  list().push(device);
  store.save();
  return { deviceId: device.id, token };
}

// Returns the device for a valid Bearer token, else null. Marks it seen.
function authRunner(req) {
  const m = /^Bearer\s+(\S+)$/i.exec(String((req.headers && req.headers.authorization) || ''));
  if (!m) return null;
  const h = Buffer.from(hash(m[1]));
  for (const d of list()) {
    if (d.removed || !d.tokenHash) continue;
    const dh = Buffer.from(d.tokenHash);
    if (dh.length === h.length && crypto.timingSafeEqual(dh, h)) {
      d.lastSeenAt = now();
      return d;
    }
  }
  return null;
}

function isOnline(device, at) {
  return !!device.lastSeenAt && (at === undefined ? now() : at) - device.lastSeenAt <= ONLINE_MS;
}

function publicList() {
  return list().filter((d) => !d.removed).map((d) => ({
    id: d.id, name: d.name, online: isOnline(d), lastSeenAt: d.lastSeenAt,
    running: 0, claudeOk: d.claudeOk, limit: d.limit
  }));
}

function remove(id) {
  const d = list().find((x) => x.id === id && !x.removed);
  if (!d) throw httpError(404, 'Device not found');
  d.removed = true;
  d.tokenHash = '';
  store.save();
}

module.exports = { setNow, reset, createPairCode, pair, authRunner, isOnline, publicList, remove };
