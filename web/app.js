'use strict';
/* Taskpilot web UI. Server state arrives over /api/events; everything here is rendering + actions. */

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const ICON = {
  folder: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" style="color:var(--blue)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  x: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  plus: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  list: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>',
  warn: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/></svg>',
  q: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3"/><path d="M12 17h.01"/></svg>',
  check: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12l5 5 9-10"/></svg>'
};

// Colours are CSS variables (web/app.css) so the light and dark themes both apply to inline styles.
const AVATARS = [['var(--chip-blue-bg)', 'var(--blue-ink)'], ['var(--orange-bg)', 'var(--orange-ink)'], ['var(--green-bg)', 'var(--green-ink)'], ['var(--chip-purple-bg)', 'var(--purple-ink)'], ['var(--chip-grey-bg)', 'var(--ink)']];
const COLUMNS = [
  { key: 'queue', label: 'Queued', short: 'Queued', dot: 'var(--grey-mid)' },
  { key: 'doing', label: 'Agent working', short: 'Working', dot: 'var(--blue)' },
  // Purple = "your turn" (same as questions); orange stays reserved for "may be stuck".
  { key: 'review', label: 'Needs your review', short: 'Review', dot: 'var(--purple)' },
  { key: 'done', label: 'Done', short: 'Done', dot: 'var(--green)' }
];
const STATUS = {
  queue: ['Queued', 'var(--chip-neutral-bg)', 'var(--ink-2)'],
  doing: ['Agent working', 'var(--chip-blue-bg)', 'var(--blue-ink)'],
  failed: ['Stopped', 'var(--red-box)', 'var(--red-ink)'],
  paused: ['Paused', 'var(--amber-bg)', 'var(--amber-ink)'],
  review: ['Needs your review', 'var(--chip-purple-bg)', 'var(--purple-ink)'],
  done: ['Done', 'var(--green-bg)', 'var(--green-ink)']
};
const KIND = {
  Start: ['var(--chip-grey-bg)', 'var(--ink)', 'var(--grey-mid)'],
  Read: ['var(--chip-neutral-bg)', 'var(--ink-2)', 'var(--grey-mid)'],
  Think: ['var(--chip-teal-bg)', 'var(--teal-ink)', 'var(--teal)'],
  Plan: ['var(--chip-teal-bg)', 'var(--teal-ink)', 'var(--teal)'],
  Ask: ['var(--chip-purple-bg)', 'var(--purple-ink)', 'var(--purple)'],
  Edit: ['var(--chip-blue-bg)', 'var(--blue-ink)', 'var(--blue)'],
  Run: ['var(--orange-bg)', 'var(--orange-ink)', 'var(--orange)'],
  Result: ['var(--green-bg)', 'var(--green-ink)', 'var(--green)'],
  PR: ['var(--green-bg)', 'var(--green-ink)', 'var(--green)'],
  Merged: ['var(--green-bg)', 'var(--green-ink)', 'var(--green)'],
  Error: ['var(--red-box)', 'var(--red-ink)', 'var(--red-ink)'],
  You: ['var(--ink)', 'var(--on-ink)', 'var(--ink)']
};
const MODELS = [['default', 'Default'], ['opus', 'Opus'], ['sonnet', 'Sonnet']];

