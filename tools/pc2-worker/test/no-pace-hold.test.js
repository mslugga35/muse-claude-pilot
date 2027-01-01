// The weekly allowance never holds, delays or spaces out a start (owner 2026-12-23, vfkpvr; broken until 2026-12-30, s1en79).
// Dec 30: right after the weekly reset every clean run was followed by a 10-minute pause, because use was "not far enough under the line";
// the worker stood still 125 of 180 minutes with work waiting. If any line, ceiling or reserve ever holds a start again, this file fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { WORKER_DEFAULTS as D, decideRun as decideRunRaw, gapMs, preferHighValue, valueRank } from '../lib.js';
import { billed } from '../testkit/billing.mjs';

const decideRun = billed(decideRunRaw); // plus a fresh trusted "extra usage off" reading
const MIN = 60000; const H = 60 * MIN; const WEEK = 7 * 24 * H;
const RESET = +new Date('2026-12-30T17:00:00Z'); // Wed 12:00 ET, the start of the week
const task = (id, extra = {}) => ({ id, status: 'open', by: 'you', via: 'Muse', for: 'claude code pc2', title: `t ${id}`, created_at: '2026-12-29T10:00:00Z', ...extra });
const limits = (windows, now) => ({ observedAt: new Date(now).toISOString(), status: 'allowed', resetsAt: null, windows, overageEnabled: false, isUsingOverage: false });
const cleanRun = (now) => ({ taskId: 'zz', startedAt: new Date(now - 4 * MIN).toISOString(), endedAt: new Date(now - MIN).toISOString(), outcome: 'EXITED_OK', utilBefore: 0, utilAfter: 0.3 });
const HOURS = [0, 0.1, 1, 3, 6, 12, 36, 84, 132, 156, 167.9];
const USES = [0, 0.02, 0.05, 0.12, 0.3, 0.5, 0.79, 0.8, 0.85, 0.9, 0.95, 0.99, 1];

test('a minute after a clean run the next task starts, at every hour of the week and every percentage of every window', () => {
  let n = 0;
  for (const h of HOURS) for (const u of USES) for (const name of ['seven_day', 'five_hour', 'seven_day_opus', 'seven_day_sonnet', 'a_new_window']) {
    const now = RESET + h * H;
    const w = { utilization: u, resetsAt: name === 'five_hour' ? now + H : RESET + WEEK, status: 'allowed' };
    const d = decideRun({ now: new Date(now), openRows: [task('a1')], state: { runs: [cleanRun(now)], attempts: {}, limits: limits({ [name]: w }, now) } });
    assert.deepEqual([d.action, d.taskId], ['RUN', 'a1'], `${name} at ${u}, ${h} h after the reset: ${d.reason}`);
    n += 1;
  }
  assert.equal(n, HOURS.length * USES.length * 5);
});

// The replay and the sweep idea: Duet, board post r17vdm.
test('Dec 30 replay: after the Wednesday reset the OTHER task starts when the clean run has ended, a failed run still waits 10 minutes', () => {
  const rows = [task('a1'), task('b2')];
  for (const start of [2, 60, 180]) for (const u of [0, 0.01, 0.05, 0.3]) {
    const t0 = RESET + start * MIN; const now = new Date(t0 + 3 * MIN);
    const st = (outcome) => ({ runs: [{ taskId: 'a1', startedAt: new Date(t0).toISOString(), endedAt: now.toISOString(), outcome }], attempts: { a1: { count: 1, lastAt: new Date(t0).toISOString() } },
      limits: limits({ seven_day: { utilization: u, resetsAt: RESET + WEEK, status: 'allowed' } }, t0) });
    assert.equal(decideRun({ now, openRows: rows, state: st('EXITED_OK') }).taskId, 'b2', `${start} min after the reset, use ${u}`);
    assert.equal(decideRun({ now, openRows: rows, state: st('EXITED_ERROR') }).reason, 'MIN_GAP');
  }
});

test('the old settings in a machine config file cannot bring a hold back', () => {
  const now = RESET + 60 * H;
  const cfg = { ...D, usageCeiling: { five_hour: 0.1, seven_day: 0.1, default: 0.1 }, weeklyPace: { ...D.weeklyPace, enabled: true, slack: 0.02, defaultRunCost: 0.005, behindMargin: 0.05, workerReserve: 0.3 } };
  assert.equal(decideRun({ cfg, now: new Date(now), openRows: [task('a1')], state: { runs: [cleanRun(now)], attempts: {}, limits: limits({ seven_day: { utilization: 0.7, resetsAt: RESET + WEEK, status: 'allowed' } }, now) } }).taskId, 'a1');
});

test('no usage window in the reading, or one whose week is over: the next task starts too, without waiting for a new reading', () => {
  for (const h of HOURS) {
    const now = RESET + h * H;
    for (const windows of [{}, { seven_day: { utilization: 0.97, resetsAt: RESET, status: 'allowed' } }]) {
      if (windows.seven_day && h === 0) continue; // that week ends at this very moment
      const d = decideRun({ now: new Date(now), openRows: [task('a1')], state: { runs: [cleanRun(now)], attempts: {}, limits: limits(windows, now) } });
      assert.equal(d.taskId, 'a1', `${h} h, ${JSON.stringify(windows)}: ${d.reason}`);
    }
  }
});

