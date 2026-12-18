// A run that died without an outcome (PC crash, reboot, killed worker) resumes after crashResumeMinutes, once.
// Before: it waited retryAfterHours (6 h) like an ordinary failure (measured by the POC-004 rehearsal, sc0zmc).
import { billed, probed } from '../testkit/billing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { decideRun as decideRunGated, recordStart } from '../lib.js';
const decideRun = billed(decideRunGated); // a fresh trusted "extra usage off" reading (testkit/billing.mjs)
import { checkOnce as checkOnceGated } from '../worker.js';
const checkOnce = probed(checkOnceGated); // billing probe answers "extra usage off" (testkit/billing.mjs)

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

test('a crashed run whose process is proven gone resumes without the 2 h wait; a second crash in a row still backs off', () => {
  const gone = { ...crashed, runs: [{ ...crashed.runs[0], dead: true }] };
  assert.equal(pick(crashed, after(61)).action, 'SKIP'); assert.equal(pick(gone, after(61)).action, 'RUN'); // past the first hour, where the budget rule holds everything without a usage reading
  const twice = started(gone, after(61)); twice.runs[1].dead = true;
  assert.equal(pick(twice, after(61 + 180)).reason, 'ALL_ATTEMPTED_RECENTLY');
});

test('the process number is stored while Claude runs, and the next run after a crash is told to continue', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crash-')); fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x');
  let stored = null; let prompt = null; const env = { CROSSWALK_POLLER_KEY: 'k' };
  const go = (now) => checkOnce({ home, now, env, readTasks: async () => [task], freeMemImpl: () => 8e9, cleanupImpl: async () => 0, cpuImpl: async () => 1, uptimeImpl: () => 86400 * 9,
    spawnImpl: (_e, a) => { prompt = a[1]; const c = new EventEmitter(); c.pid = 4242; c.kill = () => {}; setTimeout(() => { stored = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')).runs.at(-1).pid; c.emit('exit', 0, null); }, 10); return c; } });
  assert.equal((await go(T0)).outcome, 'EXITED_OK'); assert.equal(stored, 4242); assert.doesNotMatch(prompt, /earlier run/);
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ ...crashed, runs: [{ ...crashed.runs[0], pid: 1, dead: true }] }));
  assert.equal((await go(after(61))).outcome, 'EXITED_OK'); assert.match(prompt, /An earlier run of this task stopped.*continue after its last finished step/);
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
