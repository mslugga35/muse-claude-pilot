import test from 'node:test';
import assert from 'node:assert/strict';
import { WORKER_DEFAULTS as D, decideRun, recordStart, usageGate, usageSummary, alertsFor, recordSkip } from '../lib.js';

const T = (s) => new Date(s);
const NOON = T('2026-12-03T17:00:00Z');
const H = 3600000;
const task = (id, extra = {}) => ({ id, status: 'open', by: 'you', via: 'Muse', for: 'claude code pc2', title: `t ${id}`, created_at: '2026-12-01T10:00:00Z', ...extra });
const empty = () => ({ runs: [], attempts: {} });
const reading = (windows, extra = {}) => ({ observedAt: NOON.toISOString(), status: 'allowed', resetsAt: null, windows, overageEnabled: false, isUsingOverage: false, ...extra });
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
  let s = empty();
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
  assert.equal(usageGate(reading({ seven_day: win(0.5) }), NOON, { ...D, usageCeiling: { seven_day: 0.4 } }).reason, 'USAGE_CEILING');
  assert.equal(usageGate(reading({ seven_day: win(0.95) }, { isUsingOverage: true }), NOON).reason, 'OVERAGE_GUARD');
  assert.equal(usageGate(reading({ seven_day: win(0.5) }), NOON, { ...D, usageCeiling: {} }), null);
});

test('hard fuse is a high backstop: 40 runs no longer stop work, the runaway limit still does', () => {
  assert.equal(D.fuseRunsPerDay, 120);
  const base = T('2026-12-03T05:10:00Z');
  const mk = (n) => ({ attempts: {}, runs: Array.from({ length: n }, (_, i) => ({ taskId: `x${i}`, startedAt: new Date(+base + i * 60000).toISOString(), outcome: 'EXITED_OK' })) });
  assert.equal(decideRun({ now: NOON, openRows: [task('a1')], state: mk(40) }).taskId, 'a1');
  assert.equal(decideRun({ now: NOON, openRows: [task('a1')], state: mk(119) }).taskId, 'a1');
  assert.equal(decideRun({ now: NOON, openRows: [task('a1')], state: mk(120) }).reason, 'FUSE');
});

test('owner-visible alerts include a usage-ceiling hit', () => {
  const st = recordSkip(empty(), 'USAGE_CEILING', NOON);
  assert.equal(alertsFor(st, '2026-12-03').usageCeilingHit, true);
  assert.equal(usageSummary(st, '2026-12-03').fuse, 120);
});

test('min gap: short (2 min after it ended) after a clean run, full 10 min after a failed/unfinished run or near the ceiling', async () => {
  const { gapMs } = await import('../lib.js');
  const rows = [task('a1'), task('b2', { created_at: '2026-12-01T11:00:00Z' })];
  const ok = (extra = {}) => ({ ...recordStart(empty(), 'a1', NOON), ...extra });
  const end = (s, outcome, mins) => { const r = s.runs[s.runs.length - 1]; Object.assign(r, { outcome, endedAt: new Date(+NOON + mins * 60000).toISOString() }); return s; };
  // clean 3-min run: next allowed at +5 min (3 + 2), not before
  let s = end(ok(), 'EXITED_OK', 3);
  assert.equal(gapMs(s, D), 5 * 60000);
  assert.equal(decideRun({ now: new Date(+NOON + 4 * 60000), openRows: rows, state: s }).reason, 'MIN_GAP');
  assert.equal(decideRun({ now: new Date(+NOON + 5 * 60000), openRows: rows, state: s }).action, 'RUN');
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
  s = end(ok(), 'EXITED_OK', 3);
  assert.equal(gapMs(s, { ...D, minGapAfterOkMinutes: undefined }), 10 * 60000);
});
