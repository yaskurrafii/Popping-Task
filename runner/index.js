'use strict';
// Taskpilot runner: connects out to the hub, receives commands, runs agents and reports events.
// Started directly it runs the device app (device.js): the runner plus the local page.
// Usage: node runner/index.js [--pair | --background]
//   --pair        pair in the terminal with a code from the hub
//   --background  started hidden by the log-on task: stop when the parent process ends
const os = require('os');
const path = require('path');
const readline = require('readline');
const config = require('./config');
const files = require('./files');
const home = require('./home');
const lock = require('./lock');
const logLib = require('./log');
const outboxLib = require('./outbox');
const hubclient = require('./hubclient');
const localstore = require('./localstore');
const agentLib = require('./agent');
const askserver = require('./askserver');
const commandsLib = require('./commands');
const recovery = require('./recovery');
const pairing = require('./pairing');

function ask(rl, question, fallback) {
  return new Promise((resolve) => {
    rl.question(question + (fallback ? ' [' + fallback + ']' : '') + ': ', (a) => resolve(a.trim() || fallback || ''));
  });
}

async function pairInteractively(dir, cfg) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const hubUrl = (await ask(rl, 'Hub URL', cfg.hubUrl)).replace(/\/+$/, '');
    const code = await ask(rl, 'Pairing code (from the Devices page on the hub)');
    const name = await ask(rl, 'Device name', cfg.deviceName || os.hostname());
    // A device paired before keeps its id (and so its folders and tasks on the hub).
    const res = await fetch(hubUrl + '/runner/pair', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, name, deviceId: cfg.deviceId || undefined })
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || 'The hub answered ' + res.status);
    Object.assign(cfg, { hubUrl, deviceName: name, token: body.token, deviceId: body.deviceId });
    delete cfg.removed;
    await files.retryLocked(() => config.save(dir, cfg));
    console.log('Paired as "' + name + '".');
  } finally {
    rl.close();
  }
}

// Wire the runner together. `dir` holds data/ (tasks, outbox, handled ids), workspace/ (cloned
// repos) and .taskpilot/ (worktrees, MCP configs). Extra options go to hubclient (tests).
// clock and netCheck replace the timers and the network check, legacyWorktrees the worktree folder of
// the single-process install (tests); exitWait goes to the agent.
async function startRunner({ cfg, dir, onRemoved, clock, netCheck, legacyWorktrees = agentLib.LEGACY_WORKTREES, exitWait, ...clientOpts }) {
  const dataDir = path.join(dir, 'data');
  const unlock = await lock.take(dataDir);
  let asks = null;
  let pauser = null;
  let login = null;
  let outbox, store, agent, commands;
  const { error } = clientOpts;
  try {
    const old = home.oldFolders(dir);
    const workspace = [dir, ...old].map((d) => path.join(d, 'workspace'));
    const worktrees = [legacyWorktrees, ...old.flatMap((d) => [d, path.dirname(d)]).map((d) => path.join(d, '.taskpilot', 'worktrees'))];
    outbox = outboxLib.create(path.join(dataDir, 'outbox.json'), { error });
    store = localstore.create(dataDir, outbox, { error });
    agent = agentLib.create({ cfg, store, tpDir: path.join(dir, '.taskpilot'), workspace, clock, legacyWorktrees: worktrees, exitWait });
    pauser = recovery.createPauser({ store, agent, cfg, outbox, clock, netCheck });
    agent.setPauser(pauser);
    login = recovery.createLogin({ cfg, outbox, clock, error });
    agent.setLogin(login);
    commands = commandsLib.create({ cfg, store, agent, outbox, dataDir, workspace, pauser, error });
    asks = await askserver.start(agent);
    agent.setAskServer(asks);
    pairing.check({ dataDir, token: cfg.token, store, agent, group: outbox.files, error });
    // Last: it resumes agents, so nothing that can fail (a locked file) may come after it.
    await recovery.recover({ store, agent, login, cfg, outbox, pauser, commands });
    return wire({ cfg, outbox, store, agent, commands, pauser, login, asks, onRemoved, clientOpts, unlock });
  } catch (e) {
    if (pauser) pauser.stop();
    if (login) login.stop();
    if (agent) await agent.shutdown().catch(() => {});
    if (asks) await asks.close().catch(() => {});
    if (outbox) await closeFiles(outbox);
    await unlock();
    throw e;
  }
}

