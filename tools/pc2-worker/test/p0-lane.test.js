// P0 lane (ma640i, owner 2026-12-02): a P0 task outranks every other lane and the soft per-day fairness rule.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideRun, recordStart } from '../lib.js';

const NOON = new Date('2026-11-25T17:00:00Z');
const task = (id, extra = {}) => ({ id, status: 'open', by: 'you', via: 'Muse', for: 'Pilot Harness (Claude Code PC2)', title: `t ${id}`, created_at: '2026-11-25T10:00:00Z', ...extra });
const review = { author: 'you', via: 'Claude', via_number: '1111-0000-0000-0009', brief: '[REVIEW] rv1: CHANGES REQUESTED', when: 'Today, Wed, Nov 25, 11:50am EST' };

test('regression 12-02: a new P0 runs before 13 older routine tasks', () => {
  const older = Array.from({ length: 13 }, (_, i) => task(`old${i}`, { created_at: `2026-11-24T0${i % 10}:00:00Z` }));
  const p = task('ma640i', { title: 'P0 (owner, Dec 2): PC1+PC2 unattended recovery', created_at: '2026-11-25T16:00:00Z' });
  assert.equal(decideRun({ now: NOON, openRows: [...older, p], state: { runs: [], attempts: {} } }).taskId, 'ma640i');
});

test('P0 outranks DEPLOY, this-repo tasks and review feedback; [P0] form counts too', () => {
  const state = { runs: [], attempts: { rv1: { count: 1, lastAt: '2026-11-25T16:30:00Z' } } };
  const rows = [review];
  const open = [task('rv1'), task('dp1', { title: 'DEPLOY x' }), task('in1', { details: 'REPO: mslugga35/muse-claude-pilot' }), task('p1', { title: '[P0] fix it' })];
  assert.equal(decideRun({ now: NOON, openRows: open, state, boardRows: rows }).taskId, 'p1');
});

test('P0 only when the title starts with it (no match mid-title, no P01, no lowercase)', () => {
  for (const title of ['Follow-up to P0 item', 'P01 thing', 'p0 lower', 'xP0']) {
    const d = decideRun({ now: NOON, openRows: [task('dp1', { title: 'DEPLOY x' }), task('np', { title })], state: { runs: [], attempts: {} } });
    assert.equal(d.taskId, 'dp1', title);
  }
});

test('a P0 past the soft 2-runs-a-day rule still goes first (multi-run P0 must not yield to routine work)', () => {
  let s = recordStart({ runs: [], attempts: {} }, 'p1', new Date('2026-11-25T13:00:00Z'));
  s = recordStart(s, 'p1', new Date('2026-11-25T14:00:00Z'));
  const review2 = { ...review, brief: '[REVIEW] p1: more', when: 'Today, Wed, Nov 25, 11:30am EST' }; // 16:30Z, newer than last attempt
  const d = decideRun({ now: NOON, openRows: [task('zz9'), task('p1', { title: 'P0 urgent' })], state: s, boardRows: [review2] });
  assert.equal(d.taskId, 'p1');
});

test('the hard daily ceiling still stops a P0 (G1 not bypassed)', () => {
  const runs = [];
  for (let i = 0; i < 6; i += 1) runs.push({ taskId: 'p1', startedAt: new Date(Date.parse('2026-11-25T13:10:00Z') + i * 40 * 60000).toISOString(), outcome: 'EXITED_OK' });
  const s = { runs, attempts: { p1: { count: 6, lastAt: '2026-11-25T16:30:00Z' } } };
  const fb = { ...review, brief: '[REVIEW] p1: more', when: 'Today, Wed, Nov 25, 11:50am EST' }; // fresh feedback, still capped
  const d = decideRun({ now: NOON, openRows: [task('p1', { title: 'P0 urgent' }), task('zz9')], state: s, boardRows: [fb] });
  assert.equal(d.taskId, 'zz9');
  const alone = decideRun({ now: NOON, openRows: [task('p1', { title: 'P0 urgent' })], state: s, boardRows: [fb] });
  assert.equal(alone.reason, 'TASK_DAILY_CEILING');
});
