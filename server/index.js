'use strict';
// Taskpilot server: serves the board UI, a JSON API, and a live event stream.
const http = require('http');
const fs = require('fs');
const path = require('path');

const { readEnv } = require('../shared/env');

const ROOT = path.join(__dirname, '..');
// Before the modules below are loaded. What is already set in the environment wins.
if (require.main === module) {
  for (const [key, value] of Object.entries(readEnv(path.join(ROOT, '.env')))) {
    if (!(key in process.env)) process.env[key] = value;
  }
}

const store = require('./store');

const { createAuth } = require('./auth');
const devices = require('./devices');
const { applyEvent, waitForFolderResult, clearFolderWaiters } = require('./events');
const scheduler = require('./scheduler');
const boards = require('./boards');
const { resolveStatic, contentType } = require('../shared/static');
const { DEVICE_REFUSED } = require('../shared/protocol');

const WEB = path.join(ROOT, 'web');

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function bad(msg) { return new HttpError(400, msg); }

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

async function readBody(req) {
  let s = '';
  for await (const chunk of req) {
    s += chunk;
    if (s.length > 1e6) throw new HttpError(413, 'Request too large');
  }
  // The body can arrive long after the request was let in: the device may be removed by now.
  if (req.viewer && !accessValid(req)) throw new HttpError(401, req.viewer.role === 'device' ? DEVICE_REFUSED : 'Log in first');
  if (!s) return {};
  let parsed;
  try { parsed = JSON.parse(s); } catch (e) { throw bad('Invalid JSON'); }
  return parsed && typeof parsed === 'object' ? parsed : {};
}

// The request target as a URL on a fixed host. It is only ever a path: "//api/state" is that path,
// not "/state" on a host "api". Targets that are no valid URL reference or no path get a 400.
function parseTarget(target) {
  if (!target.startsWith('/') || !URL.canParse(target, 'http://localhost')) throw bad('Bad request target');
  return new URL('http://localhost' + target);
}

function str(v, max) {
  return typeof v === 'string' ? v.trim().slice(0, max || 500) : '';
}

// ---------- state ----------

function publicState(viewer) {
  return Object.assign({ viewer: viewer || null }, stateBody());
}

// The state every viewer gets (no viewer field).
function stateBody() {
  const db = store.db;
  const now = Date.now();
  return {
    now,
    folders: db.folders.map((f) => {
      const d = f.deviceId && devices.get(f.deviceId);
      return d && d.removed ? Object.assign({}, f, { deviceRemoved: true }) : f;
    }),
    boards: db.boards.map(boards.view),
    devices: devices.publicList(),
    tasks: db.tasks.map((t) => Object.assign({}, t, {
      waiting: scheduler.waitingNote(t, now),
      worktrees: (t.worktrees || []).map((w) => ({
        label: w.label, slug: w.slug, base: w.base, pushed: !!w.pushed, committed: !!w.committed,
        prNumber: w.prNumber || null, prUrl: w.prUrl || null, compareUrl: w.compareUrl || null,
        merged: !!w.merged, error: w.error || null
      }))
    })),
    running: db.tasks.filter((t) => t.status === 'doing' || t.status === 'paused').map((t) => t.id),
    config: {
      stuckAfterSec: parseInt(process.env.STUCK_AFTER_SEC || '180', 10) || 180
    }
  };
}

const clients = new Map(); // SSE response -> the request that opened it

// Is the access of a request that was let in still valid (device not removed or re-paired, session alive)?
function accessValid(req) {
  if (req.viewer.role === 'device') {
    const d = devices.byToken(String(req.headers['x-taskpilot-device']));
    return !!d && d.id === req.viewer.deviceId;
  }
  return !hubAuth || hubAuth.check(req);
}

// End every stream whose access is no longer valid. Nothing is written to it.
function sweepClients() {
  for (const [res, req] of Array.from(clients)) {
    if (accessValid(req)) continue;
    clients.delete(res);
    res.end();
  }
}
let broadcastTimer = null;
function broadcast() {
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    sweepClients();
    if (!clients.size) return;
    // The state can be large: stringify it once, then put each distinct viewer in front of it.
    const rest = JSON.stringify(stateBody()).slice(1);
    const byViewer = new Map();
    for (const [res, req] of clients) {
      const key = JSON.stringify(req.viewer);
      if (!byViewer.has(key)) byViewer.set(key, 'event: state\ndata: {"viewer":' + key + ',' + rest + '\n\n');
      res.write(byViewer.get(key));
    }
  }, 200);
}
store.bus.on('change', broadcast);

