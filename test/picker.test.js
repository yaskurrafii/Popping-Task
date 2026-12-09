'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const picker = require('../runner/picker');

const node = (code) => ({ file: process.execPath, args: ['-e', code] });
const PICKED = 'C:\\Users\\me\\proj';

test('a picked folder is returned', async () => {
  const p = picker.create({ command: node('process.stdout.write(' + JSON.stringify(PICKED + '\r\n') + ')') });
  assert.equal(await p.pick('C:\\start'), PICKED);
  assert.equal(p.busy(), false);
});

test('a cancelled dialog gives null', async () => {
  const p = picker.create({ command: node('') });
  assert.equal(await p.pick('C:\\start'), null);
});

test('a second pick while one is open is a 409', async () => {
  const p = picker.create({ command: node('setTimeout(()=>process.stdout.write("x"),300)') });
  const first = p.pick('C:\\start');
  assert.equal(p.busy(), true);
  await assert.rejects(p.pick('C:\\start'), (e) => e.status === 409 && e.message === 'The folder dialog is already open');
  assert.equal(await first, 'x');
  assert.equal(p.busy(), false);
});

test('startDir reaches the command through the environment', async () => {
  const p = picker.create({ command: node('process.stdout.write(process.env.TASKPILOT_PICK_START)') });
  assert.equal(await p.pick('C:\\Ünï code\\a b'), 'C:\\Ünï code\\a b');
});

test('a failing command rejects with a 500 the page can show, and frees the dialog', async () => {
  const p = picker.create({ command: node('process.stderr.write("no desktop\\nmore"); process.exit(3)') });
  await assert.rejects(p.pick('x'), { status: 500, message: 'The folder dialog could not open: no desktop' });
  assert.equal(p.busy(), false);
  const quiet = picker.create({ command: node('process.exit(3)') });
  await assert.rejects(quiet.pick('x'), { status: 500, message: 'The folder dialog could not open: exit code 3' });
});

test('a command that cannot start rejects with a 500 and frees the dialog', async () => {
  const p = picker.create({ command: { file: 42, args: [] } });
  await assert.rejects(p.pick('x'), (e) => e.status === 500 && /^The folder dialog could not open: /.test(e.message));
  assert.equal(p.busy(), false);
  const missing = picker.create({ command: { file: 'no-such-program-tp', args: [] } });
  await assert.rejects(missing.pick('x'), { status: 500, message: 'The folder dialog could not open: no-such-program-tp was not found' });
});

test('available() is true with a command, and without one only on Windows', () => {
  assert.equal(picker.create({ command: node('') }).available(), true);
  assert.equal(picker.create().available(), process.platform === 'win32');
});

test('without a command it only works on Windows', async (t) => {
  if (process.platform === 'win32') return t.skip('windows');
  await assert.rejects(picker.create().pick('x'), { status: 400, message: 'The folder dialog only works on Windows. Type the path instead.' });
});
