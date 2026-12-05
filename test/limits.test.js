'use strict';
// Classifying how `claude -p` ended: usage limit (with its reset time), network trouble, or an error.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const limits = require('../runner/limits');

// A sample file: '#' comment lines, then "--- stdout ---", "--- stderr ---", "--- exit code ---".
function sample(name) {
  const text = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-outputs', name), 'utf8');
  const parts = {};
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^--- (stdout|stderr|exit code) ---$/.exec(line);
    if (m) { cur = m[1]; parts[cur] = []; continue; }
    if (cur) parts[cur].push(line);
  }
  const events = parts.stdout.filter((l) => l.trim()).map((l) => JSON.parse(l));
  return {
    result: events.filter((e) => e.type === 'result').pop() || null,
    stderr: parts.stderr.join('\n').trim(),
    code: Number(parts['exit code'].join('').trim())
  };
}

test('network-refused.txt (real capture) → network', () => {
  assert.deepStrictEqual(limits.classify(sample('network-refused.txt')), { kind: 'network' });
});

test('limit-epoch.txt → limit with the epoch reset time in ms', () => {
  assert.deepStrictEqual(limits.classify(sample('limit-epoch.txt')), { kind: 'limit', until: 1796457600 * 1000 });
});

test('limit-resets.txt → limit resetting at the next 3 pm (local time)', () => {
  const now = new Date(2026, 11, 5, 16, 0).getTime();
  assert.deepStrictEqual(limits.classify(sample('limit-resets.txt'), now), { kind: 'limit', until: new Date(2026, 11, 6, 15, 0).getTime() });
  const morning = new Date(2026, 11, 5, 9, 15).getTime();
  assert.strictEqual(limits.classify(sample('limit-resets.txt'), morning).until, new Date(2026, 11, 5, 15, 0).getTime());
});

test('resets 3pm at 16:00 → tomorrow 15:00', () => {
  const now = Date.UTC(2026, 11, 5, 16, 0);
  assert.strictEqual(limits.parseReset('5-hour limit reached ∙ resets 3pm', now, 'UTC'), Date.UTC(2026, 11, 6, 15, 0));
  assert.strictEqual(limits.parseReset('resets 3pm', Date.UTC(2026, 11, 5, 14, 59), 'UTC'), Date.UTC(2026, 11, 5, 15, 0));
  assert.strictEqual(limits.parseReset('resets 12am', now, 'UTC'), Date.UTC(2026, 11, 6, 0, 0));
  assert.strictEqual(limits.parseReset('resets 12pm', now, 'UTC'), Date.UTC(2026, 11, 6, 12, 0));
});

test('resets 3:30pm (Asia/Jakarta)', () => {
  // 05:00 UTC is 12:00 in Jakarta (UTC+7); 15:30 there is 08:30 UTC. The bracketed zone wins over tz.
  const now = Date.UTC(2026, 11, 5, 5, 0);
  assert.strictEqual(limits.parseReset('resets 3:30pm (Asia/Jakarta)', now, 'UTC'), Date.UTC(2026, 11, 5, 8, 30));
  // read after 15:30 Jakarta → the next day
  assert.strictEqual(limits.parseReset('resets 3:30pm (Asia/Jakarta)', Date.UTC(2026, 11, 5, 9, 0)), Date.UTC(2026, 11, 6, 8, 30));
  // an unknown zone falls back to tz
  assert.strictEqual(limits.parseReset('resets 3:30pm (Mars/Base)', now, 'UTC'), Date.UTC(2026, 11, 5, 15, 30));
});

test('epoch form', () => {
  const now = 1796457600000 - 3600e3;
  assert.strictEqual(limits.parseReset('Claude AI usage limit reached|1796457600', now), 1796457600000);
  assert.deepStrictEqual(limits.classify({ result: null, stderr: 'Claude AI usage limit reached|1796457600', code: 1 }, now),
    { kind: 'limit', until: 1796457600000 });
});

test('a reset more than 8 days away is treated as unknown', () => {
  const now = 1796457600000;
  assert.strictEqual(limits.parseReset('usage limit reached|' + (now / 1000 + 8 * 86400), now), now + 8 * 86400e3);
  assert.strictEqual(limits.parseReset('usage limit reached|' + (now / 1000 + 8 * 86400 + 60), now), null);
  assert.strictEqual(limits.parseReset('usage limit reached|1796457600', 0), null);
  assert.deepStrictEqual(limits.classify({ stderr: 'Claude AI usage limit reached|4102444800' }, now), { kind: 'limit', until: null });
});

