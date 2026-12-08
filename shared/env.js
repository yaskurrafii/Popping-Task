'use strict';
// Reads .env files. Used by the hub and by the runner (settings of the single-process Taskpilot).
const fs = require('fs');

// The KEY=value lines as an object ({} when there is no file).
function readEnv(file) {
  const out = {};
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return out; }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 0) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

module.exports = { readEnv };