// ---------- folders ----------

function samePath(a, b) {
  const n = (p) => path.resolve(p).toLowerCase();
  return n(a) === n(b);
}

function uniqueFolderName(base) {
  let name = base;
  let n = 2;
  while (store.db.folders.some((f) => f.name.toLowerCase() === name.toLowerCase())) name = base + '-' + n++;
  return name;
}

let folderTimeoutMs = 180000;
let folderTimeoutLongMs = 15 * 60 * 1000; // a clone, or a fork and a clone
let hubAuth = null; // the running hub's auth (routes are module-level)

// "owner/name", with no part that is only dots.
const validSlug = (s) => typeof s === 'string' && /^[\w.-]+\/[\w.-]+$/.test(s) && !s.split('/').some((x) => /^\.+$/.test(x));

// Ask the device's runner to inspect/clone the folder, then record what it reports.
// github: "owner/name" to add a GitHub repo (cloned, or forked and cloned, by the runner).
async function addFolder(deviceId, input, github) {
  const d = devices.get(deviceId);
  input = str(input, 1000).replace(/^"(.*)"$/, '$1');
  if (github !== undefined && github !== null && github !== '') {
    if (!validSlug(github)) throw bad('Pick a GitHub repo as owner/name');
  } else {
    github = '';
    if (!input) throw bad('Enter a folder path or a GitHub URL');
  }
  if (!devices.isOnline(d)) throw new HttpError(409, d.name + ' is offline');
  const reqId = store.id('r');
  const long = github || /^(https?:\/\/|git@|ssh:\/\/)/i.test(input);
  const answer = waitForFolderResult(d.id, reqId, long ? folderTimeoutLongMs : folderTimeoutMs);
  const payload = { reqId, input };
  if (github) payload.github = github;
  devices.enqueue(d.id, { type: 'addFolder', payload });
  const res = await answer;
  if (res.error) throw bad(String(res.error));
  const info = res.folder;
  if (!info || typeof info.path !== 'string' || !info.path) throw bad('The device sent an invalid folder answer');
  const found = store.db.folders.find((f) => f.deviceId === d.id && samePath(f.path, info.path));
  if (found) return found;
  const folder = {
    id: store.id('f'),
    name: uniqueFolderName(str(info.name, 60) || path.basename(info.path) || 'folder'),
    deviceId: d.id,
    path: info.path.slice(0, 1000),
    repoRoot: str(info.repoRoot, 1000),
    remote: str(info.remote, 1000),
    slug: str(info.slug, 200),
    defaultBranch: str(info.defaultBranch, 200),
    addedAt: Date.now()
  };
  // Only which repo it is a fork of: the login and the token stay on the device.
  if (info.github && typeof info.github === 'object') folder.github = { fork: str(info.github.fork, 200) };
  store.db.folders.push(folder);
  store.save();
  return folder;
}

function validFolderIds(ids) {
  if (!Array.isArray(ids)) return [];
  return Array.from(new Set(ids.filter((id) => store.folder(id))));
}

// Folder ids for a board of the viewing device: all of them must be this device's own folders.
function ownFolderIds(viewer, ids) {
  const folderIds = validFolderIds(ids);
  if (folderIds.some((id) => store.folder(id).deviceId !== viewer.deviceId)) throw bad('Pick folders from this device');
  return folderIds;
}

// ---------- routes ----------

const routes = [];
function route(method, pattern, handler) { routes.push({ method, pattern, handler }); }

function getTask(id) {
  const t = store.task(id);
  if (!t) throw new HttpError(404, 'Task not found');
  return t;
}

route('GET', /^\/api\/state$/, (req) => publicState(req.viewer));

route('GET', /^\/api\/events$/, (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  res.write('event: state\ndata: ' + JSON.stringify(publicState(req.viewer)) + '\n\n');
  clients.set(res, req);
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => { clearInterval(ping); clients.delete(res); });
  return undefined;
});

route('POST', /^\/api\/folders$/, async (req) => {
  boards.requireOwner(req.viewer, req.viewer.deviceId);
  const body = await readBody(req);
  return { folder: await addFolder(req.viewer.deviceId, body.input, body.github) };
});

