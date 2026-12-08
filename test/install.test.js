'use strict';
// The Windows install: what the script would do (-DryRun only: no task or Start Menu entry is ever
// made here), and the hidden app started by the command the log-on task uses, on a copy in a temp folder.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFile, execFileSync, spawn } = require('child_process');
const { startHub } = require('./helpers');
const scheduler = require('../server/scheduler');

const ROOT = path.join(__dirname, '..');
const FAKE = path.join(__dirname, 'fixtures', 'fake-claude.js');
const WINDOWS = { skip: process.platform !== 'win32' && 'needs Windows' };

let base, cleanup;

beforeEach(() => {
  cleanup = [];
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tp install-')));
});

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
});

async function until(fn, ms = 20000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out waiting for condition');
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return false; }
}

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

// A copy of the project with its own config and data.
async function install(name) {
  const root = path.join(base, name);
  const own = /^(config\.json.*|data|workspace|\.taskpilot)$/;
  const runner = path.join(ROOT, 'runner');
  for (const d of ['runner', 'shared', 'web', 'scripts']) {
    fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true, filter: (f) => path.dirname(f) !== runner || !own.test(path.basename(f)) });
  }
  const port = await freePort();
  fs.writeFileSync(path.join(root, 'runner', 'config.json'), JSON.stringify({
    uiPort: port, claude: { bin: process.execPath, prefixArgs: [FAKE] }, allowedRoots: [base]
  }));
  return { root, port, url: 'http://127.0.0.1:' + port };
}

function powershell(args) {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args], { windowsHide: true }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, out: stdout + stderr });
    });
  });
}

const dryRun = (root, ...args) => powershell(['-File', path.join(root, 'scripts', 'install-autostart.ps1'), ...args, '-DryRun']);

