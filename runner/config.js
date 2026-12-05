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
    claude: { bin: 'claude', prefixArgs: [] },
    allowedTools: null
  };
}

function file(dir) { return path.join(dir, 'config.json'); }

function load(dir) {
  const cfg = defaults();
  try {
    const saved = JSON.parse(fs.readFileSync(file(dir), 'utf8'));
    Object.assign(cfg, saved);
    cfg.claude = Object.assign(defaults().claude, saved.claude);
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('[runner] could not read config.json, using defaults:', e.message);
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
