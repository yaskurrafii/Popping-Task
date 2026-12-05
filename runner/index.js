'use strict';
// Taskpilot runner: connects out to the hub, receives commands and reports events.
// Usage: node runner/index.js [--pair]
const os = require('os');
const path = require('path');
const readline = require('readline');
const config = require('./config');
const outboxLib = require('./outbox');
const hubclient = require('./hubclient');

const DIR = __dirname;
const DATA_DIR = path.join(DIR, 'data');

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

async function main() {
  const cfg = config.load(DIR);
  if (!cfg.token || process.argv.includes('--pair')) await pairInteractively(cfg);

  const outbox = outboxLib.create(path.join(DATA_DIR, 'outbox.json'));
  const client = hubclient.create({
    cfg,
    outbox,
    // Agents are wired in a later step; for now commands are only logged and acked.
    onCommand: async (cmd) => { console.log('[runner] command ' + cmd.type + (cmd.taskId ? ' for ' + cmd.taskId : '')); },
    onRemoved: () => process.exit(1)
  });
  client.start();
  console.log('Runner connected to ' + cfg.hubUrl + '. Press Ctrl+C to stop.');

  process.on('SIGINT', async () => {
    console.log('\nStopping...');
    await client.stop();
    process.exit(0);
  });
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
