'use strict';
// Which files the hub and the local page may serve, and that no other site can frame them.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startHub } = require('./helpers');

let base, web;
before(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'taskpilot-static-'));
  web = path.join(base, 'web');
  for (const d of ['web/sub', 'web-old', 'runner']) fs.mkdirSync(path.join(base, d), { recursive: true });
  for (const f of ['web/index.html', 'web/app.js', 'web/a b.js', 'web/icon-100.png', 'web/sub/x.js', 'web-old/a.js', 'runner/config.json']) fs.writeFileSync(path.join(base, f), f);
  fs.symlinkSync(path.join(base, 'runner'), path.join(web, 'link'), 'junction');
});
after(() => fs.rmSync(base, { recursive: true, force: true }));

test('resolveStatic finds normal files, and / is index.html', () => {
  const { resolveStatic } = require('../shared/static');
  const ok = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/a%20b.js': 'a b.js', '/icon-100.png': 'icon-100.png', '/sub/x.js': 'sub/x.js', '/sub%2fx.js': 'sub/x.js' };
  for (const [p, f] of Object.entries(ok)) assert.strictEqual(resolveStatic(web, p), path.join(web, f), p);
  assert.strictEqual(resolveStatic(path.relative(process.cwd(), web), '/app.js'), path.join(web, 'app.js'));
});

test('resolveStatic refuses everything outside the folder', () => {
  const { resolveStatic } = require('../shared/static');
  const bad = [
    '/CON:%2f..%2f..%2frunner%2fconfig.json', '/COM1:..%5c..%5c..%5crunner%5cconfig.json', '/sub%5cNUL:%5c..%5c..%5c..%5crunner%5cconfig.json',
    '/index.html::$DATA', '/index.html%3a%3a$DATA', '/C:/Windows/win.ini', '/C%3a%5cWindows%5cwin.ini', '//server/share/x', '/%5c%5cserver%5cshare%5cx',
    '/%252e%252e%252frunner%252fconfig.json', '/%252e%252e/runner/config.json', '/../runner/config.json', '/..%2frunner%2fconfig.json', '/..%5crunner%5cconfig.json',
    '/..%20/runner/config.json', '/..%2fweb-old%2fa.js', '/link/config.json',
    '/sub', '/sub/', '/.', '/missing.js', '/%00', '/app.js%00', '/%', '/%ff', 'app.js', ''
  ];
  for (const dev of ['CON', 'PRN', 'AUX', 'NUL', 'COM1', 'COM9', 'LPT1', 'LPT9', 'con', 'CONIN$', 'CONOUT$']) {
    bad.push('/' + dev);
    for (const sep of ['/', '%2f', '%5c', '\\']) {
      for (const start of ['', 'sub' + sep]) {
        for (const colon of [':', ':' + sep, sep]) {
          for (const ups of [1, 2, 3, 4]) bad.push('/' + start + dev + colon + ('..' + sep).repeat(ups) + 'runner' + sep + 'config.json');
        }
      }
    }
  }
  for (const p of bad) assert.strictEqual(resolveStatic(web, p), null, p);
  assert.strictEqual(resolveStatic(path.join(base, 'none'), '/'), null);
});

test('a hub with a password does not serve files outside web/', async () => {
  const hub = await startHub({ password: 'pw' });
  try {
    // package.json lies next to web/, so a path that leaves the folder would find it.
    for (const p of ['/CON:%2f..%2f..%2fpackage.json', '/COM1:..%5c..%5c..%5cpackage.json', '/CON:%5c..%5c..%5cpackage.json', '/..%2fpackage.json', '/index.html::$DATA', '/%']) {
      const res = await fetch(hub.url + p);
      assert.ok(!(await res.text()).includes('"taskpilot"'), p);
      assert.strictEqual(res.status, 404, p);
    }
  } finally { await hub.close(); }
});

test('the hub and nginx send X-Frame-Options: DENY with the pages they serve', async () => {
  const hub = await startHub({ password: 'pw' });
  try {
    for (const p of ['/', '/index.html', '/app.js', '/api/..%2f/index.html']) {
      const res = await fetch(hub.url + p);
      await res.text();
      if (res.status === 200) assert.strictEqual(res.headers.get('x-frame-options'), 'DENY', p);
      else assert.ok(p.startsWith('/api/'), p);
    }
  } finally { await hub.close(); }
  // In nginx an add_header in a location replaces the inherited ones, so each needs its own.
  const conf = fs.readFileSync(path.join(__dirname, '..', 'docker', 'nginx.conf'), 'utf8');
  const blocks = conf.match(/location [^{]*\{[^}]*\}/g).filter((b) => !b.includes('proxy_pass'));
  assert.strictEqual(blocks.length, 2);
  for (const b of blocks) assert.match(b, /add_header X-Frame-Options "DENY" always;/);
});
