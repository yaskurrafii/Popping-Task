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
let waiters = new Map(); // deviceId -> Set of open long-polls {res, timer}

function setNow(fn) { now = fn || (() => Date.now()); }

// Forget pending codes and lockout state (a fresh hub starts clean).
function reset() {
  releasePolls();
  codes = new Map(); fails = 0; lockedUntil = 0;
}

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
    maxConcurrent: 2, claudeOk: null, limit: null, removed: false, lastSeq: 0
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
  const w = waiters.get(device.id);
  if (w && w.size) return true;
  return !!device.lastSeenAt && (at === undefined ? now() : at) - device.lastSeenAt <= ONLINE_MS;
}

function publicList() {
  return list().filter((d) => !d.removed).map((d) => ({
    id: d.id, name: d.name, online: isOnline(d), lastSeenAt: d.lastSeenAt,
    running: store.db.tasks.filter((t) => t.deviceId === d.id && (t.status === 'doing' || t.status === 'paused')).length, claudeOk: d.claudeOk, limit: d.limit
  }));
}

function remove(id) {
  const d = list().find((x) => x.id === id && !x.removed);
  if (!d) throw httpError(404, 'Device not found');
  d.removed = true;
  d.tokenHash = '';
  const w = waiters.get(id);
  if (w) for (const p of Array.from(w)) finishPoll(id, p, []);
  if (store.db.commands) delete store.db.commands[id];
  store.save();
}

function get(id) {
  return list().find((x) => x.id === id) || null;
}

// ---------- command queue and long-poll ----------

function queue(deviceId) {
  if (!store.db.commands) store.db.commands = {};
  return store.db.commands[deviceId] || (store.db.commands[deviceId] = []);
}

function enqueue(deviceId, { type, taskId, payload }) {
  const command = { id: store.id('c'), type, taskId: taskId || null, payload: payload === undefined ? null : payload, at: now() };
  queue(deviceId).push(command);
  store.save();
  const w = waiters.get(deviceId);
  if (w) for (const p of Array.from(w)) finishPoll(deviceId, p, queue(deviceId));
  return command;
}

function finishPoll(deviceId, p, commands) {
  clearTimeout(p.timer);
  const w = waiters.get(deviceId);
  if (w) { w.delete(p); if (!w.size) waiters.delete(deviceId); }
  if (!p.res.writableEnded && !p.res.destroyed) {
    p.res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    p.res.end(JSON.stringify({ commands }));
  }
}

// Answer now if commands are pending, else hold the request open up to waitSec.
function pollCommands(device, req, res, waitSec) {
  const pending = queue(device.id);
  const secs = Math.max(0, Math.min(Number(waitSec) || 0, 25));
  const p = { res, timer: null };
  if (pending.length || !secs) { finishPoll(device.id, p, pending); return; }
  if (!waiters.has(device.id)) waiters.set(device.id, new Set());
  waiters.get(device.id).add(p);
  p.timer = setTimeout(() => finishPoll(device.id, p, []), secs * 1000);
  res.on('close', () => {
    clearTimeout(p.timer);
    const w = waiters.get(device.id);
    if (w) { w.delete(p); if (!w.size) waiters.delete(device.id); }
  });
}

// Answer every open long-poll (used when the hub shuts down).
function releasePolls() {
  for (const [id, w] of Array.from(waiters)) for (const p of Array.from(w)) finishPoll(id, p, []);
  waiters = new Map();
}

function ack(deviceId, ids) {
  if (!Array.isArray(ids) || !ids.length) return;
  const q = queue(deviceId);
  const keep = q.filter((c) => !ids.includes(c.id));
  if (keep.length !== q.length) { store.db.commands[deviceId] = keep; store.save(); }
}

module.exports = { enqueue, pollCommands, releasePolls, ack, setNow, reset, createPairCode, pair, authRunner, isOnline, publicList, remove, get };
