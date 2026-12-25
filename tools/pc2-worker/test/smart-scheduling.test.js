import test from 'node:test';
import assert from 'node:assert/strict';
import { WORKER_DEFAULTS as D, decideRun as decideRunRaw, recordStart, usageGate, usageSummary, alertsFor, recordSkip } from '../lib.js';
import { billed, withBilling } from '../testkit/billing.mjs';
// The pace tests below check the line itself, so they run with no worker reserve; the reserve has its own tests at the end.
const NR = { ...D, weeklyPace: { ...D.weeklyPace, workerReserve: 0 } };
const decideRun = billed((o) => decideRunRaw({ cfg: NR, ...o })); // plus a fresh trusted "extra usage off" reading (testkit/billing.mjs)
const gate = (r, now, cfg) => usageGate(withBilling({ limits: r }, now).limits, now, cfg);

const T = (s) => new Date(s);
const NOON = T('2026-12-03T17:00:00Z');
const H = 3600000;
const task = (id, extra = {}) => ({ id, status: 'open', by: 'you', via: 'Muse', for: 'claude code pc2', title: `t ${id}`, created_at: '2026-12-01T10:00:00Z', ...extra });
const empty = () => ({ runs: [], attempts: {} });
const reading = (windows, extra = {}) => ({ observedAt: NOON.toISOString(), status: 'allowed', resetsAt: null, windows, overageEnabled: false, isUsingOverage: false, ...extra });
const fresh = reading({ seven_day: { utilization: 0, resetsAt: +NOON + 30 * 24 * 3600000, status: 'allowed' } }); // far from any pace limit
const win = (utilization, resetsAt = +NOON + 3 * H) => ({ utilization, resetsAt, status: 'allowed' });

test('empty queue: no run except the single daily idle check (and none at all when it is disabled)', () => {
  const noIdle = { ...D, idleCheckPerDay: false };
  assert.equal(decideRun({ now: NOON, openRows: [], state: empty(), cfg: noIdle }).reason, 'NO_HARNESS_TASKS');
  // only untrusted / other-agent tasks open: still nothing to run
  const other = [task('x1', { by: 'stranger' }), task('x2', { for: 'Muse' })];
  assert.equal(decideRun({ now: NOON, openRows: other, state: empty(), cfg: noIdle }).reason, 'NO_HARNESS_TASKS');
  const s = recordStart(empty(), 'IDLE', NOON);
  assert.equal(decideRun({ now: new Date(+NOON + 2 * H), openRows: [], state: s }).reason, 'NO_HARNESS_TASKS');
});

test('dedupe: two open tasks with the same title yield one run, for the oldest', () => {
  const rows = [task('n2', { title: 'Same job', created_at: '2026-12-02T10:00:00Z' }), task('o1', { title: ' same  JOB ' })];
  const d = decideRun({ now: NOON, openRows: rows, state: empty() });
  assert.equal(d.taskId, 'o1');
  assert.equal(d.open, 1);
});

test('priority order: DEPLOY lane before repo lane before the rest; never-attempted before least-recent', () => {
  const rows = [task('a1'), task('b2', { details: 'REPO: mslugga35/muse-claude-pilot' }), task('c3', { title: 'DEPLOY thing' })];
  assert.equal(decideRun({ now: NOON, openRows: rows, state: empty() }).taskId, 'c3');
  assert.equal(decideRun({ now: NOON, openRows: rows.slice(0, 2), state: empty() }).taskId, 'b2');
  const s = recordStart(empty(), 'a1', new Date(+NOON - 8 * H));
  const d = decideRun({ now: NOON, openRows: [task('a1'), task('d4', { created_at: '2026-12-02T10:00:00Z' })], state: s });
  assert.equal(d.taskId, 'd4', 'never-attempted newer task beats the older one already attempted');
});

