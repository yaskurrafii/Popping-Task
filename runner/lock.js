'use strict';
// Only one runner may use a data folder: two would run the same tasks twice and fight over the files.
// On Windows the lock is a named pipe, which the system releases when the process ends, also after a
// crash or a power cut; data/runner.lock only names the owner's pid for the message. Elsewhere the
// file is the lock, and one whose process is gone is taken over.
const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');

const running = (pid) => Object.assign(new Error('Another Taskpilot runner is already running on this device (pid ' + (pid || 'unknown') + ').'), { code: 'RUNNER_RUNNING' });

function readPid(file) {
  try { return parseInt(fs.readFileSync(file, 'utf8'), 10); } catch (e) { return NaN; }
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function pipeName(dataDir) {
  const dir = fs.realpathSync.native(path.resolve(dataDir)).toLowerCase();
  return '\\\\.\\pipe\\taskpilot-runner-' + crypto.createHash('sha256').update(dir).digest('hex').slice(0, 32);
}

async function takePipe(dataDir, file) {
  const server = net.createServer((socket) => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(pipeName(dataDir), resolve);
    });
  } catch (e) {
    throw e.code === 'EADDRINUSE' ? running(readPid(file)) : e;
  }
  server.on('error', () => {}); // a failed accept; the pipe stays ours
  server.unref();
  try { fs.writeFileSync(file, String(process.pid)); } catch (e) { /* only used in the message */ }
  return () => {
    // While the pipe is still held, so this cannot be the next owner's file.
    try { fs.unlinkSync(file); } catch (e) { /* already gone */ }
    return new Promise((resolve) => server.close(() => resolve()));
  };
}

function takeFile(file) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => { try { fs.unlinkSync(file); } catch (e) { /* already gone */ } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = readPid(file);
      if (pid > 0 && pidAlive(pid)) throw running(pid);
      try { fs.unlinkSync(file); } catch (err) { /* removed meanwhile */ }
    }
  }
  throw new Error('Could not take the runner lock at ' + file);
}

// Resolves to an async function that releases the lock.
async function take(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'runner.lock');
  const release = process.platform === 'win32' ? await takePipe(dataDir, file) : takeFile(file);
  let released = null;
  return () => {
    if (!released) released = Promise.resolve(release());
    return released;
  };
}

module.exports = { take, running };
