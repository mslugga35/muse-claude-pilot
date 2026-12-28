// P0-1218: a worker with nothing it may run tells Muse, once per stretch, and never changes what runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { emptyQueueStep } from '../worker.js';
import { Crosswalk } from '../../wake-poller/poller.js';

const T0 = Date.parse('2026-12-24T22:00:00Z');
const at = (min) => new Date(T0 + min * 60000);
const IDLE = { action: 'SKIP', reason: 'ALL_WAITING_ON_OTHERS', waiting: { aaa111: 'BOARD_BLOCKED', bbb222: 'BOARD_BLOCKED', ccc333: 'BLOCKED_OWNER' } };
const cfg = { exec: { base: 'x', task: 'y' } };
function rig({ busy = false, fail = false, seed = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'eq-')); const posts = []; const calls = []; const o = { fail, busy };
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify(seed));
  // The real board writer with a fake wire: its own brief, key and address checks run too.
  const cw = new Crosswalk({ key: 'k', fetchImpl: async () => { throw new Error('no network'); } });
  cw.rpc = async (_, p) => { calls.push(p); if (o.fail) throw new Error('board down'); posts.push(p.arguments); return { content: [{ type: 'text', text: 'Published post #abc123' }] }; };
  const step = (min, x = {}) => emptyQueueStep({ home, now: at(min), cfg, profile: { machine: 'PC2' }, d: IDLE, plan: 'NO_INPUT', refused: [{ id: 'ddd444', why: 'NEEDS_EXEC' }], ex: { health: () => ({ ok: true, busy: o.busy }) }, board: async () => cw, log: () => {}, ...x });
  const state = () => JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'));
  return { step, posts, calls, state, o, home };
}

test('silent for 10 minutes, then one post that names the reasons, then again every 30 minutes', async () => {
  const r = rig();
  assert.equal(await r.step(0), 'COUNTING'); assert.equal(await r.step(9), 'COUNTING'); assert.equal(r.calls.length, 0);
  assert.equal(await r.step(10), 'POSTED');
  for (const m of [13, 25, 39]) assert.equal(await r.step(m), 'SAID');
  assert.equal(r.posts.length, 1);
  assert.match(r.posts[0].brief, /^\[ROUTE PC2\] QUEUE EMPTY for 10 minutes: .*2 BOARD_BLOCKED, 1 BLOCKED_OWNER.*1 NEEDS_EXEC/);
  assert.equal(await r.step(40), 'POSTED'); assert.equal(r.posts.length, 2);
  assert.notEqual(r.posts[0].idempotency_key, r.posts[1].idempotency_key);
});

test('the first line tells the truth: a sandbox that is not ready, or a board that was not read whole', async () => {
  const r = rig(); await r.step(0); assert.equal(await r.step(10, { ex: { health: () => ({ ok: false }) } }), 'POSTED');
  assert.match(r.posts[0].brief, /sandbox is NOT ready/); assert.doesNotMatch(r.posts[0].brief, /healthy|Please file/);
  const p = rig(); await p.step(0, { plan: 'BOARD_PARTIAL' }); await p.step(10, { plan: 'BOARD_PARTIAL' }); assert.match(p.posts[0].brief, /in the part of the board it could read/);
});

// Dec 26 to 28, 2026: PC1's refill stood still for 42 hours. Every post said so, in the body, under a first line that said "healthy".
test('the first line and the log say when the worker\'s own refill is held, or has nothing to split', async () => {
  const go = async (plan) => { const logs = []; const r = rig(); const x = { plan, log: (e, d) => logs.push([e, d]) }; await r.step(0, x); await r.step(10, x); return [r.posts[0].brief, logs.at(-1)[1].refill]; };
  for (const word of ['CHILDREN_OPEN', 'PLAN_OPEN', 'LANE_TROUBLE', 'LEDGER_GATE']) { const [brief, refill] = await go(word); assert.match(brief, new RegExp(`OWN REFILL HELD \\(${word}\\)`)); assert.equal(refill, word); }
  const [none] = await go('NO_INPUT'); assert.match(none, /Own refill: no NEEDS-SPLIT task left/); assert.doesNotMatch(none, /HELD/);
  const [soon] = await go('TOO_SOON'); assert.doesNotMatch(soon, /refill/i);
});

test('a failed post is tried again after 15 minutes with the same key', async () => {
  const r = rig({ fail: true });
  await r.step(0); assert.equal(await r.step(10), 'POST_FAILED'); assert.equal(await r.step(20), 'SAID'); assert.equal(r.calls.length, 1);
  r.o.fail = false; assert.equal(await r.step(25), 'POSTED');
  assert.equal(r.calls[0].arguments.idempotency_key, r.calls[1].arguments.idempotency_key);
});

test('a finished run, another decision, a pause or a filed plan ends the stretch', async () => {
  const ran = rig(); await ran.step(0);
  fs.writeFileSync(path.join(ran.home, 'state.json'), JSON.stringify({ ...ran.state(), runs: [{ taskId: 'abc123', startedAt: at(3).toISOString(), endedAt: at(6).toISOString() }] }));
  assert.equal(await ran.step(10), 'COUNTING'); assert.equal(await ran.step(19), 'COUNTING'); assert.equal(await ran.step(20), 'POSTED');
  for (const x of [{ d: { action: 'SKIP', reason: 'MIN_GAP' } }, { d: { action: 'SKIP', reason: 'USAGE_CEILING' } }, { d: { action: 'RUN', taskId: 'abc123' } }, { paused: true }, { plan: 'PLAN_FILED' }, { plan: 'NOT_ENABLED' }]) {
    const r = rig(); await r.step(0); assert.equal(await r.step(9, x), 'NOT_IDLE'); assert.equal(await r.step(12), 'COUNTING'); assert.equal(r.calls.length, 0, JSON.stringify(x));
  }
});

test('short tasks do not make it chatty: a new stretch waits until 30 minutes after the last post', async () => {
  const r = rig(); await r.step(0); await r.step(10); await r.step(12, { d: { action: 'SKIP', reason: 'MIN_GAP' } });
  await r.step(14); assert.equal(await r.step(25), 'SAID'); assert.equal(await r.step(40), 'POSTED'); assert.equal(r.posts.length, 2);
});

test('a busy sandbox is work, not an empty queue; other state stays; nothing throws', async () => {
  const b = rig({ busy: true, seed: { runs: [], autoPlan: { idle: 7 } } }); await b.step(0); assert.equal(await b.step(11), 'EXEC_BUSY'); assert.equal(b.calls.length, 0);
  b.o.busy = false; assert.equal(await b.step(12), 'POSTED'); assert.deepEqual(b.state().autoPlan, { idle: 7 });
  const e = rig(); await e.step(0); assert.equal(await e.step(11, { board: async () => { throw new Error('down'); } }), 'POST_FAILED');
  assert.equal(await e.step(30, { profile: null }), 'ERROR'); assert.equal(await e.step(30, { ex: null }), 'POSTED');
});
