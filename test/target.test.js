'use strict';
// Odd request targets, sent over a raw socket: each gets an answer and the server keeps running.
const { test } = require('node:test');
const assert = require('node:assert');
const net = require('net');
const path = require('path');
const { startHub } = require('./helpers');
const localui = require('../runner/localui');
const askserver = require('../runner/askserver');

// The status of one request whose request line is sent exactly as given.
function status(port, line, headers = '', body = '') {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(line + ' HTTP/1.1\r\nHost: localhost:' + port + '\r\n' + headers + 'Connection: close\r\n\r\n' + body));
    let text = '';
    s.setTimeout(2000, () => { s.destroy(); reject(new Error('no answer to ' + line)); });
    s.on('data', (c) => { text += c; });
    s.on('error', reject);
    s.on('end', () => { s.destroy(); resolve(Number((/^HTTP\/1\.1 (\d{3})/.exec(text) || [])[1])); });
  });
}

const UNPARSABLE = ['GET //', 'GET //[/../api/state', 'GET //[/../runner/commands', 'GET ///', 'GET //a:99999/api/state', 'OPTIONS *', 'GET http://localhost:99999/api/state', 'GET http://['];

for (const line of UNPARSABLE) {
  test('hub: ' + line + ' gets a 400 and the hub keeps answering', async () => {
    const hub = await startHub({ password: 'pw' });
    try {
      const port = Number(new URL(hub.url).port);
      assert.strictEqual(await status(port, line), 400);
      assert.strictEqual(await status(port, 'GET /api/me'), 200);
    } finally { await hub.close(); }
  });
}

test('hub: the target cannot name a host', async () => {
  const hub = await startHub(); // no password: /api/state needs no login
  try {
    const port = Number(new URL(hub.url).port);
    assert.strictEqual(await status(port, 'GET /api/state'), 200);
    for (const t of ['//api/state', '//x/api/state', '//x/../api/state', '/' + String.fromCharCode(92) + 'x/api/state']) assert.strictEqual(await status(port, 'GET ' + t), 404, t);
    assert.strictEqual(await status(port, 'GET http://evil.example/api/state'), 400);
  } finally { await hub.close(); }
});

test('hub: /runner/commands still reads its query', async () => {
  const hub = await startHub({ password: 'pw' });
  try {
    const { token } = await hub.pairDevice('Laptop');
    const port = Number(new URL(hub.url).port);
    assert.strictEqual(await status(port, 'GET /runner/commands?wait=0&skip=a,b', 'Authorization: Bearer ' + token + '\r\n'), 200);
  } finally { await hub.close(); }
});

test('the local page and the ask server answer odd targets and keep running', async () => {
  const cfg = { token: 'tok', hubUrl: 'http://127.0.0.1:1' };
  const ui = await localui.create({ port: 0, webDir: path.join(__dirname, '..', 'web'), getConfig: () => cfg, onPair() {}, onRejected() {} });
  const asks = await askserver.start({});
  try {
    for (const line of UNPARSABLE) {
      const got = await status(ui.port, line);
      assert.ok([400, 403, 404, 415].includes(got), line + ' ' + got);
      assert.strictEqual(await status(ui.port, 'GET /local/status'), 200);
      assert.strictEqual(await status(asks.port, line), 404);
      assert.strictEqual(await status(asks.port, line.replace(/^\w+/, 'POST'), 'Content-Length: 2\r\n', '{}'), 403);
    }
  } finally {
    await ui.close();
    await asks.close();
  }
});
