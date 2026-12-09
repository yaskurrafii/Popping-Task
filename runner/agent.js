'use strict';
// Runs tasks with the Claude Code CLI (`claude -p`) on this device and turns its stream-json
// output into activity log entries, which the local store forwards to the hub.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const git = require('./git');
const github = require('./github');
const folderRules = require('./folders');
const limits = require('./limits');
const files = require('./files');
const { marked, killTree } = require('./proc');

const DEFAULT_TOOLS = ['Read', 'Edit', 'Write', 'MultiEdit', 'Glob', 'Grep', 'LS', 'TodoWrite', 'NotebookEdit', 'Bash', 'mcp__taskpilot__ask_user'];
// Taskpilot owns commits, pushes and branches, so the agent may not do these.
const BLOCKED_TOOLS = [
  'Bash(git commit:*)', 'Bash(git push:*)', 'Bash(git checkout:*)', 'Bash(git switch:*)',
  'Bash(git reset:*)', 'Bash(git rebase:*)', 'Bash(git merge:*)', 'Bash(git worktree:*)'
];
const NUDGE_MESSAGE =
  'You have not reported any progress for a while. If a command is hanging, stop waiting on it and try another way. ' +
  'Say in one sentence what you were doing, then continue the task.';
const KILL_WAIT_MS = 10000;
// How long a fork sync may wait for GitHub (tests make it shorter).
const timing = { forkSyncMs: 30000 };
const EXIT_WAIT_MS = 10000;
// Task keys come from the hub ('T-' + number) and are used in file paths, so nothing else is accepted.
const KEY_RE = /^T-\d+$/;
const validKey = (k) => typeof k === 'string' && KEY_RE.test(k);
const badKeyMessage = (k) => 'The hub sent an invalid task key (' + JSON.stringify(String(k)).slice(0, 60) + '), so this device will not run it';
// Where the single-process Taskpilot kept worktrees; tasks migrated from it still use them.
const LEGACY_WORKTREES = path.join(__dirname, '..', '.taskpilot', 'worktrees');

function slugify(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'task';
}

function lineCount(s) {
  return s ? String(s).split('\n').length : 0;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c && c.text) || '').join('\n');
  return '';
}

function lastLine(s) {
  const lines = String(s || '').split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1].slice(0, 300) : '';
}

function firstPara(s) {
  const p = String(s || '').trim().split(/\n\s*\n/)[0];
  return p.length > 500 ? p.slice(0, 497) + '…' : p;
}

// What git said, or did not get to say because it was ended (see settle()).
const gitError = (message) => Object.assign(new Error(message), { git: true });

const showWait =(ms) => (ms >= 60e3 ? ms / 60e3 + ' min' : ms / 1e3 + ' s');

// Environment for spawning `claude`. When Taskpilot itself was started from inside a Claude Code
// session, that session's variables are dropped so the agent uses the normal `claude` login.
function claudeEnv() {
  const env = Object.assign({}, process.env, { MCP_TOOL_TIMEOUT: '86400000' });
  if (env.CLAUDECODE) {
    for (const k of Object.keys(env)) {
      if (k === 'CLAUDECODE' || k === 'CLAUDE_PID' || k === 'ANTHROPIC_BASE_URL' || /^CLAUDE_AGENT_SDK_/.test(k) ||
          /^CLAUDE_CODE_(ENTRYPOINT|SESSION_|HOST_|MESSAGING_|CHILD_|SDK_|ACCOUNT_|ORGANIZATION_|USER_EMAIL|DESKTOP_|EMIT_|ENABLE_|DISABLE_|EAGER_|REPORT_|SIMPLE|STARTUP_|TERMINAL_)/.test(k)) {
        delete env[k];
      }
    }
  }
  return env;
}

