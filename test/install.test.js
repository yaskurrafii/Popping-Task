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

// A copy of the project, and the folder where its app keeps its files.
async function install(name) {
  const root = path.join(base, name);
  const own = /^(config\.json.*|data|workspace|\.taskpilot)$/;
  const runner = path.join(ROOT, 'runner');
  for (const d of ['runner', 'shared', 'web', 'scripts']) {
    fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true, filter: (f) => path.dirname(f) !== runner || !own.test(path.basename(f)) });
  }
  const port = await freePort();
  const home = path.join(base, name + ' home');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    uiPort: port, claude: { bin: process.execPath, prefixArgs: [FAKE] }, allowedRoots: [base]
  }));
  return { root, home, port, url: 'http://127.0.0.1:' + port };
}

function powershell(app, args) {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args], { windowsHide: true, env: { ...process.env, TASKPILOT_HOME: app.home } }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, out: stdout + stderr });
    });
  });
}

const quote = (s) => "'" + s.replace(/'/g, "''") + "'";
const script = (app, name) => quote(path.join(app.root, 'scripts', name));

// The real Task Scheduler is out of reach in here: modules are not loaded by themselves, and its commands
// are replaced by fakes. $task is the installed task; $fail names the commands that fail. Each command
// that changes something is printed.
const FAKES = String.raw`
Import-Module Microsoft.PowerShell.Management, Microsoft.PowerShell.Utility, CimCmdlets, NetTCPIP
$PSModuleAutoLoadingPreference = 'None'
$ErrorActionPreference = 'Stop'
$global:task = $null
$global:fail = @()
function Note($text) { Write-Host "> $text"; if (($text -split ' ')[0] -in $global:fail) { Write-Error -Category PermissionDenied "$text is refused" -ErrorAction Stop } }
function New-ScheduledTaskAction($Execute, $Argument, $WorkingDirectory) { [pscustomobject]@{ WorkingDirectory = $WorkingDirectory } }
function New-ScheduledTaskTrigger([switch]$AtLogOn, [switch]$Once, $User, $At, $RepetitionInterval) { 'trigger' }
function New-ScheduledTaskSettingsSet($RestartCount, $RestartInterval, $MultipleInstances, $Priority, [switch]$AllowStartIfOnBatteries, [switch]$DontStopIfGoingOnBatteries, [switch]$StartWhenAvailable, $ExecutionTimeLimit) { [pscustomobject]@{ Enabled = $true } }
function New-ScheduledTaskPrincipal($UserId, $LogonType, $RunLevel) { 'principal' }
function Task($root, $state) { [pscustomobject]@{ Actions = @([pscustomobject]@{ WorkingDirectory = $root }); State = $state } }
function Get-ScheduledTask { [CmdletBinding()] param($TaskName) $global:task }
function Export-ScheduledTask { [CmdletBinding()] param($TaskName) $global:task.Actions[0].WorkingDirectory }
function Register-ScheduledTask { [CmdletBinding()] param($TaskName, $Action, $Trigger, $Settings, $Principal, $Xml, [switch]$Force)
  if ($Xml) { Note "restore $Xml"; $global:task = Task $Xml 'Ready' }
  else { Note "register $($Action.WorkingDirectory)"; $global:task = Task $Action.WorkingDirectory $(if ($Settings.Enabled) { 'Ready' } else { 'Disabled' }) } }
function Enable-ScheduledTask { [CmdletBinding()] param($TaskName) Note 'enable'; $global:task.State = 'Ready' }
function Disable-ScheduledTask { [CmdletBinding()] param($TaskName) Note 'disable'; $global:task.State = 'Disabled' }
function Start-ScheduledTask { [CmdletBinding()] param($TaskName) Note "start $($global:task.Actions[0].WorkingDirectory)"; if ($global:task.State -eq 'Disabled') { throw 'disabled' }; $global:task.State = 'Running' }
function Stop-ScheduledTask { [CmdletBinding()] param($TaskName) Note 'stop' }
function Unregister-ScheduledTask { [CmdletBinding(SupportsShouldProcess)] param($TaskName) Note 'unregister'; $global:task = $null }
`;

// Runs commands with the functions of the install scripts and the fakes. A failure exits with 1.
function withFakes(app, commands) {
  return powershell(app, ['-Command', FAKES + '. ' + script(app, 'runner-task.ps1') + '\ntry {\n' + commands + '\n} catch { Write-Host $_.Exception.Message; exit 1 } finally { Write-Host "task: $($global:task.State) $($global:task.Actions.WorkingDirectory)" }']);
}
const menuEntry = () => path.join(base, 'Taskpilot.url');
const INSTALL = (app) => 'Install-Runner ' + [app.root, menuEntry(), process.execPath, 'me'].map(quote).join(' ');
const REMOVE = (app) => 'Remove-Runner ' + [app.root, menuEntry(), process.execPath].map(quote).join(' ');
const changes = (out) => out.split(/\r?\n/).filter((l) => l.startsWith('> ')).map((l) => l.slice(2));

// Without the task that may be installed on this PC.
const dryRun = (app, ...args) => powershell(app, ['-Command', 'function Get-ScheduledTask {}; & ' + script(app, 'install-autostart.ps1') + ' ' + args.join(' ') + ' -DryRun']);
const stopRunner = (app, seconds) => powershell(app, ['-Command', '. ' + script(app, 'runner-process.ps1') + '; Stop-Runner -Root ' + quote(app.root) + ' -WaitSeconds ' + seconds]);

const status = (app) => fetch(app.url + '/local/status').then((r) => r.json(), () => null);

// The command of the log-on task. Started through WMI it inherits nothing from this process, as from
// Task Scheduler; `deaf` starts it in a process group of its own, where Ctrl+C has no effect.
// Resolves to the pid of the console host.
async function startHidden(app, { deaf = false } = {}) {
  const conhost = path.join(process.env.SystemRoot, 'System32', 'conhost.exe');
  let pid;
  if (deaf) {
    pid = spawn(conhost, ['--headless', process.execPath, 'runner\\index.js', '--background'], { cwd: app.root, env: { ...process.env, TASKPILOT_HOME: app.home }, detached: true, stdio: 'ignore' }).pid;
  } else {
    const line = conhost + ' --headless "' + process.execPath + '" runner\\index.js --background';
    const { out } = await powershell(app, ['-Command', '$s = New-CimInstance Win32_ProcessStartup -ClientOnly -Property @{ EnvironmentVariables = [string[]]@(Get-ChildItem env: | ForEach-Object { $_.Name + [char]61 + $_.Value }) }; (Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{ CommandLine = ' + quote(line) + '; CurrentDirectory = ' + quote(app.root) + '; ProcessStartupInformation = $s }).ProcessId']);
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
  const file = path.join(app.home, 'config.json');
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
  const data = path.join(app.home, 'data');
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
  const { code, out } = await dryRun(app, '-Role', 'runner', '-StartMenuDir', quote(menu));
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
  const { code, out } = await dryRun(app, '-Role', 'runner', '-Remove', '-StartMenuDir', quote(base));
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

    const { code, out } = await stopRunner(app, deaf ? 2 : 30);
    assert.strictEqual(code, 0, out);
    assert.strictEqual(/did not stop by itself/.test(out), deaf, out);
    await until(() => !alive(w.host));
    await assertEndedAndResumable(w);
    assert.ok(await status(other));
  });
}