test('backoff timing: 6 h after the first attempt, 12 h after the second, then the attempt cap', () => {
  const rows = [task('a1')];
  const at = (n, hoursAgo) => {
    const t = new Date(+NOON - hoursAgo * H).toISOString();
    return { runs: [{ taskId: 'a1', startedAt: t, endedAt: t, outcome: 'EXITED_OK' }], attempts: { a1: { count: n, lastAt: t } } };
  };
  assert.equal(decideRun({ now: NOON, openRows: rows, state: at(1, 5) }).reason, 'ALL_ATTEMPTED_RECENTLY');
  assert.equal(decideRun({ now: NOON, openRows: rows, state: at(1, 7) }).taskId, 'a1');
  // second attempt with no board progress: a flat 6 h is no longer enough
  assert.equal(decideRun({ now: NOON, openRows: rows, state: at(2, 7) }).reason, 'ALL_ATTEMPTED_RECENTLY');
  assert.equal(decideRun({ now: NOON, openRows: rows, state: at(2, 13) }).taskId, 'a1');
  assert.equal(decideRun({ now: NOON, openRows: rows, state: at(D.maxAttemptsPerTask, 100) }).reason, 'ALL_ATTEMPTED_RECENTLY');
});

test('backoff after one failed run is still 6 h', () => {
  const t = new Date(+NOON - 7 * H).toISOString();
  const s = { runs: [{ taskId: 'a1', startedAt: t, endedAt: t, outcome: 'EXITED_ERROR' }], attempts: { a1: { count: 1, lastAt: t } } };
  assert.equal(decideRun({ now: NOON, openRows: [task('a1')], state: s }).taskId, 'a1');
});

test('repeat guard: a task at its daily run ceiling is parked and reported as RUNS_PER_DAY, other tasks still run', () => {
  let s = { ...empty(), limits: fresh };
  for (let i = 0; i < D.hardMaxRunsPerTaskPerDay; i += 1) s = recordStart(s, 'a1', new Date(+NOON - (10 - i) * 600000));
  const only = decideRun({ now: NOON, openRows: [task('a1')], state: s });
  assert.equal(only.reason, 'TASK_DAILY_CEILING');
  assert.deepEqual(only.blocked, { a1: { failures: 0, reason: 'RUNS_PER_DAY' } });
  assert.equal(decideRun({ now: NOON, openRows: [task('a1'), task('b2')], state: s }).taskId, 'b2');
});

test('usage ceiling: at or above the threshold no new run starts until that window resets; below it runs go on', () => {
  const rows = [task('a1')];
  const hot = { ...empty(), limits: reading({ seven_day: win(0.91) }) };
  const d = decideRun({ now: NOON, openRows: rows, state: hot });
  assert.deepEqual([d.action, d.reason, d.window], ['SKIP', 'USAGE_CEILING', 'seven_day']);
  assert.equal(d.until, new Date(+NOON + 3 * H).toISOString());
  assert.equal(decideRun({ now: NOON, openRows: rows, state: { ...empty(), limits: reading({ seven_day: win(0.31) }) } }).taskId, 'a1');
  assert.equal(decideRun({ now: NOON, openRows: rows, state: { ...empty(), limits: reading({ five_hour: win(0.9) }) } }).reason, 'USAGE_CEILING');
  // the window reset since the reading: stale, ignored
  assert.equal(decideRun({ now: new Date(+NOON + 4 * H), openRows: rows, state: hot }).taskId, 'a1');
  // config can lower it; the overage guard keeps priority; an empty map disables the ceiling
  assert.equal(gate(reading({ seven_day: win(0.5) }), NOON, { ...D, usageCeiling: { seven_day: 0.4 } }).reason, 'USAGE_CEILING');
  assert.equal(gate(reading({ seven_day: win(0.95) }, { isUsingOverage: true }), NOON).reason, 'OVERAGE_GUARD');
  assert.equal(gate(reading({ seven_day: win(0.5) }), NOON, { ...D, usageCeiling: {} }), null);
});

