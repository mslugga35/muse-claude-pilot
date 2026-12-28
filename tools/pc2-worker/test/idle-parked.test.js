// Idle detection with parked tasks (t9ksot, rule ckskyg). PC2 ended 890 of 900 checks in a day ALL_ATTEMPTED_RECENTLY (one blocked task, one in
// backoff) and never refilled its queue. Idle now also means: every open task is blocked or has more than 60 minutes to go. This file covers
// decideRun's allParked for every kind of wait, that the pick itself did not change, and the new gates of autoPlanStep. Fakes only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { autoPlanStep, checkOnce, probeBilling } from '../worker.js';
import { plannedFile, readPlanned } from '../exec-broker.js';
import { decideRun, laneTrouble, isIdleDecision, AUTO_PLAN, WORKER_DEFAULTS as D, MACHINE_PROFILES, resolveProfile } from '../lib.js';
import { offReading, probeOff } from '../testkit/billing.mjs';

const NOW = new Date('2026-12-22T17:00:00.000Z'); // 12:00 ET
const ago = (m) => new Date(+NOW - m * 60000).toISOString();
const VIA = 'Pilot Harness (Claude Code PC2)';
const CFG = { ...D, ...MACHINE_PROFILES.PC2, reviewOnly: true, repos: ['x'], exec: { enabled: true, base: 'C:\\ProgramData\\MuseOps\\PC2-exec', task: 'MuseOps-PC2Exec', limitMinutes: 45, budgetUsd: 5 }, execKey: false, plannedIds: new Set(), autoPlanIds: new Set() };
const task = (id, over = {}) => ({ id, status: 'open', by: 'you', via: 'Muse', for: VIA, title: `[EXEC] job ${id}`, details: 'Do it.', created_at: '2026-12-20T10:00:00Z', ...over });
const blocked = (id, over = {}) => task(id, { blocked: 'needs: scope', blocked_at: '2026-12-21T10:00:00.000Z', ...over });
const parent = (over = {}) => ({ id: 'par001', status: 'open', by: 'you', via: 'Muse', for: '', title: 'Research the VPS market', details: 'Look.\nNEEDS-SPLIT: compare three providers', created_at: '2026-12-10T10:00:00Z', ...over });
const ok = (id, m) => ({ taskId: id, startedAt: ago(m + 1), endedAt: ago(m), outcome: 'EXITED_OK' });
const failed = (id, m, outcome = 'SPAWN_FAILED') => ({ taskId: id, startedAt: ago(m + 1), endedAt: ago(m), outcome });
/** One earlier attempt, `m` minutes ago: the plain 6 h wait, so 360 - m minutes are left. */
const tried = (id, m, count = 1) => ({ [id]: { count, lastAt: ago(m) } });
/** A real reading: extra usage off AND a weekly window under the pace line. Without the window a run in the last hour means PROBE_WAIT, a hold that hides allParked. */
const week = (now, utilization = 0.01) => ({ ...offReading(now), windows: { seven_day: { utilization, resetsAt: +NOW + 3 * 86400000, status: 'allowed' } } });
const decide = (openRows, state = {}, o = {}) => decideRun({ now: NOW, openRows, boardRows: [], cfg: CFG, ...o, state: { runs: [], attempts: {}, limits: week(NOW), ...state } });

// ---------- A. what counts as parked ----------
test('a blocked task plus a retry far away = parked; the reason keeps its old name', () => {
  const d = decide([blocked('blk001'), task('far001')], { attempts: tried('far001', 100) });
  assert.deepEqual([d.action, d.reason, d.allParked], ['SKIP', 'ALL_ATTEMPTED_RECENTLY', true]);
  assert.equal(isIdleDecision(d), true);
});

test('the 60 minute line: exactly 60 left is not parked, one more minute is; one near retry among far ones is enough', () => {
  const left = (m) => decide([task('aaa001')], { attempts: tried('aaa001', 360 - m) }).allParked;
  assert.deepEqual([left(10), left(60), left(61)], [undefined, undefined, true]);
  const mixed = decide([blocked('blk001'), task('far001'), task('near01')], { attempts: { ...tried('far001', 10), ...tried('near01', 350) } });
  assert.deepEqual([mixed.reason, mixed.allParked, isIdleDecision(mixed)], ['ALL_ATTEMPTED_RECENTLY', undefined, false]);
});

