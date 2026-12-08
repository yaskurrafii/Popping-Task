'use strict';
// Writes the runner's JSON files. Each file is replaced atomically: the new content goes to a .tmp file,
// is flushed to the disk and then renamed, so a power cut leaves the old or the new file, never a torn one.
// On Windows another program (OneDrive, a virus scanner) can lock a file for a few seconds: the newest data
// then stays in memory and is written as soon as the file is free.
const fs = require('fs');
const path = require('path');

const LOCKED = ['EPERM', 'EBUSY', 'EACCES'];
const RETRY_MS = [50, 100, 200, 400]; // then every 500 ms
const SLOW_RETRY_MS = 1000; // once the problem has been logged
const QUIET_MS = 5000; // a lock shorter than this is not worth a message

const isLocked = (e) => !!e && LOCKED.includes(e.code);

// For files that are written now and then. It waits for the disk; a group (below) does not.
function replace(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

// The parsed file, or undefined when there is none. A locked file throws: starting without its data
// would overwrite it later. So does invalid JSON (a SyntaxError), which the caller decides about.
function readJson(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return undefined;
    throw e;
  }
  return JSON.parse(text.replace(/^﻿/, '')); // some editors add a byte order mark
}

// Keep a damaged file for inspection, once (it stays in place until the next save). Returns the copy's name.
function keepDamaged(file) {
  const dir = path.dirname(file);
  const prefix = path.basename(file) + '.corrupt-';
  const text = fs.readFileSync(file);
  const same = fs.readdirSync(dir).find((f) => f.startsWith(prefix) && text.equals(fs.readFileSync(path.join(dir, f))));
  if (same) return same;
  const name = prefix + Date.now();
  fs.writeFileSync(path.join(dir, name), text);
  return name;
}

// readJson() for files the runner can go on without. A damaged file (invalid JSON, or not `valid`) is
// kept as a copy, and its .bak file is used if there is a good one. undefined when there is no data.
function readOrBackup(file, valid, error = console.error) {
  const good = (f) => {
    try {
      const v = readJson(f);
      return v === undefined || valid(v) ? { v } : null;
    } catch (e) {
      if (e.code) throw e;
      return null;
    }
  };
  const main = good(file);
  if (main) return main.v;
  const bak = good(file + '.bak');
  const found = !!bak && bak.v !== undefined;
  error('[runner] ' + path.basename(file) + ' is damaged (kept as ' + keepDamaged(file) + '). ' +
    (found ? 'Using the copy in ' + path.basename(file) + '.bak.' : 'There is no usable copy, starting empty.'));
  return found ? bak.v : undefined;
}

// Call `fn` until it does not fail on a locked file, for up to `ms`.
async function retryLocked(fn, ms = QUIET_MS) {
  const end = Date.now() + ms;
  for (let attempt = 0; ; attempt++) {
    try { return await fn(); } catch (e) {
      if (!isLocked(e) || Date.now() >= end) throw e;
    }
    await new Promise((r) => setTimeout(r, RETRY_MS[attempt] || 500));
  }
}

// Write `text` and wait until it is on the disk, then call `then` while the file is still open.
async function writeSynced(file, text, then = async () => {}) {
  const handle = await fs.promises.open(file, 'w');
  try {
    await handle.writeFile(text);
    await handle.sync();
    await then(handle);
  } finally {
    await handle.close();
  }
}

