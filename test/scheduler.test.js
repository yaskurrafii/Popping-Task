'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const scheduler = require('../server/scheduler');
const devices = require('../server/devices');
const { startHub } = require('./helpers');

let hub, cookie;
beforeEach(async () => {
  hub = await startHub({ password: 'pw' });
  cookie = await hub.login();
});
afterEach(async () => { await hub.close(); });

const tokens = {}; // deviceId -> device token
async function pairDevice(name) {
  const { code } = (await hub.fetchJson('/api/devices/pair-code', { method: 'POST', cookie })).json;
  const dev = (await hub.fetchJson('/runner/pair', { method: 'POST', body: { code, name } })).json;
  tokens[dev.deviceId] = dev.token;
  return hub.store.db.devices.find((d) => d.id === dev.deviceId);
}
function setup(device, extra) {
  const db = hub.store.db;
  const n = db.folders.length + 1;
  db.folders.push(Object.assign({ id: 'f_' + n, name: 'f' + n, path: '/f' + n, deviceId: device ? device.id : undefined }, extra));
  db.boards.push({ id: 'b_' + n, name: 'b' + n, deviceId: device ? device.id : undefined, folderIds: ['f_' + n] });
  return { folderId: 'f_' + n, boardId: 'b_' + n };
}
// The hub refuses new tasks for an offline device, so the board's device is online for the call, on a
// clock that runs 40 s behind: the scheduler tick that follows the call (real time) still sees it offline,
// and the device's state is the one the test set up.
async function newTask(boardId, title, folderIds) {
  const d = hub.store.db.devices.find((x) => x.id === hub.store.board(boardId).deviceId);
  const seen = d && d.lastSeenAt;
  const behind = () => Date.now() - 40e3;
  if (d) { devices.setNow(behind); d.lastSeenAt = behind(); }
  try {
    return await hub.fetchJson('/api/tasks', { method: 'POST', cookie, body: { boardId, title: title || 'Do it', folderIds } });
  } finally {
    devices.setNow(null);
    if (d) d.lastSeenAt = seen;
  }
}
const online = (d) => { d.lastSeenAt = Date.now(); };
const cmds = (d) => (hub.store.db.commands && hub.store.db.commands[d.id]) || [];

test('queued task is dispatched to its online device as a run command', async () => {
  const d = await pairDevice('Laptop');
  const { boardId } = setup(d);
  const r = await newTask(boardId, 'Fix bug');
  const t = hub.store.task(r.json.task.id);
  assert.strictEqual(t.deviceId, d.id);
  online(d);
  scheduler.tick(Date.now());
  const q = cmds(d);
  assert.strictEqual(q.length, 1);
  assert.strictEqual(q[0].type, 'run');
  assert.strictEqual(q[0].taskId, t.id);
  assert.deepStrictEqual(Object.keys(q[0].payload.task).sort(),
    ['branch', 'details', 'folderIds', 'folders', 'id', 'key', 'model', 'sessionId', 'title', 'worktrees']);
  assert.ok(t.dispatchedAt);
  scheduler.tick(Date.now()); // not dispatched twice
  assert.strictEqual(cmds(d).length, 1);
  // runner reports a status: dispatchedAt cleared
  const { applyEvent } = require('../server/events');
  applyEvent(d, { type: 'task.update', taskId: t.id, patch: { status: 'doing' } });
  assert.strictEqual(t.dispatchedAt, undefined);
  // after 60 s with no report it is dispatched again
  t.status = 'queue'; t.dispatchedAt = Date.now() - 61000;
  scheduler.tick(Date.now());
  assert.strictEqual(cmds(d).length, 2);
});

test('offline device: task stays queued with waiting "Waiting for Laptop to come online"', async () => {
  const d = await pairDevice('Laptop');
  const { boardId } = setup(d);
  const t = hub.store.task((await newTask(boardId)).json.task.id);
  scheduler.tick(Date.now() + 3600e3);
  assert.strictEqual(cmds(d).length, 0);
  assert.strictEqual(t.dispatchedAt, undefined);
  assert.strictEqual(scheduler.waitingNote(t, Date.now() + 3600e3), 'Waiting for Laptop to come online');
  const state = (await hub.fetchJson('/api/state', { cookie })).json;
  assert.strictEqual(state.tasks[0].waiting, 'Waiting for Laptop to come online');
  assert.strictEqual(state.devices[0].name, 'Laptop');
});