route('PATCH', /^\/api\/folders\/([\w-]+)$/, async (req, res, m) => {
  const f = store.folder(m[1]);
  if (!f) throw new HttpError(404, 'Folder not found');
  boards.requireOwner(req.viewer, f.deviceId);
  const body = await readBody(req);
  const name = str(body.name, 60);
  if (name) f.name = name;
  store.save();
  return { folder: f };
});

route('DELETE', /^\/api\/folders\/([\w-]+)$/, (req, res, m) => {
  const f = store.folder(m[1]);
  if (!f) throw new HttpError(404, 'Folder not found');
  const owner = f.deviceId && devices.get(f.deviceId);
  if (!(owner && owner.removed)) boards.requireOwner(req.viewer, f.deviceId);
  const busy = store.db.tasks.some((t) => (t.status === 'doing' || t.status === 'paused') && (t.folderIds || []).includes(f.id));
  if (busy) throw bad('An agent is working in this folder right now');
  store.db.folders.splice(store.db.folders.indexOf(f), 1);
  for (const b of store.db.boards) b.folderIds = b.folderIds.filter((id) => id !== f.id);
  store.save();
  return { ok: true };
});

route('POST', /^\/api\/boards$/, async (req) => {
  boards.requireOwner(req.viewer, req.viewer.deviceId);
  const body = await readBody(req);
  const name = str(body.name, 60);
  if (!name) throw bad('Give the board a name');
  const folderIds = ownFolderIds(req.viewer, body.folderIds);
  if (!folderIds.length) throw bad('Pick at least one folder');
  const board = { id: store.id('b'), name, deviceId: req.viewer.deviceId, folderIds, createdAt: Date.now() };
  store.db.boards.push(board);
  store.save();
  return { board };
});

route('PATCH', /^\/api\/boards\/([\w-]+)$/, async (req, res, m) => {
  const b = store.board(m[1]);
  if (!b) throw new HttpError(404, 'Board not found');
  boards.requireOwner(req.viewer, b.deviceId);
  const body = await readBody(req);
  const name = body.name === undefined ? b.name : str(body.name, 60);
  if (!name) throw bad('Give the board a name');
  const folderIds = body.folderIds === undefined ? b.folderIds : ownFolderIds(req.viewer, body.folderIds);
  b.name = name;
  b.folderIds = folderIds;
  store.save();
  return { board: b };
});

route('DELETE', /^\/api\/boards\/([\w-]+)$/, (req, res, m) => {
  const b = store.board(m[1]);
  if (!b) throw new HttpError(404, 'Board not found');
  const owner = b.deviceId && devices.get(b.deviceId);
  if (!(owner && owner.removed)) boards.requireOwner(req.viewer, b.deviceId);
  if (store.db.tasks.some((t) => t.boardId === b.id && t.status === 'doing')) throw bad('An agent is still working on this board');
  for (const t of store.db.tasks.filter((x) => x.boardId === b.id)) removeTask(t);
  store.db.boards.splice(store.db.boards.indexOf(b), 1);
  store.save();
  return { ok: true };
});

route('POST', /^\/api\/tasks$/, async (req) => {
  const body = await readBody(req);
  const b = store.board(body.boardId);
  if (!b) throw bad('Board not found');
  const title = str(body.title, 4000);
  if (!title) throw bad('Describe the task first');
  const owner = b.deviceId && devices.get(b.deviceId);
  if (!owner) throw bad('Needs a device');
  if (owner.removed) throw bad('Device removed');
  let folderIds = validFolderIds(body.folderIds).filter((id) => b.folderIds.includes(id));
  if (!folderIds.length) folderIds = b.folderIds.slice();
  if (!folderIds.length) throw bad('Connect a folder to this board first');
  if (!devices.isOnline(owner)) throw new HttpError(409, owner.name + ' is offline');
  const model = ['default', 'opus', 'sonnet', 'haiku'].includes(body.model) ? body.model : 'default';
  const firstLine = title.split('\n')[0].slice(0, 140);
  const t = {
    id: store.id('t'),
    key: 'T-' + store.db.nextTask++,
    boardId: b.id,
    title: firstLine,
    details: title.length > firstLine.length ? title : '',
    folderIds,
    deviceId: owner.id,
    model,
    agent: 'claude',
    status: 'queue',
    createdAt: Date.now(),
    log: []
  };
  store.db.tasks.push(t);
  store.log(t, 'Start', 'Task created and queued for Claude Code');
  setImmediate(() => scheduler.tick());
  return { task: { id: t.id, key: t.key } };
});