test('a task at its attempt limit has no next retry at all: parked (the third state)', () => {
  const at = { cap001: { count: D.maxAttemptsPerTask, lastAt: ago(60 * 24 * 9) } };
  assert.equal(decide([task('cap001')], { attempts: at }).allParked, true);
  assert.equal(decide([task('cap001'), task('near01')], { attempts: { ...at, ...tried('near01', 350) } }).allParked, undefined);
});

test('three failures in a row (G2) wait for feedback: parked, never picked', () => {
  const d = decide([task('bad001')], { attempts: tried('bad001', 3000), runs: [failed('bad001', 3200), failed('bad001', 3100), failed('bad001', 3000)] });
  assert.deepEqual([d.action, d.blocked, d.allParked], ['SKIP', { bad001: { failures: 3 } }, true]);
});

test('short waits are never parked: lost claim (30 min), no board (16 min), crash resume (2 h, once under an hour is left)', () => {
  const far = task('far001'); const attempts = tried('far001', 10);
  const lost = decide([far, task('held01')], { attempts, claimLost: { held01: ago(1) } });
  assert.deepEqual([lost.reason, lost.allParked], ['ALL_ATTEMPTED_RECENTLY', undefined]);
  const noBoard = decide([far, task('nob001')], { attempts: { ...attempts, ...tried('nob001', 12) }, runs: [failed('nob001', 12, 'NO_BOARD')] });
  assert.deepEqual([noBoard.reason, noBoard.allParked], ['ALL_ATTEMPTED_RECENTLY', undefined]);
  const crash = (m) => decide([far, task('cra001')], { attempts: { ...attempts, ...tried('cra001', m) }, runs: [{ taskId: 'cra001', startedAt: ago(m) }] });
  assert.deepEqual([crash(90).reason, crash(90).allParked], ['ALL_ATTEMPTED_RECENTLY', undefined]);
  assert.deepEqual([crash(121).action, crash(121).taskId], ['RUN', 'cra001'], 'and it resumes on time');
});

test('NOT-BEFORE counts by the time left; work in progress elsewhere is never far away', () => {
  const far = task('far001'); const attempts = tried('far001', 10);
  const due = (m) => decide([far, task('chk001', { details: `Check.\nNOT-BEFORE: ${new Date(+NOW + m * 60000).toISOString()}` })], { attempts }).allParked;
  assert.deepEqual([due(30), due(600)], [undefined, true]);
  assert.equal(decide([far, task('inv001', { details: 'NOT-BEFORE: tomorrow' })], { attempts }).allParked, true, 'an invalid time never frees itself');
  const post = { author: 'you', via: VIA, via_number: '1111-0139-1590-9565', brief: '[HARNESS] IN PROGRESS else01', when: 'Today, Tue, Dec 22, 11:50am EST' };
  const d = decide([far, task('else01')], { attempts }, { boardRows: [post] });
  assert.deepEqual([d.action, d.allParked], ['SKIP', undefined]);
});

test('the daily ceiling of one task counts to the next Eastern day', () => {
  const at = (iso) => { const now = new Date(iso); const t = (h) => new Date(+now - h * 3600000).toISOString();
    const runs = Array.from({ length: D.hardMaxRunsPerTaskPerDay }, (_, i) => ({ taskId: 'cei001', startedAt: t(8 - i), endedAt: t(8 - i), outcome: 'EXITED_OK' }));
    return decideRun({ now, openRows: [task('cei001'), task('far001')], boardRows: [], cfg: CFG, state: { runs, attempts: { cei001: { count: 6, lastAt: t(3) }, far001: { count: 1, lastAt: t(0.1) } }, limits: week(now) } }); };
  assert.equal(at('2026-12-23T01:00:00Z').allParked, true, '20:00 ET: 4 h to go');
  assert.equal(at('2026-12-23T04:30:00Z').allParked, undefined, '23:30 ET: 30 min to go');
});

