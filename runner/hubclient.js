'use strict';
// Talks to the hub: long-polls for commands, delivers events from the outbox, and backs off when the hub is unreachable.
const { EVENTS } = require('../shared/protocol');

const REMOVED_MESSAGE = 'This device was removed from the hub. Pair it again to continue.';
const BATCH = 100;
const SEND_TIMEOUT_MS = 30000;

class RemovedError extends Error {}

function create({ cfg, outbox, onCommand, onRemoved, pollWait = 25, backoff = [1000, 2000, 5000, 10000], log = console.log, error = console.error }) {
  const base = String(cfg.hubUrl).replace(/\/+$/, '');
  let running = false;
  let removed = false;
  let abort = null;
  let stopping = new AbortController(); // aborted by stop() so an event POST cannot hold it up
  const wakers = { send: null, poll: null }; // one per loop, so waking one never strands the other
  let loops = [];
  const acks = []; // command ids handled but not yet reported to the hub
  let flushing = Promise.resolve();

  async function request(method, path, body, signal) {
    const res = await fetch(base + path, {
      method, signal,
      headers: { Authorization: 'Bearer ' + cfg.token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    if (res.status === 401) throw new RemovedError(REMOVED_MESSAGE);
    if (!res.ok) throw new Error('Hub answered ' + res.status);
    return res.json();
  }

  async function sendAll() {
    while (outbox.size || acks.length) {
      const events = outbox.pending().slice(0, BATCH);
      const ack = acks.slice();
      const signal = AbortSignal.any([stopping.signal, AbortSignal.timeout(SEND_TIMEOUT_MS)]);
      await request('POST', '/runner/events', { events, ack }, signal);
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
    await new Promise((resolve) => { wakers.send = resolve; if (outbox.size || acks.length) resolve(); });
  }

  async function pollStep() {
    abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout((pollWait + 15) * 1000)]);
    const { commands } = await request('GET', '/runner/commands?wait=' + pollWait, undefined, signal);
    for (const cmd of commands || []) {
      if (!running) return;
      if (acks.includes(cmd.id)) continue; // still waiting to be acked
      try {
        await onCommand(cmd);
      } catch (e) {
        outbox.push({ type: EVENTS[1], taskId: cmd.taskId, entry: { kind: 'Error', text: 'Could not handle "' + cmd.type + '": ' + (e && e.message || e) } });
      }
      acks.push(cmd.id);
    }
    if (acks.length) await flush();
  }

  return {
    start() {
      if (running || removed) return;
      running = true;
      stopping = new AbortController();
      outbox.onPush(() => { if (wakers.send) wakers.send(); });
      loops = [loop('send', sendStep), loop('poll', pollStep)];
    },
    async stop() {
      running = false;
      if (abort) abort.abort();
      stopping.abort();
      wakeAll();
      await Promise.all(loops);
      loops = [];
    },
    flush
  };
}

module.exports = { create, REMOVED_MESSAGE };