// Actions the hub forwards to the task's device runner as a command of the same name.
const FORWARD = {
  retry: () => ({}),
  nudge: () => ({}),
  requeue: () => ({}),
  approve: () => ({}),
  resume: () => ({}),
  answer: (body) => {
    const text = str(body.text, 2000);
    if (!text) throw bad('Write an answer first');
    return { text };
  },
  changes: (body) => {
    const text = str(body.text, 4000);
    if (!text) throw bad('Describe the changes first');
    return { text };
  }
};

// Hub-side state checks (the runner only sees commands, so the hub must refuse impossible ones).
const GUARDS = {
  start: (t) => t.status === 'queue' || 'Only queued tasks can be started',
  retry: (t) => t.status === 'failed' || 'Only stopped tasks can be retried',
  nudge: (t) => t.status === 'doing' || 'The agent is not working on this task',
  approve: (t) => t.status === 'review' || 'Only tasks in review can be approved',
  changes: (t) => t.status === 'review' || 'Only tasks in review can get change requests',
  answer: (t) => !!t.question || 'There is no open question on this task',
  resume: (t) => t.status === 'paused' || 'This task is not paused',
  requeue: (t) => (t.status !== 'done' && t.status !== 'review') || 'Finished tasks cannot be requeued'
};

function taskDevice(t) {
  const d = t.deviceId && devices.get(t.deviceId);
  if (!d) throw bad('Needs a device');
  if (d.removed) throw bad('Device removed');
  if (!devices.isOnline(d)) throw new HttpError(409, d.name + ' is offline');
  return d;
}

route('POST', /^\/api\/tasks\/([\w-]+)\/(\w+)$/, async (req, res, m) => {
  const t = getTask(m[1]);
  const name = m[2];
  if (name !== 'start' && !FORWARD[name]) throw new HttpError(404, 'Unknown action');
  const body = await readBody(req);
  const payload = name === 'start' ? null : FORWARD[name](body);
  const ok = GUARDS[name](t);
  if (ok !== true) throw bad(ok);
  if (name === 'start' || name === 'retry' || name === 'requeue') {
    const foreign = boards.foreignTask(t);
    if (foreign) throw bad(foreign);
  }
  const d = taskDevice(t);
  if (name === 'start') {
    t.hold = false;
    delete t.dispatchedAt;
    store.save();
    scheduler.tick();
  } else {
    devices.enqueue(d.id, { type: name, taskId: t.id, payload: Object.assign({}, payload, { task: scheduler.taskSnapshot(t) }) });
  }
  return { ok: true };
});

function removeTask(t) {
  const task = scheduler.taskSnapshot(t); // taken while the task's folders are still known
  const i = store.db.tasks.indexOf(t);
  if (i >= 0) store.db.tasks.splice(i, 1);
  const d = t.deviceId && devices.get(t.deviceId);
  if (d && !d.removed) devices.enqueue(d.id, { type: 'delete', taskId: t.id, payload: { task } });
  store.save();
}

route('DELETE', /^\/api\/tasks\/([\w-]+)$/, (req, res, m) => {
  removeTask(getTask(m[1]));
  return { ok: true };
});

// A code works without the token of the device that asked for it, so it would still work after that
// device was removed.
route('POST', /^\/api\/devices\/pair-code$/, (req) => {
  if (req.viewer.role !== 'remote') throw new HttpError(403, 'Create pairing codes on the hub page');
  return devices.createPairCode();
});

route('GET', /^\/api\/devices$/, () => devices.publicList());

route('DELETE', /^\/api\/devices\/([\w-]+)$/, (req, res, m) => {
  devices.remove(m[1]);
  sweepClients();
  return { ok: true };
});

// Hand the folders and tasks of a removed or offline device to another device.
route('POST', /^\/api\/devices\/([\w-]+)\/move-to$/, async (req, res, m) => {
  const body = await readBody(req);
  const moved = devices.moveTo(m[1], body.targetDeviceId);
  scheduler.tick();
  return Object.assign({ ok: true }, moved);
});