let S = null;          // server state
let offset = 0;        // server clock - local clock
const ui = {
  board: null,
  drafts: new Map(),           // board id -> what was typed there while another board is open (see openBoard)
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
  addIds: null,          // Add device is open: the device ids from when it was opened
  pair: null,            // {code, expiresAt} of the last pairing code
  passwordSet: false,
  local: false,          // this is the page of a device app, which needs no login
  canPick: false,        // the device app can open the folder dialog (Windows), from /local/status
  // "From GitHub" in New board (device page only): status of GET /local/github, the repo list, and the
  // slug being added. timer polls while a login waits; seq drops repo answers that came too late.
  gh: { status: null, repos: null, listError: '', error: '', signedOut: false, adding: null, timer: null, search: null, seq: 0 }
};
let es = null;           // the SSE connection
let connectNo = 0;       // counts connect() calls: an older one still waiting gives up
let retryTimer = null;
const RETRY_MS = 2000;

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
// The page of a device app acts as that device; the hub's own page is a remote.
function isDevice() { return !!(S && S.viewer && S.viewer.role === 'device'); }
// The hub refuses board and folder changes from anyone but the owning device.
function canManage(b) { return isDevice() && !!b.deviceId && b.deviceId === S.viewer.deviceId; }
function ownFolders() { return S.folders.filter((f) => f.deviceId && f.deviceId === S.viewer.deviceId); }
// null when the board can be opened, else the reason.
function boardProblem(b) {
  if (b.online) return null;
  if (b.deviceRemoved) return 'Device removed';
  return b.deviceName ? b.deviceName + ' is offline' : 'Needs a device';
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

// The local page of a device that is not paired (any more) marks its 401 with this header.
function needsSetup(res) { return res.status === 401 && res.headers.has('X-Taskpilot-Setup'); }

// What an action says when it got no answer. It is not sent again by itself.
const NO_HUB = 'Cannot reach the hub. Try again in a moment.';

async function api(method, url, body) {
  let res;
  try {
    res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  } catch (e) {
    throw new Error(NO_HUB);
  }
  let data = {};
  try { data = await res.json(); } catch (e) { /* empty */ }
  const login = res.status === 401 && url !== '/api/login' && !ui.local;
  if (needsSetup(res)) location.replace('/setup');
  else if (login) showLogin();
  // Without a message of its own, 502 to 504 come from a proxy in front of a hub that is down.
  const message = data.error || (res.status >= 502 && res.status <= 504 ? NO_HUB : 'Request failed (' + res.status + ')');
  if (!res.ok) throw Object.assign(new Error(message), { login, status: res.status });
  return data;
}

function showError(el, msg) {
  el.textContent = msg || '';
  el.hidden = !msg;
}

// Shows errors of something that was started on this board, there: when another board is open by now,
// they wait until this one is opened again.
function boardErrors(boardId, sel) {
  return (msg) => {
    if (ui.board === boardId) return showError($(sel), msg);
    const draft = ui.drafts.get(boardId);
    if (draft) draft.errors[sel] = msg;
  };
}

// ---------- rendering ----------

// Make a board the open one. What was typed for the board before it waits there.
function openBoard(id) {
  if (id === ui.board) return;
  const input = $('#task-input');
  const folderInput = $('#folder-input');
  if (ui.board) ui.drafts.set(ui.board, { text: input.value, targets: ui.targets, folder: folderInput.value, errors: {} });
  const draft = ui.drafts.get(id) || { text: '', targets: new Set(), folder: '', errors: {} };
  ui.board = id;
  ui.targets = draft.targets;
  input.value = draft.text;
  folderInput.value = draft.folder;
  ui.folderPanel = !!draft.errors['#folder-error'];
  for (const sel of ['#composer-error', '#folder-error']) showError($(sel), draft.errors[sel]);
}

// An open board stays open when its device goes offline. Without one, open the remembered board or
// the first one, but only a board that is online.
function chooseBoard() {
  if (board()) return;
  const online = S.boards.filter((b) => b.online);
  const b = online.find((x) => x.id === storageGet('tp.board')) || online[0];
  openBoard(b ? b.id : null);
}

function renderAll() {
  if (!S) return;
  chooseBoard();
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
  html += '<span class="badge green"><span class="dot' + (live ? ' live' : '') + '" style="background:var(--green)"></span>' + live + (live === 1 ? ' agent' : ' agents') + ' working</span>';
  if (stuck) html += '<span class="badge orange"><span class="dot" style="background:var(--orange)"></span>' + stuck + ' may be stuck</span>';
  if (paused) html += '<span class="badge amber">' + ICON.warn + paused + ' paused</span>';
  if (review) html += '<span class="badge grey">' + review + ' to review</span>';
  setHtml($('#header-badges'), html);
  const limited = (S.devices || []).filter(limitActive);
  setHtml($('#limit-banners'), limited.map((d) => '<div class="banner amber" role="status">' + ICON.warn + '<span>' + esc(d.name) + ': Claude limit reached, ' +
    (limitTime(d) ? 'resumes ' + limitTime(d) : 'checking again soon') + '</span></div>').join(''));
  const online = (S.devices || []).filter((d) => d.online).length;
  $('#devices-btn-text').textContent = 'Devices · ' + online + '/' + (S.devices || []).length + ' online';
  $('#logout-btn').hidden = isDevice() || !ui.passwordSet;
  $('#topbar-right').hidden = false;
}

function renderBoards() {
  $('#sidebar').hidden = false;
  $('#board-count').textContent = 'Boards · ' + S.boards.length;
  $('#new-board-btn').hidden = !isDevice();
  $('#new-board-hint').hidden = isDevice();
  setHtml($('#board-list'), S.boards.map((b, i) => {
    const [bg, fg] = AVATARS[i % AVATARS.length];
    const open = S.tasks.filter((t) => t.boardId === b.id && t.status !== 'done').length;
    const asks = S.tasks.filter((t) => t.boardId === b.id && health(t) === 'ask').length;
    const names = b.folderIds.map((id) => (folder(id) || {}).name).filter(Boolean);
    const initial = (b.name.replace(/^board\s+/i, '').trim().charAt(0) || '?').toUpperCase();
    const problem = boardProblem(b);
    const line = !problem ? [b.deviceName].concat(names.length ? names : 'No folders').join(' · ')
      : b.deviceRemoved && b.deviceName ? b.deviceName + ' · ' + problem : problem;
    return '<div class="board-row"><button type="button" class="board-item' + (b.id === ui.board ? ' on' : '') + (problem ? ' off' : '') + '"' +
      (problem ? ' aria-disabled="true"' : ' data-action="pick-board" data-id="' + esc(b.id) + '"') + (b.id === ui.board ? ' aria-current="page"' : '') + '>' +
      '<span class="avatar"' + (problem ? '' : ' style="background:' + bg + ';color:' + fg + '"') + '>' + esc(initial) + '</span>' +
      '<span class="board-text"><b>' + esc(b.name) + '</b><span>' + esc(line) + '</span></span>' +
      (asks ? '<span class="ask-count" title="Agent has a question">?' + asks + '</span>' : '') +
      '<span class="count">' + open + '</span></button>' +
      (b.deviceRemoved ? '<button type="button" class="btn-text danger" data-action="delete-board" data-id="' + esc(b.id) + '" aria-label="Delete board ' + esc(b.name) + '">Delete</button>' : '') + '</div>';
  }).join(''));
}

// The main area without an open board: there are none, or no board's device is online.
function emptyState() {
  if (S.boards.length) {
    const reasons = Array.from(new Set(S.boards.map(boardProblem).filter(Boolean)));
    return '<h1 class="h1">No board can be opened right now</h1>' + reasons.map((r) => '<p>' + esc(r) + '</p>').join('');
  }
  if (!isDevice()) {
    return '<h1 class="h1">No boards yet</h1><p>Create boards from Taskpilot on your PC or laptop.</p>' +
      ((S.devices || []).length ? '' : '<p>Not installed yet? Double-click install-device.cmd there.</p>');
  }
  return '<h1 class="h1">Create your first board</h1>' +
    '<p>A board groups the folders an agent may work in. Each folder is its own git repo, and changes are pushed to that folder\'s repo.</p>' +
    '<button type="button" class="btn-primary" data-action="open-board-modal">New board</button>';
}

function renderMain() {
  const b = board();
  $('#empty-state').hidden = !!b;
  $('#board-view').hidden = !b;
  if (!b) return setHtml($('#empty-state'), emptyState());
  const manage = canManage(b);
  const problem = boardProblem(b);

  const tasks = S.tasks.filter((t) => t.boardId === b.id);
  const n = (k) => tasks.filter((t) => columnOf(t) === k).length;
  $('#board-name').textContent = b.name;
  $('#board-stats').textContent = n('queue') + ' queued · ' + n('doing') + ' in progress · ' + n('review') + ' awaiting review';

  // folder chips
  const chips = b.folderIds.map((id) => {
    const f = folder(id);
    if (!f) return '';
    const dev = folderDevice(f);
    return '<span class="fchip" title="' + esc(f.path) + '">' + ICON.folder + '<span class="fchip-text">' + esc(f.name) +
      (f.slug ? ' <small>' + esc(f.slug) + '</small>' : ' <small>no GitHub remote</small>') +
      ' <small>' + esc(f.deviceRemoved ? 'device removed' : dev ? dev.name : f.deviceId ? 'device removed' : 'no device') + '</small></span>' +
      (manage ? '<button type="button" data-action="disconnect-folder" data-id="' + f.id + '" aria-label="Disconnect folder ' + esc(f.name) + '">' + ICON.x + '</button>' : '') + '</span>';
  }).join('');
  $('#board-folders').innerHTML = chips || '<span class="muted">None</span>';

  for (const id of ['folder-panel-btn', 'rename-board-btn', 'delete-board-btn']) $('#' + id).hidden = !manage;
  $('#folder-panel').hidden = !manage || !ui.folderPanel;
  $('#folder-panel-btn').setAttribute('aria-expanded', String(ui.folderPanel));
  syncAddButtons();
  const others = manage ? ownFolders().filter((f) => !b.folderIds.includes(f.id)) : [];
  $('#folder-suggestions').innerHTML = others.length
    ? '<span class="small muted">Or reuse a folder you already added:</span>' + others.map((f) =>
      '<button type="button" class="suggest" data-action="connect-existing" data-id="' + f.id + '">' + ICON.plus + esc(f.name) + '</button>').join('')
    : '';

  // Hidden, not removed: what is typed in the composer is still there when the device is back.
  $('#board-offline').hidden = !problem;
  $('#no-folders').hidden = !!problem || b.folderIds.length > 0;
  $('#composer').hidden = !!problem || !b.folderIds.length;
  $('#col-tabs').hidden = $('#columns').hidden = !!problem;
  if (problem) {
    $('#board-offline-title').textContent = problem;
    $('#board-offline-text').textContent = b.deviceRemoved || !b.deviceName ? '' : 'This board opens again when ' + b.deviceName + ' is back.';
    showError($('#composer-error'), ''); // "<device> is offline" from a refused task would be outdated later
    return;
  }
  $('#no-folders').textContent = 'No folders yet. Connect one from ' + b.deviceName + '.';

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
  if (!b || !b.online) return;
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
    box = '<span class="mini live-box"><span class="mini-head"><span class="mini-title green-c"><span class="dot live" style="width:7px;height:7px;background:var(--green)"></span>' +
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
  const opts = ownFolders().map((f) => {
    const on = ui.modalFolders.has(f.id);
    const used = S.boards.filter((b) => b.folderIds.includes(f.id)).map((b) => b.name);
    return '<button type="button" class="option' + (on ? ' on' : '') + '" role="checkbox" aria-checked="' + on + '" data-action="toggle-modal-folder" data-id="' + f.id + '">' +
      '<span class="checkbox">' + (on ? ICON.check : '') + '</span>' + ICON.folder +
      '<span class="option-text"><b>' + esc(f.name) + '</b><span>' + esc((f.slug || f.path) + (used.length ? ' · used in ' + used.join(', ') : '')) + '</span></span></button>';
  }).join('');
  $('#board-folder-options').innerHTML = opts || '<p class="small muted" style="margin:0">No folders yet. Add one below: a local folder that is a git repo, or a GitHub URL to clone.</p>';
  updateBoardHint();
  syncAddButtons();
  renderGh();
}

function updateBoardHint() {
  const nameOk = $('#board-name-input').value.trim().length > 0;
  const n = ui.modalFolders.size;
  const hint = $('#board-modal-hint');
  let msg = n + ' folder' + (n === 1 ? '' : 's') + ' selected';
  if (!nameOk && !n) msg = 'Add a name and pick a folder';
  else if (!nameOk) msg = 'Add a board name';
  else if (!n) msg = 'Pick at least one folder';
  hint.textContent = msg;
  hint.className = nameOk && n ? 'hint-ok' : 'hint-warn';
  $('#create-board-btn').disabled = !(nameOk && n) || ui.busy;
}

function openBoardModal() {
  ui.boardModal = true;
  ui.modalFolders = new Set();
  $('#board-name-input').value = '';
  $('#modal-folder-input').value = '';
  showError($('#modal-folder-error'), '');
  $('#gh-search').value = '';
  Object.assign(ui.gh, { repos: null, listError: '', error: '', signedOut: false });
  $('#board-modal').hidden = false;
  renderBoardModal();
  if (ghOn()) ghRefresh();
  setTimeout(() => $('#board-name-input').focus(), 0);
}

function closeBoardModal() {
  ui.boardModal = false;
  clearTimeout(ui.gh.timer);
  clearTimeout(ui.gh.search);
  $('#board-modal').hidden = true;
}

// ---------- folder dialog and GitHub (device page only) ----------

// Only the page of a device app can open the folder dialog or use the GitHub login on it.
function ghOn() { return ui.local && isDevice(); }

// Only a device app on Windows can open the folder dialog. Elsewhere an empty Add says what to enter, as before.
function pickOn() { return ghOn() && ui.canPick; }

// Asks the device app whether it can open the folder dialog (at each connect).
async function loadCanPick() {
  try {
    const s = await (await fetch('/local/status')).json();
    ui.canPick = !!s.canPick;
  } catch (e) {
    ui.canPick = false;
  }
  syncAddButtons();
}

// On the device page an empty field turns Add (or Connect) into "Choose…", which opens the folder dialog.
const ADD_BUTTONS = [['#modal-folder-input', '#modal-folder-btn', 'Add'], ['#folder-input', '#folder-connect-btn', 'Connect']];
function syncAddButtons() {
  for (const [input, btn, label] of ADD_BUTTONS) {
    const b = $(btn);
    if (!b.disabled) b.textContent = pickOn() && !$(input).value.trim() ? 'Choose…' : label;
  }
}

// Opens the folder dialog on this PC. The picked path, or '' when it was cancelled or failed.
async function pickFolder(show, btn) {
  btn.disabled = true;
  try {
    show('');
    return (await api('POST', '/local/pick-folder')).path || '';
  } catch (e) {
    show(e.message);
    return '';
  } finally {
    btn.disabled = false;
    if (document.activeElement === document.body) btn.focus(); // a disabled button lost it
  }
}

function ghSignedIn() { const s = ui.gh.status; return !!s && (s.source === 'login' || s.source === 'env'); }

// The folder of this device a repo already is: the repo itself, or the user's fork of a repo they cannot push to.
function ghLocal(r) {
  const s = ui.gh.status;
  const slugs = [r.slug.toLowerCase()];
  if (!r.canPush && s && s.login) slugs.push((s.login + '/' + r.slug.split('/')[1]).toLowerCase());
  return ownFolders().find((f) => f.slug && slugs.includes(f.slug.toLowerCase())) || null;
}

function ghRow(r) {
  const here = ghLocal(r);
  const pushed = Date.parse(r.pushedAt);
  const line = [r.private ? 'private' : '', pushed ? 'pushed ' + ago(pushed) : ''].filter(Boolean).join(' · ');
  const state = ui.gh.adding === r.slug ? '<span class="gh-state">' + (r.canPush ? 'Cloning…' : 'Forking…') + '</span>'
    : here ? '<span class="gh-state here">On this device</span>'
    : !r.canPush ? '<span class="gh-state">No push access, will be forked</span>' : '';
  return '<button type="button" class="option gh-row" data-action="gh-pick" data-slug="' + esc(r.slug) + '"' +
    (r.description ? ' title="' + esc(r.description) + '"' : '') + (ui.gh.adding === r.slug ? ' aria-busy="true"' : '') + '>' +
    '<span class="option-text"><b>' + esc(r.slug) + '</b>' + (line ? '<span>' + esc(line) + '</span>' : '') + '</span>' + state + '</button>';
}

function renderGh() {
  const sec = $('#gh-section');
  sec.hidden = !ghOn();
  if (sec.hidden) return;
  const focused = document.activeElement;
  const hadFocus = sec.contains(focused);
  const s = ui.gh.status;
  const signedIn = ghSignedIn();
  const pending = s && !signedIn ? s.pending : null;

  setHtml($('#gh-account'), !s ? ''
    : s.source === 'login' ? (s.login ? esc(s.login) : 'Signed in') + ' · <button type="button" class="link-btn gh-signout" data-action="gh-logout">Sign out</button>'
    : s.source === 'env' ? 'Signed in through GITHUB_TOKEN' : '');
  const notSetUp = !!s && !signedIn && !pending && !s.clientId;
  setHtml($('#gh-note'), notSetUp ? 'GitHub login is not set up on this device.'
    : ui.gh.signedOut && !signedIn ? 'Signed out on this device. To revoke Taskpilot\'s access on GitHub too, open ' +
      '<a href="https://github.com/settings/applications" target="_blank" rel="noopener">github.com/settings/applications</a>.' : '');
  $('#gh-note').hidden = !$('#gh-note').innerHTML;
  showError($('#gh-error'), signedIn ? ui.gh.error : ui.gh.error || (s && s.error) || '');
  $('#gh-login-btn').hidden = !s || signedIn || !!pending || notSetUp;

  $('#gh-pending').hidden = !pending;
  if (pending) {
    $('#gh-code').textContent = pending.userCode;
    $('#gh-verify').href = /^https:\/\/github\.com\//.test(pending.verificationUri || '') ? pending.verificationUri : 'https://github.com/login/device';
  }

  $('#gh-repos').hidden = !signedIn;
  if (signedIn) {
    const repos = ui.gh.repos;
    setHtml($('#gh-list'), ui.gh.listError ? '<p class="form-error">' + esc(ui.gh.listError) + '</p>'
      : !repos ? '<p class="small muted gh-empty">Loading…</p>'
      : !repos.length ? '<p class="small muted gh-empty">No repos found.</p>'
      : repos.slice(0, 100).map(ghRow).join(''));
  }

  // Keep the focus in the dialog when the part that had it was replaced or hidden.
  if (hadFocus && (!focused.isConnected || focused.closest('[hidden]'))) {
    const slug = focused.dataset && focused.dataset.slug;
    const row = slug && Array.from(document.querySelectorAll('#gh-list [data-slug]')).find((b) => b.dataset.slug === slug);
    const next = row || ['#gh-search', '#gh-copy-btn', '#gh-login-btn'].map((sel) => $(sel)).find((el) => !el.closest('[hidden]'));
    if (next) next.focus();
  }
}

// Takes a status of /local/github: polls while a login waits, and loads the repos once signed in.
function ghApply(status) {
  const was = ghSignedIn();
  ui.gh.status = status;
  if (ghSignedIn()) ui.gh.signedOut = false;
  if (!ghSignedIn()) ui.gh.repos = null;
  else if (!was || (!ui.gh.repos && !ui.gh.listError)) ghLoadRepos(); // after a failed load only a search tries again
  clearTimeout(ui.gh.timer);
  if (status.pending && ui.boardModal) ui.gh.timer = setTimeout(ghRefresh, 2000);
  renderGh();
}

async function ghRefresh() {
  try {
    const status = await api('GET', '/local/github');
    if (!ui.boardModal) return;
    ui.gh.error = ''; // the device app answered: an error of an earlier refresh is over
    ghApply(status);
  } catch (e) {
    if (!ui.boardModal) return;
    clearTimeout(ui.gh.timer);
    if (ui.gh.status && ui.gh.status.pending) ui.gh.timer = setTimeout(ghRefresh, 2000); // try again while it waits
    else { ui.gh.error = e.message; renderGh(); }
  }
}

async function ghLoadRepos() {
  const seq = ++ui.gh.seq;
  const q = $('#gh-search').value.trim();
  try {
    const { repos } = await api('GET', '/local/github/repos?q=' + encodeURIComponent(q));
    if (seq !== ui.gh.seq || !ui.boardModal) return;
    ui.gh.repos = Array.isArray(repos) ? repos : [];
    ui.gh.listError = '';
  } catch (e) {
    if (seq !== ui.gh.seq || !ui.boardModal) return;
    ui.gh.listError = e.message;
    // A login GitHub rejected is signed out by the device app: the section asks to log in again. A rejected
    // GITHUB_TOKEN stays, so the list shows the error and is not loaded again.
    if (e.status === 401) return ghRefresh();
  }
  renderGh();
}

// A repo row: tick the folder it already is on this device, or have the device clone (or fork) it.
async function ghPick(slug) {
  const r = (ui.gh.repos || []).find((x) => x.slug === slug);
  if (!r || ui.gh.adding) return;
  const show = (msg) => showError($('#modal-folder-error'), msg);
  const picked = ui.modalFolders; // the dialog may be closed and opened again before the clone is done
  const here = ghLocal(r);
  show('');
  if (here) {
    picked.add(here.id);
    return renderBoardModal();
  }
  ui.gh.adding = slug;
  renderGh();
  try {
    const { folder: f } = await api('POST', '/api/folders', { github: slug });
    picked.add(f.id);
  } catch (e) {
    show(e.message);
  } finally {
    ui.gh.adding = null;
    if (S) renderAll();
  }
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
    box = '<div class="box live-b"><div class="box-head"><span class="box-title green-c"><span class="dot live" style="width:9px;height:9px;background:var(--green)"></span>' +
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

// errTo: the element for the error, or a function that shows it. Without one it is an alert.
async function run(fn, errTo) {
  if (ui.busy) return;
  ui.busy = true;
  const show = typeof errTo === 'function' ? errTo : (msg) => { if (errTo) showError(errTo, msg); else if (msg) alert(msg); };
  show('');
  try {
    await fn();
  } catch (e) {
    if (!e.login) show(e.message); // else the login screen is already showing
  } finally {
    ui.busy = false;
    if (ui.boardModal) updateBoardHint();
  }
}

// Asks this device's runner to inspect or clone the folder (can take minutes while cloning).
async function addFolderFrom(value, show, btn) {
  if (!value) return show('Enter a folder path or a GitHub URL');
  const label = btn.textContent;
  btn.textContent = /^(https?:|git@)/i.test(value) ? 'Cloning…' : 'Checking…';
  btn.disabled = true;
  try {
    show('');
    return (await api('POST', '/api/folders', { input: value })).folder;
  } catch (e) {
    show(e.message);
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
    return '<div class="device-row"><span class="dot" style="background:' + (d.online ? 'var(--green)' : 'var(--grey-mid)') + '" aria-hidden="true"></span>' +
      '<div class="device-info"><b>' + esc(d.name) + '</b><span class="small muted">' + (d.online ? 'Online' : esc(offlineText(d))) +
      ' · ' + d.running + ' running' + (d.claudeOk === false ? ' · Claude is not available on this device' : '') + '</span>' +
      (lim ? '<span class="small amber-c">Claude limit reached' + (limitTime(d) ? ', resumes ' + limitTime(d) : ', checking again soon') + '</span>' : '') + '</div>' +
      moveSelect(d, list) +
      '<button type="button" class="btn-text danger" data-action="remove-device" data-id="' + esc(d.id) + '" aria-label="Remove ' + esc(d.name) + '">Remove</button></div>';
  }).join('') : '<p class="muted" style="margin:0">No devices yet. Add one to start running tasks.</p>');
  if (ui.addIds && list.some((d) => !ui.addIds.has(d.id))) closeAddDevice(); // the device paired: done
  $('#add-box').hidden = !ui.addIds;
  $('#pair-details').hidden = isDevice(); // the hub only gives codes to its own page
  $('#devices-foot').hidden = !!ui.addIds;
  $('#pair-code').textContent = !ui.pair ? '' : pairLeft() ? ui.pair.code : 'Expired';
  $('#pair-count').textContent = ui.pair ? pairCountdown() : '';
}

