'use strict';
/* Taskpilot web UI. Server state arrives over /api/events; everything here is rendering + actions. */

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const ICON = {
  folder: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#2F5BEA" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  x: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  plus: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  list: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>',
  warn: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/></svg>',
  q: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3"/><path d="M12 17h.01"/></svg>',
  check: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12l5 5 9-10"/></svg>'
};

const AVATARS = [['#E4EAFC', '#1C3A9E'], ['#FBEBDF', '#8A3B10'], ['#E3F3E8', '#1D6B3A'], ['#F1E6F7', '#6A2C8A'], ['#E7E7E3', '#16181D']];
const COLUMNS = [
  { key: 'queue', label: 'Queued', short: 'Queued', dot: '#8A8E96' },
  { key: 'doing', label: 'Agent working', short: 'Working', dot: '#2F5BEA' },
  // Purple = "your turn" (same as questions); orange stays reserved for "may be stuck".
  { key: 'review', label: 'Needs your review', short: 'Review', dot: '#8E4FB0' },
  { key: 'done', label: 'Done', short: 'Done', dot: '#23894A' }
];
const STATUS = {
  queue: ['Queued', '#EFEFEA', '#3E424A'],
  doing: ['Agent working', '#E4EAFC', '#1C3A9E'],
  failed: ['Stopped', '#FCEFEC', '#A3321A'],
  paused: ['Paused', '#FBF1D9', '#7A4F0A'],
  review: ['Needs your review', '#FBEBDF', '#8A3B10'],
  done: ['Done', '#E3F3E8', '#1D6B3A']
};
const KIND = {
  Start: ['#E7E7E3', '#16181D', '#8A8E96'],
  Read: ['#EFEFEA', '#3E424A', '#8A8E96'],
  Think: ['#E4F1F1', '#1F5C5C', '#2E8A8A'],
  Plan: ['#E4F1F1', '#1F5C5C', '#2E8A8A'],
  Ask: ['#F1E6F7', '#6A2C8A', '#8E4FB0'],
  Edit: ['#E4EAFC', '#1C3A9E', '#2F5BEA'],
  Run: ['#FBEBDF', '#8A3B10', '#C2581F'],
  Result: ['#E3F3E8', '#1D6B3A', '#23894A'],
  PR: ['#E3F3E8', '#1D6B3A', '#23894A'],
  Merged: ['#E3F3E8', '#1D6B3A', '#23894A'],
  Error: ['#FCEFEC', '#A3321A', '#A3321A'],
  You: ['#16181D', '#FFFFFF', '#16181D']
};
const MODELS = [['default', 'Default'], ['opus', 'Opus'], ['sonnet', 'Sonnet']];

let S = null;          // server state
let offset = 0;        // server clock - local clock
const ui = {
  board: storageGet('tp.board'),
  folderPanel: false,
  boardModal: false,
  modalFolders: new Set(),
  openTask: null,
  targets: new Set(),
  model: storageGet('tp.model') || 'default',
  tab: storageGet('tp.tab'),   // phone layout: which column is showing
  menu: false,                 // phone layout: board list open
  busy: false,
  devicesPanel: false,
  pairIds: null,         // device ids at the time the code was made
  pair: null,            // {code, expiresAt} from the last Add device
  folderDevice: null,    // device picked for Connect folder (board panel)
  modalDevice: null,     // device picked in the New board modal
  passwordSet: false
};
let es = null;           // the SSE connection
let loginShown = false;

function storageGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function storageSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }

// ---------- helpers ----------

const now = () => Date.now() + offset;
function secs(at) { return Math.max(0, Math.round((now() - at) / 1000)); }
function ago(at) {
  if (!at) return '';
  const x = secs(at);
  if (x < 5) return 'just now';
  if (x < 60) return x + 's ago';
  if (x < 3600) return Math.floor(x / 60) + ' min ago';
  if (x < 86400) return Math.floor(x / 3600) + ' h ago';
  return Math.floor(x / 86400) + ' d ago';
}
// A number from task data, or the fallback (the hub checks these, the UI does not rely on it).
function num(v, fallback) { const n = Number(v); return Number.isFinite(n) ? n : fallback; }
function pct(t) { return Math.max(0, Math.min(100, num(t.progress, 0) || 5)); }
function dur(x) {
  if (x < 60) return x + 's';
  if (x < 3600) return Math.floor(x / 60) + ' min';
  return Math.floor(x / 3600) + ' h ' + Math.floor((x % 3600) / 60) + ' min';
}
// Replace an element's HTML only when it changed (keeps focus and open dropdowns during re-renders).
function setHtml(el, html) {
  if (el._html === html) return;
  el._html = html;
  el.innerHTML = html;
}
function device(id) { return id && S ? (S.devices || []).find((d) => d.id === id) : null; }
function hhmm(ts) {
  const d = new Date(ts);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}