// Everything on disk, and nothing written after that: the next runner reads these files.
async function closeFiles(outbox) {
  await outbox.files.saved();
  outbox.files.close();
}

function wire({ cfg, outbox, store, agent, commands, pauser, login, asks, onRemoved, clientOpts, unlock }) {
  const client = hubclient.create(Object.assign({
    cfg,
    outbox,
    onArrived: (cmd) => commands.arrived(cmd),
    onCommand: (cmd) => commands.handle(cmd),
    // Removed on the hub: stop the agents but keep their worktrees (hubclient prints the message).
    onRemoved: async () => {
      try { await stop(); } finally { if (onRemoved) onRemoved(); }
    }
  }, clientOpts));

  // Resolves when all work has really ended; a command in progress (a clone) can take minutes.
  let stopping = null;
  function stop() {
    if (!stopping) stopping = stopAll();
    return stopping;
  }
  async function stopAll() {
    try {
      pauser.stop();
      login.stop();
      await Promise.all([client.stop(), agent.shutdown()]);
      await asks.close();
      await closeFiles(outbox);
    } finally {
      await unlock();
    }
  }
  client.start();

  return {
    cfg, store, agent, commands, client, stop
  };
}

// Task Scheduler ends only the process it started, the hidden console host (conhost --headless), and
// Windows then leaves this one running without a console.
function quitWithParent(quit) {
  const parent = process.ppid;
  for (const s of [process.stdout, process.stderr]) s.on('error', () => {}); // the console is gone
  setInterval(() => {
    try { process.kill(parent, 0); } catch (e) { if (e.code === 'ESRCH') quit.abort(); }
  }, 1000).unref();
}

async function main() {
  const device = require('./device'); // here, because device.js needs this file's exports
  const dir = home.folder();
  const log = logLib.start(dir);
  await home.move(__dirname, dir);
  // A first config is seeded from the settings the single-process Taskpilot kept in .env.
  const cfg = await config.open(dir, { envFile: path.join(__dirname, '..', '.env') });
  log.hide(() => [cfg.token, cfg.githubToken]);
  if (process.argv.includes('--pair')) {
    // Refuse before pairing when the app is running: a new token would cut off the one it uses.
    const unlock = await lock.take(path.join(dir, 'data'));
    await unlock();
    await device.checkPort(cfg.uiPort);
    await pairInteractively(dir, cfg);
  }

  // From before the start: it can take a while, and may already have started agents.
  const quit = new AbortController();
  const onSignal = () => {
    if (quit.signal.aborted) return;
    console.log('\nStopping...');
    quit.abort();
  };
  // SIGHUP: the window is closed or the user signs out; SIGBREAK: Ctrl+Break.
  for (const s of ['SIGINT', 'SIGHUP', 'SIGBREAK']) if (os.constants.signals[s]) process.on(s, onSignal);
  if (process.argv.includes('--background')) quitWithParent(quit);
  const app = await device.start({ dir, cfg, signal: quit.signal });
  const exit = async () => {
    await app.stop();
    process.exit(0);
  };
  if (quit.signal.aborted) return exit();
  quit.signal.addEventListener('abort', exit);
  console.log('Taskpilot is running at ' + app.url + '. Press Ctrl+C to stop.');
}

module.exports = { startRunner };

if (require.main === module) main().catch((e) => { console.error(e.message || e); process.exit(1); });
