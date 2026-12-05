'use strict';
// Taskpilot runner: connects out to the hub, receives commands, runs agents and reports events.
// Usage: node runner/index.js [--pair]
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
    const res = await fetch(hubUrl + '/runner/pair', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, name })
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

// Wire the runner together. `dir` holds data/ (tasks, outbox, handled ids), workspace/ (cloned
// repos) and .taskpilot/ (worktrees, MCP configs). Extra options go to hubclient (tests).
// clock and netCheck replace the timers and the network check (tests).
async function startRunner({ cfg, dir = DIR, onRemoved, clock, netCheck, ...clientOpts }) {
  const dataDir = path.join(dir, 'data');
  const workspace = path.join(dir, 'workspace');
  const outbox = outboxLib.create(path.join(dataDir, 'outbox.json'));
  const store = localstore.create(dataDir, outbox);
  const agent = agentLib.create({ cfg, store, tpDir: path.join(dir, '.taskpilot'), workspace, clock });
  const pauser = recovery.createPauser({ store, agent, cfg, outbox, clock, netCheck });
  agent.setPauser(pauser);
  const asks = await askserver.start(agent);
  agent.setAskServer(asks);
  await recovery.recover({ store, agent, cfg, outbox, pauser, error: clientOpts.error });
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
        if (onRemoved) onRemoved();
      }
    }
  }, clientOpts));
  client.start();

  return {
    cfg, store, agent, commands, client,
    async stop() {
      pauser.stop();
      await client.stop();
      await agent.shutdown();
      await asks.close();
    }
  };
}

async function main() {
  const cfg = config.load(DIR);
  if (!cfg.token || process.argv.includes('--pair')) await pairInteractively(cfg);

  const runner = await startRunner({ cfg, onRemoved: () => process.exit(1) });
  console.log('Runner connected to ' + cfg.hubUrl + '. Press Ctrl+C to stop.');

  process.on('SIGINT', async () => {
    console.log('\nStopping...');
    await runner.stop();
    process.exit(0);
  });
}

module.exports = { startRunner };

if (require.main === module) main().catch((e) => { console.error(e.message || e); process.exit(1); });