test('device with limit gets no new run; waiting is "Waiting for the Claude limit to reset"', async () => {
  const d = await pairDevice('Laptop');
  const { boardId } = setup(d);
  const t = hub.store.task((await newTask(boardId)).json.task.id);
  online(d);
  d.limit = { until: Date.now() + 3600e3 };
  scheduler.tick(Date.now());
  assert.strictEqual(cmds(d).length, 0);
  assert.strictEqual(scheduler.waitingNote(t, Date.now()), 'Waiting for the Claude limit to reset');
});

test('maxConcurrent respected', async () => {
  const d = await pairDevice('Laptop');
  d.maxConcurrent = 2;
  const { boardId } = setup(d);
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await newTask(boardId, 'T' + i)).json.task.id);
  ids.forEach((id, i) => { hub.store.task(id).createdAt = 1000 + i; });
  online(d);
  scheduler.tick(Date.now());
  assert.deepStrictEqual(cmds(d).map((c) => c.taskId), [ids[0], ids[1]]);
  // a running (doing) task occupies a slot
  hub.store.task(ids[0]).status = 'doing'; hub.store.task(ids[0]).dispatchedAt = undefined;
  hub.store.task(ids[1]).status = 'paused'; hub.store.task(ids[1]).dispatchedAt = undefined;
  scheduler.tick(Date.now());
  assert.strictEqual(cmds(d).length, 2);
  assert.strictEqual(hub.store.task(ids[2]).dispatchedAt, undefined);
  assert.strictEqual((await hub.fetchJson('/api/devices', { cookie })).json[0].running, 2);
});

test('held task is not dispatched until start clears hold', async () => {
  const d = await pairDevice('Laptop');
  const { boardId } = setup(d);
  const t = hub.store.task((await newTask(boardId)).json.task.id);
  t.hold = true;
  online(d);
  scheduler.tick(Date.now());
  assert.strictEqual(cmds(d).length, 0);
  const r = await hub.fetchJson('/api/tasks/' + t.id + '/start', { method: 'POST', cookie, body: {} });
  assert.strictEqual(r.status, 200);
  assert.ok(!t.hold);
  assert.strictEqual(cmds(d).length, 1);
});

test('answer to an offline device returns 409 "<name> is offline" and keeps the question', async () => {
  const d = await pairDevice('Laptop');
  const { boardId } = setup(d);
  const t = hub.store.task((await newTask(boardId)).json.task.id);
  t.question = { id: 'q1', question: 'Why?' };
  const r = await hub.fetchJson('/api/tasks/' + t.id + '/answer', { method: 'POST', cookie, body: { text: 'because' } });
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.json.error, 'Laptop is offline');
  assert.strictEqual(t.question.id, 'q1');
  assert.strictEqual(cmds(d).length, 0);
});

test('actions on an online device enqueue a command of the same name and keep the question', async () => {
  const d = await pairDevice('Laptop');
  const { boardId } = setup(d);
  const t = hub.store.task((await newTask(boardId)).json.task.id);
  t.question = { id: 'q1', question: 'Why?' };
  online(d);
  let r = await hub.fetchJson('/api/tasks/' + t.id + '/answer', { method: 'POST', cookie, body: { text: 'because' } });
  assert.strictEqual(r.status, 200);
  const need = { retry: 'failed', nudge: 'doing', requeue: 'doing', approve: 'review', resume: 'paused' };
  for (const a of ['retry', 'nudge', 'requeue', 'approve', 'resume']) {
    t.status = need[a];
    r = await hub.fetchJson('/api/tasks/' + t.id + '/' + a, { method: 'POST', cookie, body: {} });
    assert.strictEqual(r.status, 200, a);
  }
  t.status = 'review';
  r = await hub.fetchJson('/api/tasks/' + t.id + '/changes', { method: 'POST', cookie, body: { text: 'more' } });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(cmds(d).map((c) => c.type), ['answer', 'retry', 'nudge', 'requeue', 'approve', 'resume', 'changes']);
  assert.strictEqual(cmds(d)[0].payload.text, 'because');
  // every task command carries the task, so a runner without a record of it can adopt it
  assert.strictEqual(cmds(d)[0].payload.task.id, t.id);
  assert.strictEqual(cmds(d)[0].payload.task.key, t.key);
  assert.strictEqual(cmds(d)[6].payload.task.status, 'review');
  assert.strictEqual(t.question.id, 'q1');
  r = await hub.fetchJson('/api/tasks/' + t.id + '/answer', { method: 'POST', cookie, body: { text: '' } });
  assert.strictEqual(r.status, 400);
  r = await hub.fetchJson('/api/tasks/' + t.id + '/bogus', { method: 'POST', cookie, body: {} });
  assert.strictEqual(r.status, 404);
});

