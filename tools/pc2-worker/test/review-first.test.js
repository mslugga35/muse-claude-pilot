// Review verdicts on in-flight work outrank general feedback (measured 12-02: 13 of 31 tasks had some newer post).
import { billed } from '../testkit/billing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideRun as decideRunGated, reviewVerdictAt } from '../lib.js';
const decideRun = billed(decideRunGated); // a fresh trusted "extra usage off" reading (testkit/billing.mjs)

const LATE = new Date('2026-11-26T17:00:00Z');
const task = (id, extra = {}) => ({ id, status: 'open', by: 'you', via: 'Muse', for: 'Pilot Harness (Claude Code PC2)', title: `t ${id}`, created_at: '2026-11-25T10:00:00Z', ...extra });
const HARNESS = '1111-8527-2703-8497';
const MUSE = '1111-0507-5348-4228';
const post = (brief, when, extra = {}) => ({ author: 'you', via: 'Codex Review Relay (Claude Code PC2 attended)', brief, when, ...extra });
const Y = (t) => `Yesterday, Wed, Nov 25, ${t} EST`;
// gen1 attempted long ago with general news; rv1 attempted recently, then got a CHANGES verdict
const state = { runs: [], attempts: { gen1: { count: 1, lastAt: '2026-11-25T09:00:00Z' }, rv1: { count: 1, lastAt: '2026-11-25T16:00:00Z' } } };

test('a review verdict newer than the attempt beats general feedback on an older-attempted task', () => {
  const rows = [post('[REVIEW] rv1 @abc: CHANGES REQUESTED', Y('11:50am')), { author: 'you', via: 'Muse', via_number: MUSE, brief: 'status: gen1 still moving', when: Y('11:55am') }];
  assert.equal(decideRun({ now: LATE, openRows: [task('gen1'), task('rv1')], state, boardRows: rows }).taskId, 'rv1');
});

test('without a verdict, the PR #24 order holds (general feedback, oldest attempt first)', () => {
  const rows = [post('rv1 note', Y('11:50am')), { author: 'you', via: 'Muse', via_number: MUSE, brief: 'gen1 news', when: Y('11:55am') }];
  assert.equal(decideRun({ now: LATE, openRows: [task('gen1'), task('rv1')], state, boardRows: rows }).taskId, 'gen1');
});

test('harness-number verdicts, stale verdicts and alias-only mentions do not count', () => {
  const own = [post('[REVIEW] rv1: CHANGES REQUESTED', Y('11:50am'), { via: 'Pilot Harness (Claude Code PC2)', via_number: HARNESS })];
  const stale = [post('[REVIEW] rv1: CHANGES REQUESTED', Y('10:30am'))]; // before rv1 lastAt 16:00Z
  const alias = [post('[REVIEW] T-20261125-01: CHANGES REQUESTED', Y('11:50am'))];
  const t = task('rv1', { details: 'TASK_ID T-20261125-01' });
  // (an alias-only mention still counts as GENERAL feedback under PR #24; it just is not a verdict)
  for (const rows of [own, stale]) {
    assert.equal(decideRun({ now: LATE, openRows: [task('gen1'), t], state, boardRows: rows }).taskId, 'gen1');
  }
  assert.equal(reviewVerdictAt(t, alias, LATE), null);
});

test('lanes and the daily quota still outrank a verdict', () => {
  const rows = [post('[MUSE REVIEW] rv1: REVISE', Y('11:50am'))];
  assert.equal(decideRun({ now: LATE, openRows: [task('rv1'), task('dp1', { title: 'DEPLOY x' })], state, boardRows: rows }).taskId, 'dp1');
});

