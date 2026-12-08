'use strict';
// Ends a child process together with everything it started (git runs hooks, claude runs shells).
// On Windows `taskkill /T` follows the parent ids, but programs of Git's sh lose their parent when
// they are started. So children get a mark in their environment, which those programs inherit, and
// Git's own /proc finds them by it.
const { execFile } = require('child_process');
const crypto = require('crypto');
const path = require('path');

const MARK = 'TASKPILOT_PROC';
const AGAIN_MS = 1000;
const LEFT_BEHIND_MS = 10000;
const FORCE_AFTER = 5; // attempts with SIGTERM before SIGKILL (not Windows)
const FIND = 'PATH=/usr/bin; for f in $(grep -lzx "' + MARK + '=$1" /proc/[0-9]*/environ 2>/dev/null); do cat "${f%environ}winpid"; done';

const run = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { windowsHide: true }, (err, stdout) => resolve(String(stdout || '')));
});

let shell = null;
function gitShell() {
  if (!shell) shell = run('git', ['--exec-path']).then((p) => path.resolve(p.trim(), '..', '..', '..', 'usr', 'bin', 'sh.exe'));
  return shell;
}

// An environment for a child that killTree(child, mark) can end.
function marked(env = process.env) {
  const mark = crypto.randomBytes(8).toString('hex');
  return { mark, env: { ...env, [MARK]: mark } };
}

const hasExited = (child) => child.exitCode !== null || child.signalCode !== null;
const taskkill = (pid) => run('taskkill', ['/pid', String(pid), '/T', '/F']);

// Tries again until the child is gone and nothing holds its output open any more ('close'). A process
// that was left behind and cannot be found may do that forever, so once the child itself has been gone
// for LEFT_BEHIND_MS its output is closed on this side, which also leads to 'close'.
function killTree(child, mark) {
  if (!child.pid) return;
  let closed = false;
  let timer = null;
  let goneAt = null;
  child.once('close', () => { closed = true; clearTimeout(timer); });
  const attempt = async (n) => {
    if (process.platform === 'win32') {
      if (!hasExited(child)) await taskkill(child.pid);
      if (!closed) await Promise.all((await run(await gitShell(), ['-c', FIND, 'sh', mark])).split(/\s+/).filter(Boolean).map(taskkill));
    } else if (!hasExited(child)) {
      child.kill(n < FORCE_AFTER ? 'SIGTERM' : 'SIGKILL');
    }
    if (hasExited(child) && goneAt === null) goneAt = Date.now();
    if (goneAt !== null && Date.now() - goneAt >= LEFT_BEHIND_MS) {
      child.stdout.destroy();
      child.stderr.destroy();
      return;
    }
    if (!closed) timer = setTimeout(attempt, AGAIN_MS, n + 1);
  };
  attempt(0);
}

module.exports = { marked, killTree };
