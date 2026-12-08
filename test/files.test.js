'use strict';
// The runner's file writer, with a file system that is "locked" when the test says so.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const files = require('../runner/files');

let dir, locked, refused;
beforeEach((t) => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-files-'));
  locked = new Map(); // file name -> error code
  refused = 0; // how often the writer tried to replace a locked file
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    const code = locked.get(path.basename(to));
    if (code) {
      refused++;
      throw Object.assign(new Error(code), { code });
    }
    return rename(from, to);
  });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

// One flush takes 10 ms on an idle disk and seconds on a busy one, so a test waits for what the writer has
// done, never for a time in which it should have done it.
async function until(fn, ms = 30000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('timed out waiting for ' + fn + '; refused ' + refused + ' times, files: ' + fs.readdirSync(dir).join(', '));
}

// The prototype of the handles that the writer flushes.
async function handleProto() {
  const handle = await fs.promises.open(path.join(dir, 'x'), 'w');
  await handle.close();
  return Object.getPrototypeOf(handle);
}

const read = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : null);

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(code + ': the newest data is written once the file is free, without a message for a short lock', async () => {
    const errors = [];
    const group = files.create({ error: (m) => errors.push(m) });
    const a = group.open(path.join(dir, 'a'));
    const saved = [];
    a.write('1', () => saved.push(1));
    await group.saved();
    assert.strictEqual(read('a'), '1');
    locked.set('a', code);
    a.write('2', () => saved.push(2));
    a.write('3', () => saved.push(3));
    assert.strictEqual(await group.saved(120), false);
    await until(() => group.problem && group.problem.code === code);
    assert.strictEqual(read('a'), '1');
    locked.clear();
    assert.strictEqual(await group.saved(), true);
    assert.strictEqual(read('a'), '3');
    assert.deepStrictEqual(saved, [1, 3]);
    assert.deepStrictEqual(errors, []);
  });
}

test('a write that fails does not replace newer data that came while it was being written', async (t) => {
  const group = files.create({ error() {} });
  const a = group.open(path.join(dir, 'a'));
  const rename = fs.renameSync;
  const fail = t.mock.method(fs, 'renameSync', () => {
    fail.mock.restore();
    a.write('new');
    throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
  });
  a.write('old');
  await group.saved();
  assert.strictEqual(fs.renameSync === rename, true, 'the first attempt failed');
  assert.strictEqual(read('a'), 'new');
});

test('a file waits for the ones opened before it, not for the ones after it', async () => {
  const group = files.create({ error() {} });
  const [a, b, c] = ['a', 'b', 'c'].map((f) => group.open(path.join(dir, f)));
  locked.set('b', 'EPERM');
  c.write('c1');
  await group.saved();
  b.write('b1');
  a.write('a1');
  assert.strictEqual(await group.saved(150), false);
  await until(() => refused);
  assert.deepStrictEqual([read('a'), read('b')], ['a1', null]);
  c.write('c2');
  const before = refused;
  assert.strictEqual(await group.saved(150), false);
  await until(() => refused >= before + 2); // a round that had begun before c2 can be the first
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
  await until(() => refused >= 3);
  assert.strictEqual(errors.length, 1);
  assert.match(errors[0], /could not write a, keeping the data in memory/);
  locked.clear();
  await group.saved();
  assert.strictEqual(read('a'), '1');
});

