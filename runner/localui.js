'use strict';
// The local page of this device: serves the web UI and the setup page, and forwards /api/* to the
// hub with this device's token. Whoever can make it forward a request acts as this device, so it
// listens on 127.0.0.1 only and checks Host, Origin and Content-Type. The token stays in here.
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pipeline } = require('stream');
const { resolveStatic, contentType } = require('../shared/static');
const { DEVICE_REFUSED } = require('../shared/protocol');

const SETUP_PAGE = path.join(__dirname, 'ui', 'setup.html');
const DEFAULT_HUB = 'http://localhost:4321';
const MAX_BODY = 1e6;
const REMOVED = 'This device was removed from the hub. Connect it again to continue.';
const EXPIRED = 'GitHub login expired. Log in again.';
const ENV_REJECTED = 'GITHUB_TOKEN was rejected by GitHub.';
const GITHUB_UNREACHABLE = 'Could not reach GitHub. Check the connection and try again.';
// The paths the hub's API uses. No dots and no percent-encoding, so the hub cannot read one as
// something outside /api/.
const API_PATH = /^\/api(\/[\w-]+)+$/;

// Headers that belong to one connection, not to the forwarded message.
const HOP_HEADERS = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
// accept-encoding: a compressed 401 could not be read here.
const DROP_FROM_BROWSER = HOP_HEADERS.concat('host', 'origin', 'cookie', 'authorization', 'x-taskpilot-device', 'accept-encoding', 'expect');
const DROP_FROM_HUB = HOP_HEADERS.concat('set-cookie', 'x-frame-options');

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function normalizeHubUrl(text) {
  const t = typeof text === 'string' ? text.trim() : '';
  let url = null;
  // "localhost:4321" is a host and a port, "ftp://x" and "mailto:x" have a scheme.
  const hasScheme = /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(t);
  const local = /^(localhost|127\.0\.0\.1)(?=[:/?#]|$)/i.test(t);
  try { url = new URL(hasScheme ? t : (local ? 'http://' : 'https://') + t); } catch (e) { /* reported below */ }
  if (!t || !url || !/^https?:$/.test(url.protocol)) throw new Error('Enter the hub address, for example ' + DEFAULT_HUB);
  return url.origin;
}

function sendJson(res, status, obj, headers) {
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers));
  res.end(JSON.stringify(obj));
}

function redirect(res, location) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
  res.end();
}

async function readText(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'Request too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseObject(text) {
  let v = null;
  try { v = JSON.parse(text); } catch (e) { /* not JSON */ }
  return v && typeof v === 'object' ? v : null;
}

function without(headers, names) {
  const out = Object.assign({}, headers);
  for (const n of names) delete out[n];
  return out;
}

async function sendFile(res, file) {
  let data;
  try { data = await fs.promises.readFile(file); } catch (e) { throw new HttpError(404, 'Not found'); }
  res.writeHead(200, { 'Content-Type': contentType(file), 'Cache-Control': 'no-cache' });
  res.end(data);
}

// Host stops DNS rebinding; Origin and the JSON type stop other sites from changing anything.
function checkRequest(req, port) {
  const hosts = ['127.0.0.1:' + port, 'localhost:' + port];
  if (!hosts.includes(String(req.headers.host || '').toLowerCase())) throw new HttpError(403, 'Open this page at http://' + hosts[0]);
  if (req.method === 'GET' || req.method === 'HEAD') return;
  const origin = req.headers.origin;
  if (origin !== undefined && !hosts.some((h) => origin === 'http://' + h)) throw new HttpError(403, 'Requests from other sites are not allowed');
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw new HttpError(415, 'Send the request as application/json');
}

