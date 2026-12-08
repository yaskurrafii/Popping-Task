'use strict';
// Applies runner events to hub state.
const store = require('./store');
const boards = require('./boards');
const { RUNNER_TASK_FIELDS, STATUSES } = require('../shared/protocol');

// Pending addFolder requests: reqId -> {deviceId, resolve, timer}. The folder.result event settles them.
const folderWaiters = new Map();

function waitForFolderResult(deviceId, reqId, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      folderWaiters.delete(reqId);
      reject(Object.assign(new Error('The device did not answer in time'), { status: 504 }));
    }, ms);
    folderWaiters.set(reqId, { deviceId, resolve, timer });
  });
}

// Drop every pending request (hub shutdown); their promises are abandoned, not settled.
function clearFolderWaiters() {
  for (const w of folderWaiters.values()) clearTimeout(w.timer);
  folderWaiters.clear();
}

// ---------- sanitizing what runners send ----------
// A runner is trusted with its own tasks' state, not with the UI: every field is checked for type
// and size here, so a broken or hostile runner cannot inject markup or break rendering.

const PAUSE_KINDS = ['limit', 'network', 'offline'];
const DROP = undefined;

function num(v) {
  if (v === null) return null;
  return typeof v === 'number' && Number.isFinite(v) ? v : DROP;
}
function text(v, max) {
  if (v === null) return null;
  return typeof v === 'string' ? v.slice(0, max) : DROP;
}
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// {id, text, why, options (up to 6 strings), at}, null to close it; anything else is dropped.
function cleanQuestion(q) {
  if (q === null) return null;
  if (!isObj(q) || typeof q.text !== 'string') return DROP;
  const out = { id: typeof q.id === 'string' ? q.id.slice(0, 64) : '', text: q.text.slice(0, 2000), why: typeof q.why === 'string' ? q.why.slice(0, 2000) : '' };
  if (q.options !== undefined && !Array.isArray(q.options)) return DROP;
  if ((q.options || []).some((o) => typeof o !== 'string')) return DROP;
  out.options = (q.options || []).slice(0, 6).map((o) => o.slice(0, 300));
  out.at = num(q.at) || Date.now();
  return out;
}

function cleanTodos(v) {
  if (v === null) return null;
  if (!Array.isArray(v)) return DROP;
  if (v.some((x) => !isObj(x) || typeof x.text !== 'string' || typeof x.status !== 'string')) return DROP;
  return v.slice(0, 100).map((x) => ({ text: x.text.slice(0, 500), status: x.status.slice(0, 20) }));
}

function cleanPause(v) {
  if (v === null) return null;
  if (!isObj(v) || !PAUSE_KINDS.includes(v.kind)) return DROP;
  const until = num(v.until);
  if (until === DROP && v.until !== undefined) return DROP;
  if (v.note !== undefined && typeof v.note !== 'string') return DROP;
  return { kind: v.kind, until: until === DROP ? null : until, note: (v.note || '').slice(0, 300) };
}

const WT_TEXT = ['repoRoot', 'path', 'slug', 'base', 'label', 'prUrl', 'compareUrl', 'error'];
const WT_BOOL = ['pushed', 'committed', 'merged'];
function cleanWorktrees(v) {
  if (v === null) return null;
  if (!Array.isArray(v)) return DROP;
  return v.filter(isObj).slice(0, 20).map((w) => {
    const out = {};
    for (const k of WT_TEXT) if (typeof w[k] === 'string') out[k] = w[k].slice(0, 1000);
    for (const k of WT_BOOL) if (typeof w[k] === 'boolean') out[k] = w[k];
    if (Number.isInteger(w.prNumber) && w.prNumber > 0) out.prNumber = w.prNumber;
    if (Array.isArray(w.folders)) {
      out.folders = w.folders.filter(isObj).slice(0, 50).map((f) => ({
        id: String(f.id || '').slice(0, 64), name: String(f.name || '').slice(0, 200), rel: String(f.rel || '').slice(0, 1000)
      }));
    }
    return out;
  });
}

const CLEAN = {
  status: (v) => (STATUSES.includes(v) ? v : DROP),
  progress: (v) => { const n = num(v); return typeof n === 'number' ? Math.max(0, Math.min(100, n)) : n; },
  todos: cleanTodos,
  question: cleanQuestion,
  summary: (v) => text(v, 20000),
  costUsd: num,
  error: (v) => text(v, 2000),
  branch: (v) => text(v, 200),
  worktrees: cleanWorktrees,
  startedAt: num,
  finishedAt: num,
  doneAt: num,
  lastActivityAt: num,
  pause: cleanPause,
  hold: (v) => (typeof v === 'boolean' || v === null ? v : DROP)
};

