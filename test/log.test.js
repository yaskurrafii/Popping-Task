'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const logLib = require('../runner/log');

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('device.log is capped, with one older file, and has no secrets', (t) => {
  const dir = path.join(tmp(t), 'new');
  const printed = [];
  const target = { log: (...a) => printed.push(a.join(' ')), error: (...a) => printed.push(a.join(' ')) };
  const before = process.listeners('uncaughtExceptionMonitor');
  const log = logLib.start(dir, { target, maxBytes: 2000 });
  t.after(() => process.listeners('uncaughtExceptionMonitor').filter((l) => !before.includes(l)).forEach((l) => process.off('uncaughtExceptionMonitor', l)));
  log.hide(() => ['', undefined, 'my-own-token']);
  const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');

  target.error('[runner] x', new Error('boom'));
  assert.match(read('device.log'), /^\d{4}-\d\d-\d\dT\S+Z \[runner\] x Error: boom\n/);
  target.log('a'.repeat(5) + ' ' + 'ab'.repeat(32) + ' my-own-token ghp_abc123 https://me:pass@github.com/x/y');
  assert.ok(read('device.log').endsWith(' aaaaa [hidden] [hidden] [hidden] https://[hidden]@github.com/x/y\n'));
  assert.ok(printed[1].includes('my-own-token'), 'the console itself is left alone');

  for (let i = 0; i < 100; i++) target.log('line ' + i + ' ' + '.'.repeat(50));
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['device.log', 'device.old.log']);
  for (const f of fs.readdirSync(dir)) assert.ok(read(f).length <= 2000);
  assert.ok(read('device.log').includes('line 99 '));
  assert.ok(/line \d+ /.test(read('device.old.log')));
});

test('a crash is in device.log too', (t) => {
  const dir = tmp(t);
  const code = 'require(' + JSON.stringify(path.join(__dirname, '..', 'runner', 'log.js')) + ').start(process.argv[1]); Promise.reject(new Error("went wrong"));';
  assert.throws(() => execFileSync(process.execPath, ['-e', code, dir], { stdio: 'ignore', windowsHide: true }));
  assert.match(fs.readFileSync(path.join(dir, 'device.log'), 'utf8'), /Crashed: Error: went wrong/);
});
