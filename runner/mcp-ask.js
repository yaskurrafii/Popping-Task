#!/usr/bin/env node
'use strict';
// Minimal MCP server (stdio, JSON-RPC) that gives Claude Code one tool: ask_user.
// The question is sent to the Taskpilot server, shown in the web UI, and the tool
// call waits until the user answers there.
const readline = require('readline');

const PORT = process.env.TASKPILOT_PORT;
const TASK = process.env.TASKPILOT_TASK;
const SECRET = process.env.TASKPILOT_SECRET;
const BASE = 'http://127.0.0.1:' + PORT;

const TOOL = {
  name: 'ask_user',
  description:
    'Ask the user a question and wait for their answer. Use this when you need a decision ' +
    'that really changes what you build (product behaviour, naming, which approach to take) ' +
    'instead of guessing. Keep the question short. Offer 2-4 concrete options when you can.',
  inputSchema: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'The question, one or two sentences.' },
      why: { type: 'string', description: 'Why you need this answer, one sentence.' },
      options: { type: 'array', items: { type: 'string' }, description: 'Suggested answers the user can click.' }
    },
    required: ['question'],
    additionalProperties: false
  }
};

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function post(path, body) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({ secret: SECRET, task: TASK }, body))
  });
  if (!res.ok) throw new Error('Taskpilot server returned ' + res.status);
  return res.json();
}

async function ask(args) {
  const { id } = await post('/internal/ask', {
    question: String(args.question || ''),
    why: args.why ? String(args.why) : '',
    options: Array.isArray(args.options) ? args.options.map(String).slice(0, 6) : []
  });
  // Long-poll until the user answers (the server holds each request ~25s).
  for (;;) {
    try {
      const r = await post('/internal/answer', { id });
      if (r.answered) return r.answer;
      if (r.gone) throw new Error('The question was cancelled.');
    } catch (e) {
      if (/cancelled/.test(e.message)) throw e;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  let msg;
  try { msg = JSON.parse(line.replace(/^﻿/, '').trim()); } catch (e) { return; }
  if (msg.id === undefined || msg.id === null) return; // notification
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  try {
    switch (msg.method) {
      case 'initialize':
        reply({
          protocolVersion: (msg.params && msg.params.protocolVersion) || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'taskpilot', version: '0.1.0' }
        });
        break;
      case 'ping':
        reply({});
        break;
      case 'tools/list':
        reply({ tools: [TOOL] });
        break;
      case 'tools/call': {
        const name = msg.params && msg.params.name;
        if (name !== 'ask_user') {
          reply({ isError: true, content: [{ type: 'text', text: 'Unknown tool: ' + name }] });
          break;
        }
        try {
          const answer = await ask((msg.params && msg.params.arguments) || {});
          reply({ content: [{ type: 'text', text: 'The user answered: ' + answer }] });
        } catch (e) {
          reply({ isError: true, content: [{ type: 'text', text: 'Could not get an answer: ' + e.message }] });
        }
        break;
      }
      default:
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
    }
  } catch (e) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: e.message } });
  }
});
