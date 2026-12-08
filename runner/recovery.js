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
const LOGIN_RETRY_MS = 10 * 60e3;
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

// Keeps the hub's idea of the login on this device right: it is checked at the start, when a run fails
// because of it, and every 10 minutes while there is none (the user may log in at any time).
function createLogin({ cfg = {}, outbox = null, clock = limits.realClock, error = console.error }) {
  let value = null; // true, false, or null when it is not known
  let told; // what the hub was told last
  let checking = null;
  let timer = null;
  let stopped = false;

  function check() {
    if (!checking) checking = run().finally(() => { checking = null; });
    return checking;
  }

  async function run() {
    const now = cfg.claude ? await claudeLoggedIn(cfg).catch(() => null) : null;
    if (stopped) return;
    if (now === false && value !== false) error(NOT_LOGGED_IN);
    if (now !== null) value = now;
    if (timer) clock.clearTimeout(timer);
    timer = value === false ? clock.setTimeout(recheck, LOGIN_RETRY_MS) : null;
  }

  // The first check. The caller tells the hub.
  async function first() {
    await check();
    told = value;
    return value;
  }

  async function recheck() {
    await check();
    if (stopped || told === undefined || told === value) return;
    told = value;
    if (outbox) outbox.push({ type: 'device.status', claudeOk: value });
  }

  function stop() {
    stopped = true;
    if (timer) clock.clearTimeout(timer);
  }

  return { first, recheck, stop };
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
// Two local task fields (not sent to the hub, kept in tasks.json so they survive a restart):
// - t.reconnect {since, quick, attempt, resumedAt}: network give-up rule and back-off step;
// - t.limitRetry {quick, resumedAt}: limit resumes that hit the limit again within 2 minutes.
function createPauser({ store, agent, cfg = {}, outbox = null, clock = limits.realClock, netCheck = apiReachable }) {
  let limit = null; // {until, note} while this device's Claude login is at its limit (until = reset time)
  let checking = false; // the limit check is running: the hub sees the limit as active with no end
  let limitTimer = null;
  const netTimers = new Map(); // taskId -> timer
  let resuming = false;
  let resumeNowBusy = false;
  let stopped = false;

  const device = () => cfg.deviceName || 'this device';
  const limitedTasks = () => store.db.tasks.filter((t) => t.status === 'paused' && t.pause && t.pause.kind === 'limit');
  // What the hub gets: until is when this runner will actually check and resume (reset + margin),
  // so the hub does not dispatch to it before that.
  const hubLimit = () => (limit ? {
    until: limit.until != null && !checking ? limit.until + limits.LIMIT_MARGIN_MS : null,
    note: limit.note
  } : null);
  const pushStatus = () => {
    if (outbox) outbox.push({ type: 'device.status', limit: hubLimit() });
  };

  // Check again at until + 60 s, or in 15 min without a reset time. Every limited task shows the same note.
  function armLimit(until, { quiet = false } = {}) {
    if (limitTimer) clock.clearTimeout(limitTimer);
    limitTimer = null;
    const now = clock.now();
    const at = until != null ? until + limits.LIMIT_MARGIN_MS : now + limits.LIMIT_RETRY_MS;
    limit = { until, note: 'Claude limit reached on ' + device() + ', resumes at ' + hhmm(until != null ? until : at) };
    if (!stopped) limitTimer = clock.setTimeout(() => { limitTimer = null; checkLimit().catch((e) => onCheckError(e, () => armLimit(null))); }, Math.max(0, at - now));
    for (const t of limitedTasks()) t.pause = { kind: 'limit', until, note: limit.note };
    store.save();
    if (!quiet) pushStatus();
  }

  // A check that broke counts as one that did not pass: check again later.
  function onCheckError(e, again) {
    console.error('[runner] could not check whether paused tasks can go on:', e);
    if (!stopped) again();
  }

  function clearLimit() {
    if (limitTimer) clock.clearTimeout(limitTimer);
    limitTimer = null;
    limit = null;
    pushStatus();
  }

  function onLimit(t, until) {
    // A resume that hits the limit again within 2 minutes although the check passed: after 5 in a
    // row this is not a limit the check can see (or not a limit at all), so the task stops.
    const now = clock.now();
    let rec = t.limitRetry;
    if (rec && rec.resumedAt != null && now - rec.resumedAt < limits.QUICK_DEATH_MS) rec.quick++;
    else rec = { quick: 0 };
    delete rec.resumedAt;
    t.limitRetry = rec;
    if (rec.quick >= limits.QUICK_DEATHS) {
      return agent.fail(t, 'Claude reported its usage limit ' + limits.QUICK_DEATHS + ' times in a row within 2 minutes of resuming, although the limit check passed each time.');
    }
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
    checking = true;
    pushStatus(); // the reset + margin time has passed, but the limit holds until the check passes
    let r;
    try {
      r = await claudeWorks(cfg, clock.now());
    } finally {
      checking = false;
    }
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
        t.limitRetry = Object.assign(t.limitRetry || { quick: 0 }, { resumedAt: clock.now() });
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
    if (!rec || rec.resumedAt == null || now - rec.resumedAt >= limits.QUICK_DEATH_MS) {
      if (!rec || rec.resumedAt != null) rec = { since: now, quick: 0, attempt: 0 }; // a new episode
    } else {
      // a quick death: count it, and keep climbing the back-off ladder
      rec.quick++;
      rec.attempt = (rec.attempt || 0) + 1;
    }
    delete rec.resumedAt;
    t.reconnect = rec;
    delete t.limitRetry;
    if (rec.quick >= limits.QUICK_DEATHS) {
      return agent.fail(t, 'The network connection dropped ' + limits.QUICK_DEATHS + ' times in a row, each time within 2 minutes of resuming.');
    }
    t.status = 'paused';
    t.error = null;
    t.pause = { kind: 'network', until: null, note: 'Reconnecting' };
    store.log(t, 'Error', 'Lost the connection to Claude. Reconnecting');
    armNet(t);
  }

  // Wait for the back-off step in t.reconnect.attempt, then check the network.
  function armNet(t) {
    if (netTimers.has(t.id)) clock.clearTimeout(netTimers.get(t.id));
    netTimers.delete(t.id);
    if (stopped) return;
    const attempt = (t.reconnect && t.reconnect.attempt) || 0;
    netTimers.set(t.id, clock.setTimeout(() => {
      checkNet(t.id).catch((e) => onCheckError(e, () => { if (netPaused(t)) armNet(t); }));
    }, limits.backoff(attempt)));
  }

  const netPaused = (t) => t && store.task(t.id) && t.status === 'paused' && t.pause && t.pause.kind === 'network' && !agent.isRunning(t.id);

  async function checkNet(id) {
    netTimers.delete(id);
    if (stopped || !netPaused(store.task(id))) return;
    const ok = await netCheck();
    const t = store.task(id);
    if (stopped || !netPaused(t)) return;
    if (ok) return resumeNet(t);
    t.reconnect = t.reconnect || { since: clock.now(), quick: 0, attempt: 0 };
    if (clock.now() - t.reconnect.since >= limits.GIVE_UP_MS) return agent.fail(t, 'Could not reach Claude for 6 hours.');
    t.reconnect.attempt = (t.reconnect.attempt || 0) + 1;
    store.save();
    armNet(t);
  }

  async function resumeNet(t) {
    if (netTimers.has(t.id)) clock.clearTimeout(netTimers.get(t.id));
    netTimers.delete(t.id);
    t.reconnect = Object.assign(t.reconnect || { since: clock.now(), quick: 0, attempt: 0 }, { resumedAt: clock.now() });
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
    if (resuming || resumeNowBusy) return store.log(t, 'Think', 'A resume is already in progress on this device');
    resumeNowBusy = true;
    try {
      return await resumeNowChecked(t);
    } finally {
      resumeNowBusy = false;
    }
  }

  async function resumeNowChecked(t) {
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
      // Not awaited: resuming every limited task one by one can take minutes.
      resumeLimited(t).catch((e) => console.error('[runner] resume failed:', e && e.message || e));
      return;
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
      if (t.status === 'paused' && t.pause && t.pause.kind === 'network') armNet(t);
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
    currentLimit: hubLimit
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

async function recover({ store, agent, login, cfg = {}, outbox = null, pauser = null, commands = null }) {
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

  const claudeOk = await login.first();
  if (outbox) {
    // The unfinished tasks as they are now: the events before this one have told the hub the rest.
    const tasks = store.db.tasks.filter((t) => t.status === 'doing' || t.status === 'paused' || t.finishing).map((t) => t.id);
    outbox.push({ type: 'device.status', claudeOk, maxConcurrent: cfg.maxConcurrent, limit: pauser ? pauser.currentLimit() : null, tasks, handled: commands ? commands.handledIds() : [] });
  }
}

module.exports = { recover, createPauser, createLogin, claudeLoggedIn, RESUME_MESSAGE, NOT_LOGGED_IN, LIMIT_RESUME, NET_RESUME };
