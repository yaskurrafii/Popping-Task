'use strict';
// Runner settings, stored as JSON in <dir>/config.json (git-ignored: it holds the device token).
const fs = require('fs');
const os = require('os');
const path = require('path');
const files = require('./files');

const OPEN_WAIT_MS = 30000;

function defaults() {
  return {
    hubUrl: '',
    deviceName: os.hostname(),
    token: '',
    deviceId: '',
    maxConcurrent: 2,
    allowedRoots: [os.homedir()],
    githubToken: '',
    uiPort: 4320, // the local page (127.0.0.1 only)
    claude: { bin: 'claude', prefixArgs: [] },
    allowedTools: null
  };
}

function file(dir) { return path.join(dir, 'config.json'); }

// KEY=value lines of a .env file ({} when there is none).
function readEnv(envFile) {
  const out = {};
  let text;
  try { text = fs.readFileSync(envFile, 'utf8'); } catch (e) { return out; }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 0) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

// The runner settings the single-process Taskpilot read from .env.
function seedFromEnv(cfg, envFile) {
  const env = readEnv(envFile);
  if (env.GITHUB_TOKEN) cfg.githubToken = env.GITHUB_TOKEN;
  const max = parseInt(env.MAX_CONCURRENT, 10);
  if (max > 0) cfg.maxConcurrent = max;
  if (env.CLAUDE_BIN) cfg.claude.bin = env.CLAUDE_BIN;
  if (env.CLAUDE_ALLOWED_TOOLS) cfg.allowedTools = env.CLAUDE_ALLOWED_TOOLS;
}

// Keep an unreadable config.json for inspection, once (it stays in place until the next save).
function keepCorrupt(dir) {
  const text = fs.readFileSync(file(dir));
  const copies = fs.readdirSync(dir).filter((f) => f.startsWith('config.json.corrupt-'));
  const same = copies.find((f) => text.equals(fs.readFileSync(path.join(dir, f))));
  if (same) return same;
  const name = 'config.json.corrupt-' + Date.now();
  fs.writeFileSync(path.join(dir, name), text);
  return name;
}

// opts.envFile: when there is no config.json yet, start from the settings in that .env file.
// A file that cannot be read now (locked) throws. One that is not valid JSON is kept as a copy, and
// cfg.problem (not saved) says so.
function load(dir, opts) {
  const cfg = defaults();
  let saved;
  try { saved = files.readJson(file(dir)); } catch (e) {
    if (e.code) throw e;
    saved = null;
  }
  if (saved === undefined) {
    if (opts && opts.envFile) seedFromEnv(cfg, opts.envFile);
  } else if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
    const problem = 'config.json is damaged, so this device must be set up again. The old file was kept as ' + keepCorrupt(dir) + '.';
    Object.defineProperty(cfg, 'problem', { value: problem, enumerable: false, configurable: true });
    console.error('[runner] ' + problem);
  } else {
    merge(cfg, saved);
  }
  return cfg;
}

function merge(cfg, saved) {
  Object.assign(cfg, saved);
  cfg.claude = Object.assign(defaults().claude, saved.claude);
}

// load() for the install scripts: a damaged file counts as none, and nothing is written.
function peek(dir, { envFile }) {
  const cfg = defaults();
  let saved = null;
  try { saved = files.readJson(file(dir)); } catch (e) {
    if (e.code) throw e;
  }
  if (saved === undefined) seedFromEnv(cfg, envFile);
  else if (saved && typeof saved === 'object' && !Array.isArray(saved)) merge(cfg, saved);
  return cfg;
}

// load(), but waits for a locked file.
async function open(dir, opts) {
  try { return await files.retryLocked(() => load(dir, opts), OPEN_WAIT_MS); } catch (e) {
    throw new Error('Could not read config.json: ' + e.message);
  }
}

const toText = (cfg) => JSON.stringify(cfg, null, 2);

function save(dir, cfg) { files.replace(file(dir), toText(cfg)); }

module.exports = { load, open, peek, save, file, toText, defaults };