test('under a budget hold nothing is parked: a ready task may be waiting for the budget', () => {
  const d = decide([task('p0a001', { title: '[EXEC] [P0] urgent' }), task('new001')], { attempts: tried('p0a001', 10), runs: [{ ...ok('p0a001', 10), utilBefore: 0.5, utilAfter: 0.8 }], limits: week(NOW, 0.8) });
  assert.deepEqual([d.action, d.reason, d.allParked, isIdleDecision(d)], ['SKIP', 'ALL_ATTEMPTED_RECENTLY', undefined, false], 'only the P0 task was a candidate; new001 is ready and held');
  const over = { attempts: tried('p0a001', 10), runs: [{ ...ok('p0a001', 10), utilBefore: 0.5, utilAfter: 0.8 }] }; const alone = [task('p0a001', { title: '[EXEC] [P0] urgent' })];
  assert.equal(decide(alone, { ...over, limits: week(NOW, 0.8) }).allParked, undefined, 'over the weekly line no new work is planned, also with nothing ready');
  assert.equal(decide(alone, over).allParked, true, 'the same board under the line');
});

// ---------- B. the pick did not change ----------
test('a ready task always runs, whatever else is parked', () => {
  const parked = [blocked('blk001'), task('far001'), task('cap001')]; const attempts = { ...tried('far001', 10), cap001: { count: 3, lastAt: ago(5000) } };
  for (const [why, row, more] of [['a new task', task('new001'), {}], ['a retry that is due', task('due001'), tried('due001', 360)]]) {
    const d = decide([...parked, row], { attempts: { ...attempts, ...more } });
    assert.deepEqual([d.action, d.taskId, d.allParked], ['RUN', row.id, undefined], why);
  }
});

test('a blocked task never runs without feedback, a waiting one never early: minute by minute over 8 hours', () => {
  const rows = [blocked('blk001'), task('far001')]; const attempts = { ...tried('blk001', 5000), ...tried('far001', 0) };
  for (let m = 0; m < 480; m += 1) {
    const now = new Date(+NOW + m * 60000);
    const d = decideRun({ now, openRows: rows, boardRows: [], cfg: CFG, state: { runs: [], attempts, limits: offReading(now) } });
    if (m < 360) assert.deepEqual([d.action, d.allParked], ['SKIP', m < 300 ? true : undefined], `minute ${m}`);
    else assert.deepEqual([d.action, d.taskId], ['RUN', 'far001'], `minute ${m}`);
  }
});

// ---------- C. the plan step ----------
const PARKED = { action: 'SKIP', reason: 'ALL_ATTEMPTED_RECENTLY', allParked: true };
function rig({ rows = [parent()], ledger, health = { ok: true }, state = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-parked-')); const logs = []; const added = []; const known = new Map(rows.map((t) => [t.id, t]));
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ runs: [], attempts: {}, limits: offReading(NOW), ...state }));
  if (ledger) fs.writeFileSync(plannedFile(home), JSON.stringify(ledger));
  const cw = { getTask: async (id) => (known.has(id) ? { ...known.get(id) } : null),
    addAutoPlan: async (a) => { added.push(a.parentId); const id = `apl00${added.length}`; known.set(id, { id, status: 'open', by: 'you', via: VIA, for: VIA, title: `[EXEC] [PLAN] split ${a.parentId}`, details: 'x', created_at: NOW.toISOString() }); return id; } };
  const step = (o = {}) => autoPlanStep({ home, now: NOW, cfg: CFG, profile: resolveProfile('PC2'), d: PARKED, rows, ex: { health: async () => health, tool: async () => '' }, board: async () => cw, clock: () => NOW, log: (e, d) => logs.push([e, d]), ...o });
  return { home, logs, added, known, step, cw, twice: async (o) => [await step(o), await step(o)] };
}

test('parked twice in a row files one plan; parked once, or a near retry in between, files none', async () => {
  const r = rig(); assert.deepEqual(await r.twice(), ['IDLE_COUNTING', 'PLAN_FILED']); assert.deepEqual(r.added, ['par001']);
  const s = rig(); await s.step(); assert.equal(await s.step({ d: { action: 'SKIP', reason: 'ALL_ATTEMPTED_RECENTLY' } }), 'NOT_IDLE'); assert.equal(await s.step(), 'IDLE_COUNTING'); assert.deepEqual(s.added, []);
});

test('a parent is never split twice, also with a day in between', async () => {
  const r = rig(); await r.twice();
  const later = new Date(+NOW + 26 * 3600000); const st = JSON.parse(fs.readFileSync(path.join(r.home, 'state.json'), 'utf8'));
  fs.writeFileSync(path.join(r.home, 'state.json'), JSON.stringify({ ...st, limits: offReading(later) }));
  assert.deepEqual(await r.twice({ now: later, clock: () => later }), ['IDLE_COUNTING', 'NO_INPUT']); assert.deepEqual(r.added, ['par001']);
});

