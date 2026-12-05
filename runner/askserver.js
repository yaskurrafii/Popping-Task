'use strict';
// Local HTTP endpoint for the ask_user MCP server (mcp-ask.js): /internal/ask opens a question,
// /internal/answer long-polls for the user's answer. Listens on 127.0.0.1 only, guarded by a secret.
const http = require('http');
const crypto = require('crypto');

const ANSWER_WAIT_MS = 25000;

function str(v, max) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function send(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

// agent: {ask(taskId, {question, why, options}) -> id, waitAnswer(id, ms) -> Promise}
async function start(agent) {
  const secret = crypto.randomBytes(16).toString('hex');
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method !== 'POST') return send(res, 404, { error: 'Not found' });
      let s = '';
      for await (const chunk of req) {
        s += chunk;
        if (s.length > 1e6) return send(res, 413, { error: 'Request too large' });
      }
      let body;
      try { body = JSON.parse(s || '{}'); } catch (e) { return send(res, 400, { error: 'Invalid JSON' }); }
      const given = Buffer.from(String(body.secret || ''));
      if (given.length !== secret.length || !crypto.timingSafeEqual(given, Buffer.from(secret))) return send(res, 403, { error: 'Forbidden' });
      if (req.url === '/internal/ask') {
        const question = str(body.question, 1000);
        if (!question) return send(res, 400, { error: 'Empty question' });
        const options = Array.isArray(body.options) ? body.options.map((o) => str(o, 200)).filter(Boolean).slice(0, 6) : [];
        try {
          return send(res, 200, { id: agent.ask(String(body.task || ''), { question, why: str(body.why, 600), options }) });
        } catch (e) {
          return send(res, 400, { error: e.message });
        }
      }
      if (req.url === '/internal/answer') return send(res, 200, await agent.waitAnswer(str(body.id, 60), ANSWER_WAIT_MS));
      return send(res, 404, { error: 'Not found' });
    } catch (e) {
      if (!res.headersSent) send(res, 500, { error: e.message });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    secret,
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); })
  };
}

module.exports = { start };