const quote = (s) => "'" + s.replace(/'/g, "''") + "'";
const stopRunner = (root, seconds) => powershell(['-Command', '. ' + quote(path.join(root, 'scripts', 'runner-process.ps1')) + '; Stop-Runner -Root ' + quote(root) + ' -WaitSeconds ' + seconds]);

const status = (app) => fetch(app.url + '/local/status').then((r) => r.json(), () => null);

// The command of the log-on task. Started through WMI it inherits nothing from this process, as from
// Task Scheduler; `deaf` starts it in a process group of its own, where Ctrl+C has no effect.
// Resolves to the pid of the console host.
async function startHidden(app, { deaf = false } = {}) {
  const conhost = path.join(process.env.SystemRoot, 'System32', 'conhost.exe');
  let pid;
  if (deaf) {
    pid = spawn(conhost, ['--headless', process.execPath, 'runner\\index.js', '--background'], { cwd: app.root, detached: true, stdio: 'ignore' }).pid;
  } else {
    const line = conhost + ' --headless "' + process.execPath + '" runner\\index.js --background';
    const { out } = await powershell(['-Command', '(Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{ CommandLine = ' + quote(line) + '; CurrentDirectory = ' + quote(app.root) + ' }).ProcessId']);
    pid = parseInt(out, 10);
    assert.ok(pid > 0, out);
  }
  cleanup.push(async () => {
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    await until(async () => !(await status(app)));
  });
  return pid;
}

// A paired app whose agent is at work. Returns the pids and the task as the device has it on disk.
async function working(app, opts) {
  const hub = await startHub({ password: 'correct horse' });
  cleanup.push(() => hub.close());
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=Test', 'commit', '-q', '--allow-empty', '-m', 'first');
  const agentPid = path.join(base, 'agent.pid');
  const script = path.join(base, 'script.json');
  fs.writeFileSync(script, JSON.stringify([{ line: { type: 'system', subtype: 'init', session_id: 's-1' } }, { sleep: 120000 }]));
  const wrapper = path.join(base, 'claude.js');
  fs.writeFileSync(wrapper, "if (process.argv.includes('--mcp-config')) require('fs').writeFileSync(" + JSON.stringify(agentPid) + ', String(process.pid));\n' +
    'process.env.FAKE_CLAUDE_SCRIPT = ' + JSON.stringify(script) + ';\nrequire(' + JSON.stringify(FAKE) + ');');
  const file = path.join(app.root, 'runner', 'config.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), claude: { bin: process.execPath, prefixArgs: [wrapper] } }));

  const host = await startHidden(app, opts);
  await until(() => status(app));
  const post = async (p, body) => {
    const res = await fetch(app.url + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const json = await res.json();
    assert.strictEqual(res.status, 200, JSON.stringify(json));
    return json;
  };
  await post('/local/pair', { hubUrl: hub.url, password: 'correct horse', name: 'Laptop' });
  await until(async () => (await (await fetch(app.url + '/api/state')).json()).devices.some((d) => d.online));
  const { folder } = await post('/api/folders', { input: repo });
  const { board } = await post('/api/boards', { name: 'Work', folderIds: [folder.id] });
  await post('/api/tasks', { boardId: board.id, title: 'Wait' });
  scheduler.tick();
  const data = path.join(app.root, 'runner', 'data');
  const task = () => JSON.parse(fs.readFileSync(path.join(data, 'tasks.json'), 'utf8')).tasks[0];
  await until(() => { try { return fs.existsSync(agentPid) && task().sessionId === 's-1'; } catch (e) { return false; } });
  return { host, node: parseInt(fs.readFileSync(path.join(data, 'runner.lock'), 'utf8'), 10), agent: parseInt(fs.readFileSync(agentPid, 'utf8'), 10), task };
}

async function assertEndedAndResumable(w) {
  assert.deepStrictEqual([w.node, w.agent, w.host].map(alive), [false, false, false]);
  assert.strictEqual(w.task().status, 'doing'); // what recovery resumes at the next start
}

test('-Role runner -DryRun: the hidden command, the folder, the Start Menu entry, and nothing is written', WINDOWS, async () => {
  const app = await install('my install');
  const menu = path.join(base, 'menu');
  fs.mkdirSync(menu);
  const { code, out } = await dryRun(app.root, '-Role', 'runner', '-StartMenuDir', menu);
  assert.strictEqual(code, 0, out);
  assert.match(out, /Execute +: .*\\System32\\conhost\.exe\r?\n/i);
  assert.match(out, /Arguments +: --headless "[^"]+\\node\.exe" runner\\index\.js --background\r?\n/);
  assert.ok(out.replace(/\r?\n +/g, '').includes(app.root), out);
  assert.ok(out.includes(path.join(menu, 'Taskpilot.url')), out);
  assert.ok(out.includes(app.url), out);
  assert.deepStrictEqual(fs.readdirSync(menu), []);
});

test('-Role runner -Remove -DryRun names the task and the Start Menu entry and keeps both', WINDOWS, async () => {
  const app = await install('my install');
  const entry = path.join(base, 'Taskpilot.url');
  fs.writeFileSync(entry, 'x');
  const { code, out } = await dryRun(app.root, '-Role', 'runner', '-Remove', '-StartMenuDir', base);
  assert.strictEqual(code, 0, out);
  assert.match(out, /Would .*remove task 'Taskpilot Runner'/);
  assert.ok(out.includes(entry), out);
  assert.ok(fs.existsSync(entry));
});

test('the hidden app: a second copy exits and the first stays; when its console host ends, the app and its agent end and the task can resume', WINDOWS, async () => {
  const app = await install('my install');
  const w = await working(app);
  const second = await startHidden(app);
  await until(() => !alive(second));
  assert.strictEqual((await status(app)).paired, true);
  assert.ok(alive(w.node));

  process.kill(w.host); // TerminateProcess, as Task Scheduler does
  await until(() => !alive(w.node));
  await assertEndedAndResumable(w);
});

for (const deaf of [false, true]) {
  test('Stop-Runner ends the app of this folder and its agent so that the task can resume, and no app of another folder' + (deaf ? ', also when Ctrl+C has no effect' : ''), WINDOWS, async () => {
    const other = await install('my install 2');
    await startHidden(other);
    await until(() => status(other));
    const app = await install('my install');
    const w = await working(app, { deaf });

    const { code, out } = await stopRunner(app.root, deaf ? 2 : 30);
    assert.strictEqual(code, 0, out);
    assert.strictEqual(/did not stop by itself/.test(out), deaf, out);
    await until(() => !alive(w.host));
    await assertEndedAndResumable(w);
    assert.ok(await status(other));
  });
}

test('Assert-RunnerStopped refuses while an app runs, and ignores a left-over lock file', WINDOWS, async () => {
  const app = await install('my install');
  const check = () => powershell(['-Command', '. ' + quote(path.join(app.root, 'scripts', 'runner-process.ps1')) + '; Assert-RunnerStopped ' + quote(app.root) + ' ' + app.port]);
  const data = path.join(app.root, 'runner', 'data');
  fs.mkdirSync(data);
  const lock = path.join(data, 'runner.lock');

  fs.writeFileSync(lock, String(process.pid)); // a node process that is older than the file: its owner
  assert.ok((await check()).out.includes('still running (pid ' + process.pid + ')'));
  fs.utimesSync(lock, 1e9, 1e9); // the pid was used again
  const free = await check();
  assert.strictEqual(free.code, 0, free.out);

  await startHidden(app);
  await until(() => status(app));
  assert.ok((await check()).out.includes('Port ' + app.port + ' is used by node'));
});

test('the Start Menu entry opens the local page', WINDOWS, async () => {
  const app = await install('my install');
  const script = quote(path.join(app.root, 'scripts', 'install-autostart.ps1'));
  await powershell(['-Command', '. ' + script + ' -Role runner -DryRun -StartMenuDir ' + quote(base) + '; Write-StartMenuEntry $url']);
  assert.strictEqual(fs.readFileSync(path.join(base, 'Taskpilot.url'), 'utf8'), '[InternetShortcut]\r\nURL=' + app.url + '\r\n');
});
