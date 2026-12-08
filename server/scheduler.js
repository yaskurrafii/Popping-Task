'use strict';
// Hub scheduler: decides which queued task goes to which device runner.
const store = require('./store');
const devices = require('./devices');
const boards = require('./boards');

const DISPATCH_RETRY_MS = 60 * 1000;

// A limit is active until its `until` time passes (no `until` means active).
const limitActive = (d, now) => !!d.limit && !(d.limit.until && d.limit.until <= now);
const isRunning = (t) => t.status === 'doing' || t.status === 'paused';
const inFlight = (t, now) => !!t.dispatchedAt && now - t.dispatchedAt < DISPATCH_RETRY_MS;

function runPayload(t) {
  return {
    task: {
      id: t.id, key: t.key, title: t.title, details: t.details || '', model: t.model,
      folderIds: t.folderIds || [],
      // The runner checks each path against its allowed roots before using it.
      folders: (t.folderIds || []).map(store.folder).filter(Boolean).map((f) => ({ id: f.id, name: f.name, path: f.path })),
      branch: t.branch || null, sessionId: t.sessionId || null,
      worktrees: t.worktrees || []
    }
  };
}

// What a task command carries so a runner that has no record of the task (one migrated from the
// single-process Taskpilot, or a lost local record) can adopt it. The runner checks every part.
function taskSnapshot(t) {
  return Object.assign(runPayload(t).task, { status: t.status });
}

function tick(now) {
  now = now === undefined ? Date.now() : now;
  const tasks = store.db.tasks;
  let dispatched = false;
  for (const t of tasks) boards.failForeign(t); // never dispatch a task of another device than its board's
  for (const d of store.db.devices || []) {
    if (d.removed || limitActive(d, now) || !devices.isOnline(d, now)) continue;
    const mine = tasks.filter((t) => t.deviceId === d.id);
    let running = mine.filter((t) => isRunning(t) || (t.status === 'queue' && inFlight(t, now))).length;
    const max = d.maxConcurrent || 1;
    const candidates = mine
      .filter((t) => t.status === 'queue' && !t.hold && !inFlight(t, now))
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    for (const t of candidates) {
      if (running >= max) break;
      devices.enqueue(d.id, { type: 'run', taskId: t.id, payload: runPayload(t) });
      t.dispatchedAt = now;
      running++;
      dispatched = true;
    }
  }
  if (dispatched) store.save();
}

function waitingNote(t, now) {
  now = now === undefined ? Date.now() : now;
  if (t.status === 'done') return null;
  if (!t.deviceId) return t.status === 'queue' ? 'Needs a device' : null;
  const d = devices.get(t.deviceId);
  if (!d) return t.status === 'queue' ? 'Needs a device' : null;
  if (d.removed) return 'Device removed';
  const online = devices.isOnline(d, now);
  if (t.status === 'doing' && !online) return d.name + ' went offline, still working locally';
  if (t.status === 'queue' && !t.hold) {
    if (!online) return 'Waiting for ' + d.name + ' to come online';
    if (limitActive(d, now)) return 'Waiting for the Claude limit to reset';
  }
  return null;
}

// The first device to pair adopts every folder and task that has no device yet.
function migrateOnPair(device) {
  if (!(store.db.devices || []).some((d) => d.id !== device.id)) {
    for (const f of store.db.folders) if (!f.deviceId) f.deviceId = device.id;
    for (const t of store.db.tasks) {
      if (t.deviceId) continue;
      t.deviceId = device.id;
      t.question = null; // the agent that asked it is gone
      if (t.status === 'doing') { t.status = 'queue'; delete t.dispatchedAt; }
    }
    store.save();
  }
  boards.assignOwners(); // at every pairing: a board that waited for a device gets its owner now
}

module.exports = { tick, waitingNote, migrateOnPair, runPayload, taskSnapshot };