test('no cap on runs per day: 60, 200 and 480 runs do not stop work, one task still stops at its own daily ceiling', async () => {
  const { recordStart, RUN_HISTORY } = await import('../lib.js');
  const base = T('2026-12-03T05:10:00Z');
  const mk = (n) => ({ attempts: {}, limits: fresh, runs: Array.from({ length: n }, (_, i) => ({ taskId: `x${i}`, startedAt: new Date(+base + i * 60000).toISOString(), outcome: 'EXITED_OK' })) });
  assert.equal(decideRun({ now: NOON, openRows: [task('a1')], state: mk(40) }).taskId, 'a1');
  assert.equal(decideRun({ now: NOON, openRows: [task('a1')], state: mk(59) }).taskId, 'a1');
  for (const n of [60, 200, 480]) assert.equal(decideRun({ now: NOON, openRows: [task('a1')], state: { ...mk(1), runs: Array.from({ length: n }, (_, i) => ({ taskId: `x${i}`, startedAt: new Date(+base + i * 45000).toISOString(), endedAt: new Date(+base + i * 45000 + 30000).toISOString(), outcome: 'EXITED_OK' })) } }).taskId, 'a1', `${n} runs today`);
  // The loop stop that stays: one task, however fresh its feedback, never runs more than hardMaxRunsPerTaskPerDay times a day.
  const loop = { attempts: { a1: { count: 1, lastAt: '2026-12-01T00:00:00Z' } }, limits: fresh, runs: Array.from({ length: D.hardMaxRunsPerTaskPerDay }, (_, i) => ({ taskId: 'a1', startedAt: new Date(+base + i * 60000).toISOString(), outcome: 'EXITED_OK' })) };
  assert.equal(decideRun({ now: NOON, openRows: [task('a1')], state: loop }).reason, 'TASK_DAILY_CEILING');
  // A week at one run per check stays in the history, so the worker's own weekly use is never under-counted.
  assert.ok(RUN_HISTORY >= 7 * 1440 / D.checkIntervalMinutes);
  let s = { runs: Array.from({ length: 3400 }, (_, i) => ({ taskId: `y${i}`, startedAt: base.toISOString() })), attempts: {} }; s = recordStart(s, 'a1', NOON);
  assert.equal(s.runs.length, 3401); assert.equal(s.runs[0].taskId, 'y0');
});

test('owner-visible alerts include a usage-ceiling hit', () => {
  const st = recordSkip(empty(), 'USAGE_CEILING', NOON);
  assert.equal(alertsFor(st, '2026-12-03').usageCeilingHit, true);
  assert.ok(!('fuse' in usageSummary(st, '2026-12-03')));
});

test('min gap: none after a clean run ended, full 10 min after a failed/unfinished run or near the ceiling', async () => {
  const { gapMs } = await import('../lib.js');
  const rows = [task('a1'), task('b2', { created_at: '2026-12-01T11:00:00Z' })];
  const ok = (extra = {}) => ({ ...recordStart(empty(), 'a1', NOON), ...extra });
  const end = (s, outcome, mins) => { const r = s.runs[s.runs.length - 1]; Object.assign(r, { outcome, endedAt: new Date(+NOON + mins * 60000).toISOString() }); return s; };
  // clean 3-min run while well behind the pace line (needs a reading): next allowed as soon as it ended (+3 min), not before
  const behind = { limits: reading({ seven_day: win(0.05, +NOON + 3 * 24 * H) }) };
  let s = end(ok(behind), 'EXITED_OK', 3);
  assert.equal(gapMs(s, D, NOON), 3 * 60000);
  assert.equal(gapMs(s, { ...D, minGapAfterOkMinutes: 2 }, NOON), 5 * 60000); // a machine can still set a pause
  assert.equal(decideRun({ now: new Date(+NOON + 2 * 60000), openRows: rows, state: s }).reason, 'MIN_GAP');
  assert.equal(decideRun({ now: new Date(+NOON + 3 * 60000), openRows: rows, state: s }).action, 'RUN');
  // failed run: full 10 min from start
  s = end(ok(), 'EXITED_ERROR', 3);
  assert.equal(gapMs(s, D), 10 * 60000);
  assert.equal(decideRun({ now: new Date(+NOON + 6 * 60000), openRows: rows, state: s }).reason, 'MIN_GAP');
  // still running / no end recorded: full gap
  assert.equal(gapMs(ok(), D), 10 * 60000);
  // near the usage ceiling (0.85 >= 0.9 - 0.1): conservative pace even after a clean run
  s = end(ok({ limits: reading({ seven_day: win(0.85) }) }), 'EXITED_OK', 3);
  assert.equal(gapMs(s, D), 10 * 60000);
  // option removed via config: back to the flat gap
  s = end(ok(behind), 'EXITED_OK', 3);
  assert.equal(gapMs(s, { ...D, minGapAfterOkMinutes: undefined }, NOON), 10 * 60000);
});