test('Get-RunnerProblem names an app that still runs, and ignores a left-over lock file', WINDOWS, async () => {
  const app = await install('my [install]');
  const check = async () => (await powershell(app, ['-Command', '. ' + script(app, 'runner-process.ps1') + '; Get-RunnerProblem ' + quote(app.home) + ' ' + app.port])).out;
  const data = path.join(app.home, 'data');
  fs.mkdirSync(data);
  const lock = path.join(data, 'runner.lock');

  fs.writeFileSync(lock, String(process.pid)); // a node process that is older than the file: its owner
  assert.ok((await check()).includes('still running (pid ' + process.pid + ')'));
  fs.utimesSync(lock, 1e9, 1e9); // the pid was used again
  assert.strictEqual(await check(), '');

  await startHidden(app);
  await until(() => status(app));
  assert.ok((await check()).includes('Port ' + app.port + ' is used by node'));
});

// ---------- install and remove, with a fake Task Scheduler ----------

test('a first install registers, starts and writes the Start Menu entry', WINDOWS, async () => {
  const app = await install('my install');
  const { code, out } = await withFakes(app, INSTALL(app));
  assert.strictEqual(code, 0, out);
  assert.deepStrictEqual(changes(out), ['register ' + app.root, 'stop', 'enable', 'start ' + app.root]);
  assert.strictEqual(fs.readFileSync(menuEntry(), 'utf8'), '[InternetShortcut]\r\nURL=' + app.url + '\r\n');
});

test('when the task cannot be registered the running app is not stopped, and the message has the administrator hint', WINDOWS, async () => {
  const app = await install('my install');
  await startHidden(app);
  await until(() => status(app));
  const { code, out } = await withFakes(app, '$global:task = Task ' + quote(app.root) + " 'Running'; $global:fail = 'register'\n" + INSTALL(app));
  assert.strictEqual(code, 1, out);
  assert.match(out, /Nothing was changed/);
  assert.match(out, /as administrator/);
  assert.ok(out.includes('task: Running ' + app.root), out);
  assert.ok(await status(app));
});

