'use strict';
// Runs once when the runner starts, before it polls the hub: picks up tasks that were cut off by a
// restart and tells the hub whether Claude Code is logged in on this device.
const fs = require('fs');
const { execFile } = require('child_process');

const RESUME_MESSAGE = 'You were interrupted (the device restarted). Check the state of your worktree, then continue the task.';
const NOT_LOGGED_IN = 'Claude Code is not logged in on this device. Run: claude auth login';
const AUTH_TIMEOUT_MS = 15000;

// true / false from `claude auth status`; null when it could not be run or understood.
function claudeLoggedIn(cfg) {
  const claude = cfg.claude || {};
  return new Promise((resolve) => {
    execFile(claude.bin || 'claude', (claude.prefixArgs || []).concat(['auth', 'status']),
      { windowsHide: true, timeout: AUTH_TIMEOUT_MS }, (err, stdout) => {
        try {
          const j = JSON.parse(String(stdout).trim());
          if (typeof j.loggedIn === 'boolean') return resolve(j.loggedIn);
        } catch (e) { /* not JSON */ }
        resolve(null);
      });
  });
}

// Why the task cannot be resumed, or '' when it can.
function problem(t) {
  if (!t.finishing && !t.sessionId) return 'the agent had not started a session yet. Click Retry to start it again.';
  const wts = t.worktrees || [];
  if (!wts.length) return 'the task has no working copy. Click Retry to start it again.';
  const gone = wts.find((w) => !w || !w.path || !fs.existsSync(w.path));
  if (gone) return 'the working copy ' + (gone && gone.path ? 'at ' + gone.path + ' ' : '') + 'is missing.';
  return '';
}

async function recover({ store, agent, cfg = {}, outbox = null, error = console.error }) {
  for (const t of store.db.tasks.slice()) {
    if (t.status !== 'doing') continue; // paused tasks are left to their timers
    t.question = null; // the agent that asked it is gone
    store.save();
    const why = problem(t);
    if (why) {
      delete t.finishing;
      agent.fail(t, 'Could not resume after a restart: ' + why);
      continue;
    }
    try {
      if (t.finishing) {
        store.log(t, 'Think', 'The device restarted while the changes were being saved. Finishing that now.');
        agent.finish(t).catch((e) => agent.fail(t, e.message));
      } else {
        store.log(t, 'Think', 'The device restarted. Resuming the agent.');
        await agent.start(t, { message: RESUME_MESSAGE });
      }
    } catch (e) {
      agent.fail(t, 'Could not resume after a restart: ' + e.message);
    }
  }
  store.save();

  const loggedIn = cfg.claude ? await claudeLoggedIn(cfg) : null;
  if (loggedIn === false) error(NOT_LOGGED_IN);
  if (outbox) {
    outbox.push({ type: 'device.status', claudeOk: loggedIn, maxConcurrent: cfg.maxConcurrent, running: agent.runningIds().length });
  }
}

module.exports = { recover, claudeLoggedIn, RESUME_MESSAGE, NOT_LOGGED_IN };
