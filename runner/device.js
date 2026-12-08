'use strict';
// The device app: the local page and the runner in one background process. Without a token it only
// serves the setup page ("setup"); with one the runner works for the hub ("running"). Pairing and a
// removal on the hub move it between the two; the process and the page stay up.
const path = require('path');
const config = require('./config');
const localui = require('./localui');
const runnerLib = require('./index');
const { REMOVED_MESSAGE } = require('./hubclient');

const WEB_DIR = path.join(__dirname, '..', 'web');
const PAIR_TIMEOUT_MS = 30000;

// Trade the hub password for a device token. The saved deviceId brings back the same device.
async function pairLogin({ hubUrl, password, name, deviceId, signal }) {
  let res, text;
  try {
    res = await fetch(hubUrl + '/runner/pair-login', {
      method: 'POST',
      redirect: 'manual', // the password goes to the address the user typed, nowhere else
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password, name, deviceId: deviceId || undefined }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(PAIR_TIMEOUT_MS)])
    });
    text = await res.text();
  } catch (e) {
    throw new Error('Cannot reach the hub at ' + hubUrl);
  }
  let body = null;
  try { body = JSON.parse(text); } catch (e) { /* not JSON */ }
  if (!res.ok) throw new Error((body && body.error) || 'The hub answered ' + res.status);
  if (!body || !body.token || !body.deviceId) throw new Error('There is no Taskpilot hub at ' + hubUrl);
  return body;
}

async function listen(opts) {
  try {
    return await localui.create(opts);
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    throw new Error('Taskpilot is already running on this device, or port ' + opts.port + ' is in use');
  }
}

// `dir` holds config.json and the runner's folders. cfg is shared with the page and the runner, so
// it is changed in place. Extra options go to startRunner.
async function start({ dir, cfg = config.load(dir), webDir = WEB_DIR, port = cfg.uiPort, ...runnerOpts }) {
  const error = runnerOpts.error || console.error;
  let current = null; // {token, runner}: the runner and the token it was started for
  let changes = Promise.resolve(); // runner stops and starts, one at a time (they share a lock)
  let stopping = null;
  const quit = new AbortController();

  const state = () => (current && current.token === cfg.token ? 'running' : 'setup');

  // Make the runner match the config: stop the one of an old token, then start one for the new.
  function syncRunner() {
    const run = changes.then(async () => {
      const wanted = () => (quit.signal.aborted ? '' : cfg.token);
      if (current && current.token !== wanted()) {
        const old = current.runner;
        current = null;
        // stop() waits for commands in progress first, which can take minutes (a clone). The agents
        // must not work on until then.
        for (const r of await Promise.allSettled([old.stop(), old.agent.shutdown()])) {
          if (r.status === 'rejected') error('[device] the runner did not stop cleanly:', r.reason);
        }
      }
      const token = wanted();
      if (current || !token) return;
      const runner = await runnerLib.startRunner({ ...runnerOpts, cfg, dir, onRemoved: () => unpair(token) });
      current = { token, runner };
    });
    changes = run.catch(() => {});
    return run;
  }

  // The hub no longer accepts `token`. The runner and the page both report this, so only the first
  // report counts, and none does once the device has a new token. The rest of the config stays:
  // deviceId brings the boards back when the device is paired again.
  function unpair(token) {
    if (!token || cfg.token !== token) return;
    cfg.token = '';
    // If this fails, the old token is refused again after a restart.
    try { config.save(dir, cfg); } catch (e) { error('[device] could not save config.json:', e.message); }
    syncRunner().catch((e) => error('[device]', e));
  }

  async function onPair({ hubUrl, password, name }) {
    const { token, deviceId } = await pairLogin({ hubUrl, password, name, deviceId: cfg.deviceId, signal: quit.signal });
    Object.assign(cfg, { hubUrl, deviceName: name, token, deviceId });
    try {
      config.save(dir, cfg);
      await syncRunner();
    } catch (e) {
      unpair(token);
      throw e;
    }
    if (cfg.token !== token) throw new Error(REMOVED_MESSAGE);
  }

  // The page first: a second copy of the app fails here, before it touches the runner's data.
  // The page reports a rejection only while cfg.token is the rejected token.
  const page = await listen({ port, webDir, getConfig: () => cfg, onPair, onRejected: () => unpair(cfg.token) });

  function stop() {
    if (!stopping) {
      quit.abort();
      stopping = Promise.all([page.close(), syncRunner()]).then(() => {});
    }
    return stopping;
  }

  try {
    await syncRunner();
  } catch (e) {
    await stop();
    throw e;
  }
  return { url: page.url, state, stop };
}

// Fails when the app could not start on `port`.
async function checkPort(port) {
  const page = await listen({ port, webDir: WEB_DIR, getConfig: () => ({}) });
  await page.close();
}

module.exports = { start, checkPort };
