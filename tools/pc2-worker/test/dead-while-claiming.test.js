// 2026-12-27, PC2: the worker process died one second after RUN_START, while it was claiming gb4fi4 on the board. Nothing had been started yet,
// but the lock waited its full 85 minutes, because "a run without a process number may still live". And PC1 said QUEUE EMPTY, "Waiting: none",
// while the same task was waiting there for its retry.
import { probed } from '../testkit/billing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkOnce as checkOnceGated, emptyQueueStep, runGone } from '../worker.js';
import { resolveProfile } from '../lib.js';

const checkOnce = probed(checkOnceGated); // billing probe answers "extra usage off" (testkit/billing.mjs)
const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.join(HERE, '..', 'worker.js');
const T0 = new Date('2026-12-13T05:07:00Z');
const ROW = { id: 'abc123', status: 'open', by: 'you', via: 'Muse', for: 'Claude Code PC1', title: '[REVIEW] mslugga35/x#1 @abcdef1', created_at: '2026-12-13T05:00:00Z', updated_at: '2026-12-13T05:00:00Z' };
const readState = (home) => JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'));
const readLog = (home) => fs.readFileSync(path.join(home, 'worker.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
function newHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dead-claim-'));
  fs.mkdirSync(path.join(home, 'runs')); fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x'); fs.writeFileSync(path.join(home, 'repos.json'), '["x"]');
  return home;
}
// Everything a check needs, the board aside. The same text runs here and in the child process that dies.
const common = { env: { CROSSWALK_POLLER_KEY: 'k' }, freeMemImpl: () => 8e9, cleanupImpl: async () => 0, cpuImpl: async () => 10, canSee: async () => true, uptimeImpl: () => 86400 * 9 };
const withEnv = async (home, fn) => {
  Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy', MUSE_WORKER_CONFIG_DIR: home });
  try { return await fn(); } finally { delete process.env.CROSSWALK_WORKER_KEY; delete process.env.MUSE_WORKER_CONFIG_DIR; }
};
/** A real worker process that is killed inside the given step: 'claim' (the board call) or 'run' (Claude has been started). */
function dieIn(home, step) {
  const code = `
    import { EventEmitter } from 'node:events';
    const { probed } = await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'testkit', 'billing.mjs')).href)});
    const checkOnce = probed((await import(${JSON.stringify(pathToFileURL(WORKER).href)})).checkOnce);
    const { resolveProfile } = await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'lib.js')).href)});
    const die = () => { process.kill(process.pid, 'SIGKILL'); return new Promise(() => {}); };
    const board = { claimTask: async () => (${JSON.stringify(step)} === 'claim' ? die() : true), postNotice: async () => true, getTask: async () => ({ id: 'abc123', status: 'open' }), releaseTask: async () => {}, blockTask: async () => {} };
    await checkOnce({ home: ${JSON.stringify(home)}, now: new Date(${JSON.stringify(T0.toISOString())}), env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks: async () => [${JSON.stringify(ROW)}], freeMemImpl: () => 8e9, cleanupImpl: async () => 0, cpuImpl: async () => 10,
      canSee: async () => true, uptimeImpl: () => 86400 * 9, profile: resolveProfile('PC1'), devImpl: { board: async () => board },
      spawnImpl: () => { const c = new EventEmitter(); c.pid = undefined; c.kill = () => {}; setTimeout(die, 20); return c; } });`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, CROSSWALK_WORKER_KEY: 'dummy', MUSE_WORKER_CONFIG_DIR: home }, encoding: 'utf8', timeout: 30000 });
  assert.ok(fs.existsSync(path.join(home, 'poller.lock', 'owner.json')), `the dead check left its lock behind: ${r.stderr}`);
}
const nextCheck = (home, minutes = 1) => withEnv(home, () => checkOnce({ ...common, home, now: new Date(+T0 + minutes * 60000), readTasks: async () => [], profile: resolveProfile('PC1'), devImpl: { board: async () => { throw new Error('not needed'); } }, spawnImpl: () => { throw new Error('not needed'); } }));

test('a worker killed while it claims a task: the very next check goes on, and the log says so', async () => {
  const home = newHome(); dieIn(home, 'claim');
  assert.equal(readState(home).runs.at(-1).claiming, true);
  assert.notEqual((await nextCheck(home)).outcome, 'RUN_IN_PROGRESS');
  const lost = readLog(home).find((e) => e.event === 'RUN_LOST'); assert.equal(lost.taskId, 'abc123'); assert.equal(lost.while, 'claiming');
  assert.equal(readState(home).attempts.abc123.count, 1, 'the try still counts, so a task that kills the worker is not run again and again');
});