test('two tasks that failed for the same lane cause: a report, no plan; at most one report an hour', async () => {
  const rows = [parent(), task('cl0001'), blocked('cl0002')];
  const state = { runs: [failed('cl0001', 50), failed('cl0002', 40)], prepareFailed: { cl0001: 'CLONE_FAILED', cl0002: 'CLONE_FAILED' } };
  const r = rig({ rows, state });
  assert.deepEqual(await r.twice(), ['IDLE_COUNTING', 'LANE_TROUBLE']); await r.step();
  assert.deepEqual(r.added, []); assert.deepEqual(r.logs, [['IDLE_LANE_TROUBLE', { causes: { CLONE_FAILED: ['cl0001', 'cl0002'] } }]]);
});

test('laneTrouble: one failure, two causes, a later success, a failure over a day old and a closed task are no lane trouble', () => {
  const two = [task('aaa001'), task('aaa002')]; const t = (rows, runs, prepareFailed) => laneTrouble(rows, { runs, prepareFailed }, NOW, CFG);
  assert.deepEqual(t(two, [failed('aaa001', 9, 'EXITED_ERROR'), failed('aaa002', 5, 'EXITED_ERROR')]), { EXITED_ERROR: ['aaa001', 'aaa002'] });
  assert.deepEqual(t(two, [failed('aaa001', 9)]), {});
  assert.deepEqual(t(two, [failed('aaa001', 9), failed('aaa002', 5)], { aaa001: 'CLONE_FAILED' }), {});
  assert.deepEqual(t(two, [failed('aaa001', 9), failed('aaa002', 5), ok('aaa002', 2)]), {});
  assert.deepEqual(t(two, [failed('aaa001', AUTO_PLAN.laneCauseHours * 60 + 1), failed('aaa002', 5)]), {});
  assert.deepEqual(t([two[0]], [failed('aaa001', 9), failed('aaa002', 5)]), {});
});

test('no plan while a child of an earlier plan is open; a blocked or closed child, or the other PC\'s, does not hold it', async () => {
  const ledger = { kid001: { planId: 'pln001', at: ago(200), machine: 'PC2', parent: 'old001' } };
  const run = async (kid) => { const r = rig({ rows: [parent(), ...(kid ? [kid] : [])], ledger }); return (await r.twice())[1]; };
  assert.equal(await run(task('kid001', { via: VIA })), 'CHILDREN_OPEN');
  assert.equal(await run(blocked('kid001', { via: VIA })), 'PLAN_FILED');
  assert.equal(await run(null), 'PLAN_FILED');
  const capped = rig({ rows: [parent(), task('kid001', { via: VIA })], ledger, state: { attempts: { kid001: { count: D.maxAttemptsPerTask, lastAt: ago(900) } } } });
  assert.equal((await capped.twice())[1], 'PLAN_FILED', 'a child at its attempt limit never runs again by itself');
  assert.equal(await run(task('oth001', { via: 'Claude Code PC1', for: 'Claude Code PC1' })), 'PLAN_FILED');
});

// Dec 26 to 28, 2026 (shvwbd, PC1): a child's run ended BLOCKED, later someone cleared the block on the board. The worker never runs such a task
// again (EXEC_DONE_HOLD), but this gate still saw an open child: the refill stopped with CHILDREN_OPEN, without a log line, for 42 hours.
test('a child this check holds back as already finished does not hold the refill; one that is not held still does', async () => {
  const ledger = { kid001: { planId: 'pln001', at: ago(200), machine: 'PC2', parent: 'old001' }, kid002: { planId: 'pln001', at: ago(200), machine: 'PC2', parent: 'old001' } };
  const run = async (rows, held) => { const r = rig({ rows: [parent(), ...rows], ledger }); return (await r.twice({ held }))[1]; };
  const [a, b] = [task('kid001', { via: VIA }), task('kid002', { via: VIA })];
  assert.equal(await run([a], ['kid001']), 'PLAN_FILED');
  assert.equal(await run([a, b], ['kid001']), 'CHILDREN_OPEN', 'its sister can still run');
  assert.equal(await run([a], []), 'CHILDREN_OPEN');
});