// Runner endpoints authenticate with a device token, not the session cookie.
route('POST', /^\/runner\/pair$/, async (req) => {
  const body = await readBody(req);
  const out = devices.pair(body.code, body.name, body.deviceId);
  sweepClients();
  scheduler.migrateOnPair(devices.get(out.deviceId));
  return out;
});

// Pair with the hub password instead of a code (same rate limit as /api/login).
route('POST', /^\/runner\/pair-login$/, async (req) => {
  const body = await readBody(req);
  if (!hubAuth.passwordSet) throw bad('Set HUB_PASSWORD on the hub first');
  hubAuth.verify(body.password);
  const out = devices.register(body.name, body.deviceId);
  sweepClients();
  scheduler.migrateOnPair(devices.get(out.deviceId));
  return out;
});

route('GET', /^\/runner\/ping$/, (req) => {
  const device = devices.authRunner(req);
  if (!device) throw new HttpError(401, DEVICE_REFUSED);
  return { ok: true, deviceId: device.id };
});

route('GET', /^\/runner\/commands$/, (req, res) => {
  const device = devices.authRunner(req);
  if (!device) throw new HttpError(401, DEVICE_REFUSED);
  const q = parseTarget(req.url).searchParams;
  // Commands the runner is still handling (not acked yet) are left out, so the poll can wait.
  const skip = String(q.get('skip') || '').split(',').filter(Boolean).slice(0, 500);
  devices.pollCommands(device, req, res, q.get('wait'), skip);
  return undefined;
});

route('POST', /^\/runner\/events$/, async (req) => {
  if (!devices.authRunner(req)) throw new HttpError(401, DEVICE_REFUSED);
  const body = await readBody(req);
  const device = devices.authRunner(req); // again: it may have been removed while the body arrived
  if (!device) throw new HttpError(401, DEVICE_REFUSED);
  let changed = false;
  // A new outbox (lost or corrupted on the device) numbers its events from 1 again.
  if (typeof body.epoch === 'string' && body.epoch && body.epoch.length <= 100 && body.epoch !== device.epoch) {
    if (device.epoch) device.lastSeq = 0;
    device.epoch = body.epoch;
    changed = true;
  }
  for (const ev of Array.isArray(body.events) ? body.events : []) {
    if (!ev || !Number.isInteger(ev.seq) || ev.seq <= (device.lastSeq || 0)) continue;
    try { applyEvent(device, ev); } catch (e) { console.error('[events] failed to apply ' + ev.type + ':', e.message); }
    device.lastSeq = ev.seq;
    changed = true;
  }
  devices.ack(device.id, body.ack);
  if (changed) { store.save(); scheduler.tick(); }
  // On disk before the runner is told it may forget these events (a power cut must not lose them).
  if (changed || (Array.isArray(body.ack) && body.ack.length)) store.flush();
  return { ackSeq: device.lastSeq || 0 };
});

// ---------- server ----------

function serveStatic(req, res, pathname) {
  const file = resolveStatic(WEB, pathname);
  if (!file) return false;
  res.writeHead(200, { 'Content-Type': contentType(file), 'Cache-Control': 'no-cache', 'X-Frame-Options': 'DENY' });
  // A read error comes later, outside the request handler's try.
  fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  return true;
}

function isLoopback(host) {
  return host === 'localhost' || host === '::1' || host === '[::1]' || /^127\./.test(host);
}

const LOCAL_HOST_HEADER = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i;

// Checks before any route runs:
// - Without a password the hub is for this PC only. Other Host names (DNS rebinding) and requests
//   relayed by `tailscale serve` (they carry Tailscale-User-Login) are refused.
// - State-changing calls must be JSON, which a plain HTML form or a "simple" cross-site request
//   cannot send (CSRF).
function checkRequest(req, url, password) {
  if (!password) {
    if (!LOCAL_HOST_HEADER.test(String(req.headers.host || ''))) {
      throw new HttpError(403, 'This hub has no HUB_PASSWORD, so it only answers on localhost');
    }
    if (req.headers['tailscale-user-login'] !== undefined) {
      throw new HttpError(403, 'Set HUB_PASSWORD before publishing the hub with tailscale serve');
    }
  }
  const changes = req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE' || req.method === 'PUT';
  if (changes && (url.pathname.startsWith('/api/') || url.pathname.startsWith('/runner/'))) {
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') throw new HttpError(415, 'Send the request as application/json');
  }
}

