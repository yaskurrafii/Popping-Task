'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startHub } = require('./helpers');
const devices = require('../server/devices');
const scheduler = require('../server/scheduler');
const boards = require('../server/boards');

const MSG = 'Boards can only be changed from the device that owns them';
let hub, cookie;
const tempDirs = [];
beforeEach(async () => {
  hub = await startHub({ password: 'pw' });
  cookie = await hub.login();
});
afterEach(async () => {
  devices.setNow(null);
  await hub.close(); // also writes to the folder the store loaded last, so remove folders after it
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

// A device with its token, made online by a runner ping.
async function device(name) {
  const d = await hub.pairDevice(name);
  await ping(d);
  return d;
}
const ping = (d) => fetch(hub.url + '/runner/ping', { headers: { authorization: 'Bearer ' + d.token } });
const goOffline = () => devices.setNow(() => Date.now() + 60e3);
function folder(d, name) {
  const f = { id: 'f_' + name, name, deviceId: d.deviceId, path: '/' + name };
  hub.store.db.folders.push(f);
  return f;
}
const api = (p, o) => hub.fetchJson(p, o);
async function board(d, name, folderIds) {
  const r = await api('/api/boards', { method: 'POST', device: d.token, body: { name, folderIds } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  return r.json.board;
}

test('remote gets 403 on POST/PATCH/DELETE of boards and folders', async () => {
  const d = await device('Laptop');
  const f = folder(d, 'app');
  const b = await board(d, 'B', [f.id]);
  const calls = [
    ['POST', '/api/boards', { name: 'X', folderIds: [f.id] }],
    ['PATCH', '/api/boards/' + b.id, { name: 'Y' }],
    ['DELETE', '/api/boards/' + b.id],
    ['POST', '/api/folders', { input: '/x' }],
    ['PATCH', '/api/folders/' + f.id, { name: 'Z' }],
    ['DELETE', '/api/folders/' + f.id]
  ];
  for (const [method, p, body] of calls) {
    const r = await api(p, { method, cookie, body });
    assert.strictEqual(r.status, 403, method + ' ' + p);
    assert.strictEqual(r.json.error, MSG);
  }
  assert.strictEqual(hub.store.db.boards.length, 1);
  assert.strictEqual(hub.store.db.boards[0].name, 'B');
  assert.strictEqual(hub.store.db.folders[0].name, 'app');
});

test('a device creates a board: deviceId is its own even when the body names another', async () => {
  const a = await device('A');
  const b = await device('B');
  const f = folder(a, 'app');
  const r = await api('/api/boards', { method: 'POST', device: a.token, body: { name: 'Mine', folderIds: [f.id], deviceId: b.deviceId } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.board.deviceId, a.deviceId);
  assert.strictEqual(hub.store.db.boards[0].deviceId, a.deviceId);
  const none = await api('/api/boards', { method: 'POST', device: a.token, body: { name: 'Empty', folderIds: [] } });
  assert.strictEqual(none.status, 400);
  assert.strictEqual(none.json.error, 'Pick at least one folder');
});

test('a device creates a folder on itself, ignoring a deviceId in the body', async () => {
  const a = await device('A');
  const b = await device('B');
  const p = api('/api/folders', { method: 'POST', device: a.token, body: { input: '/x', deviceId: b.deviceId } });
  const get = async () => {
    const res = await fetch(hub.url + '/runner/commands?wait=5', { headers: { authorization: 'Bearer ' + a.token } });
    return (await res.json()).commands.find((c) => c.type === 'addFolder');
  };
  const cmd = await get();
  assert.ok(cmd, 'the command goes to device A');
  assert.strictEqual((hub.store.db.commands[b.deviceId] || []).length, 0);
  await fetch(hub.url + '/runner/events', {
    method: 'POST', headers: { authorization: 'Bearer ' + a.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ events: [{ seq: 1, type: 'folder.result', reqId: cmd.payload.reqId, folder: { path: '/x', repoRoot: '/x' } }], ack: [cmd.id] })
  });
  const r = await p;
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.strictEqual(r.json.folder.deviceId, a.deviceId);
});

test("a device cannot change another device's board or folder, or add another device's folder to its board", async () => {
  const a = await device('A');
  const b = await device('B');
  const fa = folder(a, 'fa');
  const fb = folder(b, 'fb');
  const ba = await board(a, 'A board', [fa.id]);
  for (const [method, p, body] of [
    ['PATCH', '/api/boards/' + ba.id, { name: 'Hacked' }],
    ['DELETE', '/api/boards/' + ba.id],
    ['PATCH', '/api/folders/' + fa.id, { name: 'Hacked' }],
    ['DELETE', '/api/folders/' + fa.id]
  ]) {
    const r = await api(p, { method, device: b.token, body });
    assert.strictEqual(r.status, 403, method + ' ' + p);
    assert.strictEqual(r.json.error, MSG);
  }
  const mixed = await api('/api/boards', { method: 'POST', device: a.token, body: { name: 'Mixed', folderIds: [fa.id, fb.id] } });
  assert.strictEqual(mixed.status, 400);
  assert.strictEqual(mixed.json.error, 'Pick folders from this device');
  const patch = await api('/api/boards/' + ba.id, { method: 'PATCH', device: a.token, body: { folderIds: [fa.id, fb.id] } });
  assert.strictEqual(patch.status, 400);
  assert.strictEqual(patch.json.error, 'Pick folders from this device');
  assert.deepStrictEqual(hub.store.board(ba.id).folderIds, [fa.id]);
  assert.strictEqual(hub.store.db.boards.length, 1);
  assert.strictEqual(hub.store.folder(fa.id).name, 'fa');
  // the owner may empty its board
  const empty = await api('/api/boards/' + ba.id, { method: 'PATCH', device: a.token, body: { folderIds: [] } });
  assert.strictEqual(empty.status, 200);
  assert.deepStrictEqual(hub.store.board(ba.id).folderIds, []);
});

test("remote can create a task on an online board; task.deviceId is the board's", async () => {
  const a = await device('A');
  const f = folder(a, 'app');
  const b = await board(a, 'B', [f.id]);
  const r = await api('/api/tasks', { method: 'POST', cookie, body: { boardId: b.id, title: 'Do it' } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  const t = hub.store.task(r.json.task.id);
  assert.strictEqual(t.deviceId, a.deviceId);
  assert.deepStrictEqual(t.folderIds, [f.id]);
});

test('device offline: POST /api/tasks gives 409 "Laptop is offline" and stores no task', async () => {
  const a = await device('Laptop');
  const f = folder(a, 'app');
  const b = await board(a, 'B', [f.id]);
  goOffline();
  for (const auth of [{ cookie }, { device: a.token }]) {
    const r = await api('/api/tasks', Object.assign({ method: 'POST', body: { boardId: b.id, title: 'Do it' } }, auth));
    assert.strictEqual(r.status, 409);
    assert.strictEqual(r.json.error, 'Laptop is offline');
  }
  assert.strictEqual(hub.store.db.tasks.length, 0);
});

test('removed device: POST /api/tasks gives 400 "Device removed"', async () => {
  const a = await device('Laptop');
  const f = folder(a, 'app');
  const b = await board(a, 'B', [f.id]);
  await api('/api/devices/' + a.deviceId, { method: 'DELETE', cookie });
  const r = await api('/api/tasks', { method: 'POST', cookie, body: { boardId: b.id, title: 'Do it' } });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.json.error, 'Device removed');
});

test('board without folders: 400 "Connect a folder to this board first"', async () => {
  const a = await device('Laptop');
  const f = folder(a, 'app');
  const b = await board(a, 'B', [f.id]);
  await api('/api/boards/' + b.id, { method: 'PATCH', device: a.token, body: { folderIds: [] } });
  const r = await api('/api/tasks', { method: 'POST', cookie, body: { boardId: b.id, title: 'Do it' } });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.json.error, 'Connect a folder to this board first');
  assert.strictEqual(hub.store.db.tasks.length, 0);
});

test('state shows online:false, deviceName and deviceRemoved on boards', async () => {
  const a = await device('Laptop');
  const f = folder(a, 'app');
  const b = await board(a, 'B', [f.id]);
  let s = (await api('/api/state', { cookie })).json;
  assert.deepStrictEqual([s.boards[0].deviceName, s.boards[0].online, s.boards[0].deviceRemoved], ['Laptop', true, false]);
  goOffline();
  s = (await api('/api/state', { cookie })).json;
  assert.deepStrictEqual([s.boards[0].deviceName, s.boards[0].online, s.boards[0].deviceRemoved], ['Laptop', false, false]);
  assert.strictEqual(hub.store.board(b.id).online, undefined, 'the stored board is not changed');
  devices.setNow(null);
  await api('/api/devices/' + a.deviceId, { method: 'DELETE', cookie });
  s = (await api('/api/state', { cookie })).json;
  assert.deepStrictEqual([s.boards[0].deviceName, s.boards[0].online, s.boards[0].deviceRemoved], ['Laptop', false, true]);
});

test('remote may delete a board only after its device was removed', async () => {
  const a = await device('Laptop');
  const f = folder(a, 'app');
  const b = await board(a, 'B', [f.id]);
  assert.strictEqual((await api('/api/boards/' + b.id, { method: 'DELETE', cookie })).status, 403);
  await api('/api/devices/' + a.deviceId, { method: 'DELETE', cookie });
  const r = await api('/api/boards/' + b.id, { method: 'DELETE', cookie });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(hub.store.db.boards.length, 0);
});

test('moveTo moves boards with folders and tasks', async () => {
  const a = await device('Old');
  const b = await device('New');
  const f = folder(a, 'app');
  const bd = await board(a, 'B', [f.id]);
  const t = hub.store.task((await api('/api/tasks', { method: 'POST', cookie, body: { boardId: bd.id, title: 'x' } })).json.task.id);
  goOffline();
  await ping(b); // only the new device is online
  const r = await api('/api/devices/' + a.deviceId + '/move-to', { method: 'POST', cookie, body: { targetDeviceId: b.deviceId } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.deepStrictEqual([r.json.boards, r.json.folders, r.json.tasks], [1, 1, 1]);
  assert.strictEqual(hub.store.board(bd.id).deviceId, b.deviceId);
  assert.strictEqual(hub.store.folder(f.id).deviceId, b.deviceId);
  assert.strictEqual(t.deviceId, b.deviceId);
});

function mixedSetup(a, b) {
  const fa = folder(a, 'fa');
  const fb = folder(b, 'fb');
  hub.store.db.boards.push({ id: 'b_old', name: 'Old', folderIds: [fa.id, fb.id], createdAt: 1 });
  const task = (id, folderId, deviceId, status) => {
    const t = { id, key: id, boardId: 'b_old', title: id, details: '', folderIds: [folderId], deviceId, model: 'default', agent: 'claude', status, createdAt: 1, log: [] };
    hub.store.db.tasks.push(t);
    return t;
  };
  return { fa, fb, task };
}

test("mixed board: owner is the first folder's device, the other folder is dropped, its queued task failed with the reason, a doing task untouched", async () => {
  const a = await device('Laptop');
  const b = await device('Desktop');
  const { fa, fb, task } = mixedSetup(a, b);
  const queued = task('t_q', fb.id, b.deviceId, 'queue');
  const doing = task('t_d', fb.id, b.deviceId, 'doing');
  const mine = task('t_m', fa.id, a.deviceId, 'queue');
  assert.strictEqual(boards.assignOwners(), true);
  const bd = hub.store.board('b_old');
  assert.strictEqual(bd.deviceId, a.deviceId);
  assert.deepStrictEqual(bd.folderIds, [fa.id]);
  assert.strictEqual(hub.store.folder(fb.id).deviceId, b.deviceId, 'the folder stays registered to its device');
  const line = 'Folder fb belongs to Desktop and was taken off this board';
  const reason = "This task's folder belongs to Desktop. Create it again on a board there";
  assert.strictEqual(queued.status, 'failed');
  assert.strictEqual(queued.error, reason);
  assert.ok(queued.log.some((e) => e.text === line));
  assert.strictEqual(doing.status, 'doing');
  assert.strictEqual(doing.deviceId, b.deviceId);
  assert.ok(doing.log.some((e) => e.text === line));
  assert.strictEqual(mine.status, 'queue');
  assert.strictEqual(mine.log.length, 0);
  assert.strictEqual(boards.foreignTask(doing), reason);
  assert.strictEqual(boards.foreignTask(mine), null);
});

test('start, retry and requeue are refused for a task whose device is not the board\'s', async () => {
  const a = await device('Laptop');
  const b = await device('Desktop');
  const f = folder(a, 'app');
  const bd = await board(a, 'B', [f.id]);
  const t = hub.store.task((await api('/api/tasks', { method: 'POST', cookie, body: { boardId: bd.id, title: 'x' } })).json.task.id);
  const reason = "This task's folder belongs to Desktop. Create it again on a board there";
  t.deviceId = b.deviceId;
  for (const [name, status] of [['start', 'queue'], ['retry', 'failed'], ['requeue', 'doing']]) {
    t.status = status;
    t.hold = true;
    const r = await api('/api/tasks/' + t.id + '/' + name, { method: 'POST', cookie, body: {} });
    assert.strictEqual(r.status, 400, name);
    assert.strictEqual(r.json.error, reason);
  }
  assert.strictEqual(t.hold, true, 'start did nothing');
  assert.deepStrictEqual((hub.store.db.commands || {})[b.deviceId] || [], []);
  // its own task can still be started
  t.deviceId = a.deviceId;
  t.status = 'queue';
  assert.strictEqual((await api('/api/tasks/' + t.id + '/start', { method: 'POST', cookie, body: {} })).status, 200);
});

test('assignOwners twice changes nothing the second time', async () => {
  const a = await device('Laptop');
  const b = await device('Desktop');
  const { fb, task } = mixedSetup(a, b);
  task('t_q', fb.id, b.deviceId, 'queue');
  hub.store.db.boards.push({ id: 'b_empty', name: 'Empty', folderIds: [], createdAt: 2 });
  assert.strictEqual(boards.assignOwners(), true);
  assert.strictEqual(hub.store.board('b_empty').deviceId, a.deviceId, 'no folder: the first device that is not removed');
  const snapshot = JSON.stringify([hub.store.db.boards, hub.store.db.tasks]);
  assert.strictEqual(boards.assignOwners(), false);
  assert.strictEqual(JSON.stringify([hub.store.db.boards, hub.store.db.tasks]), snapshot);
});

test('old board without devices gets its owner at the first pairing', async () => {
  hub.store.db.folders.push({ id: 'f_old', name: 'old', path: '/old', addedAt: 1 });
  hub.store.db.boards.push({ id: 'b_old', name: 'Old', folderIds: ['f_old'], createdAt: 1 });
  hub.store.db.boards.push({ id: 'b_none', name: 'None', folderIds: [], createdAt: 1 });
  assert.strictEqual(boards.assignOwners(), false, 'no device yet: it waits');
  assert.strictEqual(hub.store.board('b_old').deviceId, undefined);
  const first = await hub.pairDevice('Laptop');
  assert.strictEqual(hub.store.board('b_old').deviceId, first.deviceId);
  assert.strictEqual(hub.store.board('b_none').deviceId, first.deviceId);
  // a later pairing still runs the migration for boards that are still without an owner
  hub.store.db.boards.push({ id: 'b_late', name: 'Late', folderIds: [], createdAt: 2 });
  await hub.pairDevice('Desktop');
  assert.strictEqual(hub.store.board('b_late').deviceId, first.deviceId);
});

test('the hub runs the migration when it starts', async () => {
  const { createHub } = require('../server/index');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taskpilot-boards-'));
  tempDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({
    devices: [{ id: 'd_1', name: 'Laptop', tokenHash: 'x', removed: false }],
    folders: [{ id: 'f_1', name: 'app', deviceId: 'd_1', path: '/app' }],
    boards: [{ id: 'b_old', name: 'Old', folderIds: ['f_1'], createdAt: 1 }]
  }));
  const again = await createHub({ dataDir: dir, password: 'pw' });
  try {
    assert.strictEqual(again.store.board('b_old').deviceId, 'd_1');
  } finally {
    await again.close();
  }
});

test('the live stream pushes board.online when the device goes offline', async () => {
  await hub.close();
  hub = await startHub({ password: 'pw', watchMs: 50 });
  cookie = await hub.login();
  const a = await device('Laptop');
  const f = folder(a, 'app');
  await board(a, 'B', [f.id]);
  const ctl = new AbortController();
  const res = await fetch(hub.url + '/api/events', { headers: { Cookie: cookie }, signal: ctl.signal });
  const seen = [];
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const done = (async () => {
    try {
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) return;
        buf += dec.decode(value);
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const m = /^data: (.*)$/m.exec(buf.slice(0, i));
          buf = buf.slice(i + 2);
          if (m) seen.push(JSON.parse(m[1]).boards[0].online);
        }
      }
    } catch (e) { /* aborted */ }
  })();
  try {
    const until = async (fn) => { for (let n = 0; n < 100 && !fn(); n++) await new Promise((r) => setTimeout(r, 50)); assert.ok(fn()); };
    await until(() => seen.length >= 1);
    assert.strictEqual(seen[0], true);
    goOffline();
    await until(() => seen.includes(false));
  } finally {
    ctl.abort();
    await done;
  }
});

// A task of device B on a board of device A, as an old mixed board leaves it.
function foreignOn(board, a, b, status, extra) {
  const fb = hub.store.folder('f_fb') || folder(b, 'fb');
  const t = Object.assign({ id: 't_' + status + Math.random().toString(36).slice(2, 6), key: 'T', boardId: board.id, title: 'x', details: '', folderIds: [fb.id],
    deviceId: b.deviceId, model: 'default', agent: 'claude', status, createdAt: 1, log: [] }, extra);
  hub.store.db.tasks.push(t);
  return t;
}
const reasonFor = (name) => "This task's folder belongs to " + name + '. Create it again on a board there';

test('failing a foreign queued task drops its undelivered run command, others stay', async () => {
  const a = await device('Laptop');
  const b = await device('Desktop');
  const bd = await board(a, 'B', [folder(a, 'fa').id]);
  const t = foreignOn(bd, a, b, 'queue', { dispatchedAt: Date.now() });
  const other = foreignOn(bd, a, b, 'queue', { dispatchedAt: Date.now() });
  devices.enqueue(b.deviceId, { type: 'run', taskId: t.id, payload: {} });
  devices.enqueue(b.deviceId, { type: 'run', taskId: other.id, payload: {} });
  devices.enqueue(b.deviceId, { type: 'nudge', taskId: t.id, payload: {} });
  assert.strictEqual(boards.failForeign(t), true);
  assert.deepStrictEqual(hub.store.db.commands[b.deviceId].map((c) => [c.type, c.taskId]), [['run', other.id], ['nudge', t.id]]);
  assert.strictEqual(t.dispatchedAt, undefined);
  assert.strictEqual(t.error, reasonFor('Desktop'));
});

test('the migration fails a queued foreign task even when its folder is not on the board any more', async () => {
  const a = await device('Laptop');
  const b = await device('Desktop');
  const bd = await board(a, 'B', [folder(a, 'fa').id]);
  const t = foreignOn(bd, a, b, 'queue');
  const running = foreignOn(bd, a, b, 'doing');
  assert.deepStrictEqual(hub.store.board(bd.id).folderIds, ['f_fa']);
  assert.strictEqual(boards.assignOwners(), true);
  assert.strictEqual(t.status, 'failed');
  assert.strictEqual(t.error, reasonFor('Desktop'));
  assert.strictEqual(running.status, 'doing');
  assert.strictEqual(boards.assignOwners(), false);
});

test('scheduler.tick fails a foreign queued task instead of dispatching it', async () => {
  const a = await device('Laptop');
  const b = await device('Desktop');
  const bd = await board(a, 'B', [folder(a, 'fa').id]);
  const t = foreignOn(bd, a, b, 'queue');
  scheduler.tick(Date.now());
  assert.strictEqual(t.status, 'failed');
  assert.strictEqual(t.error, reasonFor('Desktop'));
  assert.deepStrictEqual((hub.store.db.commands || {})[b.deviceId] || [], []);
});

test('a runner handing a foreign running task back to the queue fails it', async () => {
  const a = await device('Laptop');
  const b = await device('Desktop');
  const bd = await board(a, 'B', [folder(a, 'fa').id]);
  const t = foreignOn(bd, a, b, 'doing');
  require('../server/events').applyEvent(hub.store.db.devices.find((d) => d.id === b.deviceId), { type: 'task.update', taskId: t.id, patch: { status: 'queue' } });
  assert.strictEqual(t.status, 'failed');
  assert.strictEqual(t.error, reasonFor('Desktop'));
});

test('a foreign running task can still be answered and reach review through events', async () => {
  const a = await device('Laptop');
  const b = await device('Desktop');
  const bd = await board(a, 'B', [folder(a, 'fa').id]);
  const t = foreignOn(bd, a, b, 'doing', { question: { id: 'q1', text: 'Why?' } });
  const r = await api('/api/tasks/' + t.id + '/answer', { method: 'POST', cookie, body: { text: 'because' } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  assert.deepStrictEqual(hub.store.db.commands[b.deviceId].map((c) => c.type), ['answer']);
  const post = await fetch(hub.url + '/runner/events', {
    method: 'POST', headers: { authorization: 'Bearer ' + b.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ events: [{ seq: 1, type: 'task.update', taskId: t.id, patch: { status: 'review' } }] })
  });
  assert.strictEqual(post.status, 200);
  assert.strictEqual(t.status, 'review');
  assert.strictEqual(t.deviceId, b.deviceId);
});

test('a refused PATCH of a board does not rename it', async () => {
  const a = await device('Laptop');
  const b = await device('Desktop');
  const bd = await board(a, 'Keep', [folder(a, 'fa').id]);
  const fb = folder(b, 'fb');
  const r = await api('/api/boards/' + bd.id, { method: 'PATCH', device: a.token, body: { name: 'Renamed', folderIds: [fb.id] } });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.json.error, 'Pick folders from this device');
  assert.strictEqual(hub.store.board(bd.id).name, 'Keep');
  assert.deepStrictEqual(hub.store.board(bd.id).folderIds, ['f_fa']);
});

test('owner choice prefers a folder whose device is not removed', async () => {
  const c = await device('Gone');
  const a = await device('Laptop');
  const fc = folder(c, 'fc');
  const fa = folder(a, 'fa');
  await api('/api/devices/' + c.deviceId, { method: 'DELETE', cookie });
  hub.store.db.boards.push({ id: 'b_old', name: 'Old', folderIds: [fc.id, fa.id], createdAt: 1 });
  const t = { id: 't_a', key: 'T', boardId: 'b_old', title: 'x', details: '', folderIds: [fa.id], deviceId: a.deviceId, model: 'default', agent: 'claude', status: 'queue', createdAt: 1, log: [] };
  hub.store.db.tasks.push(t);
  boards.assignOwners();
  assert.strictEqual(hub.store.board('b_old').deviceId, a.deviceId);
  assert.deepStrictEqual(hub.store.board('b_old').folderIds, [fa.id]);
  assert.strictEqual(t.status, 'queue');
  assert.deepStrictEqual(t.log, []);
});

test('a removed device\'s folder can be deleted by a remote; a live one only by its device', async () => {
  const a = await device('Laptop');
  const f = folder(a, 'fa');
  assert.strictEqual((await api('/api/folders/' + f.id, { method: 'DELETE', cookie })).status, 403);
  await api('/api/devices/' + a.deviceId, { method: 'DELETE', cookie });
  assert.strictEqual((await api('/api/folders/' + f.id, { method: 'DELETE', cookie })).status, 200);
});