test('delete of a task on an offline device removes it and leaves a delete command queued', async () => {
  const d = await pairDevice('Laptop');
  const { boardId } = setup(d);
  const t = hub.store.task((await newTask(boardId)).json.task.id);
  const r = await hub.fetchJson('/api/tasks/' + t.id, { method: 'DELETE', cookie });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(hub.store.task(t.id), null);
  assert.deepStrictEqual(cmds(d).map((c) => [c.type, c.taskId]), [['delete', t.id]]);
});

test('deleting a board removes its tasks and enqueues delete for each', async () => {
  const d = await pairDevice('Laptop');
  const { boardId } = setup(d);
  const t1 = (await newTask(boardId, 'a')).json.task.id;
  const t2 = (await newTask(boardId, 'b')).json.task.id;
  const r = await hub.fetchJson('/api/boards/' + boardId, { method: 'DELETE', device: tokens[d.id] });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(hub.store.db.tasks.length, 0);
  assert.deepStrictEqual(cmds(d).map((c) => c.taskId), [t1, t2]);
});

test('first pairing assigns legacy folders and tasks; doing becomes queue with sessionId kept', async () => {
  const db = hub.store.db;
  const { boardId } = setup(null);
  // tasks of the single-process Taskpilot: no device anywhere (the API refuses new ones on a board without one)
  const old = (id, extra) => {
    const t = Object.assign({ id, key: id, boardId, title: id, details: '', folderIds: ['f_1'], model: 'default', agent: 'claude', status: 'queue', createdAt: 1, log: [] }, extra);
    db.tasks.push(t);
    return t;
  };
  const t1 = old('t_a');
  const t2 = old('t_b', { status: 'doing', sessionId: 'sess-1' });
  assert.strictEqual(scheduler.waitingNote(t1, Date.now()), 'Needs a device');
  const d = await pairDevice('Laptop');
  assert.strictEqual(db.folders[0].deviceId, d.id);
  assert.strictEqual(hub.store.board(boardId).deviceId, d.id);
  assert.strictEqual(t1.deviceId, d.id);
  assert.strictEqual(t2.deviceId, d.id);
  assert.strictEqual(t2.status, 'queue');
  assert.strictEqual(t2.sessionId, 'sess-1');
  // a second device does not steal anything
  setup(null);
  await pairDevice('Other');
  assert.strictEqual(db.folders[1].deviceId, undefined);
});

test('removed device: its tasks show "Device removed" and new tasks on its folders are rejected', async () => {
  const d = await pairDevice('Laptop');
  const { boardId } = setup(d);
  const t = hub.store.task((await newTask(boardId)).json.task.id);
  await hub.fetchJson('/api/devices/' + d.id, { method: 'DELETE', cookie });
  assert.strictEqual(scheduler.waitingNote(t, Date.now()), 'Device removed');
  const r = await newTask(boardId, 'again');
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.json.error, 'Device removed');
  const state = (await hub.fetchJson('/api/state', { cookie })).json;
  assert.strictEqual(state.folders[0].deviceRemoved, true);
  assert.strictEqual(state.tasks[0].waiting, 'Device removed');
});

test('doing task on an offline device says it went offline', async () => {
  const d = await pairDevice('Laptop');
  const { boardId } = setup(d);
  const t = hub.store.task((await newTask(boardId)).json.task.id);
  t.status = 'doing';
  assert.strictEqual(scheduler.waitingNote(t, Date.now() + 3600e3), 'Laptop went offline, still working locally');
  online(d);
  assert.strictEqual(scheduler.waitingNote(t, Date.now()), null);
});

test('removing a device drops its pending commands and releases its long-polls', async () => {
  const d = await pairDevice('Laptop');
  const { code } = (await hub.fetchJson('/api/devices/pair-code', { method: 'POST', cookie })).json;
  const tok = (await hub.fetchJson('/runner/pair', { method: 'POST', body: { code, name: 'Second' } })).json;
  const second = hub.store.db.devices.find((x) => x.id === tok.deviceId);
  devices.enqueue(second.id, { type: 'nudge', taskId: 't1' });
  const poll = fetch(hub.url + '/runner/commands?wait=25', { headers: { authorization: 'Bearer ' + tok.token } });
  await hub.fetchJson('/api/devices/' + second.id, { method: 'DELETE', cookie });
  assert.strictEqual(hub.store.db.commands[second.id], undefined);
  const t0 = Date.now();
  await poll;
  assert.ok(Date.now() - t0 < 2000);
  void d;
});

