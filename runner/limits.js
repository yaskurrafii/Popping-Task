'use strict';
// Why a `claude -p` run ended: the usage limit (and when it resets), network trouble, the login, or
// another error.
// The patterns live only here, tested against samples in test/fixtures/claude-outputs/.

// Only Claude's own usage/rate-limit wording: "Context limit reached" or a stray 429 in tool output
// must not pause a task (a false limit would pause and resume it over and over).
const LIMIT_KINDS = '(?:usage|5-hour|weekly|session|daily|opus|sonnet)';
const LIMIT_RE = new RegExp([
  'Claude AI usage limit',
  '\\b' + LIMIT_KINDS + '(?: usage)? limit (?:reached|exceeded)',
  '\\b(?:hit|reached) your (?:' + LIMIT_KINDS + ' )?(?:usage )?limit',
  'rate_limit_error',
  '(?:API Error|HTTP|status(?: code)?)[: ]+429\\b'
].join('|'), 'i');
const NETWORK_RE = new RegExp([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'Connection error', 'overloaded_error',
  'API Error: 5\\d\\d', '\\b529\\b',
  // git push over HTTPS/SSH (finish retries a push that failed for one of these)
  'Could not resolve host', 'Failed to connect to', 'Connection timed out', 'Connection reset', 'Connection refused',
  'Operation timed out', 'remote end hung up unexpectedly'
].join('|'), 'i');
// The login is missing, expired or revoked.
const AUTH_RE = /authentication_error|invalid api key|please run \/login|not logged in|oauth token (?:has )?(?:been )?(?:expired|revoked)|API Error: 401\b/i;

// Network back-off (30 s → 1 min → 2 min → 5 min, then every 5 min) and the give-up rule.
const NET_BACKOFF_MS = [30e3, 60e3, 120e3, 300e3];
const GIVE_UP_MS = 6 * 3600e3;
const QUICK_DEATH_MS = 2 * 60e3;
const QUICK_DEATHS = 5;
const LIMIT_RETRY_MS = 15 * 60e3; // limit without a reset time
const LIMIT_MARGIN_MS = 60e3; // wait this long past the reset time
const MAX_RESET_MS = 8 * 24 * 3600e3; // a reset further away than this is not believed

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

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const TIME = '(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)?';
const ZONE = '(?:\\s*\\(([^)]+)\\))?';
// "resets Dec 9, 5pm" / "resets Dec 9 at 5:30pm (Asia/Jakarta)" / "resets Dec 9"
const DATE_RE = new RegExp('\\bresets\\s+(?:on\\s+)?([a-z]{3,9})\\.?\\s+(\\d{1,2})\\b(?:(?:\\s*,\\s*|\\s+at\\s+|\\s+)' + TIME + ')?' + ZONE, 'i');
// "resets 3pm" / "resets 3:30pm (Asia/Jakarta)"
const TIME_RE = new RegExp('\\bresets\\s+(?:at\\s+)?' + TIME + ZONE, 'i');

function hour24(h, min, ampm) {
  h = Number(h || 0);
  min = Number(min || 0);
  ampm = (ampm || '').toLowerCase();
  if (ampm === 'pm' && h < 12) h += 12;
  if (ampm === 'am' && h === 12) h = 0;
  return h > 23 || min > 59 ? null : { h, min };
}

// Reset time (epoch ms) from "…|<epoch seconds>", "resets 3pm", "resets 3:30pm (Asia/Jakarta)" or
// "resets Dec 9, 5pm". A time without a date is the next time the clock shows it ("resets 3pm" read
// at 4 pm is tomorrow); a date without a year is its next occurrence, at midnight when no time is
// given. The zone in brackets wins; otherwise `tz`, otherwise this device's zone.
function parseReset(text, now, tz) {
  now = now === undefined ? Date.now() : now;
  const until = parseResetTime(String(text || ''), now, tz);
  // Usage limits reset within a week. A time beyond that is a misread: treat it as unknown (the
  // 15-minute retry) rather than pausing the device for months.
  return until != null && until - now > MAX_RESET_MS ? null : until;
}

function parseResetTime(text, now, tz) {
  const epoch = /\|\s*(\d{10})\b/.exec(text);
  if (epoch) return Number(epoch[1]) * 1000;
  const zoneOf = (z) => (validZone(z && z.trim()) ? z.trim() : validZone(tz) ? tz : Intl.DateTimeFormat().resolvedOptions().timeZone);
  // The first instant after `now` among the candidates (y, m, d in the zone).
  const next = (zone, t, days) => {
    for (const [y, m, d] of days) {
      const ts = wallToEpoch(y, m, d, t.h, t.min, zone);
      if (ts > now) return ts;
    }
    return null;
  };

  const d = DATE_RE.exec(text);
  const month = d ? MONTHS.indexOf(d[1].slice(0, 3).toLowerCase()) : -1;
  if (d && month >= 0) {
    const t = hour24(d[3], d[4], d[5]);
    if (!t) return null;
    const zone = zoneOf(d[6]);
    const year = new Date(now + tzOffset(now, zone)).getUTCFullYear();
    return next(zone, t, [[year, month, Number(d[2])], [year + 1, month, Number(d[2])]]);
  }

  const m = TIME_RE.exec(text);
  if (!m) return null;
  const t = hour24(m[1], m[2], m[3]);
  if (!t) return null;
  const zone = zoneOf(m[4]);
  const today = new Date(now + tzOffset(now, zone)); // the date in that zone, in UTC fields
  const [y, mo, day] = [today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()];
  return next(zone, t, [[y, mo, day], [y, mo, day + 1]]);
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
  if (AUTH_RE.test(text)) return { kind: 'auth' };
  return { kind: 'error' };
}

module.exports = {
  classify, parseReset, backoff, realClock,
  NET_BACKOFF_MS, GIVE_UP_MS, QUICK_DEATH_MS, QUICK_DEATHS, LIMIT_RETRY_MS, LIMIT_MARGIN_MS, MAX_RESET_MS
};
