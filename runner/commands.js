'use strict';
// Applies hub commands to local tasks. Delivery is at-least-once, so every handler is idempotent:
// a command id seen before is skipped (data/handled.json keeps the last 500 ids), and repeats
// that arrive with a new id (a second tab, a re-dispatch) are no-ops when already applied.
const path = require('path');
const files = require('./files');
const folders = require('./folders');
const { validKey, badKeyMessage } = require('./agent');

const KEEP_HANDLED = 500;

function create({ cfg, store, agent, outbox, dataDir, workspace, pauser = null, error }) {
  const file = path.join(dataDir, 'handled.json');
  const handled = files.readOrBackup(file, Array.isArray, error) || []; // without it, at worst a command is handled twice
  const out = outbox.files.open(file); // after the task the command changed

  function remember(id) {
    handled.push(id);
    if (handled.length > KEEP_HANDLED) handled.splice(0, handled.length - KEEP_HANDLED);
    out.write(JSON.stringify(handled));
  }

  // The local record of the command's task. A task this runner has never run (one migrated from the
  // single-process Taskpilot, or a lost local record) is adopted from the snapshot the hub sends
  // with every task command. Its paths, branch and PR numbers are checked like a run's: by prepare
  // before an agent starts or a PR is merged, by cleanup before a worktree is removed.
  // A released task that came back is taken over again in the same way.
  function localTask(cmd) {
    const t = store.task(cmd.taskId);
    const p = cmd.payload && cmd.payload.task;
    if (t && !(t.released && p)) return t;
    if (!cmd.taskId || store.isDeleted(cmd.taskId) || !p || typeof p !== 'object' || p.id !== cmd.taskId) {
      throw new Error('This device has no record of the task');
    }
    if (!validKey(p.key)) throw new Error(badKeyMessage(p.key));
    return store.adopt(p);
  }

  const handlers = {
    async run(cmd) {
      const p = (cmd.payload && cmd.payload.task) || {};
      const id = p.id || cmd.taskId;
      if (!id || store.isDeleted(id)) return;
      const existing = store.task(id);
      const back = !!existing && !!existing.released;
      if (existing && (agent.isRunning(id) || (!back && (existing.status === 'review' || existing.status === 'done')))) return;
      // The key names folders on disk; refuse anything but the hub's 'T-<number>'.
      if (!validKey(p.key)) {
        const error = badKeyMessage(p.key);
        outbox.push({ type: 'task.update', taskId: id, patch: { status: 'failed', error } });
        outbox.push({ type: 'task.log', taskId: id, entry: { kind: 'Error', text: 'The agent stopped', mono: error } });
        return;
      }
      // Claude's usage limit is reached on this device: hand the task back to the hub's queue.
      if (pauser && pauser.limited()) {
        outbox.push({ type: 'task.update', taskId: id, patch: { status: 'queue' } });
        return;
      }
      const t = back ? store.adopt({ ...p, id, status: 'queue' }) : store.upsert({ ...p, id });
      await agent.start(t);
    },
    answer(cmd) {
      const t = localTask(cmd);
      if (!t.question) return; // already answered (e.g. from another tab)
      agent.answer(t, String((cmd.payload && cmd.payload.text) || ''));
    },
    nudge: (cmd) => agent.nudge(localTask(cmd)),
    requeue(cmd) {
      const t = localTask(cmd);
      if (t.status === 'queue') return;
      agent.requeue(t);
    },
    changes: (cmd) => agent.requestChanges(localTask(cmd), String((cmd.payload && cmd.payload.text) || '')),
    async approve(cmd) {
      const t = localTask(cmd);
      if (t.status === 'done') return;
      await agent.approve(t);
    },
    retry(cmd) {
      const t = localTask(cmd);
      if (agent.isRunning(t.id)) return;
      // The hub only sends this for a stopped task. After a power cut this device can be behind.
      if (t.status !== 'failed') store.setHubStatus(t, 'failed');
      return agent.retry(t);
    },
    // The tasks belong to another device now. Their worktrees stay, for when they come back.
    async release(cmd) {
      const ids = (cmd.payload && cmd.payload.taskIds) || [];
      await Promise.all(ids.map(store.task).filter(Boolean).map(agent.release));
    },
    // Resume now: run the check (Claude limit or network), then resume at once if it passes.
    resume(cmd) {
      const t = localTask(cmd);
      if (agent.isRunning(t.id)) return;
      if (pauser) return pauser.resumeNow(t);
      return agent.start(t, { message: 'Continue the task from where you left off.' });
    },
    async delete(cmd) {
      let t = null;
      try { t = localTask(cmd); } catch (e) { /* nothing on this device to clean up */ }
      if (t) await agent.remove(t);
      else if (cmd.taskId) store.markDeleted(cmd.taskId);
    },
    async addFolder(cmd) {
      const { reqId, input, github } = cmd.payload || {};
      try {
        const folder = await folders.add(cfg, input, { workspace, github });
        store.addFolderRecord(folder);
        outbox.push({ type: 'folder.result', reqId, folder });
      } catch (e) {
        outbox.push({ type: 'folder.result', reqId, error: e.message });
      }
    }
  };

  // Called when a command arrives; handle() follows once the task's earlier commands are done.
  function arrived(cmd) {
    if (!['requeue', 'delete', 'release'].includes(cmd.type) || handled.includes(cmd.id)) return;
    agent.stopToCome(cmd.id, cmd.taskId ? [cmd.taskId] : (cmd.payload && cmd.payload.taskIds) || [], cmd.type);
  }

  async function handle(cmd) {
    if (!cmd || !handlers[cmd.type]) throw new Error('Unknown command ' + (cmd && cmd.type));
    agent.stopHasCome(cmd.id);
    if (cmd.id && handled.includes(cmd.id)) return;
    try {
      await handlers[cmd.type](cmd);
    } finally {
      if (cmd.id) remember(cmd.id);
    }
  }

  return { handle, arrived, handledIds: () => handled.slice() };
}

module.exports = { create };