// getConfig() is the live runner config; it is read for every request because pairing changes it.
async function create({ port, webDir, getConfig, onPair, onRejected, picker, githubLogin, listRepos }) {
  let pairing = false;
  let actualPort = port;

  async function pair(req, res) {
    const text = await readText(req);
    // Checked after the last wait before onPair: pairing twice would register this device twice.
    if (getConfig().token) throw new HttpError(409, 'Already set up');
    if (pairing) throw new HttpError(409, 'Setup is already running');
    const body = parseObject(text);
    if (!body) throw new HttpError(400, 'Invalid JSON');
    pairing = true;
    try {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      await onPair({
        hubUrl: normalizeHubUrl(body.hubUrl),
        password: typeof body.password === 'string' ? body.password : '',
        name: name || getConfig().deviceName || os.hostname()
      });
    } catch (e) {
      throw new HttpError(400, e.message);
    } finally {
      pairing = false;
    }
    sendJson(res, 200, { ok: true });
  }

  // `target` is an API_PATH plus the query, so it cannot change the host it is appended to.
  function forward(req, res, target) {
    const { token, hubUrl } = getConfig();
    if (!token) return sendJson(res, 401, { error: 'Set up this device first' }, { 'X-Taskpilot-Setup': '1' });
    const unreachable = () => {
      if (res.headersSent) res.destroy();
      else sendJson(res, 502, { error: 'Cannot reach the hub at ' + hubUrl });
    };
    let origin;
    try { origin = normalizeHubUrl(hubUrl); } catch (e) { return unreachable(); }

    const headers = without(req.headers, DROP_FROM_BROWSER);
    headers['x-taskpilot-device'] = token;
    // Node does not frame a DELETE body of unknown length by itself.
    if (req.headers['transfer-encoding']) headers['transfer-encoding'] = 'chunked';

    // agent: false = a new connection each time, so none is left over from before a hub restart.
    // http.request does not follow redirects, so the token only goes to the hub's origin.
    const out = (origin.startsWith('https:') ? https : http).request(origin + target, { method: req.method, headers, agent: false });
    let answered = false;
    const fail = () => {
      if (answered) return;
      answered = true;
      out.destroy();
      unreachable();
    };
    out.setSocketKeepAlive(true, 30000); // notice a hub that vanished while a stream is open
    out.on('error', fail);
    // Read what the hub did not take of the body, or the browser's next request on this connection
    // gets no answer.
    out.on('close', () => { req.unpipe(out); req.resume(); });
    out.on('upgrade', (hubRes, socket) => { socket.destroy(); fail(); }); // never asked for
    out.on('response', (hubRes) => {
      if (hubRes.statusCode < 200) return fail(); // not a final answer, and writeHead throws below 100
      answered = true;
      const answerHeaders = without(hubRes.headers, DROP_FROM_HUB);
      if (hubRes.statusCode === 401) {
        refused(hubRes, res, answerHeaders, token).catch(unreachable);
        return;
      }
      res.writeHead(hubRes.statusCode, answerHeaders);
      res.flushHeaders();
      pipeline(hubRes, res, () => {}); // a broken hub answer also breaks the browser's
    });
    res.on('close', () => out.destroy());
    req.pipe(out);
  }

  // A 401 is either the device token (the device was removed) or, on /api/login, a wrong password.
  async function refused(hubRes, res, headers, token) {
    const text = await readText(hubRes);
    const body = parseObject(text);
    if (body && body.error === DEVICE_REFUSED) {
      headers['x-taskpilot-setup'] = '1';
      // Not when the device was paired again while this request was on its way.
      if (getConfig().token === token) {
        (async () => onRejected())().catch((e) => console.error('[local page] onRejected failed:', e));
      }
    }
    delete headers['content-length'];
    res.writeHead(401, headers);
    res.end(text);
  }

  // The folder dialog and GitHub. Answers 404 until the device is paired, like the rest of the page.
  // An error without a status is reported as a generic one: it may carry a token.
  async function local(req, res, p, url) {
    const cfg = getConfig();
    const route = req.method + ' ' + p;
    const known = ['POST /local/pick-folder', 'GET /local/github', 'POST /local/github/login', 'POST /local/github/logout', 'GET /local/github/repos'];
    if (!cfg.token || !known.includes(route)) throw new HttpError(404, 'Not found');
    if (req.method === 'POST') await readText(req);
    try {
      if (route === 'POST /local/pick-folder') {
        const roots = Array.isArray(cfg.allowedRoots) ? cfg.allowedRoots : [];
        return sendJson(res, 200, { path: await picker.pick(roots[0] || os.homedir()) });
      }
      if (route === 'GET /local/github') return sendJson(res, 200, githubLogin.status());
      if (route === 'POST /local/github/login') return sendJson(res, 200, await githubLogin.start());
      if (route === 'POST /local/github/logout') {
        githubLogin.logout();
        return sendJson(res, 200, githubLogin.status());
      }
      return sendJson(res, 200, { repos: await listRepos(url.searchParams.get('q') || '') });
    } catch (e) {
      // The saved login is forgotten when GitHub rejects it; GITHUB_TOKEN cannot be, so nothing changes then.
      if (e.unauthorized) {
        if (githubLogin.status().source !== 'login') throw new HttpError(401, ENV_REJECTED);
        githubLogin.logout(EXPIRED);
        throw new HttpError(401, EXPIRED);
      }
      if (e.status) throw e;
      if (route === 'GET /local/github/repos') {
        throw new HttpError(502, e.githubStatus ? 'GitHub answered: ' + e.message.replace(/^GitHub [0-9]+: /, '') : GITHUB_UNREACHABLE);
      }
      throw e;
    }
  }

  async function handle(req, res) {
    checkRequest(req, actualPort);
    // Only a plain path: no absolute-form target. Appended to a fixed origin it stays a path.
    if (!req.url.startsWith('/')) throw new HttpError(400, 'Bad path');
    const url = new URL('http://localhost' + req.url);
    const p = url.pathname;
    const sent = req.url.split(/[?#]/)[0]; // before URL resolved any ".." or backslash
    if (p.startsWith('/api/') || sent.startsWith('/api/')) {
      if (!API_PATH.test(sent)) throw new HttpError(400, 'Bad path');
      return forward(req, res, sent + url.search);
    }
    if (req.method === 'POST' && p === '/local/pair') return pair(req, res);
    if (p.startsWith('/local/') && p !== '/local/status') return local(req, res, p, url);
    if (req.method !== 'GET') throw new HttpError(404, 'Not found');
    const cfg = getConfig();
    if (p === '/local/status') {
      const status = {
        paired: !!cfg.token, hubUrl: cfg.hubUrl || DEFAULT_HUB, deviceName: cfg.deviceName || os.hostname(),
        canPick: !!(picker && picker.available && picker.available())
      };
      const problem = cfg.problem || (cfg.removed && !cfg.token ? REMOVED : '');
      return sendJson(res, 200, problem ? { ...status, problem } : status);
    }
    if (p === '/setup') return cfg.token ? redirect(res, '/') : sendFile(res, SETUP_PAGE);
    if (p === '/' && !cfg.token) return redirect(res, '/setup');
    const file = resolveStatic(webDir, p);
    if (!file) throw new HttpError(404, 'Not found');
    return sendFile(res, file);
  }

  const server = http.createServer(async (req, res) => {
    try {
      // This page needs no login, so no other site may show it in a frame and steer the user's clicks.
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('X-Taskpilot-Local', '1'); // tells the UI that this is not the hub's own page
      await handle(req, res);
    } catch (e) {
      if (!e.status) console.error('[local page]', e);
      if (res.headersSent) res.destroy();
      else sendJson(res, e.status || 500, { error: e.status ? e.message : 'Server error' });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  actualPort = server.address().port;
  return {
    url: 'http://127.0.0.1:' + actualPort,
    port: actualPort,
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); })
  };
}

module.exports = { create, normalizeHubUrl };
