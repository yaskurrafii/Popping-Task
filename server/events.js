'use strict';
// Applies runner events to hub state.
const store = require('./store');
const { RUNNER_TASK_FIELDS, STATUSES } = require('../shared/protocol');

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
    default:
      // folder.result and unknown types: handled by later tasks.
  }
}

module.exports = { applyEvent };
