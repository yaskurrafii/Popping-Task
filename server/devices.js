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

// Trade a pairing code for a runner token. A runner that was paired before sends its old deviceId:
// it keeps that id (and so its folders and tasks), gets a new token, and is no longer removed.
function pair(code, name, deviceId) {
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
  return register(name, deviceId);
}

// Give a device a new token. A known deviceId keeps its id (and so its folders, boards and tasks)
// and is no longer removed; otherwise a new device is created.
function register(name, deviceId) {
  name = typeof name === 'string' ? name.trim().slice(0, 40) : '';
  const token = crypto.randomBytes(32).toString('hex');
  const known = typeof deviceId === 'string' && deviceId ? get(deviceId) : null;
  if (known) {
    Object.assign(known, { tokenHash: hash(token), removed: false, lastSeenAt: null });
    if (name) known.name = name;
    store.save();
    return { deviceId: known.id, token };
  }
  if (!name) name = 'Device ' + (list().length + 1);
  const device = {
    id: store.id('d'), name, tokenHash: hash(token), createdAt: now(), lastSeenAt: null,
    maxConcurrent: 2, claudeOk: null, limit: null, removed: false, lastSeq: 0
  };
  list().push(device);
  store.save();
  return { deviceId: device.id, token };
}

// The device a token belongs to, else null. Ignores removed devices; does not mark it seen.
function byToken(token) {
  if (typeof token !== 'string' || !token) return null;
  const h = Buffer.from(hash(token));
  for (const d of list()) {
    if (d.removed || !d.tokenHash) continue;
    const dh = Buffer.from(d.tokenHash);
    if (dh.length === h.length && crypto.timingSafeEqual(dh, h)) return d;
  }
  return null;
}

// Returns the device for a valid Bearer token, else null. Marks it seen.
function authRunner(req) {
  const m = /^Bearer\s+(\S+)$/i.exec(String((req.headers && req.headers.authorization) || ''));
  if (!m) return null;
  const d = byToken(m[1]);
  if (d) d.lastSeenAt = now();
  return d;
}

function isOnline(device, at) {
  const w = waiters.get(device.id);
  if (w && w.size) return true;
  return !!device.lastSeenAt && (at === undefined ? now() : at) - device.lastSeenAt <= ONLINE_MS;
}

function publicList() {
  return list().filter((d) => !d.removed).map((d) => ({
    id: d.id, name: d.name, online: isOnline(d), lastSeenAt: d.lastSeenAt, maxConcurrent: d.maxConcurrent || 1,
    running: store.db.tasks.filter((t) => t.deviceId === d.id && (t.status === 'doing' || t.status === 'paused')).length, claudeOk: d.claudeOk, limit: d.limit
  }));
}

function remove(id) {
  const d = list().find((x) => x.id === id && !x.removed);
  if (!d) throw httpError(404, 'Device not found');
  d.removed = true;
  d.tokenHash = '';
  codes.clear(); // whoever has the device may have seen one
  const w = waiters.get(id);
  if (w) for (const p of Array.from(w)) finishPoll(id, p, []);
  if (store.db.commands) delete store.db.commands[id];
  // Its running tasks cannot report back any more: stop them so folders and boards can be deleted.
  for (const t of store.db.tasks) {
    if (t.deviceId !== id || (t.status !== 'doing' && t.status !== 'paused')) continue;
    Object.assign(t, { status: 'failed', error: 'Device removed', pause: null, question: null });
    delete t.dispatchedAt;
  }
  store.save();
}

// Give the boards, folders and tasks of a removed or offline device to another device. Tasks that were
// running there stop (Retry starts them on the new device). An offline device may still be working on
// them: the first command it gets when it is back tells it to let go. A removed one is refused anyway.
function moveTo(fromId, toId) {
  const from = get(fromId);
  if (!from) throw httpError(404, 'Device not found');
  const to = typeof toId === 'string' ? get(toId) : null;
  if (!to || to.removed) throw httpError(400, 'Pick a device to move to');
  if (to.id === from.id) throw httpError(400, 'Pick another device');
  if (!from.removed && isOnline(from)) throw httpError(409, from.name + ' is online. Remove it or wait until it is offline');
  let boards = 0, folders = 0;
  const taskIds = [];
  for (const b of store.db.boards) if (b.deviceId === from.id) { b.deviceId = to.id; boards++; }
  for (const f of store.db.folders) if (f.deviceId === from.id) { f.deviceId = to.id; folders++; }
  for (const t of store.db.tasks) {
    if (t.deviceId !== from.id) continue;
    t.deviceId = to.id;
    taskIds.push(t.id);
    delete t.dispatchedAt;
    if (t.status === 'doing' || t.status === 'paused') {
      Object.assign(t, { status: 'failed', error: 'Moved from ' + from.name + '. Click Retry to run it on ' + to.name, pause: null, question: null });
    }
  }
  if (taskIds.length && !from.removed) {
    const keep = queue(from.id).filter((c) => !taskIds.includes(c.taskId));
    store.db.commands[from.id] = keep;
    enqueue(from.id, { type: 'release', payload: { taskIds } });
  }
  store.save();
  return { boards, folders, tasks: taskIds.length };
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
  if (w) for (const p of Array.from(w)) finishPoll(deviceId, p, pendingFor(deviceId, p.skip));
  return command;
}

// Queued commands minus those the runner says it is still handling.
function pendingFor(deviceId, skip) {
  const q = queue(deviceId);
  return skip && skip.size ? q.filter((c) => !skip.has(c.id)) : q;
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
// skip: ids of commands the runner already has (still being handled, not acked yet).
function pollCommands(device, req, res, waitSec, skip) {
  const p = { res, timer: null, skip: new Set(skip || []) };
  const pending = pendingFor(device.id, p.skip);
  const secs = Math.max(0, Math.min(Number(waitSec) || 0, 25));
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

module.exports = { httpError, enqueue, pollCommands, releasePolls, ack, setNow, reset, createPairCode, pair, register, byToken, authRunner, isOnline, publicList, remove, moveTo, get };