// null when the task's device can take commands, else the reason (used as the button title).
function blocked(t) {
  if (!t.deviceId) return 'Needs a device';
  const d = device(t.deviceId);
  if (!d) return 'Device removed';
  return d.online ? null : d.name + ' is offline';
}
function safeUrl(u) { return typeof u === 'string' && /^https:\/\//i.test(u); }
// What to say about a running task whose device stopped answering.
function offlineNote(t) {
  const d = device(t.deviceId);
  return t.waiting || (d ? d.name + ' went offline, still working locally' : 'Device removed');
}
function deviceOnline(id) { const d = device(id); return !!(d && d.online); }
function lockAttr(t) {
  const why = blocked(t);
  return why ? ' disabled title="' + esc(why) + '"' : '';
}
// The reset time as the runner's note words it (the hub's own "until" has a minute of margin added).
function limitTime(d) {
  const m = /resumes at (\d\d:\d\d)/.exec(d.limit.note || '');
  return m ? m[1] : d.limit.until ? hhmm(d.limit.until) : '';
}
function limitActive(d) { return !!d.limit && !(d.limit.until && d.limit.until <= now()); }
function folderDevice(f) { return f && f.deviceId ? device(f.deviceId) : null; }
function offlineText(d) { return 'Offline · ' + (d.lastSeenAt ? 'last seen ' + ago(d.lastSeenAt) : 'never connected'); }
function deviceOptions(selected) {
  const list = S.devices || [];
  if (!list.length) return '<option value="">No devices yet</option>';
  return list.map((d) => '<option value="' + esc(d.id) + '"' + (d.online ? '' : ' disabled') + (d.id === selected ? ' selected' : '') + '>' +
    esc(d.name + (d.online ? '' : ' (offline)')) + '</option>').join('');
}
// The picked device if it is still online, else the first online one.
function pickDevice(current) {
  const list = S.devices || [];
  const cur = list.find((d) => d.id === current && d.online);
  return (cur || list.find((d) => d.online) || list[0] || {}).id || null;
}
function folder(id) { return S.folders.find((f) => f.id === id); }
function board() { return S && S.boards.find((b) => b.id === ui.board); }
function task(id) { return S && S.tasks.find((t) => t.id === id); }
function lastEntry(t) { return t.log && t.log.length ? t.log[t.log.length - 1] : null; }
function lastWork(t) {
  for (let i = (t.log || []).length - 1; i >= 0; i--) if (!['You', 'Ask'].includes(t.log[i].kind)) return t.log[i];
  return lastEntry(t);
}

// live | ask | stuck | starting, or the plain status
function health(t) {
  if (t.status !== 'doing') return t.status;
  const d = device(t.deviceId);
  if (d && !d.online) return 'offline';
  if (t.question) return 'ask';
  if (!S.running.includes(t.id)) return 'starting';
  const last = t.lastActivityAt || t.startedAt;
  return (now() - last) / 1000 > S.config.stuckAfterSec ? 'stuck' : 'live';
}

function columnOf(t) { return t.status === 'failed' || t.status === 'paused' ? 'doing' : t.status; }

async function api(method, url, body) {
  const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  let data = {};
  try { data = await res.json(); } catch (e) { /* empty */ }
  if (res.status === 401 && url !== '/api/login') showLogin();
  if (!res.ok) throw Object.assign(new Error(data.error || 'Request failed (' + res.status + ')'), { status: res.status });
  return data;
}

function showError(el, msg) {
  el.textContent = msg || '';
  el.hidden = !msg;
}

// ---------- rendering ----------

function renderAll() {
  if (!S) return;
  if (!board() && S.boards.length) ui.board = S.boards[0].id;
  renderHeader();
  renderBoards();
  renderMain();
  if (ui.boardModal) renderBoardModal();
  if (ui.openTask) renderTaskModal();
}

function renderHeader() {
  const live = S.tasks.filter((t) => ['live', 'starting'].includes(health(t))).length;
  const asks = S.tasks.filter((t) => health(t) === 'ask').length;
  const stuck = S.tasks.filter((t) => health(t) === 'stuck').length;
  const review = S.tasks.filter((t) => t.status === 'review').length;
  const paused = S.tasks.filter((t) => t.status === 'paused').length;
  let html = '';
  if (asks) html += '<span class="badge purple">' + ICON.q + asks + (asks === 1 ? ' question' : ' questions') + ' waiting for you</span>';
  html += '<span class="badge green"><span class="dot' + (live ? ' live' : '') + '" style="background:#23894A"></span>' + live + (live === 1 ? ' agent' : ' agents') + ' working</span>';
  if (stuck) html += '<span class="badge orange"><span class="dot" style="background:#C2581F"></span>' + stuck + ' may be stuck</span>';
  if (paused) html += '<span class="badge amber">' + ICON.warn + paused + ' paused</span>';
  if (review) html += '<span class="badge grey">' + review + ' to review</span>';
  setHtml($('#header-badges'), html);
  const limited = (S.devices || []).filter(limitActive);
  setHtml($('#limit-banners'), limited.map((d) => '<div class="banner amber" role="status">' + ICON.warn + '<span>' + esc(d.name) + ': Claude limit reached, ' +
    (limitTime(d) ? 'resumes ' + limitTime(d) : 'checking again soon') + '</span></div>').join(''));
  const online = (S.devices || []).filter((d) => d.online).length;
  $('#devices-btn-text').textContent = 'Devices · ' + online + '/' + (S.devices || []).length + ' online';
  $('#logout-btn').hidden = !ui.passwordSet;
}

function renderBoards() {
  $('#board-count').textContent = 'Boards · ' + S.boards.length;
  $('#board-list').innerHTML = S.boards.map((b, i) => {
    const [bg, fg] = AVATARS[i % AVATARS.length];
    const open = S.tasks.filter((t) => t.boardId === b.id && t.status !== 'done').length;
    const asks = S.tasks.filter((t) => t.boardId === b.id && health(t) === 'ask').length;
    const names = b.folderIds.map((id) => (folder(id) || {}).name).filter(Boolean);
    const initial = (b.name.replace(/^board\s+/i, '').trim().charAt(0) || '?').toUpperCase();
    return '<button type="button" class="board-item' + (b.id === ui.board ? ' on' : '') + '" data-action="pick-board" data-id="' + b.id + '"' + (b.id === ui.board ? ' aria-current="page"' : '') + '>' +
      '<span class="avatar" style="background:' + bg + ';color:' + fg + '">' + esc(initial) + '</span>' +
      '<span class="board-text"><b>' + esc(b.name) + '</b><span>' + esc(names.length ? names.join(' · ') : 'No folders') + '</span></span>' +
      (asks ? '<span class="ask-count" title="Agent has a question">?' + asks + '</span>' : '') +
      '<span class="count">' + open + '</span></button>';
  }).join('');
}

function renderMain() {
  const b = board();
  $('#empty-state').hidden = !!b;
  $('#board-view').hidden = !b;
  if (!b) return;

  const tasks = S.tasks.filter((t) => t.boardId === b.id);
  const n = (k) => tasks.filter((t) => columnOf(t) === k).length;
  $('#board-name').textContent = b.name;
  $('#board-stats').textContent = n('queue') + ' queued · ' + n('doing') + ' in progress · ' + n('review') + ' awaiting review';

  // folder chips
  const chips = b.folderIds.map((id) => {
    const f = folder(id);
    if (!f) return '';
    const dev = folderDevice(f);
    return '<span class="fchip" title="' + esc(f.path) + '">' + ICON.folder + esc(f.name) +
      (f.slug ? ' <small>' + esc(f.slug) + '</small>' : ' <small>no GitHub remote</small>') +
      ' <small>' + esc(f.deviceRemoved ? 'device removed' : dev ? dev.name : f.deviceId ? 'device removed' : 'no device') + '</small>' +
      '<button type="button" data-action="disconnect-folder" data-id="' + f.id + '" aria-label="Disconnect folder ' + esc(f.name) + '">' + ICON.x + '</button></span>';
  }).join('');
  $('#board-folders').innerHTML = chips || '<span class="warn-chip">No folders connected. Add at least one so agents can work.</span>';

  $('#folder-panel').hidden = !ui.folderPanel;
  $('#folder-panel-btn').setAttribute('aria-expanded', String(ui.folderPanel));
  const others = S.folders.filter((f) => !b.folderIds.includes(f.id));
  ui.folderDevice = pickDevice(ui.folderDevice);
  setHtml($('#folder-device'), deviceOptions(ui.folderDevice));
  $('#folder-device').disabled = !(S.devices || []).length;
  const folderOk = deviceOnline(ui.folderDevice);
  $('#folder-input').disabled = !folderOk;
  $('#folder-panel form button').disabled = !folderOk;
  $('#folder-nodevice').hidden = !!(S.devices || []).length;
  $('#folder-suggestions').innerHTML = others.length
    ? '<span class="small muted">Or reuse a folder you already added:</span>' + others.map((f) =>
      '<button type="button" class="suggest" data-action="connect-existing" data-id="' + f.id + '">' + ICON.plus + esc(f.name) + '</button>').join('')
    : '';

  // composer pills
  for (const id of Array.from(ui.targets)) if (!b.folderIds.includes(id)) ui.targets.delete(id);
  $('#target-pills').innerHTML = b.folderIds.map((id) => {
    const f = folder(id);
    if (!f) return '';
    const on = ui.targets.has(id);
    const dev = folderDevice(f);
    return '<button type="button" class="pill' + (on ? ' on' : '') + '" aria-pressed="' + on + '" data-action="toggle-target" data-id="' + id + '"' +
      (dev ? ' title="' + esc(dev.name) + '"' : '') + '>' + esc(f.name) + '</button>';
  }).join('');
  $('#target-hint').textContent = ui.targets.size ? '' : '(all)';
  $('#model-pills').innerHTML = MODELS.map(([k, label]) =>
    '<button type="button" class="pill round' + (ui.model === k ? ' on' : '') + '" aria-pressed="' + (ui.model === k) + '" data-action="pick-model" data-id="' + k + '">' + label + '</button>').join('');

  renderColumns();
}

function renderColumns() {
  const b = board();
  if (!b) return;
  const tasks = S.tasks.filter((t) => t.boardId === b.id);
  if (!COLUMNS.some((c) => c.key === ui.tab)) ui.tab = COLUMNS[0].key;
  setHtml($('#col-tabs'), COLUMNS.map((c) => {
    const on = c.key === ui.tab;
    const count = tasks.filter((t) => columnOf(t) === c.key).length;
    return '<button type="button" role="tab" class="col-tab' + (on ? ' on' : '') + '" aria-selected="' + on + '" data-action="pick-tab" data-id="' + c.key + '"><span class="dot" style="background:' + c.dot + '"></span>' + c.short + '<span class="n">' + count + '</span></button>';
  }).join(''));
  $('#columns').dataset.tab = ui.tab;
  $('#columns').innerHTML = COLUMNS.map((c) => {
    let list = tasks.filter((t) => columnOf(t) === c.key);
    // In "Agent working", what needs the owner comes first: questions, then stops, then live work.
    const rank = { ask: 0, failed: 1, stuck: 2, offline: 3, live: 4, starting: 4, paused: 5 };
    list = c.key === 'done' ? list.sort((x, y) => (y.doneAt || 0) - (x.doneAt || 0))
      : c.key === 'doing' ? list.sort((x, y) => ((rank[health(x)] ?? 9) - (rank[health(y)] ?? 9)) || x.createdAt - y.createdAt)
      : list.sort((x, y) => x.createdAt - y.createdAt);
    return '<div class="column' + (c.key === ui.tab ? ' current' : '') + '"><div class="col-head"><span class="dot" style="background:' + c.dot + '"></span><h2>' + c.label + '</h2><span class="n">' + list.length + '</span></div>' +
      (list.length ? list.map(card).join('') : '<p class="empty-col">No tasks yet</p>') + '</div>';
  }).join('');
}

function folderTags(t) {
  const d = device(t.deviceId);
  return (t.folderIds || []).map((id) => '<span class="tag">' + esc((folder(id) || { name: '?' }).name) + '</span>').join('') +
    (d ? '<span class="tag dev">' + esc(d.name) + '</span>' : '');
}
function pauseText(t) {
  const p = t.pause || {};
  if (p.kind === 'network') return 'Reconnecting';
  const d = device(t.deviceId);
  if (p.kind === 'limit') return p.note || (d ? 'Claude limit reached on ' + d.name + (p.until ? ', resumes at ' + hhmm(p.until) : '') : 'Claude limit reached');
  return p.note || 'Paused';
}

function card(t) {
  const h = health(t);
  const last = lastWork(t);
  let box = '';
  if (h === 'ask') {
    box = '<span class="mini ask-box"><span class="mini-head"><span class="mini-title ask-c">' + ICON.q + 'Needs your answer</span><span class="small">' + ago(t.question.at) + '</span></span>' +
      '<span class="mini-text">' + esc(t.question.text) + '</span><span class="mini-title ask-c" style="font-weight:600">Agent paused · click to answer</span></span>';
  } else if (h === 'live' || h === 'starting') {
    box = '<span class="mini live-box"><span class="mini-head"><span class="mini-title green-c"><span class="dot live" style="width:7px;height:7px;background:#23894A"></span>' +
      (h === 'starting' ? 'Starting…' : 'Live · step ' + t.log.length) + '</span><span class="small">' + ago(t.lastActivityAt) + '</span></span>' +
      (last ? '<span class="mini-text">' + esc(last.text) + '</span>' + (last.mono ? '<span class="mini-mono">' + esc(last.mono) + '</span>' : '') : '') +
      '<span class="bar"><span style="width:' + pct(t) + '%"></span></span></span>';
  } else if (h === 'stuck') {
    box = '<span class="mini stuck-box"><span class="mini-title orange-c">' + ICON.warn + 'No activity for ' + dur(secs(t.lastActivityAt)) + '</span>' +
      (last ? '<span class="mini-text">Last step: ' + esc(last.text) + '</span>' : '') + '</span>';
  } else if (h === 'offline') {
    box = '<span class="mini wait-box"><span class="mini-title">' + ICON.warn + esc(offlineNote(t)) + '</span>' + (last ? '<span class="mini-text">Last step: ' + esc(last.text) + '</span>' : '') + '</span>';
  } else if (h === 'paused') {
    const lim = !t.pause || t.pause.kind === 'limit';
    box = '<span class="mini pause-box"><span class="mini-title amber-c">' + ICON.warn + (lim ? 'Paused: usage limit' : 'Paused') + '</span><span class="mini-text">' + esc(pauseText(t)) + '</span></span>';
  } else if (h === 'failed') {
    box = '<span class="mini fail-box"><span class="mini-title red-c">' + ICON.warn + 'Agent stopped</span><span class="mini-text">' + esc(t.error || '') + '</span></span>';
  }

  let note = '';
  if (t.status === 'queue') note = t.hold ? 'On hold. Click Start when ready.' : t.waiting ? '' : 'Waiting for a free agent';
  if (t.status === 'review') {
    const prs = (t.worktrees || []).filter((w) => safeUrl(w.prUrl) || safeUrl(w.compareUrl)).length;
    const errs = (t.worktrees || []).filter((w) => w.error).length;
    note = errs ? errs + ' repo could not be pushed. Open for details' : prs ? prs + (prs === 1 ? ' branch' : ' branches') + ' on GitHub, ready for your review' : 'Finished. Open to review';
  }
  if (t.status === 'done') note = 'Done ' + ago(t.doneAt);

  let action = '';
  const lk = lockAttr(t);
  if (t.status === 'queue') action = '<button type="button" class="link-btn" data-action="task-start" data-id="' + t.id + '"' + lk + '>Start</button>';
  if (t.status === 'review') action = '<button type="button" class="link-btn" data-action="task-approve" data-id="' + t.id + '"' + lk + '>Approve</button>';
  if (t.status === 'failed') action = '<button type="button" class="link-btn" data-action="task-retry" data-id="' + t.id + '"' + lk + '>Retry</button>';
  if (t.status === 'paused' && t.pause && t.pause.kind === 'limit') action = '<button type="button" class="link-btn" data-action="task-resume" data-id="' + t.id + '"' + lk + '>Resume now</button>';

  const cls = h === 'ask' ? ' ask' : h === 'stuck' ? ' stuck' : h === 'failed' ? ' failed' : h === 'paused' ? ' paused' : '';
  return '<article class="card' + cls + '">' +
    '<button type="button" class="card-main" data-action="open-task" data-id="' + t.id + '" aria-haspopup="dialog" aria-label="Open activity for ' + esc(t.key + ': ' + t.title) + '">' +
    '<span class="card-top"><span class="card-title">' + esc(t.title) + '</span><span class="card-key">' + esc(t.key) + '</span></span>' +
    (t.waiting && h !== 'offline' ? '<span class="card-wait">' + esc(t.waiting) + '</span>' : '') +
    '<span class="chip-row" style="gap:4px">' + modelTag(t) + folderTags(t) + '</span>' +
    box + (note ? '<span class="card-note">' + esc(note) + '</span>' : '') + '</button>' +
    '<div class="card-foot"><span class="steps">' + ICON.list + updates((t.log || []).length) + '</span>' + action + '</div></article>';
}

// Every task runs on Claude Code, so only a non-default model is worth a tag.
function modelTag(t) {
  return t.model && t.model !== 'default' ? '<span class="tag agent">' + esc(t.model[0].toUpperCase() + t.model.slice(1)) + '</span>' : '';
}
function updates(n) {
  return n + (n === 1 ? ' update' : ' updates');
}

// ---------- board modal ----------

function renderBoardModal() {
  const opts = S.folders.map((f) => {
    const on = ui.modalFolders.has(f.id);
    const used = S.boards.filter((b) => b.folderIds.includes(f.id)).map((b) => b.name);
    return '<button type="button" class="option' + (on ? ' on' : '') + '" role="checkbox" aria-checked="' + on + '" data-action="toggle-modal-folder" data-id="' + f.id + '">' +
      '<span class="checkbox">' + (on ? ICON.check : '') + '</span>' + ICON.folder +
      '<span class="option-text"><b>' + esc(f.name) + '</b><span>' + esc((f.slug || f.path) + (folderDevice(f) ? ' · ' + folderDevice(f).name : '') + (used.length ? ' · used in ' + used.join(', ') : '')) + '</span></span></button>';
  }).join('');
  ui.modalDevice = pickDevice(ui.modalDevice);
  setHtml($('#modal-folder-device'), deviceOptions(ui.modalDevice));
  $('#modal-folder-device').disabled = !(S.devices || []).length;
  const modalOk = deviceOnline(ui.modalDevice);
  $('#modal-folder-input').disabled = !modalOk;
  $('#modal-folder-btn').disabled = !modalOk;
  $('#board-folder-options').innerHTML = opts || '<p class="small muted" style="margin:0">No folders yet. Add one below: a local folder that is a git repo, or a GitHub URL to clone.</p>';
  updateBoardHint();
}

function updateBoardHint() {
  const nameOk = $('#board-name-input').value.trim().length > 0;
  const n = ui.modalFolders.size;
  const hint = $('#board-modal-hint');
  let msg = n + ' folder' + (n === 1 ? '' : 's') + ' selected';
  if (!nameOk && !n) msg = 'Add a name and pick a folder';
  else if (!nameOk) msg = 'Add a board name';
  else if (!n) msg = 'Pick at least one folder';
  const mixed = new Set(Array.from(ui.modalFolders).map((id) => (folder(id) || {}).deviceId)).size > 1;
  if (mixed) msg = 'Pick folders from one device';
  hint.textContent = msg;
  hint.className = nameOk && n && !mixed ? 'hint-ok' : 'hint-warn';
  $('#create-board-btn').disabled = !(nameOk && n) || mixed || ui.busy;
}

function openBoardModal() {
  ui.boardModal = true;
  ui.modalFolders = new Set();
  $('#board-name-input').value = '';
  $('#modal-folder-input').value = '';
  ui.modalDevice = null;
  $('#modal-folder-device')._html = null; // force the select to re-render with the device we pick now
  showError($('#modal-folder-error'), '');
  $('#board-modal').hidden = false;
  renderBoardModal();
  setTimeout(() => $('#board-name-input').focus(), 0);
}

function closeBoardModal() {
  ui.boardModal = false;
  $('#board-modal').hidden = true;
}

// ---------- task modal ----------

function openTask(id) {
  ui.openTask = id;
  $('#answer-input').value = '';
  $('#changes-input').value = '';
  showError($('#tm-error'), '');
  $('#task-modal').hidden = false;
  renderTaskModal();
}

function closeTask() {
  ui.openTask = null;
  $('#task-modal').hidden = true;
}

function renderTaskModal() {
  const t = task(ui.openTask);
  if (!t) return closeTask();
  const h = health(t);
  const st = STATUS[t.status] || STATUS.queue;
  const last = lastWork(t);

  $('#tm-meta').innerHTML = '<span class="small muted">' + esc(t.key) + '</span><span class="status-pill" style="background:' + st[1] + ';color:' + st[2] + '">' + st[0] + '</span>';
  $('#tm-title').textContent = t.title;
  // An offline "doing" task already says it in the status box below.
  $('#tm-waiting').textContent = t.waiting || '';
  $('#tm-waiting').hidden = !t.waiting || h === 'offline';
  const lk = lockAttr(t);
  const lkOn = !!blocked(t);
  const lkTitle = blocked(t) || '';
  $('#tm-folders').innerHTML = modelTag(t) + folderTags(t) +
    (t.branch ? '<span class="tag" style="font-family:var(--mono)">' + esc(t.branch) + '</span>' : '');

  // question
  const q = t.question;
  $('#tm-question').hidden = !q;
  if (q) {
    $('#tm-q-when').textContent = 'Asked ' + ago(q.at) + ' · agent paused';
    $('#tm-q-text').textContent = q.text;
    $('#tm-q-why').textContent = q.why || '';
    $('#tm-q-why').hidden = !q.why;
    const optsHtml = (Array.isArray(q.options) ? q.options : []).map((o, i) => '<button type="button" class="q-option" data-action="answer-option" data-i="' + i + '">' + esc(o) + '</button>').join('');
    if ($('#tm-q-options').dataset.qid !== q.id) {
      $('#tm-q-options').innerHTML = optsHtml;
      $('#tm-q-options').dataset.qid = q.id;
    }
    for (const b of $('#tm-q-options').querySelectorAll('button')) { b.disabled = lkOn; b.title = lkTitle; }
  }

  // status box
  let box = '';
  const runFor = t.startedAt ? dur(secs(t.startedAt)) : '';
  if (h === 'live' || h === 'starting') {
    box = '<div class="box live-b"><div class="box-head"><span class="box-title green-c"><span class="dot live" style="width:9px;height:9px;background:#23894A"></span>' +
      (h === 'starting' ? 'Agent is starting' : 'Agent is active') + '</span><span class="small">Last update ' + ago(t.lastActivityAt) + ' · running ' + runFor + '</span></div>' +
      (last ? '<div><div class="now-label">Right now</div><div class="now-text">' + esc(last.text) + '</div>' + (last.mono ? '<div class="mono">' + esc(last.mono) + '</div>' : '') + '</div>' : '') +
      '<div class="progress-row"><span class="bar"><span style="width:' + pct(t) + '%"></span></span><span class="small green-c" style="font-weight:600">' + pct(t) + '%</span></div></div>';
  } else if (h === 'stuck') {
    box = '<div class="box stuck-b"><span class="box-title orange-c">' + ICON.warn + 'May be stuck: no activity for ' + dur(secs(t.lastActivityAt)) + '</span>' +
      '<p>The last thing the agent did was <strong>' + esc(last ? last.text : 'start') + '</strong>. It has not reported anything since.</p>' +
      '<div class="chip-row"><button type="button" class="btn-dark" data-action="task-nudge" data-id="' + t.id + '"' + lk + '>Nudge agent</button>' +
      '<button type="button" class="btn-light" data-action="task-requeue" data-id="' + t.id + '"' + lk + '>Move back to queue</button></div></div>';
  } else if (h === 'offline') {
    box = '<div class="box wait-b"><span class="box-title">' + ICON.warn + esc(offlineNote(t)) + '</span>' +
      '<p>The agent keeps going on the device. This page catches up when it reconnects.' + (last ? ' Last step seen: <strong>' + esc(last.text) + '</strong>.' : '') + '</p></div>';
  } else if (h === 'paused') {
    const lim = !t.pause || t.pause.kind === 'limit';
    box = '<div class="box pause-b"><span class="box-title amber-c">' + ICON.warn + (lim ? 'Paused: usage limit' : 'Paused') + '</span><p>' + esc(pauseText(t)) + '</p>' +
      '<div class="chip-row">' + (lim ? '<button type="button" class="btn-dark" data-action="task-resume" data-id="' + t.id + '"' + lk + '>Resume now</button>' : '') +
        '<button type="button" class="btn-light" data-action="task-requeue" data-id="' + t.id + '"' + lk + '>Move back to queue</button></div></div>';
  } else if (h === 'failed') {
    box = '<div class="box fail-b"><span class="box-title red-c">' + ICON.warn + 'The agent stopped</span><p class="mono">' + esc(t.error || '') + '</p>' +
      '<div class="chip-row"><button type="button" class="btn-dark" data-action="task-retry" data-id="' + t.id + '"' + lk + '>Retry</button></div></div>';
  } else if (h === 'queue') {
    const slots = num((device(t.deviceId) || {}).maxConcurrent, 0);
    box = '<div class="box"><p>' + (t.hold ? 'On hold. ' : 'Waiting for a free agent slot' + (slots ? ' (' + slots + ' at a time on ' + esc(device(t.deviceId).name) + ')' : '') + '. ') + 'Activity shows up here as soon as Claude Code picks this task up.</p>' +
      '<div class="chip-row"><button type="button" class="btn-dark" data-action="task-start" data-id="' + t.id + '"' + lk + '>Start now</button></div></div>';
  } else if (h === 'review' || h === 'done') {
    const rows = (t.worktrees || []).map((w) => {
      let right = '';
      if (w.merged) right = '<span class="green-c small" style="font-weight:600">Merged</span>';
      else if (w.prUrl) right = safeUrl(w.prUrl) ? '<a href="' + esc(w.prUrl) + '" target="_blank" rel="noopener">Pull request #' + esc(w.prNumber) + '</a>' : '<span class="small muted">Pull request #' + esc(w.prNumber) + '</span>';
      else if (w.compareUrl) right = safeUrl(w.compareUrl) ? '<a href="' + esc(w.compareUrl) + '" target="_blank" rel="noopener">Create pull request</a>' : '<span class="small muted">Pull request not available</span>';
      else if (w.error) right = '<span class="red-c small">' + esc(w.error) + '</span>';
      else if (!w.committed) right = '<span class="small muted">No changes</span>';
      else right = '<span class="small muted">Committed locally</span>';
      return '<div class="pr-row"><span style="font-weight:600">' + esc(w.label) + '</span>' + right + '</div>';
    }).join('');
    box = '<div class="box"><span class="box-title">' + (h === 'review' ? 'Claude Code finished. Check the changes, then approve' : 'Done') + '</span>' +
      (t.summary ? '<pre class="summary">' + esc(t.summary) + '</pre>' : '') +
      (rows ? '<div class="pr-list">' + rows + '</div>' : '') +
      (h === 'review' ? '<div class="chip-row"><button type="button" class="btn-primary" data-action="task-approve" data-id="' + t.id + '"' + lk + '>Approve</button>' +
        '<span class="small muted">The device merges the pull request if it has a GitHub token.</span></div>' : '') +
      '</div>';
  }
  $('#tm-status').innerHTML = box;
  $('#tm-review').hidden = t.status !== 'review';
  for (const sel of ['#tm-review button', '#tm-q-form button']) for (const b of document.querySelectorAll(sel)) { b.disabled = lkOn; b.title = lkTitle; }

  // plan
  const todos = t.todos || [];
  $('#tm-plan').innerHTML = todos.length
    ? '<h3 class="eyebrow">Plan · ' + todos.filter((x) => x.status === 'completed').length + ' of ' + todos.length + ' done</h3><div class="list-box">' +
      todos.map((x) => '<div class="todo ' + esc(x.status) + '"><span>' + (x.status === 'completed' ? '✓' : x.status === 'in_progress' ? '▸' : '○') + '</span><span>' + esc(x.text) + '</span></div>').join('') + '</div>'
    : '';

  // files changed
  const files = {};
  for (const e of t.log || []) {
    if (e.kind === 'Edit' && e.mono && e.add != null) {
      const f = files[e.mono] || (files[e.mono] = { add: 0, del: 0 });
      f.add += num(e.add, 0);
      f.del += num(e.del, 0);
    }
  }
  const paths = Object.keys(files);
  $('#tm-files').innerHTML = paths.length
    ? '<h3 class="eyebrow">Files changed · ' + paths.length + '</h3><div class="list-box">' + paths.map((p) =>
      '<div class="list-row"><span class="mono">' + esc(p) + '</span><span style="flex:0 0 auto"><span class="diff-add">+' + files[p].add + '</span> <span class="diff-del">−' + files[p].del + '</span></span></div>').join('') + '</div>'
    : '';

  // log
  const log = (t.log || []).slice().reverse();
  $('#tm-log-title').textContent = 'Activity log · ' + updates(log.length);
  $('#tm-log').innerHTML = log.map((e) => {
    const k = KIND[e.kind] || KIND.Read;
    return '<li class="ev"><div class="ev-rail"><span class="ev-dot" style="border-color:' + k[2] + '"></span><span class="ev-line"></span></div><div class="ev-body">' +
      '<div class="ev-top"><span class="kind" style="background:' + k[0] + ';color:' + k[1] + '">' + esc(e.kind) + '</span><span class="ev-time">' + ago(e.at) + '</span></div>' +
      '<span class="ev-text">' + esc(e.text) + '</span>' +
      (e.mono ? '<span class="ev-mono">' + linkify(e.mono) + '</span>' : '') +
      (e.add != null ? '<span><span class="diff-add">+' + num(e.add, 0) + '</span> <span class="diff-del">−' + num(e.del, 0) + '</span></span>' : '') +
      '</div></li>';
  }).join('');

  const cost = num(t.costUsd, 0);
  $('#tm-foot-info').textContent = 'Created ' + ago(t.createdAt) + (cost ? ' · API cost so far $' + cost.toFixed(2) : '');
}

function linkify(s) {
  const e = esc(s);
  return /^https:\/\/github\.com\//.test(s) ? '<a href="' + e + '" target="_blank" rel="noopener">' + e + '</a>' : e;
}

// ---------- actions ----------

async function run(fn, errEl) {
  if (ui.busy) return;
  ui.busy = true;
  if (errEl) showError(errEl, '');
  try {
    await fn();
  } catch (e) {
    if (e.status === 401) { /* the login screen is already showing */ } else if (errEl) showError(errEl, e.message);
    else alert(e.message);
  } finally {
    ui.busy = false;
    if (ui.boardModal) updateBoardHint();
  }
}

// Asks the chosen device's runner to inspect or clone the folder (can take minutes while cloning).
async function addFolderFrom(input, errEl, btn, deviceId) {
  const value = input.value.trim();
  if (!deviceId) return showError(errEl, 'Add a device first');
  if (!deviceOnline(deviceId)) return showError(errEl, (device(deviceId) || { name: 'The device' }).name + ' is offline');
  if (!value) return showError(errEl, 'Enter a folder path or a GitHub URL');
  const label = btn.textContent;
  btn.textContent = /^(https?:|git@)/i.test(value) ? 'Cloning…' : 'Checking…';
  btn.disabled = true;
  for (const el of document.querySelectorAll('#folder-device, #modal-folder-device')) el.disabled = true;
  try {
    showError(errEl, '');
    const { folder: f } = await api('POST', '/api/folders', { deviceId, input: value });
    input.value = '';
    return f;
  } catch (e) {
    showError(errEl, e.message);
    return null;
  } finally {
    btn.textContent = label;
    btn.disabled = false;
    if (S) renderAll();
  }
}

// ---------- devices panel ----------

function pairLeft() { return ui.pair ? Math.max(0, Math.round((ui.pair.expiresAt - now()) / 1000)) : 0; }
function pairCountdown() {
  const left = pairLeft();
  return left ? 'Expires in ' + Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0') : 'This code has expired. Generate a new one.';
}

function renderDevices() {
  if (!ui.devicesPanel || !S) return;
  const list = S.devices || [];
  setHtml($('#device-list'), list.length ? list.map((d) => {
    const lim = limitActive(d);
    return '<div class="device-row"><span class="dot" style="background:' + (d.online ? '#23894A' : '#8A8E96') + '" aria-hidden="true"></span>' +
      '<div class="device-info"><b>' + esc(d.name) + '</b><span class="small muted">' + (d.online ? 'Online' : esc(offlineText(d))) +
      ' · ' + d.running + ' running' + (d.claudeOk === false ? ' · Claude is not available on this device' : '') + '</span>' +
      (lim ? '<span class="small amber-c">Claude limit reached' + (limitTime(d) ? ', resumes ' + limitTime(d) : ', checking again soon') + '</span>' : '') + '</div>' +
      moveSelect(d, list) +
      '<button type="button" class="btn-text danger" data-action="remove-device" data-id="' + esc(d.id) + '" aria-label="Remove ' + esc(d.name) + '">Remove</button></div>';
  }).join('') : '<p class="muted" style="margin:0">No devices yet. Add one to start running tasks.</p>');
  if (ui.pair && (S.devices || []).some((d) => !ui.pairIds.has(d.id))) ui.pair = null; // the device paired: done
  $('#pair-box').hidden = !ui.pair;
  if (ui.pair) {
    $('#pair-code').textContent = pairLeft() ? ui.pair.code : 'Expired';
    $('#pair-count').textContent = pairCountdown();
  }
  $('#add-device-btn').textContent = ui.pair ? 'New code' : 'Add device';
}

// An offline device can hand its folders and tasks to another device (e.g. after a reinstall paired
// as a new device). Removed devices do it with POST /api/devices/<id>/move-to.
function moveSelect(d, list) {
  const others = list.filter((x) => x.id !== d.id);
  if (d.online || !others.length) return '';
  return '<select class="move-select" data-move-from="' + esc(d.id) + '" aria-label="Move the folders and tasks of ' + esc(d.name) + ' to another device">' +
    '<option value="">Move to…</option>' + others.map((x) => '<option value="' + esc(x.id) + '">' + esc(x.name) + '</option>').join('') + '</select>';
}

function openDevices() {
  ui.devicesPanel = true;
  showError($('#devices-error'), '');
  $('#devices-modal').hidden = false;
  renderDevices();
}
function closeDevices() {
  ui.devicesPanel = false;
  ui.pair = null;
  $('#devices-modal').hidden = true;
}

// ---------- login ----------

function showLogin(msg) {
  if (es) { es.close(); es = null; }
  S = null;
  ui.openTask = null;
  ui.boardModal = false;
  ui.devicesPanel = false;
  ui.pair = null;
  for (const id of ['task-modal', 'board-modal', 'devices-modal']) $('#' + id).hidden = true;
  loginShown = true;
  $('#login').hidden = false;
  $('.page').hidden = true;
  showError($('#login-error'), msg || '');
  $('#login-password').value = '';
  setTimeout(() => $('#login-password').focus(), 0);
}

function hideLogin() {
  loginShown = false;
  $('#login').hidden = true;
  $('.page').hidden = false;
}

const actions = {
  'toggle-menu': () => setMenu(!ui.menu),
  'pick-tab': (el) => { ui.tab = el.dataset.id; storageSet('tp.tab', ui.tab); renderColumns(); },
  'pick-board': (el) => { setMenu(false); ui.board = el.dataset.id; ui.targets.clear(); ui.folderPanel = false; storageSet('tp.board', ui.board); renderAll(); },
  'open-board-modal': () => { setMenu(false); openBoardModal(); },
  'close-board-modal': () => closeBoardModal(),
  'toggle-modal-folder': (el) => {
    const id = el.dataset.id;
    if (ui.modalFolders.has(id)) ui.modalFolders.delete(id); else ui.modalFolders.add(id);
    renderBoardModal();
  },
  'create-board': () => run(async () => {
    const { board: b } = await api('POST', '/api/boards', { name: $('#board-name-input').value, folderIds: Array.from(ui.modalFolders) });
    ui.board = b.id;
    storageSet('tp.board', b.id);
    closeBoardModal();
  }, $('#modal-folder-error')),
  'delete-board': () => {
    const b = board();
    if (!b || !confirm('Delete board "' + b.name + '" and its tasks? Branches already pushed to GitHub stay there.')) return;
    run(() => api('DELETE', '/api/boards/' + b.id));
  },
  'toggle-folder-panel': () => {
    ui.folderPanel = !ui.folderPanel;
    renderMain();
    if (ui.folderPanel) $('#folder-input').focus();
  },
  'connect-existing': (el) => {
    const b = board();
    run(() => api('PATCH', '/api/boards/' + b.id, { folderIds: b.folderIds.concat(el.dataset.id) }), $('#folder-error'));
  },
  'disconnect-folder': (el) => {
    const b = board();
    run(() => api('PATCH', '/api/boards/' + b.id, { folderIds: b.folderIds.filter((id) => id !== el.dataset.id) }));
  },
  'toggle-target': (el) => {
    const id = el.dataset.id;
    if (ui.targets.has(id)) ui.targets.delete(id); else ui.targets.add(id);
    renderMain();
  },
  'pick-model': (el) => { ui.model = el.dataset.id; storageSet('tp.model', ui.model); renderMain(); },
  'send-task': () => run(async () => {
    const title = $('#task-input').value.trim();
    if (!title) throw new Error('Describe the task first');
    const b = board();
    const ids = ui.targets.size ? Array.from(ui.targets) : b.folderIds;
    if (new Set(ids.map((id) => (folder(id) || {}).deviceId)).size > 1) throw new Error('Pick folders from one device');
    await api('POST', '/api/tasks', { boardId: ui.board, title, folderIds: Array.from(ui.targets), model: ui.model });
    $('#task-input').value = '';
    ui.targets.clear();
  }, $('#composer-error')),
  'open-devices': () => openDevices(),
  'close-devices': () => closeDevices(),
  'add-device': () => run(async () => {
    ui.pair = await api('POST', '/api/devices/pair-code');
    ui.pairIds = new Set((S.devices || []).map((d) => d.id));
    renderDevices();
  }, $('#devices-error')),
  'remove-device': (el) => {
    const d = device(el.dataset.id);
    if (!d || !confirm('Remove ' + d.name + '? Its folders and tasks stay here but can no longer run until you pair a device again.')) return;
    run(() => api('DELETE', '/api/devices/' + encodeURIComponent(d.id)), $('#devices-error'));
  },
  logout: async () => {
    try { await api('POST', '/api/logout'); } catch (e) { /* ignore */ }
    showLogin();
  },
  'open-task': (el) => openTask(el.dataset.id),
  'close-task': () => closeTask(),
  'task-start': (el) => run(() => api('POST', '/api/tasks/' + el.dataset.id + '/start'), ui.openTask ? $('#tm-error') : null),
  'task-retry': (el) => run(() => api('POST', '/api/tasks/' + el.dataset.id + '/retry'), ui.openTask ? $('#tm-error') : null),
  'task-resume': (el) => run(() => api('POST', '/api/tasks/' + el.dataset.id + '/resume'), ui.openTask ? $('#tm-error') : null),
  'task-nudge': (el) => run(() => api('POST', '/api/tasks/' + el.dataset.id + '/nudge'), $('#tm-error')),
  'task-requeue': (el) => run(() => api('POST', '/api/tasks/' + el.dataset.id + '/requeue'), $('#tm-error')),
  'task-approve': (el) => run(() => api('POST', '/api/tasks/' + el.dataset.id + '/approve'), ui.openTask ? $('#tm-error') : null),
  'answer-option': (el) => {
    const t = task(ui.openTask);
    if (!t || !t.question) return;
    const text = String((Array.isArray(t.question.options) ? t.question.options : [])[Number(el.dataset.i)] || '');
    if (!text) return;
    run(() => api('POST', '/api/tasks/' + t.id + '/answer', { text }), $('#tm-error'));
  },
  'send-changes': () => {
    const t = task(ui.openTask);
    const text = $('#changes-input').value.trim();
    run(async () => {
      if (!text) throw new Error('Describe the changes first');
      await api('POST', '/api/tasks/' + t.id + '/changes', { text });
      $('#changes-input').value = '';
    }, $('#tm-error'));
  },
  'delete-task': () => {
    const t = task(ui.openTask);
    if (!t || !confirm('Delete task ' + t.key + '? A running agent is stopped. Branches already pushed to GitHub stay there.')) return;
    run(async () => { await api('DELETE', '/api/tasks/' + t.id); closeTask(); }, $('#tm-error'));
  }
};

function setMenu(open) {
  ui.menu = open;
  document.body.classList.toggle('menu-open', open);
  $('#menu-btn').setAttribute('aria-expanded', String(open));
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el || !actions[el.dataset.action]) return;
  e.preventDefault();
  actions[el.dataset.action](el);
});

