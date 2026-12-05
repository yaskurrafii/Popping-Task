'use strict';
// Why a `claude -p` run ended: the usage limit (and when it resets), network trouble, or an error.
// The patterns live only here, tested against samples in test/fixtures/claude-outputs/.

const LIMIT_RE = /usage limit|limit reached|rate_limit_error|\b429\b/i;
const NETWORK_RE = new RegExp([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'Connection error', 'overloaded_error',
  'API Error: 5\\d\\d', '\\b529\\b',
  // git push over HTTPS/SSH (finish retries a push that failed for one of these)
  'Could not resolve host', 'Failed to connect to', 'Connection timed out', 'Connection reset', 'Connection refused',
  'Operation timed out', 'remote end hung up unexpectedly'
].join('|'), 'i');

// Network back-off (30 s → 1 min → 2 min → 5 min, then every 5 min) and the give-up rule.
const NET_BACKOFF_MS = [30e3, 60e3, 120e3, 300e3];
const GIVE_UP_MS = 6 * 3600e3;
const QUICK_DEATH_MS = 2 * 60e3;
const QUICK_DEATHS = 5;
const LIMIT_RETRY_MS = 15 * 60e3; // limit without a reset time
const LIMIT_MARGIN_MS = 60e3; // wait this long past the reset time

const backoff = (attempt) => NET_BACKOFF_MS[Math.min(attempt, NET_BACKOFF_MS.length - 1)];

// Timers go through a clock so tests can move time forward. Real timers do not keep the process alive.
const realClock = {
  now: () => Date.now(),
  setTimeout(fn, ms) { const h = setTimeout(fn, ms); if (h.unref) h.unref(); return h; },
  clearTimeout: (h) => clearTimeout(h)
};

// Wall-clock parts of `ts` in time zone `tz`, read back as if they were UTC, minus `ts`.
function tzOffset(ts, tz) {
  const parts = {};
  for (const p of new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric'
  }).formatToParts(ts)) parts[p.type] = Number(p.value);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(ts / 1000) * 1000;
}

// The instant when the wall clock in `tz` shows y-m-d h:min.
function wallToEpoch(y, m, d, h, min, tz) {
  const guess = Date.UTC(y, m, d, h, min);
  let ts = guess - tzOffset(guess, tz);
  ts = guess - tzOffset(ts, tz); // once more, in case the offset differs at the result (DST)
  return ts;
}

function validZone(tz) {
  if (!tz) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch (e) { return false; }
}

// Reset time (epoch ms) from "…|<epoch seconds>" or "resets 3pm" / "resets 3:30pm (Asia/Jakarta)".
// A time without a date is the next time the clock shows it: "resets 3pm" read at 4 pm is tomorrow.
// The zone in brackets wins; otherwise `tz`, otherwise this device's zone.
function parseReset(text, now, tz) {
  text = String(text || '');
  now = now === undefined ? Date.now() : now;
  const epoch = /\|\s*(\d{10})\b/.exec(text);
  if (epoch) return Number(epoch[1]) * 1000;
  const m = /\bresets\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i.exec(text);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] || 0);
  const ampm = (m[3] || '').toLowerCase();
  if (ampm === 'pm' && h < 12) h += 12;
  if (ampm === 'am' && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  const zone = validZone(m[4] && m[4].trim()) ? m[4].trim() : validZone(tz) ? tz : Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today = new Date(now + tzOffset(now, zone)); // the date in that zone, in UTC fields
  for (let add = 0; add <= 1; add++) {
    const ts = wallToEpoch(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + add, h, min, zone);
    if (ts > now) return ts;
  }
  return null;
}

// The text of a stream-json result event (only its text fields: token counts are not statuses).
function resultText(r) {
  if (!r) return '';
  if (typeof r === 'string') return r;
  const out = [r.result, r.subtype, r.error, r.api_error];
  if (Array.isArray(r.errors)) out.push(...r.errors);
  return out.filter((x) => typeof x === 'string').join('\n');
}

function classify({ result, stderr, code } = {}, now) {
  const text = resultText(result) + '\n' + String(stderr || '');
  if (LIMIT_RE.test(text)) return { kind: 'limit', until: parseReset(text, now) };
  if (NETWORK_RE.test(text)) return { kind: 'network' };
  return { kind: 'error' };
}

module.exports = {
  classify, parseReset, backoff, realClock,
  NET_BACKOFF_MS, GIVE_UP_MS, QUICK_DEATH_MS, QUICK_DEATHS, LIMIT_RETRY_MS, LIMIT_MARGIN_MS
};