// Who is calling /api/*. The device header is judged alone (a cookie does not rescue a bad token).
// Bearer tokens are for /runner/* only. null means not logged in.
function viewerOf(req, auth) {
  const token = req.headers['x-taskpilot-device'];
  if (token !== undefined) {
    const d = devices.byToken(String(token));
    if (!d) throw new HttpError(401, DEVICE_REFUSED);
    return { role: 'device', deviceId: d.id };
  }
  return auth.check(req) ? { role: 'remote', deviceId: null } : null;
}

async function createHub(opts) {
  opts = opts || {};
  const dataDir = opts.dataDir;
  const port = opts.port === undefined ? 0 : opts.port;
  const host = opts.host || '127.0.0.1';
  const password = opts.password === undefined ? (process.env.HUB_PASSWORD || '') : (opts.password || '');
  if (!isLoopback(host) && !password) throw new Error('Set HUB_PASSWORD before listening on ' + host);

  const auth = createAuth(password);
  hubAuth = auth;
  folderTimeoutMs = opts.folderTimeoutMs || 180000;
  folderTimeoutLongMs = opts.folderTimeoutLongMs || 15 * 60 * 1000;

  const server = http.createServer(async (req, res) => {
    try {
      const url = parseTarget(req.url);
      checkRequest(req, url, password);
      if (req.method === 'POST' && url.pathname === '/api/login') {
        return sendJson(res, 200, auth.login(req, res, await readBody(req)));
      }
      if (req.method === 'POST' && url.pathname === '/api/logout') {
        auth.logout(req, res);
        sweepClients();
        return sendJson(res, 200, { ok: true });
      }
      if (url.pathname.startsWith('/api/')) {
        req.viewer = viewerOf(req, auth);
        if (req.method === 'GET' && url.pathname === '/api/me') {
          const v = req.viewer;
          return sendJson(res, 200, { authed: !!v, passwordSet: !!password, role: v ? v.role : null, deviceId: v ? v.deviceId : null });
        }
        if (!req.viewer) throw new HttpError(401, 'Log in first');
      }
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.pattern.exec(url.pathname);
        if (!m) continue;
        const out = await r.handler(req, res, m);
        if (out !== undefined) sendJson(res, 200, out);
        return;
      }
      if (req.method === 'GET' && serveStatic(req, res, url.pathname)) return;
      throw new HttpError(404, 'Not found');
    } catch (e) {
      const status = e.status || 500;
      if (status === 500) console.error(e);
      if (!res.headersSent) sendJson(res, status, { error: e.message || 'Server error' });
      else res.end();
    }
  });

  store.load(dataDir);
  devices.reset();
  boards.assignOwners();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const actualPort = server.address().port;
  store.save();

  // Time passing changes what clients should show (a device goes offline, a limit ends) without any
  // store change, so push the state when a device's online flag or a task's waiting note flips.
  const liveSig = () => {
    const at = Date.now();
    return JSON.stringify([devices.publicList().map((d) => [d.id, d.online]), store.db.tasks.map((t) => scheduler.waitingNote(t, at))]);
  };
  let lastSig = liveSig();
  const watchTimer = setInterval(() => {
    sweepClients(); // sessions expire without any request
    const sig = liveSig();
    if (sig !== lastSig) { lastSig = sig; broadcast(); }
  }, opts.watchMs || 5000);
  watchTimer.unref();

  const urlHost = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
  return {
    url: 'http://' + (urlHost.includes(':') ? '[' + urlHost + ']' : urlHost) + ':' + actualPort,
    store,
    async close() {
      clearInterval(watchTimer);
      clearTimeout(broadcastTimer);
      broadcastTimer = null;
      clearFolderWaiters();
      devices.releasePolls();
      for (const c of clients.keys()) c.end();
      clients.clear();
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      try { store.flush(); } catch (e) { /* ignore */ }
    }
  };
}

module.exports = { createHub };

if (require.main === module) {
  const PORT = parseInt(process.env.PORT || '4321', 10);
  const HOST = process.env.HOST || '127.0.0.1';
  createHub({ port: PORT, host: HOST }).then(() => {
    console.log('Taskpilot is running at http://localhost:' + PORT);
    setInterval(() => scheduler.tick(), 2000);
    const exit = () => {
      try { store.flush(); } catch (e) { /* ignore */ }
      process.exit(0);
    };
    process.on('SIGINT', exit);
    process.on('SIGTERM', exit);
  }).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