document.addEventListener('submit', async (e) => {
  const form = e.target.closest('[data-form]');
  if (!form) return;
  e.preventDefault();
  const kind = form.dataset.form;
  if (kind === 'connect-folder') {
    const f = await addFolderFrom($('#folder-input'), $('#folder-error'), form.querySelector('button'), ui.folderDevice);
    const b = board();
    if (f && b && !b.folderIds.includes(f.id)) run(() => api('PATCH', '/api/boards/' + b.id, { folderIds: b.folderIds.concat(f.id) }), $('#folder-error'));
  } else if (kind === 'modal-folder') {
    const f = await addFolderFrom($('#modal-folder-input'), $('#modal-folder-error'), $('#modal-folder-btn'), ui.modalDevice);
    if (f) { ui.modalFolders.add(f.id); renderBoardModal(); }
  } else if (kind === 'login') {
    const password = $('#login-password').value;
    try {
      await api('POST', '/api/login', { password });
      hideLogin();
      connect();
    } catch (err) {
      showError($('#login-error'), err.message);
    }
  } else if (kind === 'answer') {
    const t = task(ui.openTask);
    const text = $('#answer-input').value.trim();
    if (!t || !text) return;
    run(async () => { await api('POST', '/api/tasks/' + t.id + '/answer', { text }); $('#answer-input').value = ''; }, $('#tm-error'));
  }
});

