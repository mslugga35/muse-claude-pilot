import test from 'node:test';
import assert from 'node:assert/strict';
import { pcSection, dailyPost, parseDailyPost, renderReport } from '../daily-report.js';

const summary = (over = {}) => ({
  date: '2026-12-04', runs: 15, minutes: 164, outcomes: { EXITED_OK: 14, EXITED_ERROR: 1 },
  inactivity: { minutesByReason: { MIN_GAP: 40, ALL_ATTEMPTED_RECENTLY: 320, LOW_MEMORY: 30, AHEAD_OF_BUDGET: 60 } },
  latestUsageReading: { observedAt: '2026-12-04T14:06:57.356Z', windows: { seven_day: { utilization: 0.43, resetsAt: 1796835600000 } }, overageEnabled: false },
  alerts: { fuseHit: false, lowMemoryStreak: false },
  ...over,
});

test('pcSection splits time into working, idle, held and blocked hours', () => {
  const s = pcSection(summary(), 'PC2', { finished: 4 });
  assert.equal(s.runHours, 2.7);
  assert.equal(s.idleHours, 6); // 40 + 320 min
  assert.equal(s.heldHours, 1);
  assert.equal(s.blockedHours, 0.5);
  assert.deepEqual(s.blockedBy, { LOW_MEMORY: 30 });
  assert.equal(s.weeklyUsedPct, 43);
  assert.equal(s.weeklyLeftPct, 57);
  assert.equal(s.finished, 4);
  assert.equal(s.unaccountedHours, 13.8);
  assert.equal(s.overage, false);
});

test('missing or partial summaries do not throw', () => {
  assert.deepEqual(pcSection(null, 'PC1'), { machine: 'PC1', missing: true });
  const s = pcSection({ date: '2026-12-04' }, 'PC1');
  assert.equal(s.runs, 0);
  assert.equal(s.weeklyUsedPct, null);
  assert.equal(s.finished, null);
});

test('daily post round-trips through the board body; the brief is never trusted', () => {
  const p = dailyPost(summary(), 'PC1');
  assert.match(p.brief, /^\[DAILY PC1 2026-12-04\] runs 15/);
  assert.deepEqual(parseDailyPost({ brief: 'anything', body: p.body }), { machine: 'PC1', summary: summary() });
  assert.equal(parseDailyPost({ body: '{"kind":"daily-worker-summary","machine":"PC9","summary":{}}' }), null);
  assert.equal(parseDailyPost({ body: 'not json' }), null);
  assert.equal(parseDailyPost(null), null);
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
