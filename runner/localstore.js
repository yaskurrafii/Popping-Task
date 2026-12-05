'use strict';
// The runner's own task records (data/tasks.json) and known folders (data/folders.json).
// Changes are mirrored to the hub through the outbox: save() pushes a task.update per changed task
// with only the RUNNER_TASK_FIELDS that changed; log() pushes task.log.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { RUNNER_TASK_FIELDS } = require('../shared/protocol');

const KEEP_DELETED = 500;

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') console.error('[runner] could not read ' + path.basename(file) + ', starting empty:', e.message);
    return fallback;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const enc = (v) => (v === undefined ? undefined : JSON.stringify(v));

function create(dir, outbox) {
  const tasksFile = path.join(dir, 'tasks.json');
  const foldersFile = path.join(dir, 'folders.json');
  const saved = readJson(tasksFile, {});
  const db = {
    tasks: Array.isArray(saved.tasks) ? saved.tasks : [],
    deleted: Array.isArray(saved.deleted) ? saved.deleted : [],
    folders: readJson(foldersFile, [])
  };
  // What the hub has been told, per task: field -> JSON. Saved tasks were already reported.
  const sent = new Map();
  const snapshot = (t) => {
    const s = {};
    for (const k of RUNNER_TASK_FIELDS) s[k] = enc(t[k]);
    sent.set(t.id, s);
  };
  db.tasks.forEach(snapshot);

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
    writeJson(tasksFile, { tasks: db.tasks, deleted: db.deleted });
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
  function upsert(p) {
    let t = task(p.id);
    if (!t) {
      t = { id: p.id, branch: p.branch || null, sessionId: p.sessionId || null, worktrees: p.worktrees || [] };
      db.tasks.push(t);
      snapshot(t); // the hub already has these values
    }
    Object.assign(t, { key: p.key, title: p.title, details: p.details || '', model: p.model, folderIds: p.folderIds || [] });
    if (!t.branch && p.branch) t.branch = p.branch;
    if (!t.sessionId && p.sessionId) t.sessionId = p.sessionId;
    if (!(t.worktrees && t.worktrees.length) && Array.isArray(p.worktrees)) t.worktrees = p.worktrees;
    for (const f of p.folders || []) linkFolder(f);
    return t;
  }

  // Remember the hub's id and name for a folder path (the hub assigns ids after addFolder answers).
  function linkFolder({ id, name, path: p }) {
    if (!id || typeof p !== 'string' || !p) return null;
    let f = db.folders.find((x) => x.id === id) || db.folders.find((x) => samePath(x.path, p));
    if (!f) { f = {}; db.folders.push(f); }
    Object.assign(f, { id, name: name || f.name || path.basename(p), path: p });
    writeJson(foldersFile, db.folders);
    return f;
  }

  function addFolderRecord(info) {
    const f = db.folders.find((x) => samePath(x.path, info.path));
    if (f) Object.assign(f, info); else db.folders.push(Object.assign({}, info));
    writeJson(foldersFile, db.folders);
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
    save, log, setQuestion, upsert, linkFolder, addFolderRecord, remove, markDeleted,
    isDeleted: (id) => db.deleted.includes(id)
  };
}

module.exports = { create };
