'use strict';
// Runs once when the runner starts, before it polls the hub: picks up tasks that were cut off by a
// restart and tells the hub whether Claude Code is logged in on this device.
// Also home of the pauser: the timers and checks that resume tasks paused by Claude's usage limit
// or by a lost connection.
const fs = require('fs');
const { execFile } = require('child_process');
const limits = require('./limits');
const { claudeEnv } = require('./agent');

const RESUME_MESSAGE = 'You were interrupted (the device restarted). Check the state of your worktree, then continue the task.';
const NOT_LOGGED_IN = 'Claude Code is not logged in on this device. Run: claude auth login';
const AUTH_TIMEOUT_MS = 15000;
const LIMIT_RESUME = "Claude's usage limit was reached and has reset. Check your worktree, then continue.";
const NET_RESUME = 'The network connection dropped. Check your worktree, then continue.';
const CHECK_TIMEOUT_MS = 2 * 60e3;
const NET_TIMEOUT_MS = 15000;
// After resuming one limited task, wait until it ends or this long before resuming the next.
const RESUME_GAP_MS = 30e3;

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

// The cheap check: one tiny haiku request. {ok:true}, or {ok:false, kind, until} from limits.classify.
function claudeWorks(cfg, now) {
  const claude = cfg.claude || {};
  const args = (claude.prefixArgs || []).concat(['-p', 'Reply with OK', '--model', 'haiku', '--output-format', 'json']);
  return new Promise((resolve) => {
    const child = execFile(claude.bin || 'claude', args, { env: claudeEnv(), windowsHide: true, timeout: CHECK_TIMEOUT_MS },
      (err, stdout, stderr) => {
        let r = null;
        try { r = JSON.parse(String(stdout).trim().split('\n').pop()); } catch (e) { /* not JSON */ }
        if (!err && r && !r.is_error) return resolve({ ok: true });
        resolve(Object.assign({ ok: false }, limits.classify({ result: r, stderr: String(stderr || (err && err.message) || ''), code: err && err.code }, now)));
      });
    child.stdin.on('error', () => {});
    child.stdin.end();
  });
}

// Any HTTP answer from the Claude API means the network is back.
async function apiReachable() {
  try {
    await fetch('https://api.anthropic.com', { method: 'HEAD', signal: AbortSignal.timeout(NET_TIMEOUT_MS) });
    return true;
  } catch (e) {
    return false;
  }
}

