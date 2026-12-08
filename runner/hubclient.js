'use strict';
// Talks to the hub: long-polls for commands, delivers events from the outbox, and backs off when the hub is unreachable.
const { EVENTS, DEVICE_REFUSED } = require('../shared/protocol');

const REMOVED_MESSAGE = 'This device was removed from the hub. Pair it again to continue.';
const BATCH = 100;
const SEND_TIMEOUT_MS = 30000;

class RemovedError extends Error {}

// onRefused is called at once when the hub refuses the token, onRemoved after that. A handled command
/// is acked once whenSaved() resolves: the hub then forgets it, so its result must be on disk. onArrived gets
// each command at once, onCommand when the earlier commands for the same task have been handled.
function create({ cfg, outbox, onCommand, onArrived = () => {}, onRemoved, onRefused = () => {}, whenSaved = () => outbox.files.saved(), pollWait = 25, backoff = [1000, 2000, 5000, 10000], log = console.log, error = console.error }) {
  const base = String(cfg.hubUrl).replace(/\/+$/, '');
  let running = false;
  let removed = false;
  let abort = null;
  let stopping = new AbortController(); // aborted by stop() so an event POST cannot hold it up
  const wakers = { send: null, poll: null }; // one per loop, so waking one never strands the other
  let loops = [];
  const acks = []; // command ids handled but not yet reported to the hub
  const inflight = new Set(); // command ids being handled
  const chains = new Map(); // taskId (or command id) -> promise of its last command
  let flushing = Promise.resolve();

  async function request(method, path, body, signal) {
    const res = await fetch(base + path, {
      method, signal,
      headers: { Authorization: 'Bearer ' + cfg.token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    if (res.status === 401) {
      const answer = await res.json().catch(() => null);
      if (answer && answer.error === DEVICE_REFUSED) throw new RemovedError(REMOVED_MESSAGE);
    }
    if (!res.ok) throw new Error('Hub answered ' + res.status);
    return res.json();
  }

  async function sendAll() {
    while (outbox.ready().length || acks.length) {
      const events = outbox.ready().slice(0, BATCH);
      const ack = acks.slice();
      const signal = AbortSignal.any([stopping.signal, AbortSignal.timeout(SEND_TIMEOUT_MS)]);
      await request('POST', '/runner/events', { epoch: outbox.epoch, events, ack }, signal);
      acks.splice(0, ack.length);
      if (events.length) outbox.ackUpTo(events[events.length - 1].seq);
    }
  }

  // Deliver everything pending. Calls are serialized so the same batch is never sent twice at once.
  function flush() {
    const run = flushing.then(sendAll);
    flushing = run.catch(() => {});
    return run;
  }

  function sleep(ms, who) {
    return new Promise((resolve) => { const t = setTimeout(resolve, ms); wakers[who] = () => { clearTimeout(t); resolve(); }; });
  }

  function wakeAll() { for (const w of Object.values(wakers)) if (w) w(); }

  function gotRemoved() {
    if (removed) return;
    removed = true;
    running = false;
    onRefused();
    error(REMOVED_MESSAGE);
    if (abort) abort.abort();
    wakeAll();
    Promise.resolve().then(onRemoved).catch((e) => error('[runner] ' + (e && e.message || e)));
  }

  // Run `step` until stopped; failures wait 1s, 2s, 5s, 10s, then stay at 10s.
  async function loop(who, step) {
    let failures = 0;
    while (running) {
      try {
        await step();
        failures = 0;
      } catch (e) {
        if (e instanceof RemovedError) return gotRemoved();
        if (!running) return;
        const delay = backoff[Math.min(failures, backoff.length - 1)];
        failures++;
        if (failures === 1) log('[runner] hub unreachable (' + e.message + '), retrying');
        await sleep(delay, who);
      }
    }
  }

  async function sendStep() {
    await flush();
    await new Promise((resolve) => { wakers.send = resolve; if (outbox.ready().length || acks.length) resolve(); });
  }

  // Handle a command without holding up the poll loop: a slow one (a clone, a merge) must not delay
  // commands for other tasks or stop the long-poll that keeps the device online. Commands for the
  // same task still run in order (`release` is for several tasks). Each is acked once its handler has
  // settled.
  function dispatch(cmd) {
    inflight.add(cmd.id);
    onArrived(cmd);
    const ids = cmd.taskId ? [cmd.taskId] : (cmd.payload && cmd.payload.taskIds) || [];
    const keys = ids.length ? ids.map((id) => 'task:' + id) : ['cmd:' + cmd.id];
    const run = Promise.all(keys.map((key) => chains.get(key))).then(async () => {
      if (!running) { inflight.delete(cmd.id); return; } // not acked: the hub sends it again next time
      try {
        await onCommand(cmd);
      } catch (e) {
        outbox.push({ type: EVENTS[1], taskId: cmd.taskId, entry: { kind: 'Error', text: 'Could not handle "' + cmd.type + '": ' + (e && e.message || e) } });
      }
      // Not waited for here: a locked file must not hold up the task's next command.
      whenSaved().then(() => {
        inflight.delete(cmd.id);
        acks.push(cmd.id);
        if (wakers.send) wakers.send();
      });
    });
    for (const key of keys) chains.set(key, run);
    run.then(() => { for (const key of keys) if (chains.get(key) === run) chains.delete(key); });
  }

  async function pollStep() {
    abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout((pollWait + 15) * 1000)]);
    // The hub leaves out commands we already have, so the long-poll waits instead of repeating them.
    const skip = Array.from(inflight).concat(acks);
    const query = '/runner/commands?wait=' + pollWait + (skip.length ? '&skip=' + encodeURIComponent(skip.join(',')) : '');
    const { commands } = await request('GET', query, undefined, signal);
    for (const cmd of commands || []) {
      if (!running) return;
      if (!cmd || !cmd.id || inflight.has(cmd.id) || acks.includes(cmd.id)) continue;
      dispatch(cmd);
    }
  }

  return {
    start() {
      if (running || removed) return;
      running = true;
      stopping = new AbortController();
      outbox.onReady(() => { if (wakers.send) wakers.send(); });
      loops = [loop('send', sendStep), loop('poll', pollStep)];
    },
    async stop() {
      running = false;
      if (abort) abort.abort();
      stopping.abort();
      wakeAll();
      await Promise.all(loops);
      loops = [];
      await Promise.all(Array.from(chains.values())); // handlers already running finish first
    },
    flush
  };
}

module.exports = { create, REMOVED_MESSAGE };