test('a worker killed after the work was started still keeps the lock: Claude may live on', async () => {
  const home = newHome(); dieIn(home, 'run');
  assert.equal(readState(home).runs.at(-1).claiming, undefined); assert.ok(readLog(home).some((e) => e.event === 'CLAIMED'));
  assert.equal((await nextCheck(home)).outcome, 'RUN_IN_PROGRESS');
});

test('claiming ends before anything is started, and only the exact mark counts', async () => {
  const home = newHome(); const seen = [];
  const board = { claimTask: async () => { seen.push(readState(home).runs.at(-1).claiming); return true; }, postNotice: async () => true, getTask: async () => ({ id: 'abc123', status: 'done' }), releaseTask: async () => {}, blockTask: async () => {} };
  await withEnv(home, () => checkOnce({ ...common, home, now: T0, readTasks: async () => [ROW], profile: resolveProfile('PC1'), devImpl: { board: async () => board },
    spawnImpl: () => { seen.push(readState(home).runs.at(-1).claiming); const c = new EventEmitter(); c.pid = 1; c.kill = () => {}; setTimeout(() => c.emit('exit', 0, null), 20); return c; } }));
  assert.deepEqual(seen, [true, undefined]);
  for (const claiming of ['true', 1, {}, false, null]) assert.equal(runGone({ startedAt: T0.toISOString(), claiming }, new Date(+T0 + 60000), () => 86400), false, JSON.stringify(claiming));
});

test('an unreadable state file while claiming: nothing is started, and a recorded process number beats the mark', async () => {
  const home = newHome(); let started = false; const file = path.join(home, 'state.json');
  const board = { claimTask: async () => true, postNotice: async () => true, getTask: async () => { fs.writeFileSync(file, '{"runs":['); return { id: 'abc123', status: 'open' }; }, releaseTask: async () => {}, blockTask: async () => {} };
  const r = await withEnv(home, () => checkOnce({ ...common, home, now: T0, readTasks: async () => [ROW], profile: resolveProfile('PC1'), devImpl: { board: async () => board }, spawnImpl: () => { started = true; throw new Error('must not start'); } }));
  assert.equal(started, false); assert.equal(r.outcome, 'DEV_PREPARE_FAILED');
  assert.equal(runGone({ startedAt: T0.toISOString(), claiming: true, pid: process.pid }, new Date(+T0 + 60000), () => 86400), false, 'its process lives');
});

test('a check that ends while it still waits for something leaves a CRASH line', () => {
  const home = newHome();
  // The real program, with a board address nobody answers: preloaded code makes fetch wait for ever, so Node has nothing left to do and ends.
  const pre = path.join(home, 'pre.mjs'); fs.writeFileSync(pre, 'globalThis.fetch = () => new Promise(() => {});');
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(pre).href, WORKER], { env: { ...process.env, LOCALAPPDATA: home, MUSE_WORKER_HOME: home, CROSSWALK_POLLER_KEY: 'k' }, encoding: 'utf8', timeout: 30000 });
  const logs = fs.readdirSync(home, { recursive: true }).filter((f) => String(f).endsWith('worker.log')).map((f) => fs.readFileSync(path.join(home, String(f)), 'utf8')).join('');
  assert.match(logs, /"event":"CRASH","error":"ended in the middle of a check, code \d+"/, `${r.status} ${r.stdout} ${r.stderr}`);
});

test('QUEUE EMPTY names the tasks that only wait for a retry', async () => {
  const home = newHome(); fs.writeFileSync(path.join(home, 'state.json'), '{}'); const posts = [];
  const d = { action: 'SKIP', reason: 'ALL_ATTEMPTED_RECENTLY', allParked: true, open: 2, parked: { gb4fi4: '2026-12-28T06:29:53.000Z', zzz999: null } };
  const step = (min) => emptyQueueStep({ home, now: new Date(Date.parse('2026-12-28T01:00:00Z') + min * 60000), cfg: { exec: { base: 'x', task: 'y' } }, profile: { machine: 'PC1' }, d, plan: 'NO_INPUT', ex: { health: () => ({ ok: true }) }, board: async () => ({ postRoute: async (p) => { posts.push(p); return true; } }), log: () => {} });
  await step(0); assert.equal(await step(10), 'POSTED');
  assert.match(posts[0].brief, /Waiting for a retry: gb4fi4 from Dec 28, 01:29 ET, zzz999 not without a change on the board\./);
});
