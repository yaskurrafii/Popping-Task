'use strict';
// After a power cut: damaged files on the device, and the tasks the device no longer knows.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { startHub } = require('./helpers');
const devices = require('../server/devices');
const scheduler = require('../server/scheduler');
const { startRunner } = require('../runner/index');

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude.js');
const LOST = 'The device lost track of this task. Click Retry to run it again';
const INIT = { line: { type: 'system', subtype: 'init', session_id: 's-1' } };
const RESULT = { line: { type: 'result', subtype: 'success', is_error: false, result: 'Done', total_cost_usd: 0, session_id: 's-1' } };

let base, data, hub, cookie, paired, runner, errors;

async function until(fn, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for ' + fn);
}

beforeEach(async () => {
  runner = null;
  errors = [];
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-lost-')));
  data = path.join(base, 'runner', 'data');
  hub = await startHub({ password: 'pw' });
  cookie = await hub.login();
  paired = await hub.pairDevice('Laptop');
});
afterEach(async () => {
  if (runner) await runner.stop();
  await hub.close();
  for (const k of ['FAKE_CLAUDE_SCRIPT', 'FAKE_CLAUDE_ARGV_LOG']) delete process.env[k];
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// ---------- the hub's side ----------

const send = (d, seq, ev) => fetch(hub.url + '/runner/events', {
  method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer ' + d.token }, body: JSON.stringify({ epoch: 'e1', events: [{ seq, type: 'device.status', ...ev }] })
});
function hubTask(id, status, extra) {
  const t = { id, key: 'T-' + hub.store.db.nextTask++, boardId: 'b_1', title: id, folderIds: [], deviceId: paired.deviceId, status, createdAt: 1, log: [], ...extra };
  hub.store.db.tasks.push(t);
  return t;
}

test('tasks the device does not know any more fail with the reason; known ones and other states stay', async () => {
  const other = await hub.pairDevice('PC');
  hub.store.db.boards.push({ id: 'b_1', name: 'B', deviceId: paired.deviceId, folderIds: [] }, { id: 'b_2', name: 'PC board', deviceId: other.deviceId, folderIds: [] });
  const lost = [hubTask('t_doing', 'doing', { question: { id: 'q', text: '?' } }), hubTask('t_paused', 'paused', { pause: { kind: 'limit', until: null, note: '' } })];
  const kept = [hubTask('t_known', 'doing'), hubTask('t_known_paused', 'paused'), hubTask('t_queue', 'queue', { dispatchedAt: Date.now() }),
    hubTask('t_review', 'review'), hubTask('t_done', 'done'), hubTask('t_other', 'doing', { deviceId: other.deviceId, boardId: 'b_2' })];
  const foreign = [hubTask('t_foreign', 'doing', { boardId: 'b_2' }), hubTask('t_foreign_known', 'doing', { boardId: 'b_2' })];
  const before = kept.map((t) => t.status);

  await send(paired, 1, { claudeOk: true, limit: null }); // an older app, or not at a start
  assert.deepStrictEqual(lost.map((t) => t.status), ['doing', 'paused']);

  await send(paired, 2, { tasks: ['t_known', 't_known_paused', 't_foreign_known', 5, null] });
  for (const t of lost) {
    assert.deepStrictEqual([t.status, t.error, t.pause || null, t.question || null], ['failed', LOST, null, null]);
    assert.strictEqual(t.log.at(-1).mono, LOST);
  }
  assert.deepStrictEqual(kept.map((t) => t.status), before);
  assert.deepStrictEqual(foreign.map((t) => t.status), ['failed', 'doing']);
  assert.match(foreign[0].error, /^This task's folder belongs to Laptop/);
});

test('a task with a command in the queue that starts its agent is left to that command', async () => {
  for (const type of ['run', 'retry', 'resume', 'nudge', 'answer', 'requeue']) {
    const t = hubTask('t_' + type, 'doing');
    devices.enqueue(paired.deviceId, { type, taskId: t.id, payload: {} });
  }
  await send(paired, 1, { tasks: [] });
  assert.deepStrictEqual(hub.store.db.tasks.map((t) => t.status), ['doing', 'doing', 'doing', 'doing', 'failed', 'failed']);
});

// ---------- the device's side ----------

async function startNow() {
  runner = await startRunner({
    dir: path.join(base, 'runner'),
    cfg: {
      hubUrl: hub.url, token: paired.token, deviceId: paired.deviceId, maxConcurrent: 2, allowedRoots: [path.join(base, 'repos')],
      githubToken: '', allowedTools: null, claude: { bin: process.execPath, prefixArgs: [FAKE] }
    },
    pollWait: 1, backoff: [10, 20], log() {}, error: (m) => errors.push(m)
  });
  await until(() => devices.isOnline(devices.get(paired.deviceId)));
}
function script(...steps) {
  process.env.FAKE_CLAUDE_SCRIPT = path.join(base, 'script.json');
  fs.writeFileSync(process.env.FAKE_CLAUDE_SCRIPT, JSON.stringify([INIT, ...steps]));
}
const runs = () => fs.readFileSync(path.join(base, 'argv.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((a) => a[0] !== 'auth');

// A task whose agent was at work when the power went. Returns the hub's task.
async function cutOff() {
  const repo = path.join(base, 'repos', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'Test');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  hub.store.db.folders.push({ id: 'f_1', name: 'app', deviceId: paired.deviceId, path: repo });
  hub.store.db.boards.push({ id: 'b_1', name: 'B', deviceId: paired.deviceId, folderIds: ['f_1'] });
  process.env.FAKE_CLAUDE_ARGV_LOG = path.join(base, 'argv.log');
  script({ sleep: 60000 });
  await startNow();
  const id = (await hub.fetchJson('/api/tasks', { method: 'POST', cookie, body: { boardId: 'b_1', title: 'Job' } })).json.task.id;
  scheduler.tick();
  const t = hub.store.task(id);
  await until(() => t.status === 'doing' && runner.store.task(id).sessionId);
  await runner.stop();
  return t;
}
const damage = (...names) => { for (const n of names) fs.writeFileSync(path.join(data, n), '\0'.repeat(200)); };
const copies = (name) => fs.readdirSync(data).filter((f) => f.startsWith(name + '.corrupt-')).length;

test('a damaged tasks.json, folders.json, handled.json and pairing.json: the task is resumed from the copies', async () => {
  const t = await cutOff();
  const names = ['tasks.json', 'folders.json', 'handled.json', 'pairing.json'];
  damage(...names);
  script(RESULT, { exit: 0 });
  await startNow();
  await until(() => t.status === 'review');
  assert.strictEqual(runs()[1][runs()[1].indexOf('--resume') + 1], 's-1');
  assert.deepStrictEqual(names.map(copies), [1, 1, 1, 1]);
  assert.strictEqual(errors.filter((e) => /is damaged/.test(e)).length, 4);
});

test('tasks.json and its copy are damaged: the hub shows the task as failed, and Retry runs it', async () => {
  const t = await cutOff();
  damage('tasks.json', 'tasks.json.bak');
  await startNow();
  await until(() => t.status === 'failed');
  assert.strictEqual(t.error, LOST);
  script(RESULT, { exit: 0 });
  assert.strictEqual((await hub.fetchJson('/api/tasks/' + t.id + '/retry', { method: 'POST', cookie, body: {} })).status, 200);
  await until(() => t.status === 'review');
});

test('the same when the hub did not hear that the run command was handled: the device will not run it again', async () => {
  const enqueue = devices.enqueue;
  let run;
  devices.enqueue = (id, cmd) => { run = enqueue(id, cmd); return run; };
  let t;
  try { t = await cutOff(); } finally { devices.enqueue = enqueue; }
  assert.strictEqual(run.type, 'run');
  hub.store.db.commands[paired.deviceId] = [run]; // as if the ack had been lost with the connection
  damage('tasks.json', 'tasks.json.bak');
  await startNow();
  await until(() => !hub.store.db.commands[paired.deviceId].length);
  await until(() => t.status === 'failed');
  assert.strictEqual(t.error, LOST);
  assert.strictEqual(runs().length, 1);
});

test('a damaged outbox.json: what it would have told the hub is reported again from tasks.json', async () => {
  const t = await cutOff();
  const file = path.join(data, 'tasks.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.assign(saved.tasks[0], { status: 'review', summary: 'Finished offline', progress: 100 });
  fs.writeFileSync(file, JSON.stringify(saved));
  damage('outbox.json');
  await startNow();
  await until(() => t.status !== 'doing');
  assert.deepStrictEqual([t.status, t.summary], ['review', 'Finished offline']);
  assert.strictEqual(copies('outbox.json'), 1);
});

test('a tasks.json that is older than what the hub was told: the task fails on the hub, and Retry still works', async () => {
  const t = await cutOff();
  const file = path.join(data, 'tasks.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.tasks[0].status = 'review'; // before "Ask for changes" started the agent again
  fs.writeFileSync(file, JSON.stringify(saved));
  await startNow();
  await until(() => t.status === 'failed');
  script(RESULT, { exit: 0 });
  assert.strictEqual((await hub.fetchJson('/api/tasks/' + t.id + '/retry', { method: 'POST', cookie, body: {} })).status, 200);
  await until(() => t.status === 'review');
  assert.strictEqual(runs().length, 2);
});

test('a hub restart and a runner restart in between lose nothing: the unfinished task is known and goes on', async () => {
  const t = await cutOff();
  const port = Number(new URL(hub.url).port);
  const dataDir = path.join(base, 'hub');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify(hub.store.db));
  const { lastSeq } = devices.get(paired.deviceId);
  await hub.close();
  script({ sleep: 60000 });
  const starting = startNow();
  await new Promise((r) => setTimeout(r, 1000));
  hub = await startHub({ password: 'pw', port, dataDir });
  await starting;
  await until(() => devices.get(paired.deviceId).lastSeq > lastSeq && devices.get(paired.deviceId).claudeOk);
  assert.strictEqual(hub.store.task(t.id).status, 'doing');
  assert.ok(runner.agent.isRunning(t.id));
});
