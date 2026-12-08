'use strict';
// The hidden app has no window, so its console output also goes to device.log in its folder: at most
// 1 MB, plus the 1 MB before that in device.old.log. Tokens never get into it.
const fs = require('fs');
const path = require('path');
const util = require('util');

const MAX_BYTES = 1e6;
const MAX_LINE = 10000;
const HIDDEN = '[hidden]';
// The device token, GitHub tokens, and a login inside a URL (git repeats its remote in errors).
const SECRETS = [/\b[0-9a-f]{64}\b/gi, /\b(?:gh[a-z]_|github_pat_)\w+/g, /(?<=:\/\/)[^\s/@]+(?=@)/g];

// Returns {hide}: hide(fn) sets a function with the values that must not be written either.
function start(dir, { target = console, maxBytes = MAX_BYTES } = {}) {
  const file = path.join(dir, 'device.log');
  let values = () => [];
  let size = null;

  function clean(text) {
    for (const v of values()) if (v) text = text.split(v).join(HIDDEN);
    for (const re of SECRETS) text = text.replace(re, HIDDEN);
    return text;
  }

  // Never throws: the log is only for troubleshooting.
  function write(text) {
    const line = new Date().toISOString() + ' ' + clean(text).slice(0, MAX_LINE) + '\n';
    try {
      if (size === null) {
        fs.mkdirSync(dir, { recursive: true });
        size = fs.existsSync(file) ? fs.statSync(file).size : 0;
      }
      if (size && size + Buffer.byteLength(line) > maxBytes) {
        fs.renameSync(file, path.join(dir, 'device.old.log'));
        size = 0;
      }
      fs.appendFileSync(file, line);
      size += Buffer.byteLength(line);
    } catch (e) {
      size = null;
    }
  }

  for (const name of ['log', 'error']) {
    const print = target[name];
    target[name] = (...args) => {
      print.apply(target, args);
      write(util.format(...args));
    };
  }
  // A crash is printed by Node itself, not through the console.
  process.on('uncaughtExceptionMonitor', (e) => write('Crashed: ' + util.format(e)));
  return { hide(fn) { values = fn; } };
}

module.exports = { start };