test('an earlier plan of this worker that already ran and was unblocked does not hold the refill; one that can run does', async () => {
  const plan = task('apl900', { via: VIA, title: '[EXEC] [PLAN] split old001' }); const ledger = { apl900: { kind: 'plan', parent: 'old001', at: ago(3000), machine: 'PC2' } };
  const run = async (held) => (await rig({ rows: [parent(), plan], ledger }).twice({ held }))[1];
  assert.equal(await run(['apl900']), 'PLAN_FILED');
  assert.equal(await run([]), 'PLAN_OPEN');
});

test('whole check: a child unblocked after its run ended is held back, and the refill still files the next plan', async () => {
  const kid = task('kid001', { via: VIA }); const rows = [parent(), blocked('blk001'), kid]; // a real board always has blocked tasks; an empty one gets the daily idle check
  const ended = { ...ok('kid001', 2900), role: 'exec', execStatus: 'BLOCKED', execOutbox: 'BLOCKED', outboxWritten: true };
  const r = rig({ rows, ledger: { kid001: { planId: 'pln001', at: ago(3000), machine: 'PC2', parent: 'old001' } }, state: { runs: [ended], attempts: tried('kid001', 2900), limits: week(NOW) } });
  fs.mkdirSync(path.join(r.home, 'runs')); fs.writeFileSync(path.join(r.home, 'repos.json'), '["x"]'); fs.writeFileSync(path.join(r.home, 'worker-prompt.md'), 'x');
  fs.writeFileSync(path.join(r.home, 'config.json'), JSON.stringify({ exec: CFG.exec }));
  const claims = []; const board = async () => ({ ...r.cw, claimTask: async (id) => { claims.push(id); return false; }, boardRows: async () => [], blockTask: async () => {}, releaseTask: async () => {} });
  Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy', MUSE_WORKER_CONFIG_DIR: r.home });
  try { for (const m of [0, 3]) await checkOnce({ home: r.home, now: new Date(+NOW + m * 60000), env: { CROSSWALK_POLLER_KEY: 'k' }, profile: resolveProfile('PC2'), freeMemImpl: () => 8e9, cpuImpl: async () => 1, canSee: async () => true, postDaily: async () => true, fetchImpl: async () => { throw new Error('no network'); },
    spawnImpl: () => { throw new Error('nothing may start'); }, claudeConfigDir: r.home, probeImpl: async () => { throw new Error('no probe is due'); }, readTasks: async () => ({ open: rows, rows: [] }), execImpl: { health: async () => ({ ok: true }), tool: async () => '' }, devImpl: { board } });
  } finally { delete process.env.CROSSWALK_WORKER_KEY; delete process.env.MUSE_WORKER_CONFIG_DIR; }
  assert.deepEqual([claims, r.added], [[], ['par001']], 'the ended job is not run twice, and new work is filed');
});

test('a busy sandbox hides its tasks from the check, so it is not idle: no plan', async () => {
  const r = rig({ health: { ok: true, busy: true } }); assert.deepEqual(await r.twice(), ['IDLE_COUNTING', 'EXEC_BUSY']); assert.deepEqual(r.added, []);
});

test('a stale billing reading: one probe, only when every other gate holds; its answer decides', async () => {
  const stale = offReading(NOW - 61 * 60000);
  const go = async (o, answer) => { const r = rig({ ...o, state: { limits: stale, ...(o?.state || {}) } }); const asked = []; const words = await r.twice({ probe: async (st, gate) => { asked.push(gate.reason); if (answer) st.limits = answer; } }); return [words[1], asked, r.added]; };
  assert.deepEqual(await go({}, offReading(NOW)), ['PLAN_FILED', ['BILLING_STALE'], ['par001']]);
  assert.deepEqual(await go({}, null), ['USAGE_GATE', ['BILLING_STALE'], []], 'a failed probe files nothing');
  assert.deepEqual(await go({}, { ...offReading(NOW), billing: 'on', overageEnabled: true }), ['USAGE_GATE', ['BILLING_STALE'], []], 'paid usage on: stop');
  for (const [why, o, word] of [['no input', { rows: [] }, 'NO_INPUT'], ['sandbox down', { health: { ok: false } }, 'EXEC_UNHEALTHY'], ['sandbox busy', { health: { ok: true, busy: true } }, 'EXEC_BUSY'],
    ['last plan 10 min ago', { state: { autoPlan: { lastAt: ago(10) } } }, 'TOO_SOON'], ['API billing', { state: { limits: { ...stale, billing: 'api' } } }, 'USAGE_GATE'], ['paid usage', { state: { limits: { ...stale, billing: 'on' } } }, 'USAGE_GATE']])
    assert.deepEqual(await go(o, offReading(NOW)), [word, [], []], `${why}: no probe is spent`);
  const none = rig({ state: { limits: stale } }); assert.deepEqual(await none.twice(), ['IDLE_COUNTING', 'USAGE_GATE'], 'without a probe it stops, as before');
});