// ---- Weekly pace governor ----
const DAY = 24 * H;
// A week that started at WEEK0 (Wed 12:00 ET = 17:00Z); `at(h)` is h hours into it. resetsAt = WEEK0 + 7 days.
const WEEK0 = +T('2026-12-02T17:00:00Z');
const at = (h) => new Date(WEEK0 + h * H);
const week = (u, extra = {}) => ({ limits: reading({ seven_day: { utilization: u, resetsAt: WEEK0 + 7 * DAY, status: 'allowed' } }), ...extra });
const rows = [task('a1')];
// Day 3 (Fri) ends at 12 + 24*2 = 60 h with target 0.36; at 60 h the line is exactly 0.36.

test('pace governor: ahead of the line -> AHEAD_OF_BUDGET with utilization, target and estimate; on pace -> RUN', () => {
  const ahead = decideRun({ now: at(60), openRows: rows, state: { ...empty(), ...week(0.40) } });
  assert.deepEqual([ahead.action, ahead.reason, ahead.utilization, ahead.target, ahead.estimate], ['SKIP', 'AHEAD_OF_BUDGET', 0.4, 0.36, 0.005]);
  // 0.36 + 0.005 <= 0.36 + 0.02 -> run; the slack edge: 0.375 + 0.005 = 0.38 <= 0.38 -> run, 0.376 -> hold
  assert.equal(decideRun({ now: at(60), openRows: rows, state: { ...empty(), ...week(0.36) } }).taskId, 'a1');
  assert.equal(decideRun({ now: at(60), openRows: rows, state: { ...empty(), ...week(0.375) } }).taskId, 'a1');
  assert.equal(decideRun({ now: at(60), openRows: rows, state: { ...empty(), ...week(0.376) } }).reason, 'AHEAD_OF_BUDGET');
  // the idle check (after 08:00 ET) still runs when ahead
  assert.equal(decideRun({ now: at(70), openRows: [], state: { ...empty(), ...week(0.5) } }).taskId, 'IDLE', 'the once-a-day idle check is exempt');
});

test('pace target: linear between the end-of-day points, 0 at the reset, held at 0.85 after Tue 23:59', async () => {
  const { paceTarget } = await import('../lib.js');
  const r = WEEK0 + 7 * DAY;
  assert.equal(paceTarget(r, at(0)), 0);
  assert.equal(paceTarget(r, at(12)), 0.12);
  assert.ok(Math.abs(paceTarget(r, at(6)) - 0.06) < 1e-9);
  assert.ok(Math.abs(paceTarget(r, at(24)) - 0.18) < 1e-9); // halfway Wed-end 0.12 -> Thu-end 0.24
  assert.ok(Math.abs(paceTarget(r, at(156)) - 0.85) < 1e-9);
  assert.equal(paceTarget(r, at(165)), 0.85);
});

test('pace: the per-run estimate is the median of positive per-run deltas over 7 days (default 0.005)', async () => {
  const { estRunCost } = await import('../lib.js');
  const run = (h, b, a) => ({ taskId: 'x', startedAt: at(h).toISOString(), utilBefore: b, utilAfter: a });
  const st = { runs: [run(1, 0.10, 0.11), run(2, 0.11, 0.15), run(3, 0.15, 0.15), run(4, 0.15, 0.1505), run(0.5, 0.1, 0.4)] };
  // deltas 0.01, 0.04, 0.0005, 0.3 (zero ignored) -> median of 4 = (0.01 + 0.04) / 2
  assert.ok(Math.abs(estRunCost(st, at(5)) - 0.025) < 1e-9);
  assert.equal(estRunCost({ runs: [] }, at(5)), 0.005);
  assert.equal(estRunCost(st, at(5 + 7 * 24)), 0.005, 'older than 7 days: ignored');
  // a bigger estimate holds the run: 0.36 + 0.025 > 0.38
  assert.equal(decideRun({ now: at(60), openRows: rows, state: { ...week(0.36), ...st } }).reason, 'AHEAD_OF_BUDGET');
});

test('pace: behind the line by more than 0.05 after a clean run needs no pause, otherwise 10 min', async () => {
  const { gapMs } = await import('../lib.js');
  const clean = (u) => ({ runs: [{ taskId: 'a1', startedAt: at(59).toISOString(), endedAt: new Date(+at(59) + 3 * 60000).toISOString(), outcome: 'EXITED_OK' }], attempts: {}, ...week(u) });
  assert.equal(gapMs(clean(0.20), D, at(60)), 3 * 60000); // 0.36 - 0.20 > 0.05
  assert.equal(gapMs(clean(0.33), D, at(60)), 10 * 60000); // only 0.03 behind
  const st = clean(0.20);
  assert.equal(decideRun({ now: new Date(+at(59) + 6 * 60000), openRows: rows, state: st }).action, 'RUN');
  assert.equal(decideRun({ now: new Date(+at(59) + 6 * 60000), openRows: rows, state: clean(0.33) }).reason, 'MIN_GAP');
});

