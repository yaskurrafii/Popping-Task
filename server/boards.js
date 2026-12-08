'use strict';
// Boards belong to one device: who may change them, how they look to clients, and the migration
// that gives older boards an owner.
const store = require('./store');
const devices = require('./devices');

const { httpError } = devices;

// Only the device that owns a board or folder may change it.
function requireOwner(viewer, deviceId) {
  if (!viewer || viewer.role !== 'device' || !deviceId || viewer.deviceId !== deviceId) {
    throw httpError(403, 'Boards can only be changed from the device that owns them');
  }
}

// The board as clients see it: with its device's name and whether that device is online.
function view(board) {
  const d = board.deviceId ? devices.get(board.deviceId) : null;
  return Object.assign({}, board, {
    deviceName: d ? d.name : null,
    online: !!d && !d.removed && devices.isOnline(d),
    deviceRemoved: !!d && !!d.removed
  });
}

// Why a task cannot run: its device is not the one that owns its board. Null when it is fine.
function foreignTask(t) {
  const b = store.board(t.boardId);
  if (!b || !b.deviceId || !t.deviceId || t.deviceId === b.deviceId) return null;
  const d = devices.get(t.deviceId);
  return "This task's folder belongs to " + (d ? d.name : 'another device') + '. Create it again on a board there';
}

// A queued task that belongs to another device than its board's must not run: fail it with the reason
// and drop its undelivered run commands. One place for the migration, the scheduler tick and runner
// updates. A run the device already received may finish. Returns true when it failed the task.
function failForeign(t) {
  if (t.status !== 'queue') return false;
  const reason = foreignTask(t);
  if (!reason) return false;
  Object.assign(t, { status: 'failed', error: reason });
  delete t.dispatchedAt;
  const q = store.db.commands && store.db.commands[t.deviceId];
  if (q) store.db.commands[t.deviceId] = q.filter((c) => !(c.type === 'run' && c.taskId === t.id));
  store.save();
  return true;
}

// The owner of a board without one: the device of its first folder with a live device, else of its
// first folder with any device, else the first device that is not removed.
function pickOwner(b) {
  const folders = b.folderIds.map(store.folder).filter((f) => f && f.deviceId);
  const live = folders.find((f) => { const d = devices.get(f.deviceId); return d && !d.removed; });
  if (live) return live.deviceId;
  if (folders.length) return folders[0].deviceId;
  const fallback = (store.db.devices || []).find((d) => !d.removed);
  return fallback ? fallback.id : null;
}

// Give every board an owner and take other devices' folders off it; fail queued tasks that belong to
// another device than their board. Safe to run again: the second run finds nothing to change.
function assignOwners() {
  const db = store.db;
  let changed = false;
  for (const b of db.boards) {
    if (!b.deviceId) {
      const owner = pickOwner(b);
      if (!owner) continue; // waits for the first pairing
      b.deviceId = owner;
      changed = true;
    }
    const foreign = b.folderIds.map(store.folder).filter((f) => f && f.deviceId && f.deviceId !== b.deviceId);
    if (!foreign.length) continue;
    b.folderIds = b.folderIds.filter((id) => !foreign.some((f) => f.id === id));
    for (const t of db.tasks) {
      if (t.boardId !== b.id) continue;
      for (const f of foreign.filter((x) => (t.folderIds || []).includes(x.id))) {
        const d = devices.get(f.deviceId);
        store.log(t, 'Note', 'Folder ' + f.name + ' belongs to ' + (d ? d.name : 'another device') + ' and was taken off this board');
      }
    }
    changed = true;
  }
  for (const t of db.tasks) if (failForeign(t)) changed = true;
  if (changed) store.save();
  return changed;
}

module.exports = { requireOwner, view, foreignTask, failForeign, assignOwners };
