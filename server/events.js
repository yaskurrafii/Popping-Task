'use strict';
// Applies runner events to hub state.
const store = require('./store');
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

function ownedTask(device, ev) {
  const t = store.task(ev.taskId);
  return t && t.deviceId === device.id ? t : null;
}

function applyEvent(device, ev) {
  if (!ev || typeof ev !== 'object') return;
  switch (ev.type) {
    case 'task.update': {
      const t = ownedTask(device, ev);
      if (!t) return;
      const patch = {};
      for (const k of RUNNER_TASK_FIELDS) if (ev.patch && Object.prototype.hasOwnProperty.call(ev.patch, k)) patch[k] = ev.patch[k];
      if ('status' in patch) {
        if (!STATUSES.includes(patch.status)) delete patch.status;
        else delete t.dispatchedAt;
      }
      Object.assign(t, patch);
      store.save();
      return;
    }
    case 'task.log': {
      const t = ownedTask(device, ev);
      if (!t || !ev.entry) return;
      const { kind, text, ...rest } = ev.entry;
      delete rest.at;
      store.log(t, kind, text, rest);
      return;
    }
    case 'task.question': {
      const t = ownedTask(device, ev);
      if (!t) return;
      t.question = ev.question;
      store.save();
      return;
    }
    case 'device.status': {
      for (const k of ['claudeOk', 'limit', 'maxConcurrent', 'running']) if (k in ev) device[k] = ev[k];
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

module.exports = { applyEvent, waitForFolderResult, clearFolderWaiters };