test('pace: no reading, or a reading whose window has reset, allows ONE probe run per hour', () => {
  const none = decideRun({ now: at(60), openRows: rows, state: empty() });
  assert.equal(none.taskId, 'a1');
  const afterProbe = recordStart(empty(), 'a1', at(60));
  const soon = (m) => new Date(+at(60) + m * 60000);
  // no reading came back: the next check inside the hour waits (past the 10-min gap so that is not the reason)
  assert.equal(decideRun({ now: soon(30), openRows: [task('b2')], state: afterProbe }).reason, 'PROBE_WAIT');
  assert.equal(decideRun({ now: soon(61), openRows: [task('b2')], state: afterProbe }).taskId, 'b2');
  // stale: the reading's window reset an hour ago
  const stale = { ...week(0.9), runs: [{ taskId: 'x', startedAt: at(100).toISOString(), outcome: 'EXITED_OK', endedAt: at(100).toISOString() }] };
  const afterReset = new Date(WEEK0 + 7 * DAY + H);
  assert.equal(decideRun({ now: afterReset, openRows: rows, state: stale }).taskId, 'a1', 'stale 0.90 reading is not trusted: probe allowed');
  const probed = recordStart(stale, 'a1', afterReset);
  assert.equal(decideRun({ now: new Date(+afterReset + 30 * 60000), openRows: [task('b2')], state: probed }).reason, 'PROBE_WAIT');
});

test('usage ceiling covers every window in the reading, incl. model-specific ones (default 0.9)', () => {
  const r = reading({ five_hour: win(0.2), seven_day: win(0.3), seven_day_opus: win(0.92), seven_day_sonnet: win(0.4) });
  const d = decideRun({ now: NOON, openRows: rows, state: { ...empty(), limits: r } });
  assert.deepEqual([d.reason, d.window], ['USAGE_CEILING', 'seven_day_opus']);
  assert.equal(gate(reading({ seven_day_sonnet: win(0.89) }), NOON), null);
  assert.equal(gate(reading({ future_window: win(0.9) }), NOON).window, 'future_window');
  assert.equal(gate(reading({ seven_day_opus: win(0.5) }), NOON, { ...D, usageCeiling: { seven_day_opus: 0.4, default: 0.9 } }).window, 'seven_day_opus');
});

test('pace: enabled:false restores the old behaviour (no AHEAD_OF_BUDGET, no probe limit, old gap rule)', async () => {
  const { gapMs } = await import('../lib.js');
  const off = { ...D, weeklyPace: { ...D.weeklyPace, enabled: false } };
  assert.equal(decideRun({ now: at(60), openRows: rows, state: { ...empty(), ...week(0.9) }, cfg: { ...off, usageCeiling: {} } }).taskId, 'a1');
  assert.equal(decideRun({ now: at(60), openRows: [task('b2')], state: recordStart(empty(), 'a1', at(59)), cfg: off }).taskId, 'b2');
  const st = { runs: [{ taskId: 'a1', startedAt: at(59).toISOString(), endedAt: new Date(+at(59) + 3 * 60000).toISOString(), outcome: 'EXITED_OK' }], attempts: {} };
  assert.equal(gapMs(st, off, at(60)), 3 * 60000, 'no pause after a clean run with no reading, as before');
});

test('pace: resetsAt in epoch seconds or milliseconds gives the same answer', () => {
  const secs = { ...empty(), limits: reading({ seven_day: { utilization: 0.40, resetsAt: (WEEK0 + 7 * DAY) / 1000, status: 'allowed' } }) };
  const ms = week(0.40);
  for (const state of [secs, { ...empty(), ...ms }]) {
    const d = decideRun({ now: at(60), openRows: rows, state });
    assert.deepEqual([d.reason, d.target], ['AHEAD_OF_BUDGET', 0.36]);
  }
  // ceiling and LIMIT_PAUSE also read seconds
  const hot = reading({ seven_day: { utilization: 0.95, resetsAt: (+at(60) + H) / 1000, status: 'allowed' } });
  assert.equal(gate(hot, at(60)).until, new Date(+at(60) + H).toISOString());
});

