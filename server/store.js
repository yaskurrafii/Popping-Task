'use strict';
// Tiny JSON-file store. All app data lives in data/db.json.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

let DATA_DIR = path.join(__dirname, '..', 'data');
let FILE = path.join(DATA_DIR, 'db.json');
const MAX_LOG = 500;

const bus = new EventEmitter();
let db = null;
let saveTimer = null;

function load(dataDir) {
  clearTimeout(saveTimer);
  DATA_DIR = dataDir || path.join(__dirname, '..', 'data');
  FILE = path.join(DATA_DIR, 'db.json');
  try {
    db = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('[store] could not read db.json, starting fresh:', e.message);
    db = {};
  }
  db.nextTask = db.nextTask || 1;
  db.folders = db.folders || [];
  db.boards = db.boards || [];
  db.tasks = db.tasks || [];
  db.devices = db.devices || [];
  return db;
}

function flush() {
  clearTimeout(saveTimer);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, FILE);
}

// Mark data as changed: persist soon and tell listeners (the SSE stream).
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { flush(); } catch (e) { console.error('[store] save failed:', e.message); }
  }, 150);
  bus.emit('change');
}

function id(prefix) {
  return prefix + '_' + crypto.randomBytes(5).toString('hex');
}

function task(taskId) {
  return db.tasks.find((t) => t.id === taskId) || null;
}

function folder(folderId) {
  return db.folders.find((f) => f.id === folderId) || null;
}

function board(boardId) {
  return db.boards.find((b) => b.id === boardId) || null;
}

// Append an activity entry to a task log.
function log(t, kind, text, extra) {
  const entry = Object.assign({ at: Date.now(), kind, text: String(text || '').slice(0, 600) }, extra || {});
  if (entry.mono) entry.mono = String(entry.mono).slice(0, 400);
  t.log = t.log || [];
  t.log.push(entry);
  if (t.log.length > MAX_LOG) t.log.splice(0, t.log.length - MAX_LOG);
  t.lastActivityAt = entry.at;
  save();
  return entry;
}

module.exports = {
  bus,
  load,
  flush,
  save,
  id,
  task,
  folder,
  board,
  log,
  get db() { return db; }
};