function hhmm(ts) {
  const d = new Date(ts);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

// Pauses tasks and resumes them later. The agent calls limit()/network() when a run ends that way.
// t.reconnect ({since, quick, resumedAt}) is a local field (not sent to the hub) that counts toward
// the network give-up rule; it is kept in tasks.json so it survives a restart.
function createPauser({ store, agent, cfg = {}, outbox = null, clock = limits.realClock, netCheck = apiReachable }) {
  let limit = null; // {until, note} while this device's Claude login is at its limit
  let limitTimer = null;
  const netTimers = new Map(); // taskId -> timer
  let resuming = false;
  let stopped = false;

  const device = () => cfg.deviceName || 'this device';
  const limitedTasks = () => store.db.tasks.filter((t) => t.status === 'paused' && t.pause && t.pause.kind === 'limit');
  const pushStatus = () => {
    if (outbox) outbox.push({ type: 'device.status', limit, running: agent.runningIds().length });
  };

  // Check again at until + 60 s, or in 15 min without a reset time. Every limited task shows the same note.
  function armLimit(until, { quiet = false } = {}) {
    if (limitTimer) clock.clearTimeout(limitTimer);
    const now = clock.now();
    const at = until != null ? until + limits.LIMIT_MARGIN_MS : now + limits.LIMIT_RETRY_MS;
    limit = { until, note: 'Claude limit reached on ' + device() + ', resumes at ' + hhmm(until != null ? until : at) };
    limitTimer = clock.setTimeout(() => { limitTimer = null; checkLimit(); }, Math.max(0, at - now));
    for (const t of limitedTasks()) t.pause = { kind: 'limit', until, note: limit.note };
    store.save();
    if (!quiet) pushStatus();
  }

  function clearLimit() {
    if (limitTimer) clock.clearTimeout(limitTimer);
    limitTimer = null;
    limit = null;
    pushStatus();
  }

  function onLimit(t, until) {
    // A known reset time wins over none; of two, the later one.
    if (until == null) until = limit ? limit.until : null;
    else if (limit && limit.until != null) until = Math.max(until, limit.until);
    t.status = 'paused';
    t.error = null;
    delete t.reconnect;
    t.pause = { kind: 'limit', until, note: '' };
    armLimit(until);
    store.log(t, 'Error', 'Paused: usage limit', { mono: t.pause.note });
  }

  async function checkLimit() {
    if (stopped) return;
    const r = await claudeWorks(cfg, clock.now());
    if (stopped) return;
    if (!r.ok) {
      armLimit(r.kind === 'limit' && r.until != null && r.until > clock.now() ? r.until : null);
      return;
    }
    clearLimit();
    await resumeLimited();
  }

  // Resume limited tasks one at a time (`first` first). Stops if the limit is hit again.
  async function resumeLimited(first) {
    if (resuming) return;
    resuming = true;
    try {
      const list = limitedTasks().sort((a, b) => (b === first) - (a === first));
      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (stopped || limit) break;
        if (!store.task(t.id) || t.status !== 'paused' || agent.isRunning(t.id)) continue;
        store.log(t, 'Think', "Claude's usage limit has reset. Resuming the agent.");
        try {
          await agent.start(t, { message: LIMIT_RESUME });
        } catch (e) {
          agent.fail(t, e.message);
        }
        if (i < list.length - 1) await waitFor(agent.whenExited(t.id), RESUME_GAP_MS);
      }
    } finally {
      resuming = false;
    }
  }

  function waitFor(promise, ms) {
    return new Promise((resolve) => {
      const timer = clock.setTimeout(resolve, ms);
      promise.then(() => { clock.clearTimeout(timer); resolve(); });
    });
  }

  function onNetwork(t) {
    const now = clock.now();
    let rec = t.reconnect;
    if (!rec || (rec.resumedAt != null && now - rec.resumedAt >= limits.QUICK_DEATH_MS)) rec = { since: now, quick: 0 };
    else if (rec.resumedAt != null) rec.quick++;
    delete rec.resumedAt;
    t.reconnect = rec;
    if (rec.quick >= limits.QUICK_DEATHS) {
      return agent.fail(t, 'The network connection dropped ' + limits.QUICK_DEATHS + ' times in a row, each time within 2 minutes of resuming.');
    }
    t.status = 'paused';
    t.error = null;
    t.pause = { kind: 'network', until: null, note: 'Reconnecting' };
    store.log(t, 'Error', 'Lost the connection to Claude. Reconnecting');
    armNet(t, 0);
  }

  function armNet(t, attempt) {
    if (netTimers.has(t.id)) clock.clearTimeout(netTimers.get(t.id));
    netTimers.set(t.id, clock.setTimeout(() => checkNet(t.id, attempt), limits.backoff(attempt)));
  }

  const netPaused = (t) => t && store.task(t.id) && t.status === 'paused' && t.pause && t.pause.kind === 'network' && !agent.isRunning(t.id);

  async function checkNet(id, attempt) {
    netTimers.delete(id);
    if (stopped || !netPaused(store.task(id))) return;
    const ok = await netCheck();
    const t = store.task(id);
    if (stopped || !netPaused(t)) return;
    if (ok) return resumeNet(t);
    const since = (t.reconnect && t.reconnect.since) || clock.now();
    if (clock.now() - since >= limits.GIVE_UP_MS) return agent.fail(t, 'Could not reach Claude for 6 hours.');
    armNet(t, attempt + 1);
  }

  async function resumeNet(t) {
    if (netTimers.has(t.id)) clock.clearTimeout(netTimers.get(t.id));
    netTimers.delete(t.id);
    t.reconnect = Object.assign(t.reconnect || { since: clock.now(), quick: 0 }, { resumedAt: clock.now() });
    store.log(t, 'Think', 'The connection is back. Resuming the agent.');
    try {
      await agent.start(t, { message: NET_RESUME });
    } catch (e) {
      agent.fail(t, e.message);
    }
  }

  // The `resume` command (Resume now): run the check, and resume at once if it passes.
  async function resumeNow(t) {
    if (agent.isRunning(t.id) || t.status !== 'paused') return;
    const kind = t.pause && t.pause.kind;
    if (kind === 'network') {
      if (!(await netCheck())) return store.log(t, 'Error', 'Claude still cannot be reached. Reconnecting');
      if (netPaused(t)) return resumeNet(t);
      return;
    }
    if (kind === 'limit' || limit) {
      const r = await claudeWorks(cfg, clock.now());
      if (!r.ok) {
        if (r.kind === 'limit' && r.until != null && r.until > clock.now()) armLimit(r.until);
        return store.log(t, 'Error', 'Claude is still at its usage limit', { mono: limit ? limit.note : '' });
      }
      if (limit) clearLimit();
      return resumeLimited(t);
    }
    return agent.start(t, { message: 'Continue the task from where you left off.' });
  }

  // At startup: re-arm the timers of tasks that were paused before the restart (no device.status:
  // recover() sends one with currentLimit()).
  function restore() {
    const untils = limitedTasks().map((t) => t.pause.until);
    if (untils.length) {
      const known = untils.filter((u) => u != null);
      armLimit(known.length ? Math.max(...known) : null, { quiet: true });
    }
    for (const t of store.db.tasks) {
      if (t.status === 'paused' && t.pause && t.pause.kind === 'network') armNet(t, 0);
    }
  }

  function stop() {
    stopped = true;
    if (limitTimer) clock.clearTimeout(limitTimer);
    for (const timer of netTimers.values()) clock.clearTimeout(timer);
    netTimers.clear();
  }

  return {
    limit: onLimit, network: onNetwork, resumeNow, restore, stop,
    limited: () => !!limit,
    currentLimit: () => limit
  };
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

async function recover({ store, agent, cfg = {}, outbox = null, pauser = null, error = console.error }) {
  if (pauser) pauser.restore(); // paused tasks are left to their timers
  for (const t of store.db.tasks.slice()) {
    if (t.status !== 'doing') continue;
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
    outbox.push({
      type: 'device.status', claudeOk: loggedIn, maxConcurrent: cfg.maxConcurrent, running: agent.runningIds().length,
      limit: pauser ? pauser.currentLimit() : null
    });
  }
}

module.exports = { recover, createPauser, claudeLoggedIn, RESUME_MESSAGE, NOT_LOGGED_IN, LIMIT_RESUME, NET_RESUME };