test('daily report: aheadOfBudgetMinutes and the latest {utilization, target}', () => {
  let st = { ...empty(), ...week(0.40) };
  st = recordSkip(st, 'AHEAD_OF_BUDGET', at(60));
  st = recordSkip(st, 'AHEAD_OF_BUDGET', new Date(+at(60) + 10 * 60000));
  const u = usageSummary(st, '2026-12-05', D, at(60)); // at(60) = Fri 05:00 ET
  assert.equal(u.alerts.aheadOfBudgetMinutes, 13); // 10 min span + one 3-min check interval
  assert.deepEqual(u.pace, { utilization: 0.4, target: 0.36 });
});

test('ahead of pace: [P0] tasks and due checkpoints still run, everything else waits; five_hour ceiling still applies to P0', () => {
  const st = { ...empty(), ...week(0.5) };
  const p0 = task('p1', { title: '[P0] fix the thing', created_at: '2026-12-02T10:00:00Z' });
  const d = decideRun({ now: at(70), openRows: [task('a1'), p0], state: st });
  assert.deepEqual([d.action, d.taskId], ['RUN', 'p1']);
  assert.equal(decideRun({ now: at(70), openRows: [task('a1')], state: st }).reason, 'AHEAD_OF_BUDGET');
  const cp = task('c1', { details: 'NOT-BEFORE: 2026-12-04T12:00:00Z' }); // due: before at(70) = Dec 5 15:00Z
  assert.equal(decideRun({ now: at(70), openRows: [task('a1'), cp], state: st }).taskId, 'c1');
  const hot = { ...empty(), limits: reading({ five_hour: { utilization: 0.95, resetsAt: +at(70) + H, status: 'allowed' }, seven_day: { utilization: 0.5, resetsAt: WEEK0 + 7 * DAY, status: 'allowed' } }) };
  assert.equal(decideRun({ now: at(70), openRows: [p0], state: hot }).reason, 'USAGE_CEILING');
});

test('C1/C2/C4: RUNS_PER_DAY blocks are returned on RUN decisions too, alerts carry the reason, inactivity credits the check interval', () => {
  let s = { ...empty(), limits: fresh };
  for (let i = 0; i < D.hardMaxRunsPerTaskPerDay; i += 1) s = recordStart(s, 'a1', new Date(+NOON - (10 - i) * 600000));
  const d = decideRun({ now: NOON, openRows: [task('a1'), task('b2')], state: s });
  assert.deepEqual([d.action, d.taskId, d.blocked], ['RUN', 'b2', { a1: { failures: 0, reason: 'RUNS_PER_DAY' } }]);
  const st = { ...empty(), blocked: { a1: { since: NOON.toISOString(), failures: 0, reason: 'RUNS_PER_DAY' }, z9: { since: NOON.toISOString(), failures: 3 } } };
  assert.deepEqual(alertsFor(st, '2026-12-03').blockedTasks, [{ id: 'a1', since: NOON.toISOString(), failures: 0, reason: 'RUNS_PER_DAY' }, { id: 'z9', since: NOON.toISOString(), failures: 3 }]);
  assert.equal(D.checkIntervalMinutes, 3);
  assert.equal(usageSummary(recordSkip(empty(), 'MIN_GAP', NOON), '2026-12-03').inactivity.minutesByReason.MIN_GAP, 3);
});

test('round 2: daily-cap blocks survive a pace-hold SKIP; a stale window never shortens the gap rule', async () => {
  const { gapMs } = await import('../lib.js');
  let s = { ...empty(), ...week(0.5) };
  for (let i = 0; i < D.hardMaxRunsPerTaskPerDay; i += 1) s = recordStart(s, 'a1', new Date(+at(70) - (80 - i * 10) * 60000));
  const d = decideRun({ now: at(70), openRows: [task('a1')], state: s });
  assert.deepEqual([d.reason, d.blocked], ['AHEAD_OF_BUDGET', { a1: { failures: 0, reason: 'RUNS_PER_DAY' } }]);
  // gap: a seven_day window at 0.85 whose reset passed (seconds or ms) is ignored, so no pause applies
  const run = { taskId: 'a1', startedAt: NOON.toISOString(), endedAt: new Date(+NOON + 3 * 60000).toISOString(), outcome: 'EXITED_OK' };
  for (const resetsAt of [(+NOON - H) / 1000, +NOON - H]) {
    const st = { runs: [run], attempts: {}, limits: reading({ seven_day: { utilization: 0.85, resetsAt, status: 'allowed' } }) };
    assert.equal(gapMs(st, { ...D, weeklyPace: { ...D.weeklyPace, enabled: false } }, NOON), 3 * 60000);
  }
});

