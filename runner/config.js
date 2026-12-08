'use strict';
// Runner settings, stored as JSON in <dir>/config.json (git-ignored: it holds the device token).
const fs = require('fs');
const os = require('os');
const path = require('path');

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

// opts.envFile: when there is no config.json yet, start from the settings in that .env file.
function load(dir, opts) {
  const cfg = defaults();
  try {
    const saved = JSON.parse(fs.readFileSync(file(dir), 'utf8'));
    Object.assign(cfg, saved);
    cfg.claude = Object.assign(defaults().claude, saved.claude);
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('[runner] could not read config.json, using defaults:', e.message);
    else if (opts && opts.envFile) seedFromEnv(cfg, opts.envFile);
  }
  return cfg;
}

function save(dir, cfg) {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = file(dir) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
  fs.renameSync(tmp, file(dir));
}

module.exports = { load, save, defaults };