function cleanPatch(raw) {
  const patch = {};
  if (!isObj(raw)) return patch;
  for (const k of RUNNER_TASK_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(raw, k)) continue;
    const v = CLEAN[k] ? CLEAN[k](raw[k]) : DROP;
    if (v !== DROP) patch[k] = v;
  }
  return patch;
}

// Log entries keep only kind, text, mono, add, del (the hub sets at).
function cleanEntry(e) {
  if (!isObj(e)) return null;
  const extra = {};
  if (typeof e.mono === 'string') extra.mono = e.mono;
  for (const k of ['add', 'del']) if (typeof e[k] === 'number' && Number.isFinite(e[k])) extra[k] = e[k];
  return { kind: typeof e.kind === 'string' ? e.kind.slice(0, 40) : 'Note', text: typeof e.text === 'string' ? e.text : '', extra };
}

function cleanLimit(v) {
  if (v === null) return null;
  if (!isObj(v)) return DROP;
  const until = num(v.until);
  return { until: until === DROP ? null : until, note: typeof v.note === 'string' ? v.note.slice(0, 300) : '' };
}

function ownedTask(device, ev) {
  const t = store.task(ev.taskId);
  return t && t.deviceId === device.id ? t : null;
}

// A runner that starts says which unfinished tasks it has (`known`; older ones do not). Any other task
// that is doing or paused here was lost on the device, and nothing would ever end it. Events arrive in
// order, so what the device reported about a task before it started is already applied. A queued task
// is not affected, and a command that is still in the queue and starts the agent will do so, unless the
// device has `handled` it and only its ack is missing: it skips that one.
const LOST = 'The device lost track of this task. Click Retry to run it again';
const STARTS_AGENT = ['run', 'retry', 'resume', 'nudge', 'changes'];
function failLost(device, known, handled) {
  const queued = (store.db.commands && store.db.commands[device.id]) || [];
  for (const t of store.db.tasks) {
    if (t.deviceId !== device.id || (t.status !== 'doing' && t.status !== 'paused') || known.includes(t.id)) continue;
    if (queued.some((c) => c.taskId === t.id && !handled.includes(c.id) && STARTS_AGENT.includes(c.type))) continue;
    const error = boards.foreignTask(t) || LOST; // a foreign task cannot be retried
    Object.assign(t, { status: 'failed', error, pause: null, question: null });
    store.log(t, 'Error', 'The agent stopped', { mono: error });
  }
}

function applyEvent(device, ev) {
  if (!ev || typeof ev !== 'object') return;
  switch (ev.type) {
    case 'task.update': {
      const t = ownedTask(device, ev);
      if (!t) return;
      const patch = cleanPatch(ev.patch);
      if ('status' in patch) delete t.dispatchedAt;
      Object.assign(t, patch);
      boards.failForeign(t); // a runner handing a foreign task back to the queue
      store.save();
      return;
    }
    case 'task.log': {
      const t = ownedTask(device, ev);
      const e = t && cleanEntry(ev.entry);
      if (!e) return;
      store.log(t, e.kind, e.text, e.extra);
      return;
    }
    case 'task.question': {
      const t = ownedTask(device, ev);
      const q = t && cleanQuestion(ev.question);
      if (q === DROP || !t) return;
      t.question = q;
      store.save();
      return;
    }
    case 'device.status': {
      if (typeof ev.claudeOk === 'boolean' || ev.claudeOk === null) device.claudeOk = ev.claudeOk;
      if ('limit' in ev) { const l = cleanLimit(ev.limit); if (l !== DROP) device.limit = l; }
      if (Number.isInteger(ev.maxConcurrent) && ev.maxConcurrent > 0) device.maxConcurrent = Math.min(ev.maxConcurrent, 64);
      if (Array.isArray(ev.tasks)) failLost(device, ev.tasks, Array.isArray(ev.handled) ? ev.handled : []);
      store.save();
      return;
    }
    case 'folder.result': {
      const w = folderWaiters.get(ev.reqId);
      if (!w || w.deviceId !== device.id) return;
      folderWaiters.delete(ev.reqId);
      clearTimeout(w.timer);
      w.resolve(ev);
      return;
    }
    default:
      // unknown types are ignored.
  }
}

module.exports = { applyEvent, waitForFolderResult, clearFolderWaiters, cleanPatch };