test('limit without a reset time → until null', () => {
  assert.strictEqual(limits.parseReset('usage limit reached', Date.now()), null);
  assert.deepStrictEqual(limits.classify({ result: { result: 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}' }, stderr: '', code: 1 }),
    { kind: 'limit', until: null });
});

test('server and connection errors → network', () => {
  for (const text of ['API Error: 503 Service Unavailable', 'API Error: 529 {"type":"overloaded_error"}', 'Error: getaddrinfo ENOTFOUND api.anthropic.com',
    'read ECONNRESET', 'connect ETIMEDOUT 1.2.3.4:443', 'getaddrinfo EAI_AGAIN api.anthropic.com', 'API Error: Connection error.']) {
    assert.deepStrictEqual(limits.classify({ result: null, stderr: text, code: 1 }), { kind: 'network' }, text);
  }
});

test('unknown error → kind error', () => {
  assert.deepStrictEqual(limits.classify({ result: { subtype: 'error_max_turns', is_error: true, result: 'Reached max turns' }, stderr: '', code: 1 }), { kind: 'error' });
  assert.deepStrictEqual(limits.classify({ result: null, stderr: 'TypeError: x is not a function', code: 1 }), { kind: 'error' });
  // numbers in the result's other fields (token counts) are not read as HTTP statuses
  assert.deepStrictEqual(limits.classify({ result: { result: 'Broke', usage: { input_tokens: 429, output_tokens: 529 } }, stderr: '', code: 1 }), { kind: 'error' });
});

test('not a limit: "Context limit reached" and a stray 429 in tool output', () => {
  assert.deepStrictEqual(limits.classify({ result: { result: 'Context limit reached · /compact or /clear to continue', is_error: true }, stderr: '', code: 1 }), { kind: 'error' });
  assert.deepStrictEqual(limits.classify({ result: { result: 'Prompt is too long: context window limit reached' }, stderr: '', code: 1 }), { kind: 'error' });
  assert.deepStrictEqual(limits.classify({ result: null, stderr: 'Test failed at app.js:429\nexpected 429 rows, got 0', code: 1 }), { kind: 'error' });
  assert.deepStrictEqual(limits.classify({ result: null, stderr: 'git: rate limit reached for this repo? no', code: 1 }), { kind: 'error' });
  // Claude's own wordings still are
  for (const text of ['Claude AI usage limit reached|1796457600', '5-hour limit reached ∙ resets 3pm', 'Weekly limit reached ∙ resets Dec 9, 5pm',
    "You've hit your session limit · resets 3pm", 'API Error: 429 {"type":"error"}', '{"type":"rate_limit_error"}']) {
    assert.strictEqual(limits.classify({ result: null, stderr: text, code: 1 }).kind, 'limit', text);
  }
});

test('resets Dec 9, 5pm (date form)', () => {
  const now = Date.UTC(2026, 11, 5, 10, 0);
  assert.strictEqual(limits.parseReset('Weekly limit reached ∙ resets Dec 9, 5pm', now, 'UTC'), Date.UTC(2026, 11, 9, 17, 0));
  assert.strictEqual(limits.parseReset('resets Dec 9 at 5:30pm', now, 'UTC'), Date.UTC(2026, 11, 9, 17, 30));
  assert.strictEqual(limits.parseReset('resets Dec 9', now, 'UTC'), Date.UTC(2026, 11, 9, 0, 0));
  // a date already past this year is next year's; the bracketed zone is used
  assert.strictEqual(limits.parseReset('resets Jan 2, 9am (Asia/Jakarta)', Date.UTC(2026, 11, 30, 10, 0), 'UTC'), Date.UTC(2027, 0, 2, 2, 0));
  // ...but a reset weeks away is not believed
  assert.strictEqual(limits.parseReset('resets Jan 2, 9am (Asia/Jakarta)', now, 'UTC'), null);
  assert.strictEqual(limits.parseReset('resets December 9, 5pm', now, 'UTC'), Date.UTC(2026, 11, 9, 17, 0));
});
