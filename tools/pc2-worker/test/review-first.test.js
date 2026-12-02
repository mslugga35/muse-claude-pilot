// Review verdicts on in-flight work outrank general feedback (measured 12-02: 13 of 31 tasks had some newer post).
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideRun, reviewVerdictAt } from '../lib.js';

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
  const own = [post('[REVIEW] rv1: CHANGES REQUESTED', Y('11:50am'), { via: 'Claude', via_number: HARNESS })];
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
