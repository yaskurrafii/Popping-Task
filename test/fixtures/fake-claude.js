#!/usr/bin/env node
'use strict';
// Stand-in for `claude -p` in tests. Reads the prompt from stdin, then follows the JSON script
// named by env FAKE_CLAUDE_SCRIPT, one entry at a time:
//   {line: <object>}            print it as one stream-json line
//   {sleep: ms}                 wait
//   {waitFor: path}             wait until the file exists
//   {write: {file, text}}       write a file relative to the working directory
//   {ask: {question, options}}  call ask_user on the taskpilot MCP server from --mcp-config
//                               and wait for the answer ("{{answer}}" in later entries is replaced by it)
//   {git: [args]}               run git in the working directory (e.g. an agent switching branches)
//   {exit: code}                exit
//   {fail: text}                print text to stderr and exit 99 (a script that must not run)
// Other env: FAKE_CLAUDE_ARGV_LOG appends each invocation's argv (one JSON array per line);
// `claude auth status` prints FAKE_CLAUDE_AUTH (default {"loggedIn": true});
// FAKE_CLAUDE_STDIN_LOG appends each prompt read from stdin (one JSON string per line);
// the cheap check (`-p "Reply with OK"`) follows the inline JSON script in FAKE_CLAUDE_CHECK when set.
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn, execFileSync } = require('child_process');

const argv = process.argv.slice(2);
let answer = '';

function fill(s) { return s.split('{{answer}}').join(answer); }

function readStdin() {
  return new Promise((resolve) => {
    let s = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => { s += d; });
    process.stdin.on('end', () => resolve(s));
  });
}

async function askUser(args) {
  const file = argv[argv.indexOf('--mcp-config') + 1];
  const srv = JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers.taskpilot;
  const child = spawn(srv.command, srv.args, { env: Object.assign({}, process.env, srv.env), stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (pending.has(msg.id)) pending.get(msg.id)(msg);
  });
  let next = 1;
  const rpc = (method, params) => new Promise((resolve) => {
    const id = next++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fake-claude', version: '0' } });
  const res = await rpc('tools/call', { name: 'ask_user', arguments: args });
  child.stdin.end();
  return res.result.content[0].text;
}

async function main() {
  if (process.env.FAKE_CLAUDE_ARGV_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_ARGV_LOG, JSON.stringify(argv) + '\n');
  if (argv[0] === 'auth' && argv[1] === 'status') {
    process.stdout.write((process.env.FAKE_CLAUDE_AUTH || '{"loggedIn": true}') + '\n');
    return;
  }
  if (process.env.FAKE_CLAUDE_PID_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_PID_LOG, process.pid + '\n');
  const prompt = await readStdin();
  if (process.env.FAKE_CLAUDE_STDIN_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_STDIN_LOG, JSON.stringify(prompt) + '\n');
  const script = argv.includes('Reply with OK') && process.env.FAKE_CLAUDE_CHECK
    ? JSON.parse(process.env.FAKE_CLAUDE_CHECK)
    : JSON.parse(fs.readFileSync(process.env.FAKE_CLAUDE_SCRIPT, 'utf8'));
  for (const step of script) {
    if (step.line) process.stdout.write(fill(JSON.stringify(step.line)) + '\n');
    else if (step.sleep) await new Promise((r) => setTimeout(r, step.sleep));
    else if (step.waitFor) while (!fs.existsSync(step.waitFor)) await new Promise((r) => setTimeout(r, 20));
    else if (step.write) fs.writeFileSync(path.resolve(step.write.file), fill(step.write.text));
    else if (step.ask) answer = JSON.stringify(await askUser(step.ask)).slice(1, -1);
    else if (step.git) execFileSync('git', step.git, { stdio: 'ignore', windowsHide: true });
    else if ('fail' in step) { process.stderr.write(String(step.fail) + '\n'); process.exit(99); }
    else if ('exit' in step) process.exit(step.exit);
  }
}

main().catch((e) => { process.stderr.write(String(e && e.stack || e) + '\n'); process.exit(1); });