$('#board-name-input').addEventListener('input', updateBoardHint);
$('#device-list').addEventListener('change', (e) => {
  const sel = e.target.closest('select[data-move-from]');
  if (!sel || !sel.value) return;
  const from = device(sel.dataset.moveFrom);
  const to = device(sel.value);
  sel.value = '';
  if (!from || !to || !confirm('Move every folder and task of ' + from.name + ' to ' + to.name + '? Tasks running on ' + from.name + ' stop; Retry runs them on ' + to.name + '.')) return;
  run(() => api('POST', '/api/devices/' + encodeURIComponent(from.id) + '/move-to', { targetDeviceId: to.id }), $('#devices-error'));
});
// Invalidate the setHtml cache so the next render rewrites the select from ui.* again.
$('#folder-device').addEventListener('change', (e) => { ui.folderDevice = e.target.value; e.target._html = null; renderMain(); });
$('#modal-folder-device').addEventListener('change', (e) => { ui.modalDevice = e.target.value; e.target._html = null; renderBoardModal(); });
$('#task-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) actions['send-task']();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (ui.menu) setMenu(false);
  else if (ui.openTask) closeTask();
  else if (ui.devicesPanel) closeDevices();
  else if (ui.boardModal) closeBoardModal();
});

// ---------- live connection ----------