// Files that are written in the order they were opened: a file is only written when the ones before
// it are up to date. So after a crash tasks.json never holds a change the outbox does not know of.
// Writing happens in rounds, in the background: a round writes what had changed when it began, and
// everything that changes meanwhile is written together in the next one. So a burst of changes costs
// a few flushes of the disk, not one each.
function create({ error = console.error } = {}) {
  const entries = []; // {path, bak, next}; next is the {text, onSaved} to write, null when up to date
  let timer = null; // the next round, or the next attempt while a write fails
  let round = null; // {waiters} while a round is writing
  let problem = null; // {since, attempt, logged, e} while a write fails
  let closed = false;
  let waiters = []; // waiting for changes that are not in the current round

  const changed = () => entries.some((f) => f.next);

  function schedule() {
    if (timer || round || closed) return;
    // Not at once: a change usually touches more than one file.
    timer = setImmediate(() => { timer = null; writeRound(); });
  }

  // The contents are taken together at the start of the round, so the files fit each other.
  async function writeRound() {
    const batch = entries.filter((f) => f.next).map((f) => ({ f, job: f.next, text: typeof f.next.text === 'function' ? f.next.text() : f.next.text }));
    for (const { f } of batch) f.next = null;
    round = { waiters: waiters.splice(0) };
    let done = 0;
    try {
      for (const { f, job, text } of batch) {
        await write(f, text);
        if (closed) return;
        done++;
        if (job.onSaved) job.onSaved();
      }
    } catch (e) {
      // What was not written goes into the next attempt, unless there is something newer.
      for (const { f, job } of batch.slice(done)) f.next = f.next || job;
      waiters.unshift(...round.waiters);
      round = null;
      if (!closed) failed(batch[done].f, e);
      return;
    }
    if (problem && problem.logged) error('[runner] files can be written again');
    problem = null;
    const ended = round.waiters;
    round = null;
    if (changed()) schedule();
    ended.forEach((resolve) => resolve(true));
  }

  async function write(f, text) {
    fs.mkdirSync(path.dirname(f.path), { recursive: true });
    // The .bak file is written in place, while the file itself is still the whole old one.
    if (f.bak) await writeSynced(f.path + '.bak', text);
    await writeSynced(f.path + '.tmp', text, async (handle) => {
      if (closed) return;
      fs.renameSync(f.path + '.tmp', f.path);
      await handle.sync(); // the new name too: what is reported as saved must survive a power cut
    });
  }

  function failed(f, e) {
    problem = problem || { since: Date.now(), attempt: 0, logged: false };
    problem.e = e;
    if (!problem.logged && (!isLocked(e) || Date.now() - problem.since >= QUIET_MS)) {
      problem.logged = true;
      error('[runner] could not write ' + path.basename(f.path) + ', keeping the data in memory and trying again: ' + e.message);
    }
    timer = setTimeout(() => { timer = null; writeRound(); }, problem.logged ? SLOW_RETRY_MS : RETRY_MS[problem.attempt++] || 500);
    timer.unref();
  }

  return {
    // bak: also keep a copy in <file>.bak, for readOrBackup().
    open(file, { bak = false } = {}) {
      const f = { path: file, bak, next: null };
      entries.push(f);
      return {
        // Never throws. `text` may be a function that makes the text when it is needed. onSaved is called
        // once the text is on disk, unless a newer write replaced it before that (then only the newer one's
        // is called).
        write(text, onSaved = null) {
          if (closed) return error('[runner] ' + path.basename(file) + ' was changed after the runner stopped; not saved');
          f.next = { text, onSaved };
          schedule();
        }
      };
    },
    // Resolves true once everything written before this call is on disk, or false after `ms` (no limit
    // without it).
    saved(ms) {
      if (!round && !changed()) return Promise.resolve(true);
      return new Promise((resolve) => {
        const list = changed() ? waiters : round.waiters;
        let limit = null;
        const done = (ok) => { clearTimeout(limit); resolve(ok); };
        if (ms !== undefined) limit = setTimeout(() => done(false), ms);
        list.push(done);
      });
    },
    get problem() { return problem ? problem.e : null; },
    // Nothing is written after this: another runner may own the files now.
    close() { closed = true; clearTimeout(timer); clearImmediate(timer); timer = null; }
  };
}

module.exports = { create, replace, readJson, readOrBackup, keepDamaged, retryLocked, isLocked };