// ---------- D. whole checks ----------
test('end to end: parked checks file one plan and start nothing; with a ready task on the board it is claimed once and no plan is filed', async () => {
  const run = async (extra, limits = week(NOW), probeImpl = async () => { throw new Error('no probe is due'); }, minutes = [0, 3, 6], settings = null, limit = {}) => {
    // as run-worker.ps1 sets them for a dedicated identity; without both, exec is off
    const rows = [parent(), blocked('blk001'), task('far001'), ...extra];
    const r = rig({ rows, state: { attempts: tried('far001', 10), runs: [ok('far001', 10)], limits } });
    fs.mkdirSync(path.join(r.home, 'runs')); fs.writeFileSync(path.join(r.home, 'repos.json'), '["x"]'); fs.writeFileSync(path.join(r.home, 'worker-prompt.md'), 'x');
    if (settings) fs.writeFileSync(path.join(r.home, 'settings.json'), JSON.stringify(settings));
    fs.writeFileSync(path.join(r.home, 'config.json'), JSON.stringify({ exec: CFG.exec }));
    const claims = [];
    const board = async () => ({ ...r.cw, claimTask: async (id) => { claims.push(id); return false; }, boardRows: async () => [], blockTask: async () => {}, releaseTask: async () => {} });
    const out = [];
    Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy', MUSE_WORKER_CONFIG_DIR: r.home });
    try { for (const m of minutes) out.push((await checkOnce({ home: r.home, now: new Date(+NOW + m * 60000), env: { CROSSWALK_POLLER_KEY: 'k' }, profile: { ...resolveProfile('PC2'), ...limit }, freeMemImpl: () => 8e9, cpuImpl: async () => 1, canSee: async () => true, postDaily: async () => true, fetchImpl: async () => { throw new Error('no network'); },
      spawnImpl: () => { throw new Error('nothing may start'); }, claudeConfigDir: r.home, probeImpl, readTasks: async () => ({ open: [...rows, ...[...r.known.values()].filter((t) => t.id.startsWith('apl'))], rows: [] }), execImpl: { health: async () => ({ ok: true }), tool: async () => '' }, devImpl: { board } })).outcome);
    } finally { delete process.env.CROSSWALK_WORKER_KEY; delete process.env.MUSE_WORKER_CONFIG_DIR; }
    return { out, claims, added: r.added, ledger: readPlanned(r.home).ledger };
  };
  const idle = await run([]);
  assert.deepEqual(idle.added, ['par001']); assert.deepEqual(idle.out.slice(0, 2), ['ALL_ATTEMPTED_RECENTLY', 'ALL_ATTEMPTED_RECENTLY']);
  assert.deepEqual(idle.claims, ['apl001'], 'the third check takes the plan itself, and nothing blocked or waiting');
  const busy = await run([task('new001')]);
  assert.equal(busy.out[0], 'CLAIM_LOST'); assert.deepEqual(busy.claims, ['new001'], 'asked for once; a lost claim is passed over'); assert.deepEqual(busy.added, []);
  let probes = 0; const stale = { ...week(NOW), billingOffAt: ago(61) };
  const late = await run([], stale, async () => { probes += 1; return probeOff(); });
  assert.deepEqual([late.added, probes], [['par001'], 1], 'idle for over an hour: one probe, then the plan');
  const count = async (minutes, limits = stale, settings = null, limit = {}) => { let n = 0; const r = await run([], limits, async () => { n += 1; return ''; }, minutes, settings, limit); return [r.added, n]; };
  assert.deepEqual(await count([0, 3, 6, 20, 40, 59, 62]), [[], 1], 'a failed probe is not repeated within the plan window, and nothing is filed');
  assert.deepEqual(await count([0, 3, 62, 64]), [[], 2], 'and is tried again after it');
  const unknown = { ...week(NOW), billing: 'unknown', billingSource: 'exec' }; // only the sandbox reported it
  assert.deepEqual(await count([0, 3, 40, 62, 64], unknown), [[], 2], 'untrusted, limit 30 min: still at most one per plan window');
  assert.deepEqual(await count([0, 3, 64, 182], unknown, null, { untrustedProbeMinutes: 180 }), [[], 1], 'untrusted, limit 3 h: none after 61 minutes');
  assert.deepEqual(await count([0, 3, 64, 182, 184], unknown, null, { untrustedProbeMinutes: 180 }), [[], 2], 'and one after 3 h');
  for (const billing of ['on', 'api']) assert.deepEqual(await count([0, 3, 6], { ...stale, billing }), [[], 0], `billing ${billing}: never a probe`);
  assert.deepEqual(await count([0, 3, 6], { ...stale, status: 'rejected', resetsAt: +NOW + 3600000 }), [[], 0], 'a limit pause: never a probe');
  const full = { ...stale, windows: { seven_day: { status: 'allowed', utilization: 0.999, resetsAt: +NOW + 86400000 } } };
  assert.deepEqual(await count([0, 3, 6], full), [[], 0], 'at the usage ceiling: never a probe');
  assert.deepEqual(await count([0, 3, 6], stale, { env: { ANTHROPIC_API_KEY: 'x' } }), [[], 0], 'settings that would bill the API: never a probe');
});

