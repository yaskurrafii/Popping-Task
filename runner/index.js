'use strict';
// Taskpilot runner: connects out to the hub, receives commands, runs agents and reports events.
// Started directly it runs the device app (device.js): the runner plus the local page.
// Usage: node runner/index.js [--pair]   (--pair: pair in the terminal with a code from the hub)
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const config = require('./config');
const outboxLib = require('./outbox');
const hubclient = require('./hubclient');
const localstore = require('./localstore');
const agentLib = require('./agent');
const askserver = require('./askserver');
const commandsLib = require('./commands');
const recovery = require('./recovery');

const DIR = __dirname;

function ask(rl, question, fallback) {
  return new Promise((resolve) => {
    rl.question(question + (fallback ? ' [' + fallback + ']' : '') + ': ', (a) => resolve(a.trim() || fallback || ''));
  });
}

async function pairInteractively(cfg) {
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
    config.save(DIR, cfg);
    console.log('Paired as "' + name + '".');
  } finally {
    rl.close();
  }
}

// Only one runner may use a data folder: two would run the same tasks twice and fight over the
// outbox. data/runner.lock holds the owner's pid; a lock whose process is gone is taken over.
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function lock(dataDir) {
  const file = path.join(dataDir, 'runner.lock');
  fs.mkdirSync(dataDir, { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        try { fs.unlinkSync(file); } catch (e) { /* already gone */ }
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let pid = NaN;
      try { pid = parseInt(fs.readFileSync(file, 'utf8'), 10); } catch (err) { /* removed meanwhile */ }
      if (pid > 0 && pidAlive(pid)) throw new Error('Another Taskpilot runner is already running on this device (pid ' + pid + ').');
      try { fs.unlinkSync(file); } catch (err) { /* removed meanwhile */ }
    }
  }
  throw new Error('Could not take the runner lock at ' + file);
}

// Wire the runner together. `dir` holds data/ (tasks, outbox, handled ids), workspace/ (cloned
// repos) and .taskpilot/ (worktrees, MCP configs). Extra options go to hubclient (tests).
// clock and netCheck replace the timers and the network check, legacyWorktrees the old install's
// worktree folder (tests).
async function startRunner({ cfg, dir = DIR, onRemoved, clock, netCheck, legacyWorktrees, ...clientOpts }) {
  const dataDir = path.join(dir, 'data');
  const workspace = path.join(dir, 'workspace');
  const unlock = lock(dataDir);
  let asks = null;
  let pauser = null;
  let store, agent;
  try {
    const outbox = outboxLib.create(path.join(dataDir, 'outbox.json'));
    store = localstore.create(dataDir, outbox);
    agent = agentLib.create(Object.assign({ cfg, store, tpDir: path.join(dir, '.taskpilot'), workspace, clock }, legacyWorktrees ? { legacyWorktrees } : {}));
    pauser = recovery.createPauser({ store, agent, cfg, outbox, clock, netCheck });
    agent.setPauser(pauser);
    asks = await askserver.start(agent);
    agent.setAskServer(asks);
    await recovery.recover({ store, agent, cfg, outbox, pauser, error: clientOpts.error });
    return wire({ cfg, dataDir, workspace, outbox, store, agent, pauser, asks, onRemoved, clientOpts, unlock });
  } catch (e) {
    if (pauser) pauser.stop();
    if (agent) await agent.shutdown().catch(() => {});
    if (asks) await asks.close().catch(() => {});
    unlock();
    throw e;
  }
}

function wire({ cfg, dataDir, workspace, outbox, store, agent, pauser, asks, onRemoved, clientOpts, unlock }) {
  const commands = commandsLib.create({ cfg, store, agent, outbox, dataDir, workspace, pauser });
  const client = hubclient.create(Object.assign({
    cfg,
    outbox,
    onCommand: (cmd) => commands.handle(cmd),
    // Removed on the hub: stop the agents but keep their worktrees (hubclient prints the message).
    onRemoved: async () => {
      try {
        pauser.stop();
        await agent.shutdown();
        await asks.close();
      } finally {
        unlock();
        if (onRemoved) onRemoved();
      }
    }
  }, clientOpts));
  client.start();

  return {
    cfg, store, agent, commands, client,
    async stop() {
      try {
        pauser.stop();
        await client.stop();
        await agent.shutdown();
        await asks.close();
      } finally {
        unlock();
      }
    }
  };
}

async function main() {
  const device = require('./device'); // here, because device.js needs this file's exports
  // A first config is seeded from the settings the single-process Taskpilot kept in .env.
  const cfg = config.load(DIR, { envFile: path.join(DIR, '..', '.env') });
  if (process.argv.includes('--pair')) {
    // Refuse before pairing when the app is running: a new token would cut off the one it uses.
    lock(path.join(DIR, 'data'))();
    await device.checkPort(cfg.uiPort);
    await pairInteractively(cfg);
  }

  const app = await device.start({ dir: DIR, cfg });
  console.log('Taskpilot is running at ' + app.url + '. Press Ctrl+C to stop.');

  process.on('SIGINT', async () => {
    console.log('\nStopping...');
    await app.stop();
    process.exit(0);
  });
}

module.exports = { startRunner };

if (require.main === module) main().catch((e) => { console.error(e.message || e); process.exit(1); });
