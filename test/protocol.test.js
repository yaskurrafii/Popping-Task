'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const devices = require('../server/devices');
const { startHub } = require('./helpers');

let hub, cookie, dev, auth;
beforeEach(async () => {
  hub = await startHub({ password: 'pw' });
  cookie = await hub.login();
  const { code } = (await hub.fetchJson('/api/devices/pair-code', { method: 'POST', cookie })).json;
  dev = (await hub.fetchJson('/runner/pair', { method: 'POST', body: { code, name: 'A' } })).json;
  auth = { authorization: 'Bearer ' + dev.token };
});
afterEach(async () => { await hub.close(); });

const poll = async (wait, headers) => {
  const r = await fetch(hub.url + '/runner/commands?wait=' + wait, { headers: headers || auth });
  return { status: r.status, json: await r.json() };
};
const post = async (body, headers) => {
  const r = await fetch(hub.url + '/runner/events', {
    method: 'POST', headers: Object.assign({ 'content-type': 'application/json' }, headers || auth), body: JSON.stringify(body)
  });
  return { status: r.status, json: await r.json() };
};
async function makeTask(deviceId) {
  const f = hub.store.db.folders;
  f.push({ id: 'f_x', name: 'x', deviceId: dev.deviceId, path: '/x' });
  hub.store.db.boards.push({ id: 'b_x', name: 'b', deviceId: dev.deviceId, folderIds: ['f_x'] });
  await fetch(hub.url + '/runner/ping', { headers: auth }); // online, or the hub refuses new tasks
  const r = await hub.fetchJson('/api/tasks', { method: 'POST', cookie, body: { boardId: 'b_x', title: 'T' } });
  const t = hub.store.task(r.json.task.id);
  t.deviceId = deviceId;
  await new Promise((r) => setTimeout(r, 50)); // let the legacy runner tick settle
  return t;
}

test('long-poll returns a queued command immediately', async () => {
  const c = devices.enqueue(dev.deviceId, { type: 'run', taskId: 't1', payload: { a: 1 } });
  assert.match(c.id, /^c_/);
  const t0 = Date.now();
  const r = await poll(25);
  assert.ok(Date.now() - t0 < 2000);
  assert.deepStrictEqual(r.json.commands, [c]);
});

test('long-poll returns [] after wait when nothing is queued', async () => {
  const t0 = Date.now();
  const r = await poll(1);
  assert.deepStrictEqual(r.json.commands, []);
  assert.ok(Date.now() - t0 >= 900);
});

test('open long-poll is woken by enqueue and counts as online', async () => {
  const p = poll(25);
  await new Promise((r) => setTimeout(r, 100));
  const d = hub.store.db.devices[0];
  devices.setNow(() => Date.now() + 3600e3);
  assert.strictEqual(devices.isOnline(d), true);
  devices.setNow(null);
  const c = devices.enqueue(dev.deviceId, { type: 'nudge', taskId: 't1' });
  assert.deepStrictEqual((await p).json.commands, [c]);
  devices.setNow(() => Date.now() + 3600e3);
  assert.strictEqual(devices.isOnline(d), false);
  devices.setNow(null);
});

test('acked command is not returned again; unacked is', async () => {
  const a = devices.enqueue(dev.deviceId, { type: 'run', taskId: 't1' });
  const b = devices.enqueue(dev.deviceId, { type: 'run', taskId: 't2' });
  assert.deepStrictEqual((await poll(1)).json.commands.map((c) => c.id), [a.id, b.id]);
  await post({ events: [], ack: [a.id] });
  assert.deepStrictEqual((await poll(1)).json.commands.map((c) => c.id), [b.id]);
});

test('commands persist in the store', async () => {
  const c = devices.enqueue(dev.deviceId, { type: 'run', taskId: 't1' });
  assert.deepStrictEqual(hub.store.db.commands[dev.deviceId], [c]);
});

test('events with seq <= lastSeq are skipped', async () => {
  const t = await makeTask(dev.deviceId);
  let r = await post({ events: [{ seq: 1, type: 'task.update', taskId: t.id, patch: { progress: 10 } }] });
  assert.strictEqual(r.json.ackSeq, 1);
  assert.strictEqual(t.progress, 10);
  r = await post({ events: [{ seq: 1, type: 'task.update', taskId: t.id, patch: { progress: 99 } }, { seq: 2, type: 'task.update', taskId: t.id, patch: { progress: 20 } }] });
  assert.strictEqual(r.json.ackSeq, 2);
  assert.strictEqual(t.progress, 20);
  r = await post({ events: [{ seq: 2, type: 'task.update', taskId: t.id, patch: { progress: 77 } }] });
  assert.strictEqual(r.json.ackSeq, 2);
  assert.strictEqual(t.progress, 20);
  assert.strictEqual(hub.store.db.devices[0].lastSeq, 2);
});

test('task.update ignores fields not in RUNNER_TASK_FIELDS', async () => {
  const t = await makeTask(dev.deviceId);
  await post({ events: [{ seq: 1, type: 'task.update', taskId: t.id, patch: { title: 'x', summary: 'S' } }] });
  assert.strictEqual(t.summary, 'S');
  assert.strictEqual(t.title, 'T');
});

test('task.log, task.question and device.status are applied', async () => {
  const t = await makeTask(dev.deviceId);
  await post({ events: [
    { seq: 1, type: 'task.log', taskId: t.id, entry: { kind: 'Tool', text: 'ran it', mono: 'ls' } },
    { seq: 2, type: 'task.question', taskId: t.id, question: { id: 'q1', text: 'Why?' } },
    { seq: 3, type: 'device.status', claudeOk: true, limit: null, maxConcurrent: 3, running: 1 }
  ] });
  const last = t.log[t.log.length - 1];
  assert.strictEqual(last.kind, 'Tool');
  assert.strictEqual(last.mono, 'ls');
  assert.strictEqual(t.question.id, 'q1');
  const d = hub.store.db.devices[0];
  assert.strictEqual(d.claudeOk, true);
  assert.strictEqual(d.maxConcurrent, 3);
  assert.strictEqual(d.running, 1);
});

test('events for a task owned by another device are ignored', async () => {
  const t = await makeTask('d_other');
  const u = await makeTask(undefined);
  await post({ events: [
    { seq: 1, type: 'task.update', taskId: t.id, patch: { summary: 'S' } },
    { seq: 2, type: 'task.update', taskId: u.id, patch: { summary: 'S' } }
  ] });
  assert.strictEqual(t.summary, undefined);
  assert.strictEqual(u.summary, undefined);
});

test('runner queue endpoints reject missing or removed tokens with 401', async () => {
  assert.strictEqual((await fetch(hub.url + '/runner/commands')).status, 401);
  assert.strictEqual((await fetch(hub.url + '/runner/events', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
  await hub.fetchJson('/api/devices/' + dev.deviceId, { method: 'DELETE', cookie });
  assert.strictEqual((await fetch(hub.url + '/runner/commands', { headers: auth })).status, 401);
});

test('close() releases open long-polls promptly', async () => {
  const p = fetch(hub.url + '/runner/commands?wait=25', { headers: auth }).catch(() => null);
  await new Promise((r) => setTimeout(r, 100));
  const t0 = Date.now();
  await hub.close();
  assert.ok(Date.now() - t0 < 2000);
  await p;
  hub = await startHub({ password: 'pw' }); // so afterEach can close
  cookie = await hub.login();
});
