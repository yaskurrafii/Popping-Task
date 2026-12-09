'use strict';
// The device app: the local page and the runner in one background process. Without a token it only
// serves the setup page ("setup"); with one the runner works for the hub ("running"). Pairing and a
// removal on the hub move it between the two; the process and the page stay up.
const path = require('path');
const { setTimeout: sleep } = require('timers/promises');
const config = require('./config');
const files = require('./files');
const localui = require('./localui');
const runnerLib = require('./index');
const github = require('./github');
const picker = require('./picker');
const ghlogin = require('./ghlogin');
const { REMOVED_MESSAGE } = require('./hubclient');

const WEB_DIR = path.join(__dirname, '..', 'web');
const PAIR_TIMEOUT_MS = 30000;
const SAVE_WAIT_MS = 5000;
// Between attempts to start the runner: doubles from the first to the last.
const RETRY_START_MS = 1000;
const RETRY_START_MAX_MS = 30000;
const PAIR_RETRIES = 3; // after 1, 2 and 4 s; then the setup page gets the error
const EXIT_WAIT_MS = 20000;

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
  // An earlier hub answers in JSON too, but does not know this path.
  if (res.status === 404 && body && body.error) throw new Error('Update the hub first');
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
// it is changed in place. Aborting `signal` is the same as stop(), also during the start. Extra
// options go to startRunner.
async function start({ dir, cfg, webDir = WEB_DIR, port, signal, ...runnerOpts }) {
  if (!cfg) cfg = await config.open(dir);
  if (port === undefined) port = cfg.uiPort;
  const error = runnerOpts.error || console.error;
  let current = null; // {token, runner}: the runner and the token it was started for
  let changes = Promise.resolve(); // runner stops and starts, one at a time
  let retryTimer = null;
  let retryMs = RETRY_START_MS;
  let stopping = null;
  const quit = new AbortController();
  const group = files.create({ error });
  const configOut = group.open(config.file(dir));
  const saveConfig = () => configOut.write(config.toText(cfg));

  const state = () => (current && current.token === cfg.token ? 'running' : 'setup');

  // Make the runner match the config: stop the one of an old token, then start one for the new.
  function syncRunner() {
    const run = changes.then(async () => {
      const wanted = () => (quit.signal.aborted ? '' : cfg.token);
      if (current && current.token !== wanted()) {
        // Resolves when the old runner's work has really ended: the new one uses the same files.
        await current.runner.stop();
        current = null;
      }
      const token = wanted();
      if (current || !token) return;
      const runner = await runnerLib.startRunner({ ...runnerOpts, cfg, dir, onRefused: () => unpair(token) });
      current = { token, runner };
      retryMs = RETRY_START_MS;
    });
    changes = run.catch(() => {});
    return run;
  }

  // The device is paired but its runner did not start (a locked file, a full disk): the page stays
  // up and the start is tried again.
  function startLater(e) {
    if (quit.signal.aborted || !cfg.token) return;
    error('[device] the runner could not start, trying again: ' + e.message);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => syncRunner().catch(startLater), retryMs);
    retryMs = Math.min(retryMs * 2, RETRY_START_MAX_MS);
  }

  // The hub no longer accepts `token`, or (`removed` false) the pairing could not be completed. The runner
  // and the page both report a refusal, so only the first report counts, and none does once the device has
  // a new token. The rest of the config stays: deviceId brings the boards back when it is paired again.
  function unpair(token, removed = true) {
    if (!token || cfg.token !== token) return;
    cfg.token = '';
    if (removed) cfg.removed = true; // the setup page says why it appeared, also after a restart
    saveConfig(); // if it never gets to the disk, the old token is refused again after a restart
    syncRunner().catch(startLater);
  }

  // After pairing: a file that is locked for a moment is not worth an error on the setup page.
  async function startPaired() {
    for (let n = 0; ; n++) {
      try { return await syncRunner(); } catch (e) {
        if (!files.isLocked(e) || n === PAIR_RETRIES) throw e;
      }
      await sleep(RETRY_START_MS * 2 ** n, undefined, { signal: quit.signal }).catch(() => {}); // stop() ends the wait
    }
  }

  async function onPair({ hubUrl, password, name }) {
    const { token, deviceId } = await pairLogin({ hubUrl, password, name, deviceId: cfg.deviceId, signal: quit.signal });
    Object.assign(cfg, { hubUrl, deviceName: name, token, deviceId });
    delete cfg.removed;
    try {
      saveConfig();
      if (!(await group.saved(SAVE_WAIT_MS))) throw new Error('Could not save config.json: ' + group.problem.message);
      await startPaired();
    } catch (e) {
      unpair(token, false);
      throw e;
    }
    if (cfg.token !== token) throw new Error(REMOVED_MESSAGE);
    delete cfg.problem;
  }

  // The page first: a second copy of the app fails here, before it touches the runner's data.
  // The page reports a rejection only while cfg.token is the rejected token.
  github.configure(cfg);
  const githubLogin = ghlogin.create({ cfg, save: saveConfig });
  githubLogin.fillLogin(); // a token seeded from .env has no login name yet
  const page = await listen({
    port, webDir, getConfig: () => cfg, onPair, onRejected: () => unpair(cfg.token),
    picker: picker.create(), githubLogin, listRepos: (q) => github.listRepos(q)
  });

  // For the end of the process, so it does not wait forever. What is cut off then is picked up by
  // recovery at the next start.
  function stop() {
    if (stopping) return stopping;
    quit.abort();
    githubLogin.stop();
    clearTimeout(retryTimer);
    let limit;
    stopping = Promise.race([
      Promise.all([page.close(), syncRunner(), group.saved()]),
      new Promise((resolve) => { limit = setTimeout(() => { error('[device] stopped before all work had ended'); resolve(); }, EXIT_WAIT_MS); })
    ]).then(() => clearTimeout(limit));
    return stopping;
  }
  const stopped = new Promise((resolve, reject) => {
    if (!signal) return;
    const onAbort = () => stop().then(resolve, reject);
    if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    await Promise.race([syncRunner(), stopped]);
  } catch (e) {
    if (e.code === 'RUNNER_RUNNING') {
      await stop();
      throw e;
    }
    startLater(e);
  }
  return { url: page.url, state, stop };
}

// Fails when the app could not start on `port`.
async function checkPort(port) {
  const page = await listen({ port, webDir: WEB_DIR, getConfig: () => ({}) });
  await page.close();
}

module.exports = { start, checkPort };
