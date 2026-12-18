// Charter §3.2: a due NOT-BEFORE checkpoint runs at the first poll at/after its time, ahead of reviews in its lane.
import { billed } from '../testkit/billing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideRun as decideRunGated, dueCheckpoint, recordStart, WORKER_DEFAULTS, strictTime, attemptAt } from '../lib.js';
const decideRun = billed(decideRunGated); // a fresh trusted "extra usage off" reading (testkit/billing.mjs)

const LATE = new Date('2026-11-26T17:00:00Z');
const task = (id, extra = {}) => ({ id, status: 'open', by: 'you', via: 'Muse', for: 'Pilot Harness (Claude Code PC2)', title: `t ${id}`, created_at: '2026-11-25T10:00:00Z', ...extra });
const review = { author: 'you', via: 'Codex Review Relay (x)', brief: '[REVIEW] rv1: CHANGES REQUESTED', when: 'Yesterday, Wed, Nov 25, 11:50am EST' };
// a fresh on-pace reading keeps these ordering tests clear of the weekly pace governor
const state = { runs: [], attempts: { rv1: { count: 1, lastAt: '2026-11-25T16:00:00Z' } }, limits: { windows: { seven_day: { utilization: 0, resetsAt: Date.parse('2027-01-01T00:00:00Z') } } } };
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
  // cp1's n failed runs start at day+hour, one hour apart; its attempt record's lastAt is the LAST failed run's start
  // (recordStart writes both at the same instant). All before the 16:50 NOT-BEFORE time, so cp1 is still due.
  const failed = (n, day, hour) => {
    const at = (i) => `${day}T${String(hour + i).padStart(2, '0')}:00:00Z`;
    const runs = Array.from({ length: n }, (_, i) => ({ taskId: 'cp1', startedAt: at(i), endedAt: at(i).replace(':00:00Z', ':05:00Z'), outcome: 'EXITED_ERROR' }));
    return { runs, attempts: { ...state.attempts, cp1: { count: n, lastAt: at(n - 1) } } };
  };
  // G2: 3 consecutive failures block it outright, even when nothing else is open. The failures are a day old, so the
  // G3 backoff (6 h x 2^2 = 24 h after 25th 12:00) is already over at 26th 17:00: only G2 can be the reason, and the
  // SKIP carries cp1 in its blocked map (only the G2 branch writes it).
  // The attempt cap (maxAttemptsPerTask, default 3) is raised so it cannot supply the rejection in G2's place: with G2's
  // `return false` removed, the 3-failure fixture would run and this test fails (Codex c2r1-C2).
  const cfgG2 = { ...WORKER_DEFAULTS, maxAttemptsPerTask: 10 };
  const g2 = decideRun({ now: LATE, openRows: [due], state: failed(3, '2026-11-25', 10), boardRows: [], cfg: cfgG2 });
  assert.equal(g2.action, 'SKIP');
  assert.equal(g2.reason, 'ALL_ATTEMPTED_RECENTLY');
  assert.deepEqual(g2.blocked, { cp1: { failures: 3 } });
  // control: the same fixture with 2 failures (under G2; G3 12 h after 25th 11:00 is over) IS picked
  assert.equal(decideRun({ now: LATE, openRows: [due], state: failed(2, '2026-11-25', 10), boardRows: [], cfg: cfgG2 }).taskId, 'cp1');
  // G3: 1 failure at 14:00 (run start = attempt lastAt) -> 6 h backoff not over at 17:00 -> rv1 (verdict) runs instead
  const g3 = failed(1, '2026-11-26', 14);
  assert.equal(g3.runs[0].startedAt, g3.attempts.cp1.lastAt);
  assert.equal(decideRun({ now: LATE, openRows: [due, task('rv1')], state: g3, boardRows: [review] }).taskId, 'rv1');
  // G3 alone: cp1 is not G2-blocked, it is simply not ready yet
  const g3alone = decideRun({ now: LATE, openRows: [due], state: g3, boardRows: [] });
  assert.equal(g3alone.reason, 'ALL_ATTEMPTED_RECENTLY');
  assert.equal(g3alone.blocked, undefined);
  // control: past the 6 h backoff (20:00) the same fixture is picked
  assert.equal(decideRun({ now: new Date('2026-11-26T20:00:00Z'), openRows: [due], state: g3, boardRows: [] }).taskId, 'cp1');
});

