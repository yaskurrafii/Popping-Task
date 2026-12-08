'use strict';
// Events waiting to be delivered to the hub, kept on disk so a restart or a hub outage loses nothing.
// Each event gets an increasing seq (the hub ignores seqs it has already applied).
// The epoch names one numbering: a new outbox file (lost or corrupted) starts at seq 1 again with a
// new epoch, and the hub, seeing the new epoch, forgets the last seq it applied. There is no .bak file:
// `fresh` then makes the local store report its tasks again.
const crypto = require('crypto');
const files = require('./files');

const newEpoch = () => crypto.randomBytes(8).toString('hex');

// outbox.files is the group of files written after the outbox (see files.js).
function create(file, { error = console.error } = {}) {
  const saved = files.readOrBackup(file, (v) => !!v && Array.isArray(v.events), error) || {};
  const state = { epoch: typeof saved.epoch === 'string' ? saved.epoch : '', nextSeq: 1, events: saved.events || [] };
  const maxSeq = state.events.reduce((m, e) => Math.max(m, e.seq), 0);
  state.nextSeq = Math.max(Number(saved.nextSeq) || 1, maxSeq + 1);
  const fresh = !state.epoch;
  let savedSeq = fresh ? 0 : state.nextSeq; // events below this seq are on disk, with their epoch
  const listeners = [];
  const group = files.create({ error });
  const out = group.open(file);

  // The text is made when it is written: in a burst that is not once per event.
  function persist() {
    let next;
    out.write(() => {
      next = state.nextSeq;
      return JSON.stringify(state);
    }, () => {
      if (next === savedSeq) return;
      savedSeq = next;
      for (const fn of listeners) fn();
    });
  }

  if (fresh) {
    state.epoch = newEpoch();
    persist();
  }

  return {
    fresh,
    get epoch() { return state.epoch; },
    push(ev) {
      const seq = state.nextSeq++;
      state.events.push(Object.assign({}, ev, { seq }));
      persist();
      return seq;
    },
    pending() { return state.events.slice(); },
    // The events that may be sent: one that is not on disk yet would lose its seq in a crash, and the
    // hub would then ignore the next event with that seq.
    ready() { return state.events.filter((e) => e.seq < savedSeq); },
    ackUpTo(seq) {
      const keep = state.events.filter((e) => e.seq > seq);
      if (keep.length === state.events.length) return;
      state.events = keep;
      persist();
    },
    onReady(fn) { listeners.push(fn); },
    files: group,
    get size() { return state.events.length; }
  };
}

module.exports = { create };
