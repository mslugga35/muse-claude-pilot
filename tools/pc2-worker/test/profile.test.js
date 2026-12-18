import { billed, probed, offReading } from '../testkit/billing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
os.freemem = () => 8 * 1024 ** 3;
import { MACHINE_PROFILES, WORKER_DEFAULTS as D, resolveProfile, harnessTasks, decideRun as decideRunGated } from '../lib.js';
const decideRun = billed(decideRunGated); // a fresh trusted "extra usage off" reading (testkit/billing.mjs)
import { checkOnce as checkOnceGated, readProfile } from '../worker.js';
const checkOnce = probed(checkOnceGated); // billing probe answers "extra usage off" (testkit/billing.mjs)

const NOON = new Date('2026-11-25T17:00:00Z');
const task = (id, forName) => ({ id, status: 'open', by: 'you', via: 'Muse', for: forName, title: `t ${id}`, created_at: '2026-11-24T10:00:00Z' });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'profile-test-'));

test('PC1 and PC2 name sets are disjoint (a task is never matched by both machines)', () => {
  const pc1 = MACHINE_PROFILES.PC1.harnessNames; const pc2 = MACHINE_PROFILES.PC2.harnessNames;
  assert.deepEqual(pc1, ['claude code pc1']);
  assert.equal(pc1.filter((n) => pc2.includes(n)).length, 0);
  assert.ok(!pc2.includes('claude code pc1'));
  assert.deepEqual(D.harnessNames, pc2, 'default (no profile) is the unchanged PC2 list');
});

test('profile selection: PC2 worker takes generic/PC2 names, never PC1; PC1 worker takes only PC1', () => {
  const rows = [task('a1', 'Claude Code PC1'), task('b2', 'Pilot Harness (Claude Code PC2)'), task('c3', 'Claude'), task('d4', 'Claude Code'), task('e5', 'Pilot Harness'), task('f6', 'Claude Code PC2')];
  const cfg = (p) => ({ ...D, ...MACHINE_PROFILES[p] });
  assert.deepEqual(harnessTasks(rows, cfg('PC1')).map((t) => t.id), ['a1']);
  assert.deepEqual(harnessTasks(rows, cfg('PC2')).map((t) => t.id).sort(), ['b2', 'c3', 'd4', 'e5', 'f6']);
});

test('PC1 profile makes no idle QUEUE EMPTY run; PC2 still does', () => {
  const state = { runs: [], attempts: {} };
  const late = new Date('2026-11-25T17:00:00Z');
  assert.equal(decideRun({ now: late, openRows: [], state, running: false, paused: false, cfg: { ...D, ...MACHINE_PROFILES.PC2 } }).action, 'RUN');
  assert.equal(decideRun({ now: late, openRows: [], state, running: false, paused: false, cfg: { ...D, ...MACHINE_PROFILES.PC1 } }).action, 'SKIP');
});

test('resolveProfile: default PC2, case-insensitive, unknown throws', () => {
  assert.equal(resolveProfile().machine, 'PC2');
  assert.equal(resolveProfile('pc1').machine, 'PC1');
  assert.throws(() => resolveProfile('PC3'), /unknown machine profile/);
  assert.throws(() => resolveProfile('__proto__'), /unknown machine profile/);
});

test('readProfile: missing file = PC2; profile.json picks PC1; garbage or unknown fails closed', () => {
  const d = tmp();
  assert.equal(readProfile(d).machine, 'PC2');
  fs.writeFileSync(path.join(d, 'profile.json'), '{"machine":"PC1"}');
  assert.equal(readProfile(d).machine, 'PC1');
  fs.writeFileSync(path.join(d, 'profile.json'), '{"machine":"PC9"}');
  assert.throws(() => readProfile(d), /unknown machine profile/);
  fs.writeFileSync(path.join(d, 'profile.json'), 'not json');
  assert.throws(() => readProfile(d));
});

test('checkOnce with the PC1 profile ignores PC2 tasks; config.json cannot override the profile', async () => {
  // A dry run never spends a billing probe: these homes start with a fresh trusted "extra usage off" reading, so the profile decides.
  const billedHome = (d = tmp()) => { fs.writeFileSync(path.join(d, 'state.json'), JSON.stringify({ runs: [], attempts: {}, limits: offReading(NOON) })); return d; };
  const h = billedHome(); const env = { CROSSWALK_POLLER_KEY: 'k' };
  const readTasks = async () => [task('a1', 'Pilot Harness (Claude Code PC2)'), task('b2', 'Claude')];
  const r = await checkOnce({ cpuImpl: async () => 10, home: h, now: NOON, env, readTasks, dryRun: true, profile: MACHINE_PROFILES.PC1 });
  assert.notEqual(r.outcome, 'DRY_RUN_WOULD_RUN');
  const r2 = await checkOnce({ cpuImpl: async () => 10, home: billedHome(), now: NOON, env, readTasks: async () => [task('z9', 'Claude Code PC1')], dryRun: true, profile: MACHINE_PROFILES.PC1 });
  assert.equal(r2.outcome, 'DRY_RUN_WOULD_RUN'); assert.equal(r2.taskId, 'z9');
  const h2 = tmp(); fs.writeFileSync(path.join(h2, 'config.json'), JSON.stringify({ harnessNames: ['claude'] }));
  await assert.rejects(checkOnce({ cpuImpl: async () => 10, home: h2, now: NOON, env, readTasks, profile: MACHINE_PROFILES.PC1 }), /may not set harnessNames/);
  const h3 = billedHome(); fs.writeFileSync(path.join(h3, 'config.json'), JSON.stringify({ machine: 'PC2', idleCheckPerDay: true }));
  const r3 = await checkOnce({ cpuImpl: async () => 10, home: h3, now: NOON, env, readTasks: async () => [], dryRun: true, profile: MACHINE_PROFILES.PC1 });
  assert.notEqual(r3.outcome, 'DRY_RUN_WOULD_RUN', 'profile wins over config.json');
});