// ---- Codex cycle 2 round 1 (C1: a non-string lastAt is corrupt, never coerced) ----
test('c2r1-C1: array / object / number lastAt is CORRUPT: never picked, never due, never unparked; a peer runs; no throw', () => {
  const badToString = { toString: null };
  assert.equal(strictTime(['2026-11-26T09:00:00Z']), null);
  assert.equal(strictTime(badToString), null); // String(obj) would throw here
  assert.equal(strictTime(Date.parse('2026-11-26T09:00:00Z')), null);
  assert.equal(strictTime('2026-11-26T09:00:00Z') !== null, true); // control: a real string still parses
  for (const lastAt of [['2026-11-25T09:00:00Z'], badToString, Date.parse('2026-11-25T09:00:00Z')]) {
    const s = { runs: [], attempts: { rv1: { count: 1, lastAt: '2026-11-25T09:00:00Z' }, cp1: { count: 1, lastAt } } };
    assert.equal(attemptAt(s.attempts.cp1), null);
    // alone: skipped (fail closed), not "never attempted"
    assert.notEqual(decideRun({ now: LATE, openRows: [cp('2026-11-26T16:50:00Z')], state: s, boardRows: [] }).taskId, 'cp1');
    // an eligible peer still runs (no throw, no starvation)
    assert.equal(decideRun({ now: LATE, openRows: [cp('2026-11-26T16:50:00Z'), task('rv1')], state: s, boardRows: [review] }).taskId, 'rv1');
    // parked + a qualifying Muse unpark signal: stays parked
    const parked = task('cp1', { blocked: 'waiting on owner', blocked_at: '2026-11-25T15:00:00Z' });
    const muse = [{ author: 'you', via: 'Muse', via_number: '1111-0507-5348-4228', brief: 'cp1 go', when: 'Yesterday, Wed, Nov 25, 11:50am EST' }];
    assert.equal(boardBlockedSkip(parked, muse, LATE, s), 'BLOCKED_OWNER');
  }
  // control: the same record with a string lastAt IS picked when alone (proves the fixture is otherwise runnable)
  const ok = { runs: [], attempts: { cp1: { count: 1, lastAt: '2026-11-25T09:00:00Z' } } };
  assert.equal(decideRun({ now: LATE, openRows: [cp('2026-11-26T16:50:00Z')], state: ok, boardRows: [] }).taskId, 'cp1');
});

// ---- Independent review 12-03 (Adversarial Evaluator): a due checkpoint is eligible, not just first in order ----
test('r3-1: a due checkpoint with an earlier SUCCESSFUL attempt skips the retry delay and the attempts cap', () => {
  const ok = (count, lastAt) => ({ runs: [{ taskId: 'cp1', startedAt: lastAt, endedAt: lastAt, outcome: 'EXITED_OK' }], attempts: { ...state.attempts, cp1: { count, lastAt } } });
  // A: attempted at 14:00 (ok), due at 16:50, polled at 17:00 -> runs now (plain 6 h retry delay does not apply)
  assert.equal(decideRun({ now: LATE, openRows: [task('n1'), cp('2026-11-26T16:50:00Z')], state: ok(1, '2026-11-26T14:00:00Z'), boardRows: [] }).taskId, 'cp1');
  // B: attempts cap reached (3) but due since its last attempt -> runs
  assert.equal(decideRun({ now: LATE, openRows: [task('n1'), cp('2026-11-26T16:50:00Z')], state: ok(3, '2026-11-26T14:00:00Z'), boardRows: [] }).taskId, 'cp1');
  // control: the same records with a NOT-BEFORE still in the future -> not picked
  assert.notEqual(decideRun({ now: LATE, openRows: [task('n1'), cp('2026-11-26T18:00:00Z')], state: ok(3, '2026-11-26T14:00:00Z'), boardRows: [] }).taskId, 'cp1');
});
test('r3-2: a checkpoint that snoozes itself to a time already past is bounded by the per-task daily ceiling', () => {
  let s = { runs: [], attempts: {} };
  let t = new Date('2026-11-26T14:00:00Z');
  let ran = 0;
  for (let i = 0; i < 30; i++) {
    // each run "snoozes" by setting NOT-BEFORE to 1 minute after its own start (already past at the next poll)
    const nb = s.attempts.cp1 ? new Date(Date.parse(s.attempts.cp1.lastAt) + 60000).toISOString() : '2026-11-26T13:00:00Z';
    const d = decideRun({ now: t, openRows: [cp(nb)], state: s, boardRows: [] });
    if (d.taskId === 'cp1') { ran++; s = recordStart(s, 'cp1', t); s.runs[s.runs.length - 1].outcome = 'EXITED_OK'; }
    t = new Date(+t + 11 * 60000);
  }
  assert.ok(ran <= WORKER_DEFAULTS.hardMaxRunsPerTaskPerDay, `ran ${ran}`);
});