test('the daily idle check is not held by use either', () => {
  const now = RESET + 2 * H; // 14:00 ET
  assert.equal(decideRun({ now: new Date(now), openRows: [], state: { runs: [cleanRun(now)], attempts: {}, limits: limits({ seven_day: { utilization: 0.9, resetsAt: RESET + WEEK, status: 'allowed' } }, now) } }).taskId, 'IDLE');
});

test('the gap depends on how the last run ended, never on use', () => {
  const now = RESET + H;
  for (const u of USES) {
    const st = (over) => ({ runs: [{ ...cleanRun(now), ...over }], limits: limits({ seven_day: { utilization: u, resetsAt: RESET + WEEK, status: 'allowed' } }, now) });
    assert.equal(gapMs(st({}), D, new Date(now)), 3 * MIN, `clean run at ${u}`);
    assert.equal(gapMs(st({ outcome: 'EXITED_ERROR' }), D, new Date(now)), D.minGapMinutes * MIN, `failed run at ${u}`);
  }
});

test('what still stops a start: a real refusal until its reset, paid extra usage, API billing', () => {
  const now = RESET + H; const week = { utilization: 1, resetsAt: now + 5 * H, status: 'rejected' };
  const go = (l, at = now) => decideRun({ now: new Date(at), openRows: [task('p1', { title: '[P0] urgent' })], state: { runs: [], attempts: {}, limits: l } });
  const refused = go(limits({ seven_day: week }, now));
  assert.deepEqual([refused.action, refused.reason, refused.until], ['SKIP', 'LIMIT_PAUSE', new Date(now + 5 * H).toISOString()]);
  assert.equal(go(limits({ seven_day: week }, now + 5 * H), now + 5 * H).taskId, 'p1', 'after the reset it goes on by itself');
  assert.equal(go({ ...limits({}, now), isUsingOverage: true }).reason, 'OVERAGE_GUARD');
  assert.equal(go({ ...limits({}, now), billing: 'api' }).reason, 'API_BILLING');
});

test('from 80% weekly use on the more valuable task goes first; below it the order is as before; nothing is ever left out', () => {
  const now = RESET + 100 * H;
  // oldest first, so without the preference the audit wins
  const rows = [task('audit1', { title: '[EXEC] Audit the old pages', created_at: '2026-12-20T10:00:00Z' }), task('norm1', { title: '[EXEC] Check 12 parks', created_at: '2026-12-21T10:00:00Z' }),
    task('rev1', { title: '[REVIEW] PR #9', created_at: '2026-12-22T10:00:00Z' }), task('p01', { title: '[P0] site down', created_at: '2026-12-23T10:00:00Z' })];
  const pick = (u, list) => decideRun({ now: new Date(now), openRows: list, state: { runs: [], attempts: {}, limits: limits({ seven_day: { utilization: u, resetsAt: RESET + WEEK, status: 'allowed' } }, now) } }).taskId;
  const order = (u) => { const left = [...rows]; const out = []; while (left.length) { const id = pick(u, left); out.push(id); left.splice(left.findIndex((r) => r.id === id), 1); } return out; };
  assert.deepEqual(order(0.79), ['p01', 'audit1', 'norm1', 'rev1']);
  for (const u of [0.8, 0.95, 1]) assert.deepEqual(order(u), ['p01', 'rev1', 'norm1', 'audit1'], `at ${u}`);
});

test('the preference needs a live weekly reading, and a due checkpoint never counts as low value', () => {
  const now = new Date(RESET + 100 * H); const st = (u, resetsAt) => ({ limits: { windows: { seven_day: { utilization: u, resetsAt } } } });
  assert.equal(preferHighValue(st(0.8, RESET + WEEK), now), true);
  assert.equal(preferHighValue(st(0.8, (RESET + WEEK) / 1000), now), true, 'a reset time in seconds');
  assert.equal(preferHighValue(st(0.99, RESET), now), false, 'that week is over');
  assert.equal(preferHighValue({}, now), false);
  assert.deepEqual(['[P0] x', 'DEPLOY x', '[DEV] audit x', 'Check x', 'Research x', 'Re-audit x', 'Sample x'].map((title) => valueRank({ title })), [0, 0, 1, 2, 3, 3, 3]);
  const rows = [task('norm1', { created_at: '2026-12-20T10:00:00Z' }), task('due1', { title: 'Audit at a fixed time', details: 'NOT-BEFORE: 2027-01-03T12:00:00Z' })];
  assert.equal(decideRun({ now, openRows: rows, state: { runs: [], attempts: {}, limits: limits({ seven_day: { utilization: 0.9, resetsAt: RESET + WEEK, status: 'allowed' } }, now) } }).taskId, 'due1');
});
