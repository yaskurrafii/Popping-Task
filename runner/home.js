'use strict';
// The folder of this device's own files: config.json, data/, workspace/ (cloned repos) and .taskpilot/
// (worktrees). Not the project folder: that may be synced to another PC, which would then be the same
// device, and a sync program locks and uploads the worktrees.
//
// Earlier versions kept all of it in the project's runner/ folder. move() takes config.json and data/
// from there. Worktrees and cloned repos stay where they are, because git and the hub know them by
// their absolute path; old-folders.json lists the folders they may still be in.
//
// For the install scripts:
//   node runner/home.js                print {home, uiPort} as JSON, change nothing
//   node runner/home.js --move <dir>   move() from another project's runner folder
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const config = require('./config');
const files = require('./files');
const lock = require('./lock');

const MOVE_WAIT_MS = 30000;

function folder(env = process.env) {
  if (env.TASKPILOT_HOME) return path.resolve(env.TASKPILOT_HOME);
  if (process.platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Taskpilot');
  return path.join(path.isAbsolute(env.XDG_DATA_HOME || '') ? env.XDG_DATA_HOME : path.join(os.homedir(), '.local', 'share'), 'taskpilot');
}

const listFile = (dir) => path.join(dir, 'old-folders.json');

// The runner folders of earlier versions that `dir` was moved from.
function oldFolders(dir) {
  let list;
  try { list = files.readJson(listFile(dir)); } catch (e) {
    if (e.code) throw e; // locked
  }
  return Array.isArray(list) ? list.filter((f) => typeof f === 'string') : [];
}

const holdsWork = (from) => [path.join(from, 'workspace'), path.join(from, '.taskpilot', 'worktrees'), path.join(from, '..', '.taskpilot', 'worktrees')].some((d) => fs.existsSync(d));

function remember(from, dir) {
  const list = oldFolders(dir);
  if (!list.includes(from)) files.replace(listFile(dir), JSON.stringify(list.concat(from), null, 2));
}

// A runner from before the named pipe lock holds only the pid file. It counts while a node process has
// that pid and is older than the file; a younger one just got the same pid. (Elsewhere the file is the lock.)
async function checkOldLock(dataDir) {
  if (process.platform !== 'win32') return;
  const file = path.join(dataDir, 'runner.lock');
  let pid, written;
  try {
    pid = parseInt(fs.readFileSync(file, 'utf8'), 10);
    written = fs.statSync(file).mtimeMs;
    process.kill(pid, 0);
  } catch (e) {
    if (e.code !== 'EPERM') return;
  }
  const script = "$p = Get-CimInstance Win32_Process -Filter \"ProcessId = " + pid + " and Name = 'node.exe'\"; if ($p) { ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() }";
  const started = await new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true }, (err, out) => (err ? reject(err) : resolve(parseInt(out, 10))));
  });
  if (started <= written) throw lock.running(pid);
}

// Take the settings and tasks from `from` (an earlier version's runner folder), once. config.json is
// written last: until then nothing counts as moved, and the next start does it again.
async function move(from, dir = folder()) {
  from = path.resolve(from);
  if (path.relative(from, dir) === '') return;
  if (fs.existsSync(config.file(from)) && !fs.existsSync(config.file(dir))) await copy(from, dir);
  // What cannot be deleted now is not used any more, and is tried again at the next start.
  try { await removeMoved(from, dir); } catch (e) {
    console.error('[runner] could not delete the moved files in ' + from + ': ' + e.message);
  }
}

async function copy(from, dir) {
  const oldData = path.join(from, 'data');
  await checkOldLock(oldData);
  const unlockOld = await lock.take(oldData);
  try {
    const unlock = await lock.take(path.join(dir, 'data'));
    try {
      if (fs.existsSync(config.file(dir))) return; // another process was faster
      await files.retryLocked(() => {
        for (const name of fs.readdirSync(oldData)) {
          if (name !== 'runner.lock' && !name.endsWith('.tmp')) fs.cpSync(path.join(oldData, name), path.join(dir, 'data', name), { recursive: true });
        }
        remember(from, dir);
        files.replace(config.file(dir), fs.readFileSync(config.file(from)));
      }, MOVE_WAIT_MS);
    } finally {
      await unlock();
    }
  } finally {
    await unlockOld();
  }
}

// Only when they are the files that were moved: config.json holds the token of this device. It goes first.
// Until data/ is gone too, config.json.moved says that it was moved (the name is git-ignored).
async function removeMoved(from, dir) {
  if (!oldFolders(dir).includes(from) || !fs.existsSync(from)) return;
  const oldData = path.join(from, 'data');
  const mark = config.file(from) + '.moved';
  if (fs.existsSync(config.file(from))) {
    const [was, is] = [from, dir].map((d) => fs.readFileSync(config.file(d)));
    if (!was.equals(is) && JSON.parse(was).deviceId !== JSON.parse(is).deviceId) return;
    const unlock = await lock.take(oldData); // not while an earlier version still runs on them
    try {
      fs.writeFileSync(mark, '');
      await files.retryLocked(() => fs.rmSync(config.file(from), { force: true }));
    } finally {
      await unlock();
    }
  }
  // Copies of a damaged config.json have a token in them too.
  for (const name of fs.readdirSync(from).filter((f) => f.startsWith('config.json.corrupt-'))) {
    await files.retryLocked(() => {
      fs.copyFileSync(path.join(from, name), path.join(dir, name));
      fs.rmSync(path.join(from, name));
    });
  }
  if (!fs.existsSync(mark)) return;
  await files.retryLocked(() => fs.rmSync(oldData, { recursive: true, force: true }));
  fs.rmSync(mark);
}

// The settings the app will start with, also before move(). `oldRunner` is the runner folder of the project
// that the installer will replace; its settings are taken over first. Changes nothing.
function settings(projectRunner, dir = folder(), oldRunner = '') {
  const from = [dir, oldRunner, projectRunner].find((d) => d && fs.existsSync(config.file(d))) || dir;
  return config.peek(from, { envFile: path.join(projectRunner, '..', '.env') });
}

module.exports = { folder, oldFolders, move, settings };

async function main() {
  if (process.argv[2] === '--move') {
    const from = path.resolve(process.argv[3]);
    await move(from);
    // Also without settings to move: that project's worktrees may be in use.
    if (fs.existsSync(from) && holdsWork(from)) remember(from, folder());
    return;
  }
  // --old <runner folder>: the settings of the install that will be replaced count, as they will be taken over.
  const old = process.argv[2] === '--old' && process.argv[3] ? path.resolve(process.argv[3]) : '';
  const info = JSON.stringify({ home: folder(), uiPort: settings(__dirname, folder(), old).uiPort });
  console.log(info.replace(/[^\x20-\x7e]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))); // the console may not be UTF-8
}

if (require.main === module) main().catch((e) => { console.error(e.message || e); process.exit(1); });
