'use strict';
// Writes the runner's JSON files. Each file is replaced atomically (tmp + rename). On Windows another
// program (OneDrive, a virus scanner) can lock a file for a few seconds: the newest data then stays
// in memory and is written as soon as the file is free.
const fs = require('fs');
const path = require('path');

const LOCKED = ['EPERM', 'EBUSY', 'EACCES'];
const RETRY_MS = [50, 100, 200, 400]; // then every 500 ms
const SLOW_RETRY_MS = 1000; // once the problem has been logged
const QUIET_MS = 5000; // a lock shorter than this is not worth a message

const isLocked = (e) => !!e && LOCKED.includes(e.code);

function replace(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text);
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
  return JSON.parse(text.replace(/^\uFEFF/, '')); // some editors add a byte order mark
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

// Files that are written in the order they were opened: a file is only written when the ones before
// it are up to date. So after a crash tasks.json never holds a change the outbox does not know of.
function create({ error = console.error } = {}) {
  const entries = []; // {path, text, onSaved}; text is null when the file is up to date
  let timer = null;
  let problem = null; // {since, attempt, logged, e} while a write fails
  let closed = false;
  let waiters = [];

  function flush() {
    timer = null;
    for (const f of entries) {
      if (f.text === null) continue;
      try { replace(f.path, f.text); } catch (e) { return failed(f, e); }
      const { onSaved } = f;
      f.text = null;
      f.onSaved = null;
      if (onSaved) onSaved();
    }
    if (problem && problem.logged) error('[runner] files can be written again');
    problem = null;
    waiters.splice(0).forEach((done) => done(true));
  }

  function failed(f, e) {
    problem = problem || { since: Date.now(), attempt: 0, logged: false };
    problem.e = e;
    if (!problem.logged && (!isLocked(e) || Date.now() - problem.since >= QUIET_MS)) {
      problem.logged = true;
      error('[runner] could not write ' + path.basename(f.path) + ', keeping the data in memory and trying again: ' + e.message);
    }
    timer = setTimeout(flush, problem.logged ? SLOW_RETRY_MS : RETRY_MS[problem.attempt++] || 500);
    timer.unref();
  }

  const upToDate = () => entries.every((f) => f.text === null);

  return {
    open(file) {
      const f = { path: file, text: null, onSaved: null };
      entries.push(f);
      return {
        // Never throws. onSaved is called once the text is on disk, unless a newer write replaced it
        // before that (then only the newer one's is called).
        write(text, onSaved = null) {
          if (closed) return error('[runner] ' + path.basename(file) + ' was changed after the runner stopped; not saved');
          f.text = text;
          f.onSaved = onSaved;
          if (!timer) flush();
        }
      };
    },
    // Resolves true once everything is on disk, or false after `ms` (no limit without it).
    saved(ms) {
      if (upToDate()) return Promise.resolve(true);
      return new Promise((resolve) => {
        const limit = ms === undefined ? null : setTimeout(() => { waiters = waiters.filter((w) => w !== done); resolve(false); }, ms);
        const done = (ok) => { clearTimeout(limit); resolve(ok); };
        waiters.push(done);
      });
    },
    get problem() { return problem ? problem.e : null; },
    // Nothing is written after this: another runner may own the files now.
    close() { closed = true; clearTimeout(timer); timer = null; }
  };
}

module.exports = { create, replace, readJson, retryLocked, isLocked };