test('worker reserve (owner 12-04): interactive overspend cannot starve the worker; its own share and the 0.85 stop still hold', async () => {
  const { workerWeekUse } = await import('../lib.js');
  // at(60): target 0.36, reserve 0.3 x 0.36 = 0.108. Account at 0.50 (interactive overspent), worker used nothing yet: runs.
  const st = { ...empty(), ...week(0.5) };
  assert.equal(billed(decideRunRaw)({ now: at(60), openRows: rows, state: st }).taskId, 'a1');
  // the worker's own runs this week: 0.05 + 0.06 measured = 0.11, + estimate > 0.108 -> held, and the skip says why
  const run = (h, b, a) => ({ taskId: 'x', startedAt: at(h).toISOString(), endedAt: at(h).toISOString(), outcome: 'EXITED_OK', utilBefore: b, utilAfter: a });
  const used = { ...st, runs: [run(10, 0.1, 0.15), run(20, 0.2, 0.26), run(-5, 0, 0.5)] }; // the run before the reset does not count
  assert.ok(Math.abs(workerWeekUse(used, at(60)) - 0.11) < 1e-9);
  const d = decideRunRaw({ now: at(60), openRows: rows, state: used });
  assert.deepEqual([d.reason, d.workerUse], ['AHEAD_OF_BUDGET', 0.11]);
  // an unmeasured run counts the default cost, never zero
  assert.equal(workerWeekUse({ ...st, runs: [{ taskId: 'x', startedAt: at(10).toISOString() }] }, at(60)), D.weeklyPace.defaultRunCost);
  // no fresh reading: no reserve figure (the probe rule decides instead)
  assert.equal(workerWeekUse(empty(), at(60)), null);
  // the hard weekly stop: 0.85 holds everything, reserve and [P0] included
  const full = { ...empty(), ...week(0.85) };
  assert.equal(decideRunRaw({ now: at(60), openRows: [task('p1', { title: '[P0] urgent' })], state: full }).reason, 'USAGE_CEILING');
  assert.equal(D.usageCeiling.seven_day, 0.85);
});

test('pace: after the weekly reset a ready task asks for ONE trusted reading; nothing ready, low memory or a valid reading asks for none', () => {
  const reset = new Date(WEEK0 + 7 * DAY), now = new Date(+reset + 5 * 60000);
  const ran = (m) => ({ taskId: 'x', startedAt: new Date(+now - m * 60000).toISOString(), endedAt: new Date(+now - (m - 3) * 60000).toISOString(), outcome: 'EXITED_OK' });
  const st = { ...week(0.79), runs: [ran(15)] };
  const d = decideRun({ now, openRows: rows, state: st });
  assert.deepEqual([d.action, d.reason, d.probe, d.probeMinMinutes], ['SKIP', 'PROBE_WAIT', true, D.billingProbeMinMinutes]);
  assert.equal(decideRun({ now, openRows: rows, state: st, freeMemoryMB: 1 }).probe, undefined, 'low memory: no reading, the task could not start anyway');
  assert.equal(decideRun({ now, openRows: [], state: st }).probe, undefined, 'no work, no reading');
  const parked = { ...st, attempts: { a1: { count: 1, lastAt: ran(15).startedAt } } };
  assert.equal(decideRun({ now, openRows: [task('a1')], state: parked }).probe, undefined, 'the only task waits for its retry');
  const fresh = { ...st, limits: { ...st.limits, windows: { seven_day: { utilization: 0.0, resetsAt: +reset + 7 * DAY, status: 'allowed' } } } };
  assert.equal(decideRun({ now: new Date(+reset + 60 * 60000), openRows: rows, state: fresh }).action, 'RUN', 'the new reading ends the hold');
});
