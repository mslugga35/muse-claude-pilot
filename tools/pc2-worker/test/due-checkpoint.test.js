// Charter §3.2: a due NOT-BEFORE checkpoint runs at the first poll at/after its time, ahead of reviews in its lane.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideRun, dueCheckpoint, recordStart } from '../lib.js';

const LATE = new Date('2026-11-26T17:00:00Z');
const task = (id, extra = {}) => ({ id, status: 'open', by: 'you', via: 'Muse', for: 'Pilot Harness (Claude Code PC2)', title: `t ${id}`, created_at: '2026-11-25T10:00:00Z', ...extra });
const review = { author: 'you', via: 'Codex Review Relay (x)', brief: '[REVIEW] rv1: CHANGES REQUESTED', when: 'Yesterday, Wed, Nov 25, 11:50am EST' };
const state = { runs: [], attempts: { rv1: { count: 1, lastAt: '2026-11-25T16:00:00Z' } } };
const cp = (when) => task('cp1', { created_at: '2026-11-26T12:00:00Z', details: `NOT-BEFORE: ${when}\ncheck X` });

test('a due checkpoint beats a pending review verdict and never-attempted work in the same lane', () => {
  const d = decideRun({ now: LATE, openRows: [task('new1'), task('rv1'), cp('2026-11-26T16:50:00Z')], state, boardRows: [review] });
  assert.equal(d.taskId, 'cp1');
});

test('not yet due: skipped (PR #23); after it ran once past its time it is ordinary again (no repeat priority)', () => {
  assert.notEqual(decideRun({ now: LATE, openRows: [task('rv1'), cp('2026-11-26T18:00:00Z')], state, boardRows: [review] }).taskId, 'cp1');
  const ran = recordStart(state, 'cp1', new Date('2026-11-26T16:55:00Z'));
  assert.equal(dueCheckpoint(cp('2026-11-26T16:50:00Z'), Date.parse(ran.attempts.cp1.lastAt), LATE), false);
  const later = new Date('2026-11-26T17:10:00Z');
  assert.equal(decideRun({ now: later, openRows: [task('rv1'), cp('2026-11-26T16:50:00Z')], state: ran, boardRows: [review] }).taskId, 'rv1');
});

test('lanes still win, and invalid/duplicate NOT-BEFORE is never due', () => {
  const d = decideRun({ now: LATE, openRows: [cp('2026-11-26T16:50:00Z'), task('dp1', { title: 'DEPLOY x' })], state, boardRows: [] });
  assert.equal(d.taskId, 'dp1');
  assert.equal(dueCheckpoint(task('x', { details: 'NOT-BEFORE: soon' }), null, LATE), false);
  assert.equal(dueCheckpoint(task('x', { details: 'NOT-BEFORE: 2026-11-26T16:00Z\nNOT-BEFORE: 2026-11-26T16:10Z' }), null, LATE), false);
});

test('a due checkpoint never bypasses the trust filter or board parking', () => {
  const refused = { ...cp('2026-11-26T16:50:00Z'), via: 'Pilot Harness (Claude Code PC2)' };
  const parked = { ...cp('2026-11-26T16:50:00Z'), blocked: 'waiting on owner', blocked_at: '2026-11-26T12:00:00Z' };
  for (const c of [refused, parked]) assert.equal(decideRun({ now: LATE, openRows: [task('rv1'), c], state, boardRows: [review] }).taskId, 'rv1');
});

