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

test('a failing command rejects and frees the dialog', async () => {
  const p = picker.create({ command: node('process.exit(3)') });
  await assert.rejects(p.pick('x'));
  assert.equal(p.busy(), false);
});

test('a command that cannot start rejects and frees the dialog', async () => {
  const p = picker.create({ command: { file: 42, args: [] } });
  await assert.rejects(p.pick('x'));
  assert.equal(p.busy(), false);
});

test('without a command it only works on Windows', async (t) => {
  if (process.platform === 'win32') return t.skip('windows');
  await assert.rejects(picker.create().pick('x'), /only works on Windows\. Type the path instead\./);
});
