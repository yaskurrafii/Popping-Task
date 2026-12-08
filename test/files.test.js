'use strict';
// The runner's file writer, with a file system that is "locked" when the test says so.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const files = require('../runner/files');

let dir, locked;
beforeEach((t) => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-files-'));
  locked = new Map(); // file name -> error code
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    const code = locked.get(path.basename(to));
    if (code) throw Object.assign(new Error(code), { code });
    return rename(from, to);
  });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const read = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : null);

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(code + ': the newest data is written once the file is free, without a message for a short lock', async () => {
    const errors = [];
    const group = files.create({ error: (m) => errors.push(m) });
    const a = group.open(path.join(dir, 'a'));
    const saved = [];
    a.write('1', () => saved.push(1));
    assert.strictEqual(read('a'), '1');
    locked.set('a', code);
    a.write('2', () => saved.push(2));
    a.write('3', () => saved.push(3));
    assert.strictEqual(await group.saved(120), false);
    assert.strictEqual(read('a'), '1');
    assert.strictEqual(group.problem.code, code);
    locked.clear();
    assert.strictEqual(await group.saved(), true);
    assert.strictEqual(read('a'), '3');
    assert.deepStrictEqual(saved, [1, 3]);
    assert.deepStrictEqual(errors, []);
  });
}

test('a file waits for the ones opened before it, not for the ones after it', async () => {
  const group = files.create({ error() {} });
  const [a, b, c] = ['a', 'b', 'c'].map((f) => group.open(path.join(dir, f)));
  locked.set('b', 'EPERM');
  c.write('c1');
  b.write('b1');
  a.write('a1');
  assert.strictEqual(await group.saved(150), false);
  assert.deepStrictEqual([read('a'), read('b')], ['a1', null]);
  c.write('c2');
  assert.strictEqual(await group.saved(150), false);
  assert.strictEqual(read('c'), 'c1');
  locked.clear();
  await group.saved();
  assert.deepStrictEqual([read('b'), read('c')], ['b1', 'c2']);
});

test('another error is logged once and tried again too', async () => {
  const errors = [];
  const group = files.create({ error: (m) => errors.push(m) });
  locked.set('a', 'ENOSPC');
  group.open(path.join(dir, 'a')).write('1');
  assert.strictEqual(await group.saved(2300), false);
  assert.strictEqual(errors.length, 1);
  assert.match(errors[0], /could not write a, keeping the data in memory/);
  locked.clear();
  await group.saved();
  assert.strictEqual(read('a'), '1');
});

test('nothing is written after close', () => {
  const errors = [];
  const group = files.create({ error: (m) => errors.push(m) });
  const a = group.open(path.join(dir, 'a'));
  a.write('1');
  group.close();
  a.write('2');
  assert.strictEqual(read('a'), '1');
  assert.strictEqual(errors.length, 1);
});

test('readJson: undefined without a file, a byte order mark is fine, invalid JSON throws', () => {
  assert.strictEqual(files.readJson(path.join(dir, 'none')), undefined);
  fs.writeFileSync(path.join(dir, 'a'), '\uFEFF{"a":1}');
  assert.deepStrictEqual(files.readJson(path.join(dir, 'a')), { a: 1 });
  fs.writeFileSync(path.join(dir, 'a'), '{');
  assert.throws(() => files.readJson(path.join(dir, 'a')), SyntaxError);
});
