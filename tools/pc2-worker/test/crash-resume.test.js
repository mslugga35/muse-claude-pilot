// A run that died without an outcome (PC crash, reboot, killed worker) resumes after crashResumeMinutes, once.
// Before: it waited retryAfterHours (6 h) like an ordinary failure (measured by the POC-004 rehearsal, sc0zmc).
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideRun, recordStart } from '../lib.js';

const T0 = new Date('2026-11-25T14:00:00Z');
const after = (minutes) => new Date(+T0 + minutes * 60000);
const task = { id: 'cr1', status: 'open', by: 'you', via: 'Muse', for: 'Pilot Harness (Claude Code PC2)', title: 'crash', created_at: '2026-11-25T10:00:00Z' };
const started = (state, at) => recordStart(state, 'cr1', at);
const pick = (state, now) => decideRun({ now, openRows: [task], state, boardRows: [] });
const crashed = started({ runs: [], attempts: {} }, T0);

test('a crashed run resumes after 2 h, not before', () => {
  assert.equal(pick(crashed, after(119)).reason, 'ALL_ATTEMPTED_RECENTLY');
  assert.deepEqual([pick(crashed, after(120)).action, pick(crashed, after(120)).taskId], ['RUN', 'cr1']);
});

test('a run that reported a failure keeps the 6 h delay', () => {
  const failed = { ...crashed, runs: [{ ...crashed.runs[0], endedAt: after(5).toISOString(), outcome: 'EXITED_ERROR' }] };
  assert.equal(pick(failed, after(180)).reason, 'ALL_ATTEMPTED_RECENTLY');
  assert.equal(pick(failed, after(361)).action, 'RUN');
});

test('a crash right after an ordinary failure still resumes after 2 h', () => {
  const failedFirst = { ...crashed, runs: [{ taskId: 'cr1', startedAt: after(-400).toISOString(), outcome: 'EXITED_ERROR' }, crashed.runs[0]] };
  assert.equal(pick(failedFirst, after(119)).reason, 'ALL_ATTEMPTED_RECENTLY');
  assert.equal(pick(failedFirst, after(120)).action, 'RUN');
});

test('a second crash in a row falls back to the normal backoff (no crash loop)', () => {
  const twice = started(crashed, after(120));
  assert.equal(pick(twice, after(120 + 180)).reason, 'ALL_ATTEMPTED_RECENTLY');
});

test('the attempts cap still holds after a crash', () => {
  const capped = { ...crashed, attempts: { cr1: { count: 3, lastAt: T0.toISOString() } } };
  assert.equal(pick(capped, after(180)).reason, 'ALL_ATTEMPTED_RECENTLY');
});

test('a run that finished normally keeps the 6 h delay', () => {
  const ok = { ...crashed, runs: [{ ...crashed.runs[0], endedAt: after(5).toISOString(), outcome: 'EXITED_OK' }] };
  assert.equal(pick(ok, after(180)).reason, 'ALL_ATTEMPTED_RECENTLY');
});
