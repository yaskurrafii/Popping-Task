'use strict';
// Events waiting to be delivered to the hub, kept on disk so a restart or a hub outage loses nothing.
// Each event gets an increasing seq (the hub ignores seqs it has already applied).
// The epoch names one numbering: a new outbox file (lost or corrupted) starts at seq 1 again with a
// new epoch, and the hub, seeing the new epoch, forgets the last seq it applied.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const newEpoch = () => crypto.randomBytes(8).toString('hex');

function create(file) {
  let state = { epoch: '', nextSeq: 1, events: [] };
  const listeners = [];
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(saved.events)) state.events = saved.events;
    const maxSeq = state.events.reduce((m, e) => Math.max(m, e.seq), 0);
    state.nextSeq = Math.max(Number(saved.nextSeq) || 1, maxSeq + 1);
    if (typeof saved.epoch === 'string' && saved.epoch) state.epoch = saved.epoch;
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('[runner] could not read outbox, starting empty:', e.message);
    state = { epoch: '', nextSeq: 1, events: [] };
  }

  function persist() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, file);
  }

  if (!state.epoch) {
    state.epoch = newEpoch();
    persist();
  }

  return {
    get epoch() { return state.epoch; },
    push(ev) {
      const seq = state.nextSeq++;
      state.events.push(Object.assign({}, ev, { seq }));
      persist();
      for (const fn of listeners) fn();
      return seq;
    },
    pending() { return state.events.slice(); },
    ackUpTo(seq) {
      const keep = state.events.filter((e) => e.seq > seq);
      if (keep.length === state.events.length) return;
      state.events = keep;
      persist();
    },
    onPush(fn) { listeners.push(fn); },
    get size() { return state.events.length; }
  };
}

module.exports = { create };