function closeAddDevice() {
  ui.addIds = null;
  ui.pair = null;
  $('#pair-details').open = false;
}

function newPairCode() {
  return run(async () => {
    ui.pair = await api('POST', '/api/devices/pair-code');
    renderDevices();
  }, $('#devices-error'));
}

// An offline device can hand its boards, folders and tasks to another device (e.g. after a reinstall paired
// as a new device). Removed devices do it with POST /api/devices/<id>/move-to.
function moveSelect(d, list) {
  const others = list.filter((x) => x.id !== d.id);
  if (d.online || !others.length) return '';
  return '<select class="move-select" data-move-from="' + esc(d.id) + '" aria-label="Move the boards, folders and tasks of ' + esc(d.name) + ' to another device">' +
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
  closeAddDevice();
  $('#devices-modal').hidden = true;
}

// ---------- login ----------

function showLogin(msg) {
  disconnect();
  S = null;
  closeTask();
  closeBoardModal();
  closeDevices();
  $('#login').hidden = false;
  $('.page').hidden = true;
  showError($('#login-error'), msg || '');
  $('#login-password').value = '';
  setTimeout(() => $('#login-password').focus(), 0);
}

function hideLogin() {
  $('#login').hidden = true;
  $('.page').hidden = false;
}

const actions = {
  'toggle-theme': () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'),
  'toggle-menu': () => setMenu(!ui.menu),
  'pick-tab': (el) => { ui.tab = el.dataset.id; storageSet('tp.tab', ui.tab); renderColumns(); },
  'pick-board': (el) => { setMenu(false); openBoard(el.dataset.id); storageSet('tp.board', ui.board); renderAll(); },
  'open-board-modal': () => { setMenu(false); openBoardModal(); },
  'close-board-modal': () => closeBoardModal(),
  'toggle-modal-folder': (el) => {
    const id = el.dataset.id;
    if (ui.modalFolders.has(id)) ui.modalFolders.delete(id); else ui.modalFolders.add(id);
    renderBoardModal();
  },
  'gh-login': async () => {
    ui.gh.error = '';
    ui.gh.signedOut = false;
    try {
      const pending = await api('POST', '/local/github/login');
      if (ui.boardModal) ghApply(Object.assign({}, ui.gh.status, { pending, error: '' }));
      if (!$('#gh-pending').hidden) $('#gh-copy-btn').focus();
    } catch (e) {
      ui.gh.error = e.message;
      renderGh();
    }
  },
  'gh-copy': async () => {
    const btn = $('#gh-copy-btn');
    try {
      await navigator.clipboard.writeText($('#gh-code').textContent);
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
    } catch (e) {
      getSelection().selectAllChildren($('#gh-code')); // copying by hand still works
    }
  },
  'gh-logout': async () => {
    ui.gh.error = '';
    try {
      const status = await api('POST', '/local/github/logout');
      ui.gh.signedOut = true; // ghApply clears it when GITHUB_TOKEN still signs this device in
      if (ui.boardModal) ghApply(status);
    } catch (e) {
      ui.gh.error = e.message;
      renderGh();
    }
  },
  'gh-pick': (el) => ghPick(el.dataset.slug),
  'create-board': () => run(async () => {
    const { board: b } = await api('POST', '/api/boards', { name: $('#board-name-input').value, folderIds: Array.from(ui.modalFolders) });
    openBoard(b.id);
    storageSet('tp.board', b.id);
    closeBoardModal();
    if (board()) renderAll(); // else the state with the new board is still on its way
  }, $('#modal-folder-error')),
  'rename-board': () => {
    const b = board();
    const name = b && prompt('Board name', b.name);
    if (!name || name.trim() === b.name) return;
    run(() => api('PATCH', '/api/boards/' + b.id, { name }));
  },
  'delete-board': (el) => {
    const b = el.dataset.id ? S.boards.find((x) => x.id === el.dataset.id) : board();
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
    run(() => api('PATCH', '/api/boards/' + b.id, { folderIds: b.folderIds.concat(el.dataset.id) }), boardErrors(b.id, '#folder-error'));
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
  'send-task': () => {
    const boardId = ui.board; // another board may be open when the answer comes
    const { targets } = ui;
    return run(async () => {
      const title = $('#task-input').value.trim();
      if (!title) throw new Error('Describe the task first');
      await api('POST', '/api/tasks', { boardId, title, folderIds: Array.from(targets), model: ui.model });
      const draft = ui.drafts.get(boardId);
      if (ui.board === boardId) $('#task-input').value = '';
      else if (draft) draft.text = '';
      targets.clear();
    }, boardErrors(boardId, '#composer-error'));
  },
  'open-devices': () => openDevices(),
  'close-devices': () => closeDevices(),
  'add-device': () => {
    ui.addIds = new Set((S.devices || []).map((d) => d.id));
    renderDevices();
    $(isDevice() ? '#devices-modal [data-action="close-devices"]' : '#pair-details summary').focus(); // the button that had the focus is hidden now
  },
  'new-pair-code': () => newPairCode(),
  'remove-device': (el) => {
    const d = device(el.dataset.id);
    if (!d || !confirm('Remove ' + d.name + '? Its boards, folders and tasks stay here, but its boards cannot be opened until you connect it again.')) return;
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

// Light is the default; dark only when chosen here. index.html applies the stored choice before first paint.
const THEME_COLOR = { light: '#16181D', dark: '#0F1115' };
function setTheme(theme, save = true) {
  const dark = theme === 'dark';
  if (dark) document.documentElement.dataset.theme = 'dark'; else delete document.documentElement.dataset.theme;
  const btn = $('#theme-btn');
  if (btn) {
    btn.setAttribute('aria-pressed', String(dark));
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = THEME_COLOR[dark ? 'dark' : 'light'];
  if (save) storageSet('tp.theme', dark ? 'dark' : 'light');
}
setTheme(storageGet('tp.theme'), false);
// Another open tab switched theme: follow it.
window.addEventListener('storage', (e) => { if (e.key === 'tp.theme') setTheme(e.newValue, false); });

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
    const boardId = ui.board; // another board may be open when a clone is done
    const show = boardErrors(boardId, '#folder-error');
    const btn = $('#folder-connect-btn');
    let value = $('#folder-input').value.trim();
    if (!value && pickOn() && !(value = await pickFolder(show, btn))) return;
    const f = await addFolderFrom(value, show, btn);
    if (!f) return;
    const draft = ui.drafts.get(boardId);
    if (ui.board === boardId) { $('#folder-input').value = ''; syncAddButtons(); }
    else if (draft) draft.folder = '';
    const b = S && S.boards.find((x) => x.id === boardId);
    if (b && !b.folderIds.includes(f.id)) run(() => api('PATCH', '/api/boards/' + b.id, { folderIds: b.folderIds.concat(f.id) }), show);
  } else if (kind === 'modal-folder') {
    const input = $('#modal-folder-input');
    const show = (msg) => showError($('#modal-folder-error'), msg);
    const btn = $('#modal-folder-btn');
    let value = input.value.trim();
    if (!value && pickOn() && !(value = await pickFolder(show, btn))) return;
    const f = await addFolderFrom(value, show, btn);
    if (f) { input.value = ''; ui.modalFolders.add(f.id); renderBoardModal(); }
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
for (const [input] of ADD_BUTTONS) $(input).addEventListener('input', syncAddButtons);
$('#gh-search').addEventListener('input', () => {
  clearTimeout(ui.gh.search);
  ui.gh.search = setTimeout(ghLoadRepos, 250);
});
$('#device-list').addEventListener('change', (e) => {
  const sel = e.target.closest('select[data-move-from]');
  if (!sel || !sel.value) return;
  const from = device(sel.dataset.moveFrom);
  const to = device(sel.value);
  sel.value = '';
  if (!from || !to || !confirm('Move every board, folder and task of ' + from.name + ' to ' + to.name + '? Tasks running on ' + from.name + ' stop; Retry runs them on ' + to.name + '.')) return;
  run(() => api('POST', '/api/devices/' + encodeURIComponent(from.id) + '/move-to', { targetDeviceId: to.id }), $('#devices-error'));
});
$('#pair-details').addEventListener('toggle', (e) => { if (e.target.open && !pairLeft()) newPairCode(); });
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

// Ask the hub who we are: 'ok', 'login', 'setup' (this device is not paired), 'old' (the hub does not know
// devices with their own page yet) or 'down'. Only a real answer of the hub counts: a 502 or no answer at
// all never means "log in". Nor does anything on the page of a device app.
async function checkAccess() {
  try {
    const res = await fetch('/api/me', { signal: AbortSignal.timeout(10000) });
    ui.local = res.headers.has('X-Taskpilot-Local');
    if (needsSetup(res)) return 'setup';
    if (res.status === 401) return ui.local ? 'down' : 'login';
    if (!res.ok) return 'down';
    const me = await res.json();
    ui.passwordSet = !!me.passwordSet;
    if (ui.local && me.role === undefined) return 'old';
    if (ui.local) loadCanPick();
    if (!me.authed) return ui.local ? 'down' : 'login';
    return 'ok';
  } catch (e) {
    return 'down';
  }
}

// In place of the board, until the hub answers as a newer one.
function showOldHub() {
  S = null;
  closeTask();
  closeBoardModal();
  closeDevices();
  $('#conn-banner').hidden = true;
  $('#topbar-right').hidden = true;
  $('#sidebar').hidden = true;
  $('#board-view').hidden = true;
  $('#empty-state').hidden = false;
  setHtml($('#empty-state'), '<h1 class="h1">Update the hub first</h1><p>The hub is older than Taskpilot on this device. ' +
    'On the PC with the hub, double-click start-docker.cmd, or restart start-hub.cmd if you do not use Docker.</p>');
}

function disconnect() {
  connectNo++;
  clearTimeout(retryTimer);
  if (es) { es.close(); es = null; }
}

// Open the stream, or show what is needed first. EventSource cannot read the status code, so
// /api/me tells why a stream failed.
async function connect(afterError) {
  disconnect();
  const no = connectNo;
  const access = await checkAccess();
  if (no !== connectNo) return;
  if (access === 'setup') return location.replace('/setup');
  if (access === 'login') return showLogin();
  if (access === 'old') {
    showOldHub();
    retryTimer = setTimeout(connect, RETRY_MS);
    return;
  }
  if (access === 'down' || afterError) {
    $('#conn-banner').hidden = false;
    retryTimer = setTimeout(connect, RETRY_MS);
    return;
  }
  es = new EventSource('/api/events');
  es.addEventListener('state', (e) => {
    $('#conn-banner').hidden = true;
    applyState(JSON.parse(e.data));
  });
  es.onerror = () => connect(true);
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

connect();
