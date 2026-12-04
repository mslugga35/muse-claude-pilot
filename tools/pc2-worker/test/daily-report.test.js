import test from 'node:test';
import assert from 'node:assert/strict';
import { pcSection, dailyPost, parseDailyPost, renderReport, elapsedDayMinutes } from '../daily-report.js';

const summary = (over = {}) => ({
  date: '2026-12-04', runs: 15, minutes: 164, outcomes: { EXITED_OK: 14, EXITED_ERROR: 1 },
  inactivity: { minutesByReason: { MIN_GAP: 40, ALL_ATTEMPTED_RECENTLY: 320, LOW_MEMORY: 30, AHEAD_OF_BUDGET: 60 } },
  latestUsageReading: { observedAt: '2026-12-04T14:06:57.356Z', windows: { seven_day: { utilization: 0.43, resetsAt: 1796835600000 } }, overageEnabled: false },
  alerts: { fuseHit: false, lowMemoryStreak: false },
  ...over,
});

test('pcSection splits time into working, idle, held and blocked hours', () => {
  const s = pcSection(summary(), 'PC2', { finished: 4, asOf: '2026-12-05T12:00:00Z' });
  assert.equal(s.runHours, 2.7);
  assert.equal(s.idleHours, 6); // 40 + 320 min
  assert.equal(s.heldHours, 1.5); // AHEAD_OF_BUDGET 60 + LOW_MEMORY 30: making room for the owner, not a fault
  assert.equal(s.blockedHours, 0);
  assert.deepEqual(s.blockedBy, {});
  assert.equal(s.weeklyUsedPct, 43);
  assert.equal(s.weeklyLeftPct, 57);
  assert.equal(s.finished, 4);
  assert.equal(s.unaccountedHours, 13.8); // a finished day counts 24 h
  // A report made at 18:30 ET counts only the 18.5 h that have passed, not the rest of the day.
  assert.equal(pcSection(summary(), 'PC2', { asOf: '2026-12-04T23:30:00Z' }).unaccountedHours, 8.3);
  const b = pcSection(summary({ inactivity: { minutesByReason: { BOARD_READ_FAILED: 90 } } }), 'PC2', { asOf: '2026-12-05T12:00:00Z' });
  assert.deepEqual(b.blockedBy, { BOARD_READ_FAILED: 90 });
  assert.equal(b.blockedHours, 1.5);
  assert.equal(s.overage, false);
});

test('missing or partial summaries do not throw', () => {
  assert.deepEqual(pcSection(null, 'PC1'), { machine: 'PC1', missing: true });
  const s = pcSection({ date: '2026-12-04' }, 'PC1');
  assert.equal(s.runs, 0);
  assert.equal(s.weeklyUsedPct, null);
  assert.equal(s.finished, null);
});

test('daily post round-trips through the board body; the brief must match and is never used for numbers', () => {
  const p = dailyPost(summary(), 'PC1');
  assert.match(p.brief, /^\[DAILY PC1 2026-12-04\] runs 15/);
  assert.equal(parseDailyPost({ body: p.body, author: 'you', via: 'Claude Code PC1' }), null, 'the sender must always be checked');
  assert.equal(parseDailyPost({ body: p.body, author: 'someone-else', via: 'Claude Code PC1' }, { fromVia: { PC1: /^claude code pc1/i } }), null, 'only the owner account');
  const fromVia = { PC1: /^claude code pc1/i, PC2: /^pilot harness/i };
  assert.deepEqual(parseDailyPost({ ...p, author: 'you', via: 'Claude Code PC1 Worker' }, { fromVia }), { machine: 'PC1', summary: summary() });
  for (const brief of ['note', '[DAILY PC2 2026-12-04]', '[DAILY PC1 2026-12-03]', undefined]) assert.equal(parseDailyPost({ ...p, brief, author: 'you', via: 'Claude Code PC1' }, { fromVia }), null, `brief ${brief}`);
  assert.equal(parseDailyPost({ body: p.body, author: 'you', via: 'Muse' }, { fromVia }), null, 'only that PC worker');
  assert.equal(parseDailyPost({ body: '{"kind":"daily-worker-summary","machine":"PC9","summary":{}}' }), null);
  assert.equal(parseDailyPost({ body: 'not json' }), null);
  assert.equal(parseDailyPost(null), null);
});

test('hostile numbers cannot break the report or put free text in it', () => {
  const bad = { date: 'click http://x', runs: 1e99, minutes: -5, outcomes: {}, inactivity: { minutesByReason: { 'click http://x': 60 } }, latestUsageReading: { observedAt: 'x', windows: { seven_day: { utilization: 0.5, resetsAt: 1e20 } } } };
  const r = renderReport([pcSection(bad, 'PC1')], { date: '2026-12-04' });
  assert.ok(!/http/.test(r.brief + r.body));
  assert.match(r.body, /Blocked by: OTHER 1 h/);
});

test('elapsed minutes of an ET day', () => {
  assert.equal(elapsedDayMinutes('2026-12-04', '2026-12-04T23:30:00Z'), 18 * 60 + 30);
  assert.equal(elapsedDayMinutes('2026-12-03', '2026-12-04T23:30:00Z'), 1440);
  assert.equal(elapsedDayMinutes('2026-12-05', '2026-12-04T23:30:00Z'), 0);
  assert.equal(elapsedDayMinutes('2026-12-04', 'garbage'), 1440);
});

test('combined report uses the freshest usage reading and flags paid extra usage', () => {
  const pc1 = pcSection(summary({ latestUsageReading: { observedAt: '2026-12-04T20:00:00Z', windows: { seven_day: { utilization: 0.5, resetsAt: 1796835600000 } }, isUsingOverage: true } }), 'PC1', { finished: 3 });
  const pc2 = pcSection(summary(), 'PC2', { finished: 4 });
  const r = renderReport([pc1, pc2], { date: '2026-12-04', generatedAt: 'T' });
  assert.match(r.brief, /weekly allowance used 50% \(50% left\)/);
  assert.match(r.body, /Total finished assignments: 7/);
  assert.match(r.body, /PAID EXTRA USAGE ON/);
  const none = renderReport([pcSection(null, 'PC1'), pc2], { date: '2026-12-04' });
  assert.match(none.body, /PC1: no report received today/);
});