// ---- Codex round 1 (C1 falsy corrupt records; C2/C3 coverage) ----
import { boardBlockedSkip } from '../lib.js';
test('C1: falsy/primitive OWN attempt records are corrupt: never picked, never due, never unparked', () => {
  for (const v of [null, false, 0, '', 'x', 7]) {
    const s = { runs: [], attempts: { rv1: { count: 1, lastAt: '2026-11-25T09:00:00Z' }, cp1: v } };
    const d = decideRun({ now: LATE, openRows: [task('rv1'), cp('2026-11-26T16:50:00Z')], state: s, boardRows: [review] });
    assert.equal(d.taskId, 'rv1', String(v));
    const alone = decideRun({ now: LATE, openRows: [cp('2026-11-26T16:50:00Z')], state: s, boardRows: [] });
    assert.notEqual(alone.taskId, 'cp1', String(v));
    const parked = task('cp1', { blocked: 'waiting on owner', blocked_at: '2026-11-25T15:00:00Z' });
    const muse = [{ author: 'you', via: 'Muse', via_number: '1111-0507-5348-4228', brief: 'cp1 go', when: 'Yesterday, Wed, Nov 25, 11:50am EST' }];
    assert.equal(boardBlockedSkip(parked, muse, LATE, s), 'BLOCKED_OWNER', String(v));
  }
});
test('C2: once run past its time, an ELIGIBLE checkpoint is not promoted again (a verdict task beats it)', () => {
  const ran = recordStart(state, 'cp1', new Date('2026-11-26T16:55:00Z'));
  // fresh general feedback on cp1 (after its 16:55 run) makes it eligible; rv1 has a verdict -> rv1 must win
  const rows = [review, { author: 'you', via: 'Codex Review Relay (x)', brief: 'cp1 note', when: 'Today, Thu, Nov 26, 11:58am EST' }];
  const later = new Date('2026-11-26T17:10:00Z');
  assert.equal(decideRun({ now: later, openRows: [cp('2026-11-26T16:50:00Z'), task('rv1')], state: ran, boardRows: rows }).taskId, 'rv1');
});
test('C3: the over-quota class, G1, low memory and an open breaker all still outrank a due checkpoint', () => {
  const q = { ...state, runs: [{ taskId: 'cp1', startedAt: '2026-11-26T13:00:00Z', outcome: 'EXITED_OK' }, { taskId: 'cp1', startedAt: '2026-11-26T14:00:00Z', outcome: 'EXITED_OK' }] };
  // cp1 has runs today but no attempt record after its time -> still due, yet over quota: rv1 (verdict) wins
  assert.equal(decideRun({ now: LATE, openRows: [cp('2026-11-26T16:50:00Z'), task('rv1')], state: q, boardRows: [review] }).taskId, 'rv1');
  const g1 = { ...state, runs: Array.from({ length: 6 }, (_, i) => ({ taskId: 'cp1', startedAt: `2026-11-26T1${i}:00:00Z`, outcome: 'EXITED_OK' })) };
  assert.notEqual(decideRun({ now: LATE, openRows: [cp('2026-11-26T16:50:00Z')], state: g1, boardRows: [] }).taskId, 'cp1');
  assert.equal(decideRun({ now: LATE, openRows: [cp('2026-11-26T16:50:00Z')], state, boardRows: [], freeMemoryMB: 100 }).reason, 'LOW_MEMORY');
  const fails = Array.from({ length: 5 }, (_, i) => ({ taskId: `x${i}`, startedAt: `2026-11-26T1${i}:00:00Z`, endedAt: `2026-11-26T1${i}:05:00Z`, outcome: 'EXITED_ERROR' }));
  assert.equal(decideRun({ now: new Date('2026-11-26T15:30:00Z'), openRows: [cp('2026-11-26T15:00:00Z')], state: { ...state, runs: fails }, boardRows: [] }).reason, 'CIRCUIT_OPEN');
});

// ---- Codex round 2 (C3: gap, G2, G3 with a due checkpoint) ----
test('r2-C3: the minimum gap, G2 failure blocking and G3 backoff all still hold for a due checkpoint', () => {
  const due = cp('2026-11-26T16:50:00Z');
  // gap: any run 1 minute ago -> SKIP, even though cp1 is due
  const gap = recordStart(state, 'rv1', new Date(+LATE - 60000));
  assert.equal(decideRun({ now: LATE, openRows: [due], state: gap, boardRows: [] }).action, 'SKIP');
  // cp1 attempted BEFORE its time (14:00) so it is still due, but its runs failed
  const failed = (n) => ({ runs: Array.from({ length: n }, (_, i) => ({ taskId: 'cp1', startedAt: `2026-11-26T1${i}:00:00Z`, endedAt: `2026-11-26T1${i}:05:00Z`, outcome: 'EXITED_ERROR' })), attempts: { ...state.attempts, cp1: { count: n, lastAt: '2026-11-26T14:00:00Z' } } });
  // G2: 3 consecutive failures block it outright, even when nothing else is open
  assert.notEqual(decideRun({ now: LATE, openRows: [due], state: failed(3), boardRows: [] }).taskId, 'cp1');
  // G3: 1 failure at 14:00 -> 6 h backoff not over at 17:00 -> rv1 (verdict) runs instead
  assert.equal(decideRun({ now: LATE, openRows: [due, task('rv1')], state: failed(1), boardRows: [review] }).taskId, 'rv1');
});