function applyState(next) {
  S = next;
  offset = S.now - Date.now();
  renderAll();
  renderDevices();
}

function connect() {
  if (es) es.close();
  const src = new EventSource('/api/events');
  es = src;
  src.addEventListener('state', (e) => {
    $('#conn-banner').hidden = true;
    applyState(JSON.parse(e.data));
  });
  // EventSource cannot read the status code, so ask /api/me whether the session is still valid.
  src.onerror = async () => {
    if (es !== src) return;
    $('#conn-banner').hidden = false;
    try {
      const me = await fetch('/api/me').then((r) => r.json());
      if (es !== src) return;
      if (me.passwordSet && !me.authed) return showLogin();
    } catch (e) { /* hub unreachable: keep retrying */ }
    // A failed response closes the stream for good; reopen it ourselves.
    if (src.readyState === 2) setTimeout(() => { if (es === src && !loginShown) connect(); }, 2000);
  };
}

async function start() {
  try {
    const me = await fetch('/api/me').then((r) => r.json());
    ui.passwordSet = !!me.passwordSet;
    if (me.passwordSet && !me.authed) return showLogin();
  } catch (e) { /* hub unreachable: the connection banner shows */ }
  connect();
}

// Refresh relative times and stuck detection every second (no inputs are re-rendered here).
setInterval(() => {
  if (!S) return;
  renderHeader();
  renderBoards();
  if (board()) renderColumns();
  if (ui.openTask) renderTaskModal();
  renderDevices();
}, 1000);

start();