test('a failure after the stop brings back the task that was installed before and starts it', WINDOWS, async () => {
  const app = await install('my install');
  for (const step of ['enable', 'home']) {
    if (step === 'home') fs.writeFileSync(path.join(app.root, 'runner', 'home.js'), "if (process.argv[2]) process.exit(1); console.log(JSON.stringify({ home: 'x', uiPort: " + app.port + ' }));');
    const { code, out } = await withFakes(app, '$global:task = Task ' + quote(app.root) + " 'Running'; $global:fail = '" + step + "'\n" + INSTALL(app));
    assert.strictEqual(code, 1, out);
    assert.deepStrictEqual(changes(out).slice(-2), ['restore ' + app.root, 'start ' + app.root]);
    assert.match(out, /installed before was started again/);
    assert.ok(out.includes('task: Running ' + app.root), out);
  }
});

test('when nothing can be brought back, the message says that Taskpilot is stopped and how to start it', WINDOWS, async () => {
  const app = await install('my install');
  for (const before of ['', '$global:task = Task ' + quote(app.root) + " 'Running'; "]) {
    const { code, out } = await withFakes(app, before + "$global:fail = 'start'\n" + INSTALL(app));
    assert.strictEqual(code, 1, out);
    assert.match(out, /Taskpilot is stopped now\. Double-click install-device\.cmd/);
    assert.ok(/task: Ready/.test(out), out); // not disabled: it starts at the next log-on
  }
});

test('a Start Menu entry that cannot be written does not prevent the start', WINDOWS, async () => {
  const app = await install('my install');
  fs.mkdirSync(menuEntry());
  const { code, out } = await withFakes(app, INSTALL(app));
  assert.strictEqual(code, 0, out);
  assert.ok(out.includes('task: Running ' + app.root), out);
  assert.ok(out.includes('open ' + app.url), out);
});

test('installing from another folder names the folder it replaces, stops its app and takes over its files', WINDOWS, async () => {
  const app = await install('new copy');
  const old = { ...await install('old copy'), home: app.home };
  fs.writeFileSync(path.join(app.home, 'config.json'), JSON.stringify({ uiPort: old.port, deviceId: 'd_1' }));
  const host = await startHidden(old);
  await until(() => status(old));
  // An earlier version kept its files in the project.
  fs.renameSync(path.join(app.home, 'config.json'), path.join(old.root, 'runner', 'config.json'));
  const { code, out } = await withFakes(app, '$global:task = Task ' + quote(old.root) + " 'Running'\n" + INSTALL(app));
  assert.strictEqual(code, 0, out);
  assert.ok(out.includes('replaces the Taskpilot that was installed from ' + old.root), out);
  await until(() => !alive(host));
  assert.ok(out.includes('task: Running ' + app.root), out);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(app.home, 'config.json'), 'utf8')).deviceId, 'd_1');
  assert.ok(fs.readFileSync(menuEntry(), 'utf8').includes(old.url)); // the port of the settings that were taken over
});

test('installing also takes over from a folder that no longer exists', WINDOWS, async () => {
  const app = await install('my install');
  const gone = path.join(base, 'gone');
  const { code, out } = await withFakes(app, '$global:task = Task ' + quote(gone) + " 'Ready'\n" + INSTALL(app));
  assert.strictEqual(code, 0, out);
  assert.ok(out.includes(gone) && out.includes('task: Running ' + app.root), out);
});

test('-Remove from another folder changes nothing and names the folder that owns the task', WINDOWS, async () => {
  const app = await install('my install');
  const owner = await install('owner');
  fs.writeFileSync(menuEntry(), 'x');
  await startHidden(app);
  await until(() => status(app));
  const { code, out } = await withFakes(app, '$global:task = Task ' + quote(owner.root) + " 'Running'\n" + REMOVE(app));
  assert.strictEqual(code, 1, out);
  assert.deepStrictEqual(changes(out), []);
  assert.ok(out.includes('installed from ' + owner.root), out);
  assert.ok(fs.existsSync(menuEntry()));
  assert.ok(await status(app));
});