test('nothing is written after close', async () => {
  const errors = [];
  const group = files.create({ error: (m) => errors.push(m) });
  const a = group.open(path.join(dir, 'a'));
  a.write('1');
  await group.saved();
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

test('the new content is flushed before the rename, and the rename before it counts as saved', async (t) => {
  const order = [];
  const proto = await handleProto();
  const sync = proto.sync;
  t.mock.method(proto, 'sync', function () { order.push('flush'); return sync.call(this); });
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => { order.push('rename ' + path.basename(to)); return rename(from, to); });
  const group = files.create();
  group.open(path.join(dir, 'a'), { bak: true }).write('1', () => order.push('saved'));
  await group.saved();
  assert.deepStrictEqual(order, ['flush', 'flush', 'rename a', 'flush', 'saved']); // .bak, .tmp, the rename
  assert.deepStrictEqual([read('a'), read('a.bak')], ['1', '1']);

  const fsync = t.mock.method(fs, 'fsyncSync');
  files.replace(path.join(dir, 'b'), '2');
  assert.strictEqual(fsync.mock.callCount(), 1);
});

test('a burst is written in a few rounds without blocking; what one round holds is consistent', async (t) => {
  const rename = t.mock.method(fs, 'renameSync');
  const group = files.create();
  const [a, b] = ['a', 'b'].map((f) => group.open(path.join(dir, f)));
  let n = 0;
  const savedA = [];
  for (let i = 1; i <= 3000; i++) {
    n = i;
    a.write(() => String(n), () => savedA.push(Number(read('a'))));
    b.write(String(i));
    if (read('b') !== null && i % 100 === 0) assert.ok(Number(read('b')) <= Number(read('a')), 'b is never ahead of a');
    if (i % 100 === 0) await new Promise((r) => setImmediate(r));
  }
  await group.saved();
  assert.deepStrictEqual([read('a'), read('b')], ['3000', '3000']);
  assert.strictEqual(savedA.at(-1), 3000);
  assert.ok(rename.mock.callCount() < 600, rename.mock.callCount() + ' replacements');
});

test('saved() waits for what was written before it, not for what keeps coming', async () => {
  const group = files.create();
  const a = group.open(path.join(dir, 'a'));
  let rounds = 0;
  let n = 0;
  const more = () => { if (rounds < 10) { a.write(String(++n), () => rounds++); setImmediate(more); } };
  more();
  const at = n;
  assert.strictEqual(await group.saved(), true);
  assert.ok(rounds < 10, 'it waited until nothing came any more');
  assert.ok(Number(read('a')) >= at);
  rounds = 10;
  await group.saved();
});

test('close during a round: the file is not replaced any more', async (t) => {
  const group = files.create();
  const a = group.open(path.join(dir, 'a'));
  a.write('1');
  await group.saved();
  const proto = await handleProto();
  const sync = proto.sync;
  let flushed = false;
  t.mock.method(proto, 'sync', async function () {
    group.close();
    await sync.call(this);
    flushed = true;
  });
  a.write('2');
  await until(() => flushed); // the rename would follow at once
  assert.strictEqual(read('a.tmp'), '2');
  assert.strictEqual(read('a'), '1');
});

test('readOrBackup: a damaged file is kept once as a copy, and the .bak file is used when it is good', () => {
  const file = path.join(dir, 'a.json');
  const errors = [];
  const load = () => files.readOrBackup(file, Array.isArray, (m) => errors.push(m));
  const copies = () => fs.readdirSync(dir).filter((f) => f.startsWith('a.json.corrupt-'));
  assert.strictEqual(load(), undefined);
  assert.deepStrictEqual(errors, []);
  fs.writeFileSync(file + '.bak', '[1]');
  for (const bad of ['', '\0\0\0\0', '[1', '{}']) {
    fs.writeFileSync(file, bad);
    assert.deepStrictEqual(load(), [1]);
    assert.deepStrictEqual(load(), [1]);
    assert.ok(copies().some((f) => fs.readFileSync(path.join(dir, f), 'utf8') === bad));
    assert.match(errors.at(-1), /^\[runner\] a\.json is damaged \(kept as a\.json\.corrupt-\d+\)\. Using the copy in a\.json\.bak\.$/);
  }
  assert.ok(copies().length <= 4);
  fs.writeFileSync(file + '.bak', 'x');
  assert.strictEqual(load(), undefined);
  assert.match(errors.at(-1), /no usable copy, starting empty/);
});
