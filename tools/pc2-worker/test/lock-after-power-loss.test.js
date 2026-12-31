// 2026-12-30, PC1: the PC lost power while the worker held its lock. After the restart poller.lock/owner.json was full of zero bytes, so
// nobody could see that its owner was dead, and the worker would have waited its full limit (over an hour) with work on the board.
import { probed } from '../testkit/billing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkOnce as checkOnceGated, lockDead } from '../worker.js';
import { acquireLock, saveState as savePollerState } from '../../wake-poller/poller.js';
import { resolveProfile } from '../lib.js';

const checkOnce = probed(checkOnceGated); // billing probe answers "extra usage off" (testkit/billing.mjs)
const T0 = new Date('2026-12-13T05:07:00Z');
const after = (minutes) => new Date(+T0 + minutes * 60000);
const LAST = { taskId: 'abc123', startedAt: after(-20).toISOString(), endedAt: after(-10).toISOString() };

/** A home whose lock was made at T0, with this owner file (null = no file) and this state file (null = none). */
function lockedHome(owner, state = JSON.stringify({ runs: [LAST], attempts: {} })) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'power-loss-')); const dir = path.join(home, 'poller.lock');
  fs.mkdirSync(path.join(home, 'runs')); fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x'); fs.writeFileSync(path.join(home, 'repos.json'), '["x"]');
  if (state !== null) fs.writeFileSync(path.join(home, 'state.json'), state);
  fs.mkdirSync(dir); if (owner !== null) fs.writeFileSync(path.join(dir, 'owner.json'), owner);
  fs.utimesSync(dir, T0, T0);
  return home;
}
/** One real check, 10 minutes after the lock was made; Windows has been up for `up` minutes. */
async function check(home, up) {
  Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy', MUSE_WORKER_CONFIG_DIR: home });
  try {
    return (await checkOnce({ home, now: after(10), env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks: async () => [], profile: resolveProfile('PC1'), freeMemImpl: () => 8e9, cleanupImpl: async () => 0, cpuImpl: async () => 10,
      canSee: async () => true, uptimeImpl: () => up * 60, devImpl: { board: async () => { throw new Error('not needed'); } }, spawnImpl: () => { throw new Error('not needed'); } })).outcome;
  } finally { delete process.env.CROSSWALK_WORKER_KEY; delete process.env.MUSE_WORKER_CONFIG_DIR; }
}
const ZEROS = Buffer.alloc(75);

test('a lock with a zeroed, cut-off or missing owner file from before the restart: the next check goes on', async () => {
  for (const owner of [ZEROS, '{"token":"12', '', null]) assert.notEqual(await check(lockedHome(owner), 3), 'RUN_IN_PROGRESS', String(owner));
});

test('the same lock made since the restart, or within 2 minutes before it, is kept', async () => {
  for (const up of [60 * 24, 11, 9]) assert.equal(await check(lockedHome(ZEROS), up), 'RUN_IN_PROGRESS', `up ${up} minutes`);
});

test('a run that may still live, or a state file that says nothing, keeps the lock even after a restart', async () => {
  const pid = (n) => JSON.stringify({ runs: [{ taskId: 'abc123', startedAt: T0.toISOString(), pid: n }], attempts: {} });
  assert.equal(await check(lockedHome(ZEROS, pid(process.pid)), 3), 'RUN_IN_PROGRESS', 'a live process number');
  assert.equal(await check(lockedHome(ZEROS, ZEROS), 3), 'RUN_IN_PROGRESS', 'a zeroed state file');
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  assert.notEqual(await check(lockedHome(ZEROS, pid(gone)), 3), 'RUN_IN_PROGRESS', 'a process number that no longer exists');
});

test('a readable owner is still judged by its process alone', () => {
  assert.equal(lockDead(`${process.pid}-x`, T0, after(10), () => 60), false, 'alive, although the lock is older than the restart');
  assert.equal(lockDead('not-a-pid', T0, after(10), () => 60), false);
  assert.equal(lockDead(undefined, new Date(NaN), after(10), () => 60), false, 'no time known: not certain');
});

test('lock and state files are on the disk before they get their name', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'power-loss-')); const steps = [];
  const sync = fs.fsyncSync; const rename = fs.renameSync;
  t.mock.method(fs, 'fsyncSync', (fd) => { steps.push('flush'); return sync(fd); });
  t.mock.method(fs, 'renameSync', (a, b) => { steps.push(`name ${path.basename(b)}`); return rename(a, b); });
  const release = acquireLock(home, T0); savePollerState(home, { tasks: {} }); release();
  assert.deepEqual(steps, ['flush', 'name poller.lock', 'flush', 'name state.json']);
});