// cfg: runner config; store: localstore; tpDir: worktrees and MCP configs; workspace: folders with
// cloned repos. legacyWorktrees: folders where earlier versions kept worktrees.
// clock: timers for the push back-off (tests pass a fake one). exitWait: see settle().
function create({ cfg, store, tpDir, workspace, legacyWorktrees = [LEGACY_WORKTREES], clock = limits.realClock, exitWait = EXIT_WAIT_MS }) {
  const TP_DIR = tpDir;
  const runs = new Map(); // taskId -> run
  const stopsToCome = new Map(); // command id -> {ids, reason}, see stopToCome()
  const questions = new Map(); // questionId -> { taskId, answered, answer, waiters }
  let askServer = { port: 0, secret: '' };
  // Pauses tasks on a usage limit or network loss (recovery.createPauser); without one they fail.
  let pauser = null;
  let login = null; // asked to check again when a run fails because of the login (recovery.createLogin)
  let closing = false; // shutdown() was called: nothing new starts
  github.configure(cfg);

  function setAskServer(a) { askServer = a; }
  function setPauser(p) { pauser = p; }
  function setLogin(l) { login = l; }
  function allowedTools() {
    const t = cfg.allowedTools;
    if (Array.isArray(t) && t.length) return t;
    if (typeof t === 'string' && t.trim()) return t.trim().split(/[\s,]+/);
    return DEFAULT_TOOLS;
  }
  function runningIds() { return Array.from(runs.keys()); }
  function isRunning(id) { return runs.has(id); }
  // Resolves when the task's current run (if any) has ended.
  function whenExited(id) { return runs.has(id) ? runs.get(id).exited : Promise.resolve(); }

  // ---------- workspace ----------

  // Checks the task's folders, branch and worktree records, and creates missing worktrees.
  // With create: false (approving a task adopted from the hub) nothing is created: records whose
  // working copy is gone are kept for their PR state only.
  async function prepare(t, { create = true, signal } = {}) {
    if (!validKey(t.key)) throw new Error(badKeyMessage(t.key));
    const folders = (t.folderIds || []).map((id) => store.folder(id)).filter(Boolean);
    if (!folders.length) throw new Error('This task has no folders. Connect a folder to the board first.');

    const repos = new Map();
    for (const f of folders) {
      folderRules.assertAllowed(cfg, workspace, f.path);
      const info = await git.inspect(f.path);
      if (!info.exists) throw new Error('Folder "' + f.name + '" was not found at ' + f.path);
      if (!info.isRepo) throw gitError('Folder "' + f.name + '" is not a git repo');
      // The worktree is a checkout of the whole repo, so the repo itself must be allowed too.
      folderRules.assertAllowed(cfg, workspace, info.root);
      if (!info.hasCommits) throw gitError('The repo for "' + f.name + '" has no commits yet. Make a first commit, then retry.');
      if (!repos.has(info.root)) repos.set(info.root, { info, folders: [] });
      repos.get(info.root).folders.push(f);
    }

    // Branch and worktrees may come from the hub: keep them only when they are ours.
    const defaults = Array.from(repos.values()).map((r) => r.info.defaultBranch);
    if (!validBranch(t.branch, defaults)) t.branch = 'taskpilot/' + t.key.toLowerCase() + '-' + slugify(t.title);
    // Of a recorded entry only the path and the PR state are kept; the rest is rebuilt below.
    // A PR number is checked against GitHub before it is used (see trustPR).
    t.worktrees = (t.worktrees || [])
      .filter((w) => w && ownWorktreePath(w.path, t.key) && w.repoRoot && Array.from(repos.keys()).some((root) => samePath(real(w.repoRoot), root)))
      .map((w) => pick(w, ['repoRoot', 'path', 'prNumber', 'prUrl', 'merged', 'committed', 'pushed', 'compareUrl', 'error']));
    for (const [repoRoot, r] of repos) {
      let wt = t.worktrees.find((w) => samePath(real(w.repoRoot), repoRoot));
      if (!wt && !create) continue;
      if (!wt) {
        wt = { path: path.join(TP_DIR, 'worktrees', t.key, slugify(path.basename(repoRoot))) };
        if (!ownWorktreePath(wt.path, t.key)) throw new Error('Could not place the working copy for ' + t.key);
        t.worktrees.push(wt);
      }
      Object.assign(wt, { repoRoot, slug: r.info.slug, base: r.info.defaultBranch, label: r.info.slug || path.basename(repoRoot) });
      wt.folders = r.folders.map((f) => ({ id: f.id, name: f.name, rel: path.relative(repoRoot, f.path) }));
      if (!fs.existsSync(wt.path)) {
        if (!create) continue;
        const startPoint = await updateFork(t, repoRoot, r, signal);
        await git.addWorktree(repoRoot, wt.path, t.branch, { signal, startPoint });
        store.log(t, 'Start', 'Created a working copy of ' + wt.label, { mono: t.branch });
      }
      await checkWorktree(wt, t.branch);
    }
    delete t.adopted; // its records have now been checked
    store.save();
  }

  // The GitHub token for git, only for a repo added through GitHub by the login that is signed in now (a
  // GITHUB_TOKEN from the environment has the login ''). undefined otherwise: git then uses its own login.
  function gitToken(folders) {
    const tok = github.token();
    if (!tok) return undefined;
    return folders.some((f) => f && f.github && (f.github.login || '') === (cfg.githubLogin || '')) ? tok : undefined;
  }

  // A fork added through GitHub gets its default branch synced with the original before a new working copy is
  // made. Returns addWorktree's start point: undefined (the repo's HEAD), or a function that fetches and
  // fast-forwards in the repo's turn. Never fails the task; a stop ends the wait for GitHub at once.
  async function updateFork(t, repoRoot, r, signal) {
    const forks = r.folders.filter((x) => x.github && x.github.fork);
    if (!forks.length) return undefined;
    const f = forks.find((x) => gitToken([x]));
    const cannot = (why) => store.log(t, 'Start', 'Could not update the fork from ' + (f || forks[0]).github.fork + ': ' + why);
    if (!f) {
      cannot('log in with GitHub on this device to keep it up to date');
      return undefined;
    }
    const token = gitToken([f]);
    const base = r.info.defaultBranch;
    const ms = timing.forkSyncMs;
    const late = AbortSignal.timeout(ms);
    try {
      await github.syncFork(r.info.slug, base, signal ? AbortSignal.any([signal, late]) : late);
    } catch (e) {
      if (signal && signal.aborted) throw e;
      cannot(late.aborted ? 'GitHub did not answer within ' + (ms >= 1000 ? Math.round(ms / 1000) + ' seconds' : ms + ' ms') : e.message);
      return undefined;
    }
    return async () => {
      try {
        await git.fetch(repoRoot, 'origin', { token, signal });
      } catch (e) {
        if (signal && signal.aborted) throw e;
        cannot(e.message);
        return undefined;
      }
      return (await git.fastForward(repoRoot, base, signal)) ? undefined : 'origin/' + base;
    };
  }

  function real(p) {
    try { return fs.realpathSync.native(path.resolve(p)); } catch (e) { return path.resolve(p); }
  }
  function samePath(a, b) { return folderRules.isUnder(a, b) && folderRules.isUnder(b, a); }

  // PR numbers this runner created or checked in this process. Any other number (from the hub,
  // or from before a restart) is checked against GitHub before it is merged or relied on.
  const ownPRs = new Set();
  const prKey = (t, wt) => t.id + ' ' + t.branch + ' ' + String(wt.slug).toLowerCase() + '#' + wt.prNumber;

  // 'yes' when wt.prNumber is this task's PR (head is t.branch in wt.slug, base is wt.base).
  // 'no' on a confirmed mismatch: the number is dropped, with an Error entry.
  // 'unknown' when GitHub could not be asked (offline, rate limit…): the number is kept.
  async function trustPR(t, wt, signal) {
    if (ownPRs.has(prKey(t, wt))) return 'yes';
    let pr;
    try {
      pr = await github.getPR(wt.slug, wt.prNumber, signal);
    } catch (e) {
      if (signal && signal.aborted) throw e;
      store.log(t, 'Error', 'Could not check pull request #' + wt.prNumber + ' in ' + wt.slug, { mono: e.message });
      return 'unknown';
    }
    if (pr && pr.head.ref === t.branch && String(pr.head.repo).toLowerCase() === String(wt.slug).toLowerCase() && pr.base.ref === wt.base) {
      ownPRs.add(prKey(t, wt));
      return 'yes';
    }
    store.log(t, 'Error', 'Pull request #' + wt.prNumber + ' in ' + wt.slug + ' is not the pull request of this task, so it is ignored',
      { mono: pr ? pr.head.repo + ':' + pr.head.ref + ' → ' + pr.base.ref : '' });
    delete wt.prNumber;
    delete wt.prUrl;
    delete wt.merged;
    store.save();
    return 'no';
  }

  function pick(o, keys) {
    const out = {};
    for (const k of keys) if (o[k] !== undefined) out[k] = o[k];
    return out;
  }

  // A task's worktrees live in <worktrees>/<task key>/, in this runner's .taskpilot or an earlier
  // version's, so one task cannot be pointed at another task's checkout.
  const keyDirs = (key) => [path.join(TP_DIR, 'worktrees')].concat(legacyWorktrees).map((d) => path.join(d, key));

  function ownWorktreePath(p, key) {
    if (typeof p !== 'string' || !p || !validKey(key)) return false;
    return keyDirs(key).some((dir) => {
      const inside = (x) => folderRules.isUnder(x, dir) || folderRules.isUnder(x, real(dir));
      return inside(path.resolve(p)) && inside(real(p)) && !samePath(path.resolve(p), dir);
    });
  }

  function validBranch(b, defaultBranches) {
    return typeof b === 'string' && /^taskpilot\/[a-z0-9._/-]+$/.test(b) && !b.includes('..') &&
      !defaultBranches.includes(b);
  }

  // The folder must be a worktree of its own (not a folder inside another repo) on the task branch.
  async function checkWorktree(wt, branch) {
    let top = '', head = '';
    try {
      top = await git.git(['rev-parse', '--show-toplevel'], wt.path);
      head = await git.git(['rev-parse', '--abbrev-ref', 'HEAD'], wt.path);
    } catch (e) { /* reported below */ }
    if (!top || !samePath(real(top), real(wt.path))) throw gitError('The working copy at ' + wt.path + ' is not a git worktree. Delete the task and create it again.');
    if (head !== branch) throw gitError('The working copy of ' + wt.label + ' is on branch "' + head + '", not "' + branch + '". Nothing was committed.');
  }

  function folderDirs(t) {
    const out = [];
    for (const wt of t.worktrees || []) {
      for (const f of wt.folders || []) out.push({ name: f.name, dir: path.join(wt.path, f.rel) });
    }
    return out;
  }

  // Show a file path the way the user knows it: "<repo folder>/<path in repo>".
  function showPath(t, p) {
    if (!p) return '';
    const abs = path.resolve(String(p));
    for (const wt of t.worktrees || []) {
      const rel = path.relative(wt.path, abs);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        return path.basename(wt.repoRoot) + '/' + rel.split(path.sep).join('/');
      }
    }
    return String(p);
  }

  function systemPrompt(t) {
    const lines = [
      'You are working on a task from Taskpilot, a task board. The user does not see your terminal; they follow your progress on the board and answer your questions there.',
      '',
      'Folders for this task. Each one is inside a git repository that is already checked out on branch "' + t.branch + '":'
    ];
    for (const f of folderDirs(t)) lines.push('- ' + f.name + ': ' + f.dir);
    lines.push(
      '',
      'Rules:',
      '- Only create or change files inside the folders listed above.',
      '- Do not commit, push, or switch branches. Taskpilot commits and pushes your work after you finish.',
      '- First use the TodoWrite tool to write a short step-by-step plan, and keep it up to date as you work. The board shows it as progress.',
      '- If you need a decision from the user, call the ask_user tool (taskpilot MCP server) instead of guessing. Only ask when the answer really changes what you build.',
      '- When you are done, reply with a short summary: what you changed, and anything the user should check before merging.'
    );
    return lines.join('\n');
  }

  function taskPrompt(t) {
    return 'Task ' + t.key + ': ' + t.title + (t.details ? '\n\n' + t.details : '');
  }

  async function writeMcpConfig(t) {
    const file = path.join(TP_DIR, 'mcp', t.key + '.json');
    const mcp = {
      mcpServers: {
        taskpilot: {
          command: process.execPath,
          args: [path.join(__dirname, 'mcp-ask.js')],
          env: { TASKPILOT_PORT: String(askServer.port), TASKPILOT_TASK: t.id, TASKPILOT_SECRET: askServer.secret }
        }
      }
    };
    await files.retryLocked(() => files.replace(file, JSON.stringify(mcp, null, 2)));
    return file;
  }

  // ---------- running ----------

  async function start(t, opts) {
    opts = opts || {};
    if (runs.has(t.id)) return;
    const run = { child: null, tools: new Map(), stderr: '', result: null, stopReason: null, done: false };
    run.exited = new Promise((resolve) => { run.markExited = resolve; });
    runs.set(t.id, run);

    delete t.released;
    t.status = 'doing';
    t.hold = false;
    t.error = null;
    t.question = null;
    t.pause = null;
    t.startedAt = t.startedAt || Date.now();
    t.progress = t.progress || 5;
    t.lastActivityAt = Date.now();
    store.save();
    if (closing) { // recovery deals with it after the restart
      runs.delete(t.id);
      run.markExited();
      return;
    }

    let mcpConfig;
    run.prep = new AbortController();
    for (const s of stopsToCome.values()) if (s.ids.includes(t.id)) stop(t, s.reason);
    try {
      await prepare(t, { signal: run.prep.signal });
      mcpConfig = await writeMcpConfig(t);
    } catch (e) {
      if (e.git) await settle(run);
      if (!run.stopReason) {
        runs.delete(t.id);
        run.markExited();
        return fail(t, e.message);
      }
    }
    run.prep = null;
    if (run.stopReason) { // stopped (deleted, requeued…) while the worktree was being prepared
      runs.delete(t.id);
      run.markExited();
      return onExit(t, run, null, null);
    }

    const resume = !!t.sessionId;
    const prompt = opts.message || (resume ? 'Continue the task from where you left off.' : taskPrompt(t));
    if (!resume) store.log(t, 'Start', 'Claude Code started working', { mono: 'claude -p' + (t.model && t.model !== 'default' ? ' --model ' + t.model : '') });

    const dirs = (t.worktrees || []).map((w) => w.path);
    const tools = allowedTools();
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits',
      '--mcp-config', mcpConfig, '--strict-mcp-config',
      '--allowedTools'].concat(tools, ['--disallowedTools'], BLOCKED_TOOLS);
    if (dirs.length > 1) args.push('--add-dir', ...dirs.slice(1));
    args.push('--append-system-prompt', systemPrompt(t));
    if (t.model && t.model !== 'default') args.push('--model', t.model);
    if (resume) args.push('--resume', t.sessionId);

    const { env, mark } = marked(claudeEnv());

    let child;
    try {
      const claude = cfg.claude || {};
      child = spawn(claude.bin || 'claude', (claude.prefixArgs || []).concat(args), { cwd: dirs[0], env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      runs.delete(t.id);
      run.markExited();
      return fail(t, e.message);
    }
    run.child = child;
    run.kill = () => killTree(child, mark);

    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch (e) { continue; }
        try { handle(t, run, ev); } catch (e) { console.error('[runner] event error:', e); }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { run.stderr = (run.stderr + d).slice(-4000); });

    const done = async (code, err) => {
      if (run.done) return;
      run.done = true;
      run.kill = null;
      cancelQuestion(t);
      if (!err && !run.result) await settle(run);
      runs.delete(t.id);
      run.markExited();
      onExit(t, run, code, err).catch((e) => fail(t, e.message));
    };
    child.on('error', (e) => done(null, e));
    child.on('close', (code) => done(code, null));

    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  }

  // At sign-out or shutdown Windows may end claude or git before this process. What they were doing did
  // not fail then: the task must stay as it is on disk, and is resumed at the next start. So wait before
  // recording a failure nobody asked for. The run still counts as running, and stop() ends the wait.
  async function settle(run) {
    if (run.stopReason || closing) return;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, exitWait);
      run.wake = () => { clearTimeout(timer); resolve(); };
    });
    run.wake = null;
  }

  async function onExit(t, run, code, err) {
    switch (run.stopReason) {
      case 'nudge':
        return start(t, { message: NUDGE_MESSAGE });
      case 'requeue':
        return toQueue(t);
      case 'delete':
      case 'release':
      case 'shutdown':
        return;
    }
    if (err) {
      return fail(t, err.code === 'ENOENT' ? 'Could not find the claude CLI. Install Claude Code or set claude.bin in config.json.' : err.message);
    }
    const r = run.result;
    if (r && r.subtype === 'success' && !r.is_error) {
      delete t.reconnect;
      delete t.limitRetry;
      t.summary = r.result || '';
      t.costUsd = (t.costUsd || 0) + (r.total_cost_usd || 0);
      return finish(t);
    }
    // A usage limit or lost connection pauses the task; anything else stops it.
    const c = limits.classify({ result: r, stderr: run.stderr, code }, clock.now());
    if (pauser && c.kind === 'limit') return pauser.limit(t, c.until);
    if (pauser && c.kind === 'network') return pauser.network(t);
    if (login && c.kind === 'auth') login.recheck();
    const why = (r && (r.result || r.subtype)) || lastLine(run.stderr) || 'claude exited with code ' + code;
    fail(t, why);
  }

  function toQueue(t) {
    t.status = 'queue';
    t.hold = true;
    t.pause = null;
    delete t.reconnect;
    delete t.limitRetry;
    store.log(t, 'You', 'You moved the task back to the queue');
  }

  function handle(t, run, ev) {
    t.lastActivityAt = Date.now();
    if (ev.session_id && !t.sessionId) t.sessionId = ev.session_id;

    if (ev.type === 'system' && ev.subtype === 'init') {
      if (ev.session_id) t.sessionId = ev.session_id;
      store.save();
      return;
    }
    if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
      for (const b of ev.message.content) {
        if (b.type === 'text' && b.text && b.text.trim()) store.log(t, 'Think', firstPara(b.text));
        else if (b.type === 'tool_use') onToolUse(t, run, b);
      }
      return;
    }
    if (ev.type === 'user' && ev.message && Array.isArray(ev.message.content)) {
      for (const b of ev.message.content) if (b.type === 'tool_result') onToolResult(t, run, b);
      return;
    }
    if (ev.type === 'result') {
      run.result = ev;
      if (ev.session_id) t.sessionId = ev.session_id;
      store.save();
    }
  }

  function onToolUse(t, run, b) {
    const i = b.input || {};
    run.tools.set(b.id, b.name);
    const p = (x) => showPath(t, x);
    switch (b.name) {
      case 'Read':
        store.log(t, 'Read', 'Read a file', { mono: p(i.file_path) });
        break;
      case 'Edit':
        store.log(t, 'Edit', 'Edited a file', { mono: p(i.file_path), add: lineCount(i.new_string), del: lineCount(i.old_string) });
        break;
      case 'MultiEdit': {
        const edits = Array.isArray(i.edits) ? i.edits : [];
        store.log(t, 'Edit', 'Made ' + edits.length + ' edits in a file', {
          mono: p(i.file_path),
          add: edits.reduce((n, e) => n + lineCount(e.new_string), 0),
          del: edits.reduce((n, e) => n + lineCount(e.old_string), 0)
        });
        break;
      }
      case 'Write':
        store.log(t, 'Edit', 'Wrote a file', { mono: p(i.file_path), add: lineCount(i.content), del: 0 });
        break;
      case 'NotebookEdit':
        store.log(t, 'Edit', 'Edited a notebook', { mono: p(i.notebook_path) });
        break;
      case 'Glob':
        store.log(t, 'Read', 'Looked for files', { mono: i.pattern });
        break;
      case 'Grep':
        store.log(t, 'Read', 'Searched the code', { mono: i.pattern });
        break;
      case 'LS':
        store.log(t, 'Read', 'Listed a folder', { mono: p(i.path) });
        break;
      case 'Bash':
        store.log(t, 'Run', i.description || 'Ran a command', { mono: i.command });
        break;
      case 'WebFetch':
        store.log(t, 'Read', 'Read a web page', { mono: i.url });
        break;
      case 'WebSearch':
        store.log(t, 'Read', 'Searched the web', { mono: i.query });
        break;
      case 'Task':
      case 'Agent':
        store.log(t, 'Run', 'Started a helper agent', { mono: i.description || '' });
        break;
      case 'TodoWrite': {
        const todos = Array.isArray(i.todos) ? i.todos : [];
        t.todos = todos.map((x) => ({ text: x.content || '', status: x.status || 'pending' }));
        const total = todos.length;
        const done = todos.filter((x) => x.status === 'completed').length;
        const now = todos.find((x) => x.status === 'in_progress');
        if (total) t.progress = Math.max(t.progress || 0, Math.min(95, 5 + Math.round((90 * done) / total)));
        store.log(t, 'Plan', 'Plan: ' + done + ' of ' + total + ' steps done', { mono: now ? now.activeForm || now.content : '' });
        return;
      }
      case 'mcp__taskpilot__ask_user':
        return; // logged when the question reaches the server
      default:
        store.log(t, 'Run', 'Used ' + b.name);
    }
    if (!t.todos || !t.todos.length) t.progress = Math.min(85, (t.progress || 5) + 1);
  }

  function onToolResult(t, run, b) {
    const name = run.tools.get(b.tool_use_id);
    const text = textOf(b.content);
    if (b.is_error) {
      if (name === 'mcp__taskpilot__ask_user') return;
      store.log(t, 'Error', (name || 'A tool') + ' failed', { mono: lastLine(text) });
    } else if (name === 'Bash') {
      const out = lastLine(text);
      if (out) store.log(t, 'Result', out);
    }
  }

  // t.finishing is a local marker (it is not a hub field): after a restart, recovery sees it
  // and runs finish again, without the agent.
  // While it runs the task counts as running (runningIds/isRunning), so a hub command cannot start
  // an agent or a second finish on the same worktree, and delete/shutdown wait for it.
  async function finish(t) {
    if (runs.has(t.id)) return;
    if (closing) {
      t.finishing = true;
      store.save();
      return;
    }
    const run = { child: null, tools: new Map(), stderr: '', result: null, stopReason: null, done: false, finishing: true, abort: new AbortController() };
    run.exited = new Promise((resolve) => { run.markExited = resolve; });
    runs.set(t.id, run);
    t.finishing = true;
    store.save();
    let interrupted = false;
    try {
      await finishWork(t, run);
    } catch (e) {
      // The runner is shutting down: keep t.finishing so recovery finishes the job after the restart.
      if (!e.shutdown) throw e;
      interrupted = true;
    } finally {
      if (!interrupted || run.stopReason === 'requeue') delete t.finishing;
      runs.delete(t.id);
      run.markExited();
      if (run.stopReason === 'requeue') toQueue(t);
      store.save();
    }
  }

  // Push, retrying network errors with the network back-off (until the give-up time or a stop).
  async function pushWithRetry(t, wt, run) {
    const since = clock.now();
    const token = gitToken((wt.folders || []).map((f) => store.folder(f.id)));
    for (let attempt = 0; ; attempt++) {
      try {
        return await git.push(wt.path, t.branch, run.abort.signal, { token });
      } catch (e) {
        checkAbort(run);
        const wait = limits.backoff(attempt);
        const network = limits.classify({ stderr: e.message }).kind === 'network';
        if (run.stopReason || !network || clock.now() + wait - since > limits.GIVE_UP_MS) throw e;
        store.log(t, 'Error', 'Could not reach ' + wt.slug + ' to push. Trying again in ' + showWait(wait), { mono: e.message });
        await new Promise((resolve) => {
          const timer = clock.setTimeout(resolve, wait);
          run.wake = () => { clock.clearTimeout(timer); resolve(); };
        });
        run.wake = null;
        checkAbort(run);
        if (run.stopReason) throw e;
      }
    }
  }

  // After a shutdown nothing more is committed, pushed or opened. The error is marked `shutdown`,
  // which finish leaves for recovery.
  function checkAbort(run) {
    if (run.abort.signal.aborted) throw Object.assign(new Error('The runner stopped before the task was finished'), { shutdown: true });
  }

  async function finishWork(t, run) {
    const { signal } = run.abort;
    // Never commit anywhere but the task branch (the agent may have switched branches).
    for (const wt of t.worktrees || []) {
      try {
        await checkWorktree(wt, t.branch);
        await git.clearLocks(wt.path, t.branch); // from a finish that was cut off
      } catch (e) {
        await settle(run);
        checkAbort(run);
        return fail(t, e.message);
      }
    }
    checkAbort(run);
    store.log(t, 'Think', 'Agent finished. Committing and pushing the changes…');
    const message = t.key + ': ' + t.title + '\n\nDone by Claude Code via Taskpilot.';
    const body = t.title + '\n\nCreated by Taskpilot (Claude Code), task ' + t.key + '.\n\n' + (t.summary || '');
    for (const wt of t.worktrees || []) {
      wt.error = null;
      try {
        const c = await git.commitAll(wt.path, message, signal);
        if (c) {
          store.log(t, 'Result', 'Committed ' + c.sha + ' in ' + wt.label, { mono: c.stat });
          wt.committed = true;
        } else if (!wt.committed && (await git.git(['log', '-1', '--format=%s'], wt.path)) === message.split('\n')[0].trim()) {
          wt.committed = true; // by a finish that was cut off right after the commit
        } else if (!wt.committed) {
          store.log(t, 'Result', 'No changes in ' + wt.label);
          continue;
        }
        if (!wt.slug) {
          store.log(t, 'Result', wt.label + ' has no GitHub remote, so the commit stays on the local branch', { mono: t.branch });
          continue;
        }
        checkAbort(run);
        await pushWithRetry(t, wt, run);
        wt.pushed = true;
        store.log(t, 'PR', 'Pushed the branch to ' + wt.slug, { mono: t.branch });
        checkAbort(run);
        if (github.token()) {
          // Not checked: createPR finds this branch's PR if one exists. If that fails too, the
          // number is kept (the error is logged below) and approve checks it again.
          if (!wt.prNumber || (await trustPR(t, wt, signal)) !== 'yes') {
            const pr = await github.createPR(wt.slug, t.branch, wt.base, t.key + ': ' + t.title, body, signal);
            wt.prNumber = pr.number;
            wt.prUrl = pr.url;
            ownPRs.add(prKey(t, wt));
            store.log(t, 'PR', 'Opened pull request #' + pr.number + ' in ' + wt.slug, { mono: pr.url });
          }
        } else {
          wt.compareUrl = 'https://github.com/' + wt.slug + '/compare/' + wt.base + '...' + t.branch + '?expand=1';
          store.log(t, 'PR', 'Branch is on GitHub. Open the link to create a pull request', { mono: wt.compareUrl });
        }
      } catch (e) {
        await settle(run);
        checkAbort(run);
        wt.error = e.message;
        store.log(t, 'Error', 'Could not finish ' + wt.label, { mono: e.message });
      }
    }
    t.status = 'review';
    t.progress = 100;
    t.finishedAt = Date.now();
    store.save();
  }

  function fail(t, why) {
    t.status = 'failed';
    t.pause = null;
    delete t.reconnect;
    delete t.limitRetry;
    t.error = String(why || 'Unknown error').slice(0, 600);
    store.log(t, 'Error', 'The agent stopped', { mono: t.error });
  }

  function stop(t, reason) {
    const run = runs.get(t.id);
    if (!run) return false;
    run.stopReason = reason;
    if (run.wake) run.wake(); // a finish waiting to retry a push
    if (run.prep && reason !== 'nudge') run.prep.abort(); // a checkout, or the wait for one
    if (run.kill) run.kill();
    return true;
  }

  // A command that stops these tasks has arrived, but waits for the one before it, which may be creating a
  // worktree (a checkout hook can hang). So that is stopped now, or as soon as it begins.
  function stopToCome(cmdId, ids, reason) {
    stopsToCome.set(cmdId, { ids, reason });
    for (const id of ids) if (runs.has(id) && runs.get(id).prep) stop({ id }, reason);
  }
  function stopHasCome(cmdId) { stopsToCome.delete(cmdId); }

  // Stop the run and wait (up to KILL_WAIT_MS) until its process tree is gone.
  async function stopAndWait(t, reason) {
    const run = runs.get(t.id);
    if (!stop(t, reason)) return;
    let timer;
    await Promise.race([run.exited, new Promise((r) => { timer = setTimeout(r, KILL_WAIT_MS); })]);
    clearTimeout(timer);
  }

  async function cleanup(t) {
    for (const wt of t.worktrees || []) {
      // Only ever remove our own worktrees of allowed repos (records may predate prepare's checks).
      if (!ownWorktreePath(wt.path, t.key) || !wt.repoRoot || !folderRules.allowed(cfg, workspace, wt.repoRoot)) continue;
      try { await git.removeWorktree(wt.repoRoot, wt.path); } catch (e) { console.error('[runner] could not remove worktree', wt.path, e.message); }
    }
    if (!validKey(t.key)) return;
    // Drop the task's now-empty worktree folders and its MCP config.
    for (const keyDir of keyDirs(t.key)) {
      try { fs.rmdirSync(keyDir); } catch (e) { /* not empty or missing */ }
    }
    try { fs.unlinkSync(path.join(TP_DIR, 'mcp', t.key + '.json')); } catch (e) { /* missing */ }
  }

  // ---------- user actions ----------

  function retry(t) {
    if (t.status !== 'failed') throw new Error('Only stopped tasks can be retried');
    return start(t, t.sessionId ? { message: 'You were interrupted. Continue the task from where you left off.' } : {});
  }

  function nudge(t) {
    if (t.status !== 'doing') throw new Error('The agent is not working on this task');
    store.log(t, 'You', 'You nudged the agent');
    if (!stop(t, 'nudge')) return start(t, { message: NUDGE_MESSAGE });
  }

  function requeue(t) {
    if (stop(t, 'requeue')) return;
    toQueue(t);
  }

  function requestChanges(t, text) {
    if (t.status !== 'review') throw new Error('Only tasks in review can get change requests');
    store.log(t, 'You', 'You asked for changes: ' + text);
    t.progress = 50;
    return start(t, { message: 'The user reviewed your work and asks for these changes:\n\n' + text + '\n\nMake the changes, then reply with a short summary.' });
  }

  async function approve(t) {
    if (t.status !== 'review') throw new Error('Only tasks in review can be approved');
    // A task adopted from the hub's snapshot: check its folders, branch and worktree paths first
    // (slug and base are re-read from the repos), exactly as a run would.
    if (t.adopted) await prepare(t, { create: false });
    const errors = [];
    let merged = 0;
    for (const wt of t.worktrees || []) {
      if (wt.prNumber && !wt.merged && !github.token()) {
        // Nothing here can merge it: say so, and keep the PR link on the card.
        store.log(t, 'PR', 'Merge pull request #' + wt.prNumber + ' on GitHub', { mono: wt.prUrl || wt.slug || '' });
        continue;
      }
      if (wt.prNumber && !wt.merged && github.token()) {
        const n = wt.prNumber;
        const trust = await trustPR(t, wt);
        if (trust === 'no') {
          errors.push(wt.label + ': pull request #' + n + ' is not the pull request of this task, so it was not merged');
          continue;
        }
        if (trust === 'unknown') {
          errors.push(wt.label + ': could not check pull request #' + n + ' on GitHub, so it was not merged. Try again later');
          continue;
        }
        try {
          await github.mergePR(wt.slug, wt.prNumber);
          wt.merged = true;
          merged++;
          store.log(t, 'Merged', 'Merged pull request #' + wt.prNumber + ' into ' + wt.base, { mono: wt.slug });
        } catch (e) {
          errors.push(wt.label + ': ' + e.message);
        }
      }
    }
    if (errors.length) {
      store.log(t, 'Error', 'Could not merge', { mono: errors.join('; ') });
      throw new Error(errors.join('; '));
    }
    if (!merged) {
      const open = (t.worktrees || []).some((w) => w.compareUrl || (w.prNumber && !w.merged));
      store.log(t, 'Merged', open ? 'Marked as done. Merge the branch on GitHub if you have not yet' : 'Marked as done');
    }
    t.status = 'done';
    t.doneAt = Date.now();
    store.save();
    await cleanup(t);
  }

  async function remove(t) {
    cancelQuestion(t);
    // Windows cannot remove a worktree while the agent still runs inside it.
    await stopAndWait(t, 'delete');
    await cleanup(t);
    store.remove(t);
  }

  // Let go of a task: no commit, no push, the worktree stays. Forgotten first, so that a crash while the
  // agent is being stopped does not resume it.
  async function release(t) {
    cancelQuestion(t);
    store.release(t);
    const run = runs.get(t.id);
    if (!run) return;
    stop(t, 'release');
    if (run.abort) run.abort.abort();
    await run.exited;
  }

  // ---------- questions (from the MCP ask_user tool, via askserver) ----------

  function ask(taskId, q) {
    const t = store.task(taskId);
    if (!t || !runs.has(t.id)) throw new Error('Task is not running');
    const qid = store.id('q');
    questions.set(qid, { taskId: t.id, answered: false, answer: null, waiters: [] });
    store.setQuestion(t, { id: qid, text: q.question, why: q.why || '', options: q.options || [], at: Date.now() });
    store.log(t, 'Ask', 'Asked you: ' + q.question);
    return qid;
  }

  function waitAnswer(qid, ms) {
    return new Promise((resolve) => {
      const q = questions.get(qid);
      if (!q) return resolve({ answered: false, gone: true });
      if (q.answered) return resolve({ answered: true, answer: q.answer });
      const w = (res) => { clearTimeout(timer); resolve(res); };
      const timer = setTimeout(() => {
        q.waiters = q.waiters.filter((x) => x !== w);
        resolve({ answered: false });
      }, ms);
      q.waiters.push(w);
    });
  }

  function answer(t, text) {
    const open = t.question;
    if (!open) throw new Error('There is no open question on this task');
    const q = questions.get(open.id);
    if (!q) throw new Error('The agent is no longer waiting for this answer. Retry the task.');
    t.question = null;
    store.save(); // the hub keeps showing the question until it gets question:null
    store.log(t, 'You', 'You answered: ' + text);
    q.answered = true;
    q.answer = text;
    q.waiters.splice(0).forEach((w) => w({ answered: true, answer: text }));
    setTimeout(() => questions.delete(open.id), 60000).unref();
  }

  function cancelQuestion(t) {
    if (!t.question) return;
    const q = questions.get(t.question.id);
    if (q) {
      q.waiters.splice(0).forEach((w) => w({ answered: false, gone: true }));
      questions.delete(t.question.id);
    }
    t.question = null;
    store.save();
  }

  // ---------- lifecycle ----------

  // Stop every agent and every finish (process trees killed) and wait until they are really gone, so
  // that nothing of this runner writes to a worktree or a file any more. Worktrees stay on disk.
  function shutdown() {
    closing = true;
    return Promise.all(Array.from(runs, ([id, run]) => {
      // A task that is being deleted or moved to the queue still is.
      const keep = run.stopReason === 'delete' || run.stopReason === 'requeue';
      stop({ id }, keep ? run.stopReason : 'shutdown');
      if (run.abort) run.abort.abort();
      return run.exited;
    }));
  }

  return {
    setAskServer, setPauser, setLogin, runningIds, isRunning, whenExited,
    start, retry, nudge, requeue, requestChanges, approve, remove, release,
    ask, waitAnswer, answer, finish, fail, shutdown, stopToCome, stopHasCome
  };
}

module.exports = { create, timing, LEGACY_WORKTREES, claudeEnv, validKey, badKeyMessage, DEFAULT_TOOLS, BLOCKED_TOOLS };
