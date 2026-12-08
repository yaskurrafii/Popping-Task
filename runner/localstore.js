'use strict';
// The runner's own task records (data/tasks.json) and known folders (data/folders.json).
// Changes are mirrored to the hub through the outbox: save() pushes a task.update per changed task
// with only the RUNNER_TASK_FIELDS that changed; log() pushes task.log.
const path = require('path');
const crypto = require('crypto');
const files = require('./files');
const { RUNNER_TASK_FIELDS } = require('../shared/protocol');

const RELEASED = 'Moved to another device. Click Retry to run it again';
const KEEP_DELETED = 500;
const MODELS = ['default', 'opus', 'sonnet', 'haiku'];
const SESSION_RE = /^[0-9a-f-]{8,64}$/i;
const validSession = (s) => typeof s === 'string' && SESSION_RE.test(s);
const ADOPT_STATUSES = ['queue', 'doing', 'paused', 'review', 'done', 'failed'];

const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const enc = (v) => (v === undefined ? undefined : JSON.stringify(v));

function create(dir, outbox, { error } = {}) {
  const tasksFile = path.join(dir, 'tasks.json');
  const foldersFile = path.join(dir, 'folders.json');
  const saved = files.readOrBackup(tasksFile, (v) => !!v && Array.isArray(v.tasks), error) || {};
  const db = {
    tasks: saved.tasks || [],
    deleted: Array.isArray(saved.deleted) ? saved.deleted : [],
    folders: files.readOrBackup(foldersFile, Array.isArray, error) || []
  };
  // After the outbox, so tasks.json never holds a change the hub will not be told about.
  const foldersOut = outbox.files.open(foldersFile, { bak: true });
  const tasksOut = outbox.files.open(tasksFile, { bak: true });
  const saveFolders = () => foldersOut.write(JSON.stringify(db.folders, null, 2));
  // What the hub has been told, per task: field -> JSON. Saved tasks were already reported, unless the
  // outbox with the reports was lost: then the next save() reports them in full. Not the tasks that were
  // released: the hub may know more about them.
  const sent = new Map();
  const snapshot = (t) => {
    const s = {};
    for (const k of RUNNER_TASK_FIELDS) s[k] = enc(t[k]);
    sent.set(t.id, s);
  };
  for (const t of db.tasks) if (!outbox.fresh || t.released) snapshot(t);

  function save() {
    for (const t of db.tasks) {
      const s = sent.get(t.id) || {};
      const patch = {};
      let changed = false;
      for (const k of RUNNER_TASK_FIELDS) {
        const v = enc(t[k]);
        if (v === s[k]) continue;
        patch[k] = t[k] === undefined ? null : t[k];
        s[k] = v;
        changed = true;
      }
      sent.set(t.id, s);
      if (changed) outbox.push({ type: 'task.update', taskId: t.id, patch });
    }
    tasksOut.write(JSON.stringify({ tasks: db.tasks, deleted: db.deleted }, null, 2));
  }

  function log(t, kind, text, extra) {
    const entry = Object.assign({ at: Date.now(), kind, text: String(text || '').slice(0, 600) }, extra || {});
    if (entry.mono) entry.mono = String(entry.mono).slice(0, 400);
    outbox.push({ type: 'task.log', taskId: t.id, entry });
    // The hub sets lastActivityAt itself when it records a log entry.
    t.lastActivityAt = entry.at;
    if (sent.has(t.id)) sent.get(t.id).lastActivityAt = enc(entry.at);
    save();
    return entry;
  }

  // Open (or close, with null) the task's question. The hub gets a task.question event.
  function setQuestion(t, question) {
    t.question = question;
    if (!sent.has(t.id)) snapshot(t);
    sent.get(t.id).question = enc(question);
    outbox.push({ type: 'task.question', taskId: t.id, question });
    save();
  }

  // Create or refresh the local record from a `run` payload. Local branch, session and worktrees win.
  // The hub's model must be one Claude Code knows; its session id must look like one.
  function upsert(p) {
    let t = task(p.id);
    const hubSession = validSession(p.sessionId) ? p.sessionId : null;
    const hubWorktrees = Array.isArray(p.worktrees) ? p.worktrees.filter((w) => w && typeof w === 'object') : [];
    if (!t) {
      t = { id: p.id, branch: typeof p.branch === 'string' ? p.branch : null, sessionId: hubSession, worktrees: hubWorktrees };
      db.tasks.push(t);
      snapshot(t); // the hub already has these values
    }
    Object.assign(t, {
      key: p.key, title: String(p.title || ''), details: typeof p.details === 'string' ? p.details : '',
      model: MODELS.includes(p.model) ? p.model : 'default',
      folderIds: Array.isArray(p.folderIds) ? p.folderIds.filter((id) => typeof id === 'string') : []
    });
    if (!t.branch && typeof p.branch === 'string') t.branch = p.branch;
    if (!t.sessionId && hubSession) t.sessionId = hubSession;
    if (!(t.worktrees && t.worktrees.length) && hubWorktrees.length) t.worktrees = hubWorktrees;
    for (const f of Array.isArray(p.folders) ? p.folders : []) if (f && typeof f === 'object') linkFolder(f);
    return t;
  }

  // Take over a task this runner has no record of, from the hub's snapshot (with its status).
  // t.adopted (local only) makes approve check the records with prepare before it merges anything.
  // Also for a task that was released and came back: another device may have worked on it meanwhile, so
  // the hub's records win. Only the session is this device's own.
  function adopt(p) {
    const old = task(p.id);
    if (old) {
      if (typeof p.branch === 'string') old.branch = p.branch;
      if (Array.isArray(p.worktrees) && p.worktrees.length) old.worktrees = p.worktrees.filter((w) => w && typeof w === 'object');
      delete old.released;
    }
    const t = upsert(p);
    if (ADOPT_STATUSES.includes(p.status)) t.status = p.status;
    t.adopted = true;
    snapshot(t); // these are the hub's own values: nothing to report back
    // Except what the hub does not have: it ignored this device's reports while the task was elsewhere.
    if (t.branch && !p.branch) delete sent.get(t.id).branch;
    if ((t.worktrees || []).length && !(p.worktrees && p.worktrees.length)) delete sent.get(t.id).worktrees;
    save();
    return t;
  }

  // The task belongs to another device now (see the release command). It must not be resumed here.
  function release(t) {
    t.released = true;
    if (t.status === 'doing' || t.status === 'paused') {
      Object.assign(t, { status: 'failed', error: RELEASED, question: null, pause: null });
    }
    for (const k of ['finishing', 'reconnect', 'limitRetry']) delete t[k];
    save();
  }

  // The hub shows the task as `status`, which this device may have missed.
  function setHubStatus(t, status) {
    t.status = status;
    if (!sent.has(t.id)) snapshot(t);
    sent.get(t.id).status = enc(status);
  }

  // Remember the hub's id and name for a folder path (the hub assigns ids after addFolder answers).
  function linkFolder({ id, name, path: p }) {
    if (!id || typeof p !== 'string' || !p) return null;
    let f = db.folders.find((x) => x.id === id) || db.folders.find((x) => samePath(x.path, p));
    if (!f) { f = {}; db.folders.push(f); }
    Object.assign(f, { id, name: name || f.name || path.basename(p), path: p });
    saveFolders();
    return f;
  }

  function addFolderRecord(info) {
    const f = db.folders.find((x) => samePath(x.path, info.path));
    if (f) Object.assign(f, info); else db.folders.push(Object.assign({}, info));
    saveFolders();
  }

  function remove(t) {
    const i = db.tasks.indexOf(t);
    if (i >= 0) db.tasks.splice(i, 1);
    sent.delete(t.id);
    markDeleted(t.id);
  }

  function markDeleted(id) {
    if (!db.deleted.includes(id)) db.deleted.push(id);
    if (db.deleted.length > KEEP_DELETED) db.deleted.splice(0, db.deleted.length - KEEP_DELETED);
    save();
  }

  function task(id) { return db.tasks.find((t) => t.id === id) || null; }

  return {
    db,
    task,
    folder: (id) => db.folders.find((f) => f.id === id) || null,
    id: (prefix) => prefix + '_' + crypto.randomBytes(5).toString('hex'),
    save, log, setQuestion, upsert, adopt, release, setHubStatus, linkFolder, addFolderRecord, remove, markDeleted,
    isDeleted: (id) => db.deleted.includes(id)
  };
}

module.exports = { create };
