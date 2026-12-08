'use strict';
// Boards belong to one device: who may change them, how they look to clients, and the migration
// that gives older boards an owner.
const store = require('./store');
const devices = require('./devices');

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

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

const foreignText = (deviceName) => "This task's folder belongs to " + deviceName + '. Create it again on a board there';

// Why a task cannot run: its device is not the one that owns its board. Null when it is fine.
function foreignTask(t) {
  const b = store.board(t.boardId);
  if (!b || !b.deviceId || !t.deviceId || t.deviceId === b.deviceId) return null;
  const d = devices.get(t.deviceId);
  return foreignText(d ? d.name : 'another device');
}

// Give every board an owner and take other devices' folders off it. Safe to run again: the second
// run finds nothing to change.
function assignOwners() {
  const db = store.db;
  let changed = false;
  for (const b of db.boards) {
    if (!b.deviceId) {
      const first = b.folderIds.map(store.folder).find((f) => f && f.deviceId);
      const fallback = (db.devices || []).find((d) => !d.removed);
      const owner = first ? first.deviceId : fallback && fallback.id;
      if (!owner) continue; // waits for the first pairing
      b.deviceId = owner;
      changed = true;
    }
    const foreign = b.folderIds.map(store.folder).filter((f) => f && f.deviceId && f.deviceId !== b.deviceId);
    if (!foreign.length) continue;
    b.folderIds = b.folderIds.filter((id) => !foreign.some((f) => f.id === id));
    for (const t of db.tasks) {
      if (t.boardId !== b.id) continue;
      const hit = foreign.filter((f) => (t.folderIds || []).includes(f.id));
      if (!hit.length) continue;
      for (const f of hit) {
        const d = devices.get(f.deviceId);
        store.log(t, 'Note', 'Folder ' + f.name + ' belongs to ' + (d ? d.name : 'another device') + ' and was taken off this board');
      }
      if (t.status === 'queue') {
        const d = devices.get(hit[0].deviceId);
        Object.assign(t, { status: 'failed', error: foreignTask(t) || foreignText(d ? d.name : 'another device') });
        delete t.dispatchedAt;
      }
    }
    changed = true;
  }
  if (changed) store.save();
  return changed;
}

module.exports = { requireOwner, view, foreignTask, assignOwners };
