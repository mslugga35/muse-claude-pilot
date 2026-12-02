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
