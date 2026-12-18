// Scheduled checkpoints via NOT-BEFORE (owner 2026-12-02): run by the existing worker, survive session closures.
import { billed } from '../testkit/billing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideRun as decideRunGated, notBeforeSkip, harnessTasks } from '../lib.js';
const decideRun = billed(decideRunGated); // a fresh trusted "extra usage off" reading (testkit/billing.mjs)

const NOON = new Date('2026-11-25T17:00:00Z');
const task = (id, extra = {}) => ({ id, status: 'open', by: 'you', via: 'Muse', for: 'Pilot Harness (Claude Code PC2)', title: `t ${id}`, created_at: '2026-11-25T10:00:00Z', ...extra });
const empty = () => ({ runs: [], attempts: {} });

test('a checkpoint before its time is skipped and the next task runs; after its time it runs', () => {
  const cp = task('cp1', { details: 'Deadline check for PR #22.\nNOT-BEFORE: 2026-11-25T20:27:00Z\nthen do X' });
  const d1 = decideRun({ now: NOON, openRows: [cp, task('ok1', { created_at: '2026-11-25T11:00:00Z' })], state: empty(), boardRows: [] });
  assert.deepEqual([d1.action, d1.taskId], ['RUN', 'ok1']);
  const d2 = decideRun({ now: new Date('2026-11-25T20:27:00Z'), openRows: [cp], state: empty(), boardRows: [] });
  assert.deepEqual([d2.action, d2.taskId], ['RUN', 'cp1']);
});

test('only a pending checkpoint: SKIP with NOT_BEFORE, no idle run spent on it', () => {
  const cp = task('cp1', { details: 'NOT-BEFORE: 2026-11-25T20:27-05:00' });
  const d = decideRun({ now: NOON, openRows: [cp], state: empty(), boardRows: [] });
  assert.equal(d.action, 'SKIP');
  assert.deepEqual(d.waiting, { cp1: 'NOT_BEFORE' });
});

test('invalid, zone-less or duplicated NOT-BEFORE fails closed', () => {
  for (const details of ['NOT-BEFORE: tomorrow', 'NOT-BEFORE: 2026-11-25T20:27:00', 'NOT-BEFORE:', 'NOT-BEFORE: 2026-11-25T20:27Z\nNOT-BEFORE: 2026-11-24T20:27Z']) {
    assert.equal(notBeforeSkip(task('cp1', { details }), NOON), 'NOT_BEFORE_INVALID', details);
  }
});

test('no NOT-BEFORE line, or the phrase mid-sentence, changes nothing', () => {
  assert.equal(notBeforeSkip(task('a1', { details: 'ordinary task; mentions NOT-BEFORE: x inline' }), NOON), null);
  assert.equal(notBeforeSkip(task('a1'), NOON), null);
});

test('NOT-BEFORE never admits an untrusted task', () => {
  const evil = task('ev1', { via: 'Pilot Harness (Claude Code PC2)', details: 'NOT-BEFORE: 2020-01-01T00:00Z' });
  assert.deepEqual(harnessTasks([evil]).map((t) => t.id), []);
  const d = decideRun({ now: NOON, openRows: [evil], state: empty(), boardRows: [] });
  assert.notEqual(d.taskId, 'ev1'); // at most the daily IDLE check, never the refused task
});

// ---- Codex round 1 (C1 HIGH, C2 MEDIUM, C3 LOW) ----
import { strictTime } from '../lib.js';
test('C1: a directive line with extra tokens or odd spacing is never ignored (fails closed)', () => {
  for (const details of ['NOT-BEFORE: 2026-11-25T20:27:00Z UTC', 'not-before:2026-11-25T20:27Z later', 'NOT-BEFORE: 2026-11-25T20:27Z\r\nNOT-BEFORE: junk']) {
    assert.equal(notBeforeSkip(task('cp1', { details }), new Date('2030-01-01T00:00Z')), 'NOT_BEFORE_INVALID', details);
  }
  assert.equal(notBeforeSkip(task('cp1', { details: '  NOT-BEFORE:   2026-11-25T20:27Z  \r\nrest' }), NOON), 'NOT_BEFORE');
});
test('C2: sub-millisecond deadlines round up, never release early', () => {
  assert.equal(strictTime('2026-11-25T20:27:00.000001Z', { roundUp: true }), Date.parse('2026-11-25T20:27:00.000Z') + 1);
  // C4 (round 2): blocked_at keeps truncation, so feedback strictly later still counts as later
  assert.equal(strictTime('2026-11-25T20:26:59.999999Z'), Date.parse('2026-11-25T20:26:59.999Z'));
  assert.equal(notBeforeSkip(task('cp1', { details: 'NOT-BEFORE: 2026-11-25T20:27:00.000001Z' }), new Date('2026-11-25T20:27:00.000Z')), 'NOT_BEFORE');
  assert.equal(strictTime('2026-11-25T20:27:00.123000Z'), Date.parse('2026-11-25T20:27:00.123Z'));
});
test('C3: four-digit years 0000-0099 are not remapped to 19xx', () => {
  assert.equal(new Date(strictTime('0050-01-01T00:00Z')).getUTCFullYear(), 50);
});