// ---- Codex round 1 (C1-C3, test coverage) ----
import { recordStart } from '../lib.js';
const both = (extra = {}) => ({ runs: [], attempts: { gen1: { count: 1, lastAt: '2026-11-25T09:00:00Z' }, rv1: { count: 1, lastAt: '2026-11-25T16:00:00Z' }, ...extra } });
test('C1: general feedback alone still promotes the MORE recently attempted task over a quiet older one', () => {
  const rows = [post('rv1 note', Y('11:50am'))]; // only rv1 has fresh (non-verdict) feedback
  assert.equal(decideRun({ now: LATE, openRows: [task('gen1'), task('rv1')], state: both(), boardRows: rows }).taskId, 'rv1');
});
test('C2: the over-quota class outranks a verdict in the same lane', () => {
  const rows = [post('[REVIEW] rv1: CHANGES REQUESTED', 'Today, Thu, Nov 26, 10:00am EST')]; // 15:00Z, after rv1's runs
  const s = { ...both(), runs: [{ taskId: 'rv1', startedAt: '2026-11-26T13:00:00Z' }, { taskId: 'rv1', startedAt: '2026-11-26T14:00:00Z' }] };
  assert.equal(decideRun({ now: LATE, openRows: [task('gen1'), task('rv1')], state: s, boardRows: rows }).taskId, 'gen1');
});
test('C2: a verdict never bypasses board parking, NOT-BEFORE, the trust filter or the minimum gap', () => {
  const rows = [post('[REVIEW] rv1: CHANGES REQUESTED', Y('11:50am'))];
  const parked = task('rv1', { blocked: 'waiting on owner', blocked_at: '2026-11-25T15:00:00Z' });
  const later = task('rv1', { details: 'NOT-BEFORE: 2026-11-27T00:00Z' });
  const refused = task('rv1', { via: 'Pilot Harness (Claude Code PC2)' });
  for (const t of [parked, later, refused]) assert.equal(decideRun({ now: LATE, openRows: [task('gen1'), t], state: both(), boardRows: rows }).taskId, 'gen1');
  const gap = recordStart(both(), 'gen1', new Date(+LATE - 60000));
  assert.equal(decideRun({ now: LATE, openRows: [task('gen1'), task('rv1')], state: gap, boardRows: rows }).action, 'SKIP');
});
test('C3: corrupt, missing or inherited attempt records never get verdict priority', () => {
  const rows = [post('[REVIEW] rv1: CHANGES REQUESTED', Y('11:50am'))];
  const corrupt = both({ rv1: { count: 1, lastAt: '0' } });
  assert.equal(decideRun({ now: LATE, openRows: [task('gen1'), task('rv1')], state: corrupt, boardRows: rows }).taskId, 'gen1');
  const inherited = { runs: [], attempts: Object.assign(Object.create({ rv1: { count: 1, lastAt: '2026-11-25T16:00:00Z' } }), { gen1: { count: 1, lastAt: '2026-11-25T09:00:00Z' } }) };
  // rv1 has no OWN record = never attempted, so it runs first as before (not via verdict priority)
  assert.equal(decideRun({ now: LATE, openRows: [task('gen1'), task('rv1')], state: inherited, boardRows: rows }).taskId, 'rv1');
});

// ---- Codex round 2 (C2 breaker + memory gate, C3 discriminating inherited-record case) ----
test('r2-C2: an open circuit breaker and the low-memory gate stop a verdict-bearing task', () => {
  const rows = [post('[REVIEW] rv1: CHANGES REQUESTED', Y('11:50am'))];
  const fails = Array.from({ length: 5 }, (_, i) => ({ taskId: `x${i}`, startedAt: `2026-11-26T1${i}:00:00Z`, endedAt: `2026-11-26T1${i}:05:00Z`, outcome: 'EXITED_ERROR' }));
  const tripped = { ...both(), runs: fails };
  const d = decideRun({ now: new Date('2026-11-26T15:30:00Z'), openRows: [task('gen1'), task('rv1')], state: tripped, boardRows: rows });
  assert.equal(d.reason, 'CIRCUIT_OPEN');
  const lm = decideRun({ now: LATE, openRows: [task('gen1'), task('rv1')], state: both(), boardRows: rows, freeMemoryMB: 100 });
  assert.equal(lm.reason, 'LOW_MEMORY');
});
test('r2-C3: an inherited (prototype) attempt record is ignored, so it cannot buy verdict priority', () => {
  const rows = [post('[REVIEW] rv1: CHANGES REQUESTED', Y('11:50am'))];
  const proto = { rv1: { count: 1, lastAt: '2026-11-25T16:00:00Z' } };
  const inherited = { runs: [], attempts: Object.create(proto) };
  // both never attempted (own records) -> stable order keeps new2 first; if the prototype record were accepted,
  // rv1 would get verdict class 0 and jump ahead.
  const d = decideRun({ now: LATE, openRows: [task('new2', { created_at: '2026-11-25T09:00:00Z' }), task('rv1')], state: inherited, boardRows: rows });
  assert.equal(d.taskId, 'new2');
});