test('-Remove stops the app and removes the task and the entry; it says so when something still runs', WINDOWS, async () => {
  const app = await install('my install');
  const host = await startHidden(app);
  await until(() => status(app));
  fs.writeFileSync(menuEntry(), 'x');
  const before = '$global:task = Task ' + quote(app.root) + " 'Running'\n";
  let { code, out } = await withFakes(app, before + REMOVE(app));
  assert.strictEqual(code, 0, out);
  assert.deepStrictEqual(changes(out), ['disable', 'stop', 'unregister']);
  assert.match(out, /Taskpilot is stopped\./);
  await until(() => !alive(host));
  assert.ok(!fs.existsSync(menuEntry()));

  fs.mkdirSync(path.join(app.home, 'data'), { recursive: true });
  fs.writeFileSync(path.join(app.home, 'data', 'runner.lock'), String(process.pid));
  ({ code, out } = await withFakes(app, before + REMOVE(app)));
  assert.strictEqual(code, 1, out);
  assert.ok(out.includes('may still be running. Another Taskpilot runner is still running (pid ' + process.pid + ')'), out);
});

test('-Remove works without node, with the folder and the port from the settings', WINDOWS, async () => {
  const app = await install('my install');
  const before = '$global:task = Task ' + quote(app.root) + " 'Ready'\n";
  const remove = 'Remove-Runner ' + quote(app.root) + ' ' + quote(menuEntry()) + " ''";
  let { code, out } = await withFakes(app, before + remove);
  assert.strictEqual(code, 0, out);
  assert.ok(out.includes('stay in ' + app.home), out);
  const server = net.createServer();
  await new Promise((r) => server.listen(app.port, '127.0.0.1', r));
  cleanup.push(() => new Promise((r) => server.close(r)));
  ({ code, out } = await withFakes(app, before + remove));
  assert.strictEqual(code, 1, out);
  assert.ok(out.includes('Port ' + app.port + ' is used by node'), out);

  // The script itself, with a PATH that has no node.
  ({ code, out } = await powershell(app, ['-Command', "$env:PATH = \"$env:SystemRoot\\System32\"; function Get-ScheduledTask {}; & " + script(app, 'install-autostart.ps1') + ' -Role runner -Remove -DryRun']));
  assert.strictEqual(code, 0, out);
  assert.match(out, /Would stop and remove task/);
  ({ code, out } = await powershell(app, ['-Command', "$env:PATH = \"$env:SystemRoot\\System32\"; function Get-ScheduledTask {}; & " + script(app, 'install-autostart.ps1') + ' -Role runner -DryRun']));
  assert.strictEqual(code, 1, out);
});

test('the administrator hint does not name a folder that is gone', WINDOWS, async () => {
  const app = await install('my install');
  const gone = path.join(base, 'gone');
  const { code, out } = await withFakes(app, '$global:task = Task ' + quote(gone) + " 'Ready'; $global:fail = 'register'\n" + INSTALL(app));
  assert.strictEqual(code, 1, out);
  const hint = out.slice(out.indexOf('as administrator'));
  assert.ok(hint.includes("Unregister-ScheduledTask -TaskName 'Taskpilot Runner' -Confirm:$false"), out);
  assert.ok(!hint.split('task: ')[0].includes(gone), out);
});

test('install-device.cmd checks the claude of the older folder whose settings it takes over', WINDOWS, async () => {
  const app = await install('new copy');
  fs.rmSync(path.join(app.home, 'config.json'));
  fs.copyFileSync(path.join(ROOT, 'install-device.cmd'), path.join(app.root, 'install-device.cmd'));
  const old = path.join(base, 'old copy');
  const claude = path.join(base, 'claude.js');
  fs.writeFileSync(claude, '');
  fs.mkdirSync(path.join(old, 'runner'), { recursive: true });
  // Stands in for PowerShell: names the old folder, and is the end of the script when it would install.
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'powershell.cmd'), '@echo off\r\nif "%~2"=="-Command" (echo ' + old + ') else (echo WOULD INSTALL)\r\n');
  const git = path.dirname(execFileSync('where', ['git'], { windowsHide: true }).toString().split(/\r?\n/)[0]);
  const env = { ...process.env, TASKPILOT_HOME: app.home };
  for (const k of Object.keys(env)) if (/^path$/i.test(k)) delete env[k];
  env.Path = [bin, path.dirname(process.execPath), git, path.join(process.env.SystemRoot, 'System32')].join(';');
  const run = (prefixArgs) => new Promise((resolve) => {
    fs.writeFileSync(path.join(old, 'runner', 'config.json'), JSON.stringify({ claude: { bin: process.execPath, prefixArgs } }));
    const child = execFile(process.env.ComSpec, ['/d', '/c', '.\\install-device.cmd', '-DryRun'], { cwd: app.root, env, windowsHide: true }, (err, stdout, stderr) => resolve(stdout + stderr));
    child.stdin.end();
  });
  assert.match(await run([claude]), /WOULD INSTALL/);
  const out = await run([path.join(base, 'missing.js')]);
  assert.match(out, /Claude Code is missing/);
  assert.doesNotMatch(out, /WOULD INSTALL/);
});
