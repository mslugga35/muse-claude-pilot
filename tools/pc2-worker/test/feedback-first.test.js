// Feedback first (charter §3a): a review on in-flight work outranks never-attempted tasks inside the same lane.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideRun } from '../lib.js';

const NOON = new Date('2026-11-25T17:00:00Z');
const task = (id, extra = {}) => ({ id, status: 'open', by: 'you', via: 'Muse', for: 'Pilot Harness (Claude Code PC2)', title: `t ${id}`, created_at: '2026-11-25T10:00:00Z', ...extra });
const MUSE = '1111-0507-5348-4228';
const HARNESS = '1111-8527-2703-8497';
const review = { author: 'you', via: 'Claude', via_number: '1111-0000-0000-0009', brief: '[REVIEW] rv1: CHANGES REQUESTED', when: 'Today, Wed, Nov 25, 11:50am EST' }; // 16:50Z
const state = { runs: [], attempts: { rv1: { count: 1, lastAt: '2026-11-25T16:30:00Z' } } };

test('a task with a review newer than its last attempt runs before never-attempted tasks', () => {
  const rows = [review];
  const d = decideRun({ now: NOON, openRows: [task('new1'), task('rv1', { created_at: '2026-11-25T11:00:00Z' })], state, boardRows: rows });
  assert.deepEqual([d.action, d.taskId], ['RUN', 'rv1']);
});

test('without new feedback the old fairness order holds (never-attempted first)', () => {
  const d = decideRun({ now: NOON, openRows: [task('new1'), task('rv1')], state, boardRows: [] });
  assert.equal(d.taskId, 'new1');
});

test('a harness post or a review older than the last attempt does not jump the queue', () => {
  const own = { ...review, via: 'Pilot Harness (Claude Code PC2)', via_number: HARNESS };
  const old = { ...review, when: 'Today, Wed, Nov 25, 11:00am EST' }; // 16:00Z < lastAt
  for (const rows of [[own], [old]]) {
    const d = decideRun({ now: NOON, openRows: [task('new1'), task('rv1')], state, boardRows: rows });
    assert.equal(d.taskId, 'new1');
  }
});

test('lanes still win: a DEPLOY task outranks feedback in a lower lane', () => {
  const rows = [review];
  const d = decideRun({ now: NOON, openRows: [task('rv1'), task('dp1', { title: 'DEPLOY x' })], state, boardRows: rows });
  assert.equal(d.taskId, 'dp1');
});

test('Muse-number feedback counts too', () => {
  const rows = [{ ...review, via: 'Muse', via_number: MUSE }];
  const d = decideRun({ now: NOON, openRows: [task('new1'), task('rv1')], state, boardRows: rows });
  assert.equal(d.taskId, 'rv1');
});

// ---- Codex round 1 (C1-C4) ----
import { recordStart, boardBlockedSkip } from '../lib.js';
const LATE = new Date('2026-11-26T17:00:00Z'); // both attempted tasks are retry-eligible (>6 h) here
const two = { runs: [], attempts: { rv1: { count: 1, lastAt: '2026-11-25T16:30:00Z' }, old1: { count: 1, lastAt: '2026-11-25T09:00:00Z' } } };
const revAt = (when) => ({ ...review, brief: '[REVIEW] rv1: CHANGES', when });

test('C4/F2: both eligible, no feedback: least-recently-attempted wins even when created later', () => {
  const d = decideRun({ now: LATE, openRows: [task('rv1', { created_at: '2026-11-25T08:00:00Z' }), task('old1', { created_at: '2026-11-25T09:30:00Z' })], state: two, boardRows: [] });
  assert.equal(d.taskId, 'old1');
});

test('C4/F1+F4: both eligible: fresh trusted feedback promotes rv1; harness or stale feedback does not', () => {
  const rows = [revAt('Yesterday, Wed, Nov 25, 11:50am EST')];
  const open = [task('old1'), task('rv1')];
  assert.equal(decideRun({ now: LATE, openRows: open, state: two, boardRows: rows }).taskId, 'rv1');
  const own = [{ ...rows[0], via: 'Pilot Harness (Claude Code PC2)', via_number: HARNESS }];
  const stale = [revAt('Yesterday, Wed, Nov 25, 11:00am EST')]; // 16:00Z < rv1 lastAt 16:30Z
  for (const r of [own, stale]) assert.equal(decideRun({ now: LATE, openRows: open, state: two, boardRows: r }).taskId, 'old1');
});

test('C4/F3: quota class and the G1 hard cap still win over fresh feedback', () => {
  const rows = [review];
  const busy = { runs: [{ taskId: 'rv1', startedAt: '2026-11-25T14:00:00Z' }, { taskId: 'rv1', startedAt: '2026-11-25T15:00:00Z' }], attempts: state.attempts };
  assert.equal(decideRun({ now: NOON, openRows: [task('new1'), task('rv1')], state: busy, boardRows: rows }).taskId, 'new1'); // over maxRunsPerTaskPerDay
  const capped = { runs: Array.from({ length: 6 }, (_, i) => ({ taskId: 'rv1', startedAt: `2026-11-25T1${i}:00:00Z` })), attempts: state.attempts };
  assert.notEqual(decideRun({ now: NOON, openRows: [task('rv1')], state: capped, boardRows: rows }).taskId, 'rv1'); // G1
});

test('C4: after recordStart the same review no longer promotes the task (no promotion loop)', () => {
  const rows = [review];
  const s1 = recordStart(state, 'rv1', new Date('2026-11-25T16:55:00Z'));
  const later = new Date('2026-11-25T17:10:00Z'); // past the 10-min gap after the recorded start
  assert.equal(decideRun({ now: later, openRows: [task('new1'), task('rv1')], state: s1, boardRows: rows }).taskId, 'new1');
});

test('C1/C3: garbage lastAt never promotes and never unparks', () => {
  const bad = { runs: [], attempts: { rv1: { count: 1, lastAt: '0' } } };
  assert.equal(decideRun({ now: NOON, openRows: [task('new1'), task('rv1')], state: bad, boardRows: [review] }).taskId, 'new1');
  const parked = task('rv1', { blocked: 'waiting on owner', blocked_at: '2026-11-25T15:00:00Z' });
  const museRow = [{ ...review, via: 'Muse', via_number: MUSE, brief: 'rv1 go' }];
  assert.equal(boardBlockedSkip(parked, museRow, NOON, bad), 'BLOCKED_OWNER');
});

test('C2: an id that names an inherited Object member is looked up as its own record only', () => {
  const t = task('isPrototypeOf');
  const d = decideRun({ now: NOON, openRows: [t], state: { runs: [], attempts: {} }, boardRows: [] });
  assert.deepEqual([d.action, d.taskId], ['RUN', 'isPrototypeOf']);
  const s = recordStart({ runs: [], attempts: {} }, 'isPrototypeOf', NOON);
  assert.equal(s.attempts.isPrototypeOf.count, 1);
});
