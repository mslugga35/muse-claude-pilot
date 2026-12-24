import test from 'node:test';
import assert from 'node:assert/strict';
import { inactivitySummary } from '../lib.js';

const REASON = 'ALL_WAITING_ON_OTHERS';
const of = (periods, date) => inactivitySummary({ periods }, date);

test('an idle stretch over midnight counts on each day with its own part (PC1, Dec 23 to 24)', () => {
  const p = [{ reason: REASON, from: '2026-12-23T22:54:00Z', to: '2026-12-24T21:40:00Z' }]; // 5:54 PM to 4:40 PM ET
  const a = of(p, '2026-12-23'); const b = of(p, '2026-12-24');
  assert.equal(a.minutesByReason[REASON], 366); // to midnight ET
  assert.equal(b.minutesByReason[REASON], 1003); // from midnight ET, the last check covers 3 minutes
  assert.equal(b.periods[0].from, '2026-12-24T05:00:00.000Z');
  assert.deepEqual(of(p, '2026-12-25').minutesByReason, {});
  assert.deepEqual(of(p, '2026-12-22').minutesByReason, {});
});
test('a stretch over a whole day fills that day and never more', () => {
  const p = [{ reason: REASON, from: '2026-12-20T12:00:00Z', to: '2026-12-24T12:00:00Z' }];
  assert.equal(of(p, '2026-12-22').minutesByReason[REASON], 1440);
});
test('clock changes: 23 hours in March, 25 in November', () => {
  assert.equal(of([{ reason: REASON, from: '2026-03-06T00:00:00Z', to: '2026-03-10T00:00:00Z' }], '2026-03-08').minutesByReason[REASON], 1380);
  assert.equal(of([{ reason: REASON, from: '2026-10-30T00:00:00Z', to: '2026-11-03T00:00:00Z' }], '2026-11-01').minutesByReason[REASON], 1500);
});
test('a period inside one day is counted as before', () => {
  const s = of([{ reason: 'MIN_GAP', from: '2026-12-23T15:00:00Z', to: '2026-12-23T15:06:00Z' }, { reason: 'CPU_BUSY', from: '2026-12-23T16:00:00Z', to: '2026-12-23T16:00:00Z' }], '2026-12-23');
  assert.deepEqual(s, { minutesByReason: { MIN_GAP: 9, CPU_BUSY: 3 }, periods: [] });
});