test('the probe time is on disk before the probe starts: a worker that dies during it does not probe again on its next check', async () => {
  const r = rig({ rows: [], state: { limits: { ...week(NOW), billingOffAt: ago(61) } } });
  const disk = () => JSON.parse(fs.readFileSync(path.join(r.home, 'state.json'), 'utf8'));
  const go = (state, now, probeImpl) => probeBilling({ home: r.home, state, cfg: CFG, now, every: 60, reason: 'BILLING_STALE', probeImpl, clockNow: () => now, log: () => {} });
  let during; let probes = 0;
  await go(disk(), NOW, async () => { probes += 1; during = disk(); return ''; });
  assert.equal(during.billingProbeAt, NOW.toISOString());
  const next = new Date(+NOW + 3 * 60000); // the next check starts from what the dead one left on disk
  assert.equal(await go(during, next, async () => { probes += 1; return ''; }), false); assert.equal(probes, 1);
});

test('laneTrouble: a sandbox run that finished DONE after the failures clears them; an older one, a blocked one or another role does not', () => {
  const two = [task('aaa001'), task('aaa002')], bad = [failed('aaa001', 60), failed('aaa002', 50)], both = { SPAWN_FAILED: ['aaa001', 'aaa002'] };
  const good = (m, o = {}) => ({ taskId: 'zzz009', startedAt: ago(m + 5), endedAt: ago(m), outcome: 'EXITED_OK', role: 'exec', execStatus: 'DONE', ...o });
  const t = (runs) => laneTrouble(two, { runs }, NOW, CFG);
  assert.deepEqual(t(bad), both);
  assert.deepEqual(t([...bad, good(10)]), {});
  assert.deepEqual(t([good(90), ...bad]), both, 'success first, failures after');
  assert.deepEqual(t([...bad, good(10, { execStatus: 'BLOCKED' })]), both);
  assert.deepEqual(t([...bad, good(10, { role: undefined, execStatus: undefined })]), both, 'a review run proves nothing about the sandbox');
  assert.deepEqual(t([failed('aaa001', 60), good(55), failed('aaa002', 50)]), {}, 'only one failure is newer than the success');
});

test('laneTrouble: a DONE sandbox run does not clear clone failures (it may have cloned nothing)', () => {
  const two = [task('aaa001'), task('aaa002')], runs = [failed('aaa001', 60), failed('aaa002', 50), { taskId: 'zzz009', startedAt: ago(15), endedAt: ago(10), outcome: 'EXITED_OK', role: 'exec', execStatus: 'DONE' }];
  assert.deepEqual(laneTrouble(two, { runs, prepareFailed: { aaa001: 'CLONE_FAILED', aaa002: 'CLONE_FAILED' } }, NOW, CFG), { CLONE_FAILED: ['aaa001', 'aaa002'] });
  assert.deepEqual(laneTrouble(two, { runs, prepareFailed: {} }, NOW, CFG), {});
});
