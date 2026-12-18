// One task held by another agent must not keep the rest of the queue waiting (PC2, 2026-12-13: the oldest task was held by a
// session; every check lost the claim, waited the long gap and asked for the same task again).
import { probed } from '../testkit/billing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WORKER_DEFAULTS, claimLostSkip, recordClaimLost, recordStart, refusedTasks, resolveProfile } from '../lib.js';
import { checkOnce as checkOnceGated } from '../worker.js';
const checkOnce = probed(checkOnceGated); // billing probe answers "extra usage off" (testkit/billing.mjs)

const T0 = Date.parse('2026-12-13T05:10:00Z');
const at = (m) => new Date(T0 + m * 60000);
const task = (id, created, more = {}) => ({ id, status: 'open', by: 'you', via: 'Muse', for: 'Claude Code PC1', title: `[REVIEW] mslugga35/x#1 @abcdef1 item ${id}`, details: 'Read only.', created_at: created, updated_at: created, ...more });
const ROWS = [task('held01', '2026-12-13T04:30:00Z'), task('free02', '2026-12-13T04:40:00Z')];

function rig(holds) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lost-'));
  fs.mkdirSync(path.join(home, 'runs')); fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x'); fs.writeFileSync(path.join(home, 'repos.json'), '["x"]');
  const claims = []; const ran = [];
  const board = { claimTask: async (id) => { claims.push(id); return !holds.has(id); }, postNotice: async () => true, getTask: async (id) => ({ id, status: 'done', claimed_at: '2026-12-15T14:29:42.143+00:00' }), releaseTask: async () => { throw new Error('a lost task is never released'); }, blockTask: async () => { throw new Error('a lost task is never blocked'); } };
  const check = (minute, rows = ROWS) => checkOnce({ home, now: at(minute), env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks: async () => rows, freeMemImpl: () => 8e9, cleanupImpl: async () => 0, cpuImpl: async () => 10,
    canSee: async () => true, profile: resolveProfile('PC1'), postDaily: async () => false, devImpl: { board: async () => board },
    spawnImpl: (_exe, a) => { ran.push(a[1].match(/task id is (\w+)/)[1]); const c = new EventEmitter(); c.pid = 1; c.kill = () => {}; setTimeout(() => c.emit('exit', 0, null), 5); return c; } });
  return { home, claims, ran, check, state: () => JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')), log: () => fs.readFileSync(path.join(home, 'worker.log'), 'utf8') };
}
async function withEnv(home, fn) {
  Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy', MUSE_WORKER_CONFIG_DIR: home });
  try { await fn(); } finally { delete process.env.CROSSWALK_WORKER_KEY; delete process.env.MUSE_WORKER_CONFIG_DIR; }
}

test('the oldest task is held by another agent: the next check, 3 minutes later, runs the second one', async () => {
  const r = rig(new Set(['held01']));
  await withEnv(r.home, async () => {
    assert.equal((await r.check(0)).outcome, 'CLAIM_LOST');
    assert.deepEqual([r.claims, r.ran], [['held01'], []], 'a lost claim starts nothing');
    assert.deepEqual([r.state().runs, r.state().attempts], [[], {}], 'it leaves no run and no attempt behind');
    assert.equal((await r.check(3)).outcome, 'EXITED_OK');
    assert.deepEqual([r.claims, r.ran], [['held01', 'free02'], ['free02']]);
    assert.match(r.log(), /"event":"CLAIM_LOST","taskId":"held01"/);
  });
});

test('a held task is asked for again after claimLostMinutes, not before', async () => {
  const holds = new Set(['held01']); const r = rig(holds); const only = [ROWS[0]];
  await withEnv(r.home, async () => {
    await r.check(0, only); holds.clear();
    assert.equal((await r.check(WORKER_DEFAULTS.claimLostMinutes - 1, only)).outcome, 'ALL_WAITING_ON_OTHERS');
    assert.equal((await r.check(WORKER_DEFAULTS.claimLostMinutes, only)).outcome, 'EXITED_OK');
    assert.deepEqual(r.claims, ['held01', 'held01']);
  });
});

test('a lost claim does not shorten the wait after a real run, and earlier attempts stay counted', () => {
  const real = { taskId: 'old001', startedAt: at(-5).toISOString(), endedAt: at(-4).toISOString(), outcome: 'EXITED_ERROR' };
  const before = { runs: [real], attempts: { held01: { count: 2, lastAt: at(-900).toISOString() } } };
  const after = recordClaimLost(recordStart(before, 'held01', at(0)), before, 'held01', at(0));
  assert.deepEqual(after.runs, [real]);
  assert.deepEqual(after.attempts, before.attempts);
});

test('claimLostSkip: expired, future or broken times never hide a task; old entries are dropped', () => {
  const s = { claimLost: { aaaaaa: at(0).toISOString(), bbbbbb: 'junk', cccccc: at(90).toISOString() } };
  assert.equal(claimLostSkip(s, 'aaaaaa', at(5)), 'HELD_BY_ANOTHER');
  assert.deepEqual(['aaaaaa', 'bbbbbb', 'cccccc', 'dddddd', 'constructor'].map((id) => claimLostSkip(s, id, at(45))), [null, null, null, null, null]);
  assert.deepEqual(Object.keys(recordClaimLost(s, {}, 'eeeeee', at(45)).claimLost), ['eeeeee']);
});

test('refused tasks carry the reason: only SENDER is about trust; no OLD reason, NEEDS_EXEC and INTERACTIVE_ONLY are new', () => {
  const old = '2026-12-01T00:00:00Z'; const c = { ...WORKER_DEFAULTS, ...resolveProfile('PC1'), reviewOnly: true, repos: ['dawnbrief'] };
  const rows = [task('senderx', ROWS[0].created_at, { via: 'Grok Bot' }), task('oldone', old, { title: '[REVIEW] mslugga35/dawnbrief#1 @abcdef1' }), task('foreign', ROWS[0].created_at, { title: '[REVIEW] someone/else#1' }),
    task('general', ROWS[0].created_at, { title: 'Check item general' }), task('inter', ROWS[0].created_at, { title: '[REVIEW] mslugga35/dawnbrief#1 @abcdef1 INTERACTIVE SESSION ONLY' }),
    task('emplo', ROWS[0].created_at, { title: '[DEV] mslugga35/dawnbrief: fix the WJG form' })];
  const why = Object.fromEntries(refusedTasks(rows, c).map((t) => [t.id, t.why]));
  assert.deepEqual(why, { senderx: 'SENDER', foreign: 'SCOPE', general: 'NEEDS_EXEC', inter: 'INTERACTIVE_ONLY', emplo: 'EMPLOYER' }, 'an old [REVIEW] task by name is taken, so it is not refused');
});
