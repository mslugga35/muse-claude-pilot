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
