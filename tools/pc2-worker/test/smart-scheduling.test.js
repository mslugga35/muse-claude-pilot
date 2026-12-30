import test from 'node:test';
import assert from 'node:assert/strict';
import { WORKER_DEFAULTS as D, decideRun as decideRunRaw, recordStart, usageGate, usageSummary, alertsFor, recordSkip } from '../lib.js';
import { billed, withBilling } from '../testkit/billing.mjs';
const decideRun = billed(decideRunRaw); // plus a fresh trusted "extra usage off" reading (testkit/billing.mjs)
const gate = (r, now, cfg) => usageGate(withBilling({ limits: r }, now).limits, now, cfg);

const T = (s) => new Date(s);
const NOON = T('2026-12-03T17:00:00Z');
const H = 3600000;
const task = (id, extra = {}) => ({ id, status: 'open', by: 'you', via: 'Muse', for: 'claude code pc2', title: `t ${id}`, created_at: '2026-12-01T10:00:00Z', ...extra });
const empty = () => ({ runs: [], attempts: {} });
const reading = (windows, extra = {}) => ({ observedAt: NOON.toISOString(), status: 'allowed', resetsAt: null, windows, overageEnabled: false, isUsingOverage: false, ...extra });
const fresh = reading({ seven_day: { utilization: 0, resetsAt: +NOON + 30 * 24 * 3600000, status: 'allowed' } });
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

test('owner-visible alerts still show a usage-ceiling hit from an older worker', () => {
  const st = recordSkip(empty(), 'USAGE_CEILING', NOON);
  assert.equal(alertsFor(st, '2026-12-03').usageCeilingHit, true);
  assert.ok(!('fuse' in usageSummary(st, '2026-12-03')));
});

test('min gap: none after a clean run ended, full 10 min after a failed/unfinished run', async () => {
  const { gapMs } = await import('../lib.js');
  const rows = [task('a1'), task('b2', { created_at: '2026-12-01T11:00:00Z' })];
  const ok = (extra = {}) => ({ ...recordStart(empty(), 'a1', NOON), ...extra });
  const end = (s, outcome, mins) => { const r = s.runs[s.runs.length - 1]; Object.assign(r, { outcome, endedAt: new Date(+NOON + mins * 60000).toISOString() }); return s; };
  // clean 3-min run: next allowed as soon as it ended (+3 min), not before
  const later = new Date(+NOON + 3 * 60000);
  let s = end(ok(), 'EXITED_OK', 3);
  assert.equal(gapMs(s, D, later), 3 * 60000);
  assert.equal(gapMs(s, { ...D, minGapAfterOkMinutes: 2 }, later), 5 * 60000); // a machine can still set a pause
  assert.equal(decideRun({ now: new Date(+NOON + 2 * 60000), openRows: rows, state: s }).reason, 'MIN_GAP');
  assert.equal(decideRun({ now: new Date(+NOON + 3 * 60000), openRows: rows, state: s }).action, 'RUN');
  // failed run: full 10 min from start
  s = end(ok(), 'EXITED_ERROR', 3);
  assert.equal(gapMs(s, D), 10 * 60000);
  assert.equal(decideRun({ now: new Date(+NOON + 6 * 60000), openRows: rows, state: s }).reason, 'MIN_GAP');
  // still running / no end recorded: full gap
  assert.equal(gapMs(ok(), D), 10 * 60000);
  // the clock was set back during the run (it "ends" 5 h from now): the flat gap, not 5 h
  s = end(ok(), 'EXITED_OK', 300);
  assert.equal(gapMs(s, D, later), 10 * 60000);
  assert.equal(decideRun({ now: new Date(+NOON + 11 * 60000), openRows: rows, state: s }).action, 'RUN');
  // option removed via config: back to the flat gap
  s = end(ok(), 'EXITED_OK', 3);
  assert.equal(gapMs(s, { ...D, minGapAfterOkMinutes: undefined }, later), 10 * 60000);
});

// ---- Weekly line (report only; that it holds nothing: no-pace-hold.test.js) ----
const DAY = 24 * H;
// A week that started at WEEK0 (Wed 12:00 ET = 17:00Z); `at(h)` is h hours into it. resetsAt = WEEK0 + 7 days.
const WEEK0 = +T('2026-12-02T17:00:00Z');
const at = (h) => new Date(WEEK0 + h * H);
const week = (u, extra = {}) => ({ limits: reading({ seven_day: { utilization: u, resetsAt: WEEK0 + 7 * DAY, status: 'allowed' } }), ...extra });
const rows = [task('a1')];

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

test('daily report: aheadOfBudgetMinutes and the latest {utilization, target}', () => {
  let st = { ...empty(), ...week(0.40) };
  st = recordSkip(st, 'AHEAD_OF_BUDGET', at(60));
  st = recordSkip(st, 'AHEAD_OF_BUDGET', new Date(+at(60) + 10 * 60000));
  const u = usageSummary(st, '2026-12-05', D, at(60)); // at(60) = Fri 05:00 ET
  assert.equal(u.alerts.aheadOfBudgetMinutes, 13); // 10 min span + one 3-min check interval
  assert.deepEqual(u.pace, { utilization: 0.4, target: 0.36 });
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