test('a bad event does not block the stream; an invalid status is ignored', async () => {
  const { code } = (await hub.fetchJson('/api/devices/pair-code', { method: 'POST', cookie })).json;
  const dev = (await hub.fetchJson('/runner/pair', { method: 'POST', body: { code, name: 'D2' } })).json;
  const d = hub.store.db.devices.find((x) => x.id === dev.deviceId);
  const { boardId } = setup(d);
  const t = hub.store.task((await newTask(boardId)).json.task.id);
  const origLog = hub.store.log;
  const origError = console.error;
  const logged = [];
  console.error = (...a) => logged.push(a.join(' '));
  hub.store.log = () => { throw new Error('boom'); };
  try {
    const r = await fetch(hub.url + '/runner/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + dev.token },
      body: JSON.stringify({ events: [
        { seq: 1, type: 'task.log', taskId: t.id, entry: { kind: 'Tool', text: 'x' } },
        { seq: 2, type: 'task.update', taskId: t.id, patch: { status: 'nonsense', progress: 5 } }
      ] })
    });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await r.json()).ackSeq, 2);
  } finally { console.error = origError; hub.store.log = origLog; }
  assert.strictEqual(logged.length, 1);
  assert.strictEqual(t.status, 'queue');
  assert.strictEqual(t.progress, 5);
});

test('forwarded actions are refused with 400 when the task is in the wrong state', async () => {
  const d = await pairDevice('Laptop');
  const { boardId } = setup(d);
  const t = hub.store.task((await newTask(boardId)).json.task.id);
  online(d);
  const post = (a, body) => hub.fetchJson('/api/tasks/' + t.id + '/' + a, { method: 'POST', cookie, body: body || { text: 'x' } });
  const cases = [
    ['retry', 'queue', 'Only stopped tasks can be retried'],
    ['nudge', 'queue', 'The agent is not working on this task'],
    ['approve', 'queue', 'Only tasks in review can be approved'],
    ['changes', 'queue', 'Only tasks in review can get change requests'],
    ['answer', 'queue', 'There is no open question on this task'],
    ['resume', 'queue', 'This task is not paused'],
    ['requeue', 'done', 'Finished tasks cannot be requeued'],
    ['start', 'doing', 'Only queued tasks can be started']
  ];
  for (const [a, status, msg] of cases) {
    t.status = status;
    const r = await post(a);
    assert.strictEqual(r.status, 400, a);
    assert.strictEqual(r.json.error, msg, a);
  }
  assert.strictEqual(cmds(d).length, 0);
  t.status = 'review';
  assert.strictEqual((await post('approve')).status, 200);
  assert.strictEqual((await post('changes')).status, 200);
  t.status = 'failed';
  assert.strictEqual((await post('retry')).status, 200);
  t.status = 'doing';
  assert.strictEqual((await post('nudge')).status, 200);
  t.status = 'paused';
  assert.strictEqual((await post('resume')).status, 200);
  assert.strictEqual((await post('requeue')).status, 200);
  assert.strictEqual(cmds(d).length, 6);
});

test('a device limit that has expired no longer blocks dispatch or shows a waiting note', async () => {
  const d = await pairDevice('Laptop');
  const { boardId } = setup(d);
  const t = hub.store.task((await newTask(boardId)).json.task.id);
  online(d);
  d.limit = { until: Date.now() - 1000 };
  assert.strictEqual(scheduler.waitingNote(t, Date.now()), null);
  scheduler.tick(Date.now());
  assert.strictEqual(cmds(d).length, 1);
});

test('migrated tasks lose a stale question', async () => {
  setup(null);
  const db = hub.store.db;
  db.tasks.push({ id: 't_old', key: 'T-9', boardId: 'b_1', title: 'Old', status: 'review', folderIds: ['f_1'], question: { id: 'q', text: 'Gone?' }, log: [] });
  const d = await pairDevice('PC');
  const t = hub.store.task('t_old');
  assert.strictEqual(t.deviceId, d.id);
  assert.strictEqual(t.question, null);
  assert.strictEqual(t.status, 'review');
});

test('pairing again with the old deviceId keeps the id, folders and tasks, with a new token', async () => {
  const pair = async (body) => {
    const { code } = (await hub.fetchJson('/api/devices/pair-code', { method: 'POST', cookie })).json;
    return hub.fetchJson('/runner/pair', { method: 'POST', body: Object.assign({ code }, body) });
  };
  const first = (await pair({ name: 'PC' })).json;
  const d = hub.store.db.devices.find((x) => x.id === first.deviceId);
  const { boardId, folderId } = setup(d);
  const t = hub.store.task((await newTask(boardId)).json.task.id);
  await hub.fetchJson('/api/devices/' + d.id, { method: 'DELETE', cookie }); // e.g. removed by mistake

  // a wrong code does not revive it
  const bad = await hub.fetchJson('/runner/pair', { method: 'POST', body: { code: '00000000', name: 'PC', deviceId: d.id } });
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(d.removed, true);

  const again = await pair({ name: 'PC (new)', deviceId: d.id });
  assert.strictEqual(again.status, 200);
  assert.strictEqual(again.json.deviceId, d.id);
  assert.notStrictEqual(again.json.token, first.token);
  assert.strictEqual(hub.store.db.devices.length, 1);
  assert.strictEqual(d.removed, false);
  assert.strictEqual(d.name, 'PC (new)');
  assert.strictEqual(hub.store.folder(folderId).deviceId, d.id);
  assert.strictEqual(t.deviceId, d.id);
  assert.strictEqual(devices.authRunner({ headers: { authorization: 'Bearer ' + first.token } }), null);
  assert.strictEqual(devices.authRunner({ headers: { authorization: 'Bearer ' + again.json.token } }).id, d.id);
  // new tasks on its folders work again
  assert.strictEqual((await newTask(boardId, 'after')).status, 200);
  // an unknown deviceId pairs as a new device
  const other = await pair({ name: 'X', deviceId: 'd_unknown' });
  assert.notStrictEqual(other.json.deviceId, 'd_unknown');
});

test('removing a device stops its doing and paused tasks, so its board can be deleted', async () => {
  const d = await pairDevice('Laptop');
  const { boardId, folderId } = setup(d);
  const doing = hub.store.task((await newTask(boardId, 'a')).json.task.id);
  const paused = hub.store.task((await newTask(boardId, 'b')).json.task.id);
  const queued = hub.store.task((await newTask(boardId, 'c')).json.task.id);
  doing.status = 'doing';
  paused.status = 'paused';
  paused.pause = { kind: 'network', until: null, note: 'Reconnecting' };
  // a paused task blocks the folder delete, like a doing one
  doing.status = 'review';
  let r = await hub.fetchJson('/api/folders/' + folderId, { method: 'DELETE', device: tokens[d.id] });
  assert.strictEqual(r.status, 400);
  doing.status = 'doing';
  await hub.fetchJson('/api/devices/' + d.id, { method: 'DELETE', cookie });
  for (const t of [doing, paused]) {
    assert.strictEqual(t.status, 'failed');
    assert.strictEqual(t.error, 'Device removed');
    assert.strictEqual(t.pause, null);
  }
  assert.strictEqual(queued.status, 'queue');
  // only the folder's own device may delete it, and a removed device has no token any more
  r = await hub.fetchJson('/api/folders/' + folderId, { method: 'DELETE', cookie });
  assert.strictEqual(r.status, 403);
  r = await hub.fetchJson('/api/boards/' + boardId, { method: 'DELETE', cookie });
  assert.strictEqual(r.status, 200);
});

test('move-to hands an offline or removed device\'s folders and tasks to another device', async () => {
  const old = await pairDevice('Old PC');
  const pc = await pairDevice('PC');
  const { boardId, folderId } = setup(old);
  const q = hub.store.task((await newTask(boardId, 'queued')).json.task.id);
  const running = hub.store.task((await newTask(boardId, 'running')).json.task.id);
  running.status = 'doing';
  q.dispatchedAt = Date.now();
  const move = (from, to) => hub.fetchJson('/api/devices/' + from + '/move-to', { method: 'POST', cookie, body: { targetDeviceId: to } });

  online(old);
  let r = await move(old.id, pc.id);
  assert.strictEqual(r.status, 409); // still online
  old.lastSeenAt = Date.now() - 60e3;
  assert.strictEqual((await move(old.id, old.id)).status, 400);
  assert.strictEqual((await move(old.id, 'd_nope')).status, 400);
  assert.strictEqual((await move('d_nope', pc.id)).status, 404);

  online(pc);
  r = await move(old.id, pc.id);
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual([r.json.folders, r.json.tasks], [1, 2]);
  assert.strictEqual(hub.store.folder(folderId).deviceId, pc.id);
  assert.strictEqual(q.deviceId, pc.id);
  assert.strictEqual(running.status, 'failed');
  assert.match(running.error, /^Moved from Old PC\. Click Retry to run it on PC$/);
  // the queued task goes to its new device right away
  assert.ok(cmds(pc).some((c) => c.type === 'run' && c.taskId === q.id));

  // a removed device can hand over too
  await hub.fetchJson('/api/devices/' + pc.id, { method: 'DELETE', cookie });
  const third = await pairDevice('Laptop');
  r = await move(pc.id, third.id);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(hub.store.folder(folderId).deviceId, third.id);
});
