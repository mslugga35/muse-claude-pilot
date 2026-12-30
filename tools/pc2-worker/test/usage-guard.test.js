// Subscription only, never separately billed usage (owner 2026-12-18). The extra-usage guard covers the review worker AND the execution
// (sandbox) worker, stops work when extra usage is on OR its state cannot be safely determined, and waits for a limit reset without retrying.
// Fakes only: no real Claude, board or sandbox.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { WORKER_DEFAULTS as D, readingFromStream, billingOf, usageGate, decideRun, recordStart, mergeExecUsage, consecutiveFailures, resolveProfile, afterTrustedRun, limitFailure, apiBillingOf } from '../lib.js';
import { execUsage } from '../exec-broker.js';
import { checkOnce as checkOnceRaw, probeArgs, launchSettingsArgs, billingProbe, subscriptionOnly, billingConfigProblem, API_BILLING_VARS } from '../worker.js';
import { childEnv } from '../exec-runner.js';
import { REAL_INFO, OFF_INFO, realEvent, offReading, INIT_LINE } from '../testkit/billing.mjs';
// The worker user's Claude settings folder of these tests: empty (H1d preflight passes) unless a test writes into its own.
const CFG = fs.mkdtempSync(path.join(os.tmpdir(), 'ug-cfg-'));
const checkOnce = (o) => checkOnceRaw({ claudeConfigDir: CFG, ...o });

const MIN = 60000; const H = 60 * MIN;
const T0 = new Date('2026-12-18T15:00:00Z');
const at = (m) => new Date(+T0 + m * MIN);
const iso = (t) => new Date(t).toISOString();
const ev = (info) => `${INIT_LINE}\n${realEvent(info)}`; // a subscription run: init (apiKeySource none) + the usage event
const evOnly = (info) => realEvent(info); // the usage event without any init line
const task = (id, extra = {}) => ({ id, status: 'open', by: 'you', via: 'Muse', for: 'Pilot Harness (Claude Code PC2)', title: `t ${id}`, created_at: '2026-12-17T10:00:00Z', ...extra });
const empty = () => ({ runs: [], attempts: {} });

// ---------- A. the reading ----------
test('the REAL event of this account (no overageEnabled field) reads as billing off: trusted, billingOffAt = observedAt', () => {
  const r = readingFromStream(`{"type":"system"}\n${ev(REAL_INFO)}\n{"type":"result"}`, T0);
  assert.deepEqual([r.billing, r.trusted, r.billingOffAt, r.overageEnabled, r.isUsingOverage], ['off', true, iso(T0), false, false]);
  assert.equal(r.windows.seven_day.utilization, 0.45);
  assert.equal(usageGate(r, at(10)), null, 'fresh off, far from every ceiling: go');
});

test('billing on: overageStatus allowed / allowed_warning, isUsingOverage true, overageEnabled true; anything not clearly off = unknown', () => {
  const base = { status: 'allowed', isUsingOverage: false };
  for (const s of ['allowed', 'allowed_warning', 'Allowed']) assert.equal(billingOf({ ...base, overageStatus: s }), 'on', s);
  assert.equal(billingOf({ ...base, overageStatus: 'rejected', isUsingOverage: true }), 'on');
  assert.equal(billingOf({ ...base, overageStatus: 'rejected', overageEnabled: true }), 'on');
  // M3: off only when not in use, refused AND for an allowlisted reason. overageEnabled false alone is not enough.
  assert.equal(billingOf({ ...base, overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled' }), 'off');
  for (const info of [{ ...base, overageEnabled: false }, { ...base, overageStatus: 'rejected' }, { ...base, overageStatus: 'rejected', overageDisabledReason: 'out_of_credits' }, { ...base, overageStatus: 'rejected', overageDisabledReason: 'ORG_LEVEL_DISABLED' },
    { status: 'allowed' }, { overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled' }, { isUsingOverage: false }, { isUsingOverage: false, overageStatus: 'unknown' }, { isUsingOverage: 'false', overageStatus: 'rejected' }, {}]) {
    assert.equal(billingOf(info), 'unknown', JSON.stringify(info));
  }
  const on = readingFromStream(ev({ ...base, overageStatus: 'allowed_warning' }), T0);
  assert.deepEqual([on.billing, on.overageEnabled, on.billingOffAt], ['on', true, undefined], 'an on reading never carries billingOffAt');
  assert.equal(readingFromStream(ev({ status: 'allowed' }), T0).billingOffAt, undefined);
  const other = readingFromStream(ev({ ...OFF_INFO, overageDisabledReason: 'member_level_disabled' }), T0);
  assert.deepEqual([other.billing, other.overageReason], ['unknown', 'member_level_disabled'], 'the reason value is kept for the log, so the list can be extended deliberately');
});

// ---------- B. the gate ----------
test('usageGate fails closed: null and unknown = BILLING_UNKNOWN, on = OVERAGE_GUARD, an old trusted off = BILLING_STALE, a fresh off = go', () => {
  const off = readingFromStream(ev(OFF_INFO), T0);
  assert.deepEqual(usageGate(null, T0), { reason: 'BILLING_UNKNOWN' });
  assert.deepEqual(usageGate(readingFromStream(ev({ status: 'allowed' }), T0), T0), { reason: 'BILLING_UNKNOWN' });
  assert.deepEqual(usageGate(readingFromStream(ev({ ...OFF_INFO, overageStatus: 'allowed' }), T0), T0), { reason: 'OVERAGE_GUARD' });
  assert.equal(usageGate(off, at(60)), null, 'exactly the max age: still fresh');
  assert.deepEqual(usageGate(off, at(61)), { reason: 'BILLING_STALE' });
  assert.deepEqual(usageGate(off, at(-10)), { reason: 'BILLING_STALE' }, 'a billingOffAt well in the future is not trusted');
  assert.deepEqual(usageGate({ ...off, billingOffAt: undefined }, T0), { reason: 'BILLING_STALE' }, 'off without a trusted time');
  assert.equal(usageGate(off, at(100), { ...D, billingMaxAgeMinutes: 120 }), null, 'cfg.billingMaxAgeMinutes');
});

test('decideRun: LIMIT_PAUSE wins over a stale or unknown billing state (no probe while waiting for a reset)', () => {
  const refused = readingFromStream(ev({ ...OFF_INFO, status: 'rejected', resetsAt: (+T0 + 3 * H) / 1000, unifiedWindows: { five_hour: { utilization: 1, resetsAt: (+T0 + 3 * H) / 1000, status: 'rejected' } } }), T0);
  const d = decideRun({ now: at(90), openRows: [task('a1')], state: { ...empty(), limits: refused } });
  assert.deepEqual([d.reason, d.until, d.probe], ['LIMIT_PAUSE', iso(+T0 + 3 * H), undefined]);
  const unknownRefused = { ...refused, billing: 'unknown', billingOffAt: undefined };
  assert.equal(decideRun({ now: at(10), openRows: [task('a1')], state: { ...empty(), limits: unknownRefused } }).reason, 'LIMIT_PAUSE');
  // A high percentage is no refusal: only the age of the billing reading counts, so the probe is due as usual.
  const hot = readingFromStream(ev({ ...OFF_INFO, unifiedWindows: { five_hour: { utilization: 0.95, resetsAt: (+T0 + 2 * H) / 1000, status: 'allowed' } } }), T0);
  const c = decideRun({ now: at(90), openRows: [task('a1')], state: { ...empty(), limits: hot } });
  assert.deepEqual([c.reason, c.probe], ['BILLING_STALE', true]);
  // After the reset: the old "off" is stale, so a probe first.
  const after = decideRun({ now: at(181), openRows: [task('a1')], state: { ...empty(), limits: refused } });
  assert.deepEqual([after.action, after.reason, after.probe], ['SKIP', 'BILLING_STALE', true]);
});

test('decideRun: a probe is due only for a real waiting task; idle, other skips and the idle check never earn one', () => {
  const stale = { ...empty(), limits: offReading(at(-120)) };
  const none = decideRun({ now: T0, openRows: [], state: stale, cfg: { ...D, idleCheckPerDay: false } });
  assert.deepEqual([none.reason, none.probe], ['NO_HARNESS_TASKS', undefined]);
  const idle = decideRun({ now: T0, openRows: [], state: stale });
  assert.deepEqual([idle.action, idle.reason, idle.probe], ['SKIP', 'BILLING_STALE', undefined], 'the daily idle check waits for a fresh reading, it never buys a probe');
  const gap = decideRun({ now: T0, openRows: [task('a1')], state: { ...recordStart(stale, 'b2', at(-1)) } });
  assert.deepEqual([gap.reason, gap.probe], ['MIN_GAP', undefined]);
  assert.equal(decideRun({ now: T0, openRows: [task('a1')], state: stale, paused: true }).reason, 'PAUSED');
  const due = decideRun({ now: T0, openRows: [task('a1')], state: { ...empty() } });
  assert.deepEqual([due.action, due.reason, due.probe, due.open], ['SKIP', 'BILLING_UNKNOWN', true, 1]);
  assert.equal(decideRun({ now: T0, openRows: [task('a1')], state: { ...empty(), limits: offReading(at(-5)) } }).action, 'RUN');
});

// ---------- C. the probe, end to end in checkOnce ----------
function rig({ probe = null, runOut = () => '', runCode = 0 } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ug-'));
  fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x');
  const probes = []; const runs = [];
  const spawnImpl = (cmd, args, opts) => {
    runs.push({ args, opts });
    const out = runOut(runs.length);
    fs.writeSync(opts.stdio[1], out.includes('"type":"result"') ? out : `${out}{"type":"result","num_turns":1,"total_cost_usd":0.1,"permission_denials":[]}\n`);
    const c = new EventEmitter(); c.pid = 4242; c.kill = () => {}; setImmediate(() => c.emit('exit', runCode, null)); return c;
  };
  const check = (now, rows = [task('a1'), task('b2')]) => checkOnce({ home, now, env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks: async () => rows, freeMemImpl: () => 8e9, cleanupImpl: async () => 0,
    cpuImpl: async () => 1, profile: resolveProfile('PC2'), postDaily: async () => false, spawnImpl,
    ...(probe ? { probeImpl: async (o) => { probes.push(o.now); return probe(probes.length); } } : {}) });
  return { home, probes, runs, check, state: () => JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')), log: () => fs.readFileSync(path.join(home, 'worker.log'), 'utf8') };
}
const OFF_STREAM = `${ev(OFF_INFO)}\n{"type":"result","result":"OK"}\n`;

test('probe: never when idle; with work waiting it runs once, its "off" is trusted and the task runs in the same check; raw output never logged', async () => {
  const r = rig({ probe: () => OFF_STREAM, runOut: () => `${ev(OFF_INFO)}\n` });
  assert.equal((await r.check(T0, [])).outcome, 'BILLING_UNKNOWN', 'idle check: nothing earns a probe');
  assert.deepEqual([r.probes.length, r.runs.length], [0, 0]);
  assert.equal((await r.check(at(1))).outcome, 'EXITED_OK');
  assert.deepEqual([r.probes.length, r.runs.length], [1, 1]);
  const s = r.state();
  assert.deepEqual([s.billingProbeAt, s.limits.billing, s.limits.trusted], [iso(at(1)), 'off', true]);
  assert.match(r.log(), /"event":"BILLING_PROBE","billing":"off","status":"allowed"/);
  assert.doesNotMatch(r.log(), /"result":"OK"|rate_limit_event/, 'the probe output itself is never logged');
  assert.match(r.log(), /"overageReason":"org_level_disabled"/, 'only the reason value (M3), so the allowlist can be extended deliberately');
});

test('probe: at most once per 30 minutes; a failed probe keeps every run stopped', async () => {
  const r = rig({ probe: () => '' });
  assert.equal((await r.check(T0)).outcome, 'BILLING_UNKNOWN');
  assert.match(r.log(), /BILLING_PROBE_FAILED/);
  assert.equal((await r.check(at(10))).outcome, 'BILLING_UNKNOWN');
  assert.equal((await r.check(at(29))).outcome, 'BILLING_UNKNOWN');
  assert.deepEqual([r.probes.length, r.runs.length], [1, 0], 'no second probe within 30 min, no run');
  await r.check(at(31));
  assert.deepEqual([r.probes.length, r.runs.length], [2, 0]);
  // A probe that answers without the billing fields is not a success either.
  const u = rig({ probe: () => `${ev({ status: 'allowed' })}\n` });
  assert.equal((await u.check(T0)).outcome, 'BILLING_UNKNOWN');
  assert.deepEqual([u.probes.length, u.runs.length, u.state().limits.billing], [1, 0, 'unknown']);
});

test('probe: extra usage ON stops every run, and no further probe is spent on it', async () => {
  const r = rig({ probe: () => `${ev({ ...OFF_INFO, overageStatus: 'allowed' })}\n` });
  assert.equal((await r.check(T0)).outcome, 'OVERAGE_GUARD');
  assert.equal((await r.check(at(45))).outcome, 'OVERAGE_GUARD');
  assert.deepEqual([r.probes.length, r.runs.length], [1, 0]);
});

test('probe: the default runs this worker\'s own Claude with no tools, no MCP, no settings, a 5-cent cap and no board key in its environment', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ug-')); fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x');
  const calls = [];
  const spawnImpl = (cmd, args, opts) => {
    calls.push({ args, opts });
    const c = new EventEmitter(); c.pid = 7; c.kill = () => {};
    if (args.includes('--max-turns')) { c.stdout = new EventEmitter(); setImmediate(() => { c.stdout.emit('data', Buffer.from(OFF_STREAM)); c.emit('exit', 0, null); c.emit('close', 0); }); }
    else { fs.writeSync(opts.stdio[1], '{"type":"result"}\n'); setImmediate(() => c.emit('exit', 0, null)); }
    return c;
  };
  process.env.CROSSWALK_POLLER_KEY = 'k-parent'; process.env.CROSSWALK_EXTRA_X = 'y';
  try {
    const r = await checkOnce({ home, now: T0, env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks: async () => [task('a1')], freeMemImpl: () => 8e9, cleanupImpl: async () => 0, profile: resolveProfile('PC2'), postDaily: async () => false, spawnImpl });
    assert.equal(r.outcome, 'EXITED_OK');
  } finally { delete process.env.CROSSWALK_EXTRA_X; }
  assert.equal(calls.length, 2, 'one probe, then the run');
  const p = calls[0];
  const settingsFile = path.join(home, 'isolation-settings.json');
  assert.deepEqual(p.args, ['-p', 'Reply with the single word OK.', '--max-turns', '1', '--tools', '', '--settings', settingsFile, '--setting-sources', 'user', '--max-budget-usd', '0.05', '--output-format', 'stream-json', '--verbose']);
  // H1c: the probe measures the configuration the runs use: the run carries the very same settings choices.
  const run = calls[1].args.join('\u0000');
  assert.ok(run.includes(launchSettingsArgs({ settingsFile, dedicated: false }).join('\u0000')), 'the run uses the same --settings / --setting-sources');
  assert.ok(!p.args.includes('--mcp-config'));
  assert.equal(p.opts.shell, false);
  assert.deepEqual(Object.keys(p.opts.env).filter((k) => /CROSSWALK_/i.test(k)), [], 'no CROSSWALK_* key reaches the probe');
});

// ---------- D. review runs (trusted) ----------
test('a review run\'s own reading: unknown or on stops the next run; a limit refusal is no failure and waits for the reset', async () => {
  const week = { seven_day: { utilization: 0, resetsAt: (+T0 + 30 * 24 * H) / 1000, status: 'allowed' } }; // keeps the pace governor out of the way
  const unknown = rig({ probe: () => OFF_STREAM, runOut: () => `${ev({ status: 'allowed', unifiedWindows: week })}\n` });
  assert.equal((await unknown.check(T0)).outcome, 'EXITED_OK');
  assert.equal((await unknown.check(at(15))).outcome, 'BILLING_UNKNOWN', 'its own run said nothing about extra usage: stop');
  assert.deepEqual([unknown.probes.length, unknown.runs.length], [1, 1], 'within 30 min of the last probe: no new probe');
  const on = rig({ probe: () => OFF_STREAM, runOut: () => `${ev({ ...OFF_INFO, isUsingOverage: true })}\n` });
  await on.check(T0);
  assert.equal((await on.check(at(15))).outcome, 'OVERAGE_GUARD');
  // Limit reached during a review run that then failed: LIMITED, no attempt, no failure streak; next checks wait, no probe, no retry.
  const reset = +T0 + 2 * H;
  const lim = rig({ probe: () => OFF_STREAM, runCode: 1, runOut: () => `${ev({ ...OFF_INFO, status: 'rejected', resetsAt: reset / 1000, rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: 1, resetsAt: reset / 1000, status: 'rejected' } } })}\n` });
  assert.equal((await lim.check(T0)).outcome, 'LIMITED');
  const s = lim.state();
  assert.deepEqual([s.runs.at(-1).outcome, s.attempts.a1, consecutiveFailures(s, 'a1', at(1))], ['LIMITED', undefined, 0]);
  assert.deepEqual([(await lim.check(at(30))).outcome, (await lim.check(at(119))).outcome], ['LIMIT_PAUSE', 'LIMIT_PAUSE']);
  assert.deepEqual([lim.probes.length, lim.runs.length], [1, 1]);
});

// ---------- E. exec runs (untrusted, tighten-only) ----------
test('exec usage is tighten-only: a sandbox "off" never refreshes billingOffAt, "on" stops, missing or garbage = unknown', () => {
  const trusted = offReading(T0);
  const SUB = { ...OFF_INFO, apiKeySource: 'none' }; // the sandbox's own subscription run
  const later = mergeExecUsage(trusted, execUsage(SUB), at(50));
  assert.deepEqual([later.billing, later.billingOffAt], ['off', iso(T0)], 'the sandbox\'s off is not a fresh off');
  assert.deepEqual(usageGate(later, at(61)), { reason: 'BILLING_STALE' }, 'so the trusted one still ages out');
  assert.deepEqual(usageGate(mergeExecUsage(trusted, execUsage({ ...OFF_INFO, overageStatus: 'allowed' }), at(1)), at(1)), { reason: 'OVERAGE_GUARD' });
  assert.deepEqual(usageGate(mergeExecUsage(trusted, execUsage({ isUsingOverage: true }), at(1)), at(1)), { reason: 'OVERAGE_GUARD' });
  for (const garbage of [undefined, null, 'x', { isUsingOverage: 'no' }, { unifiedWindows: 7 }]) {
    const m = mergeExecUsage(trusted, execUsage(garbage), at(1));
    assert.deepEqual([m.billing, usageGate(m, at(1)).reason], ['unknown', 'BILLING_UNKNOWN'], JSON.stringify(garbage));
  }
  assert.equal(mergeExecUsage(trusted, execUsage({ status: 'allowed' }), at(1)).billing, 'unknown', 'no billing fields = unknown');
  assert.equal(mergeExecUsage(trusted, execUsage(OFF_INFO), at(1)).billing, 'unknown', 'no apiKeySource = unknown');
  assert.equal(mergeExecUsage({ ...trusted, billing: 'unknown' }, execUsage(SUB), at(1)).billing, 'unknown', 'off never lifts unknown');
  assert.equal(mergeExecUsage({ ...trusted, billing: 'on', overageEnabled: true }, execUsage(SUB), at(1)).billing, 'on', 'off never lifts on');
  assert.equal(mergeExecUsage(null, execUsage(SUB), at(1)).billing, 'unknown', 'no trusted reading at all stays unknown');
});

test('exec usage windows: higher utilization, refusals and later resets win; an untrusted reset is cut to 5 h (M4)', () => {
  const s = (h) => (+T0 + h * H) / 1000;
  const prev = offReading(T0, { windows: { seven_day: { utilization: 0.5, resetsAt: +T0 + 48 * H, status: 'allowed' }, five_hour: { utilization: 0.9, resetsAt: +T0 + 2 * H, status: 'allowed' } } });
  const m = mergeExecUsage(prev, execUsage({ ...OFF_INFO, unifiedWindows: { seven_day: { utilization: 0.3, resetsAt: s(24), status: 'allowed' }, five_hour: { utilization: 0.2, resetsAt: s(3), status: 'rejected' } } }), at(1));
  assert.deepEqual(m.windows.seven_day, { utilization: 0.5, resetsAt: +T0 + 48 * H, status: 'allowed' });
  assert.deepEqual(m.windows.five_hour, { utilization: 0.9, resetsAt: +T0 + 3 * H, status: 'rejected' });
  assert.equal(usageGate(m, at(150)).reason, 'LIMIT_PAUSE');
  const days = mergeExecUsage(prev, execUsage({ ...OFF_INFO, unifiedWindows: { seven_day: { utilization: 1, resetsAt: s(72), status: 'rejected' } } }), at(1));
  assert.equal(days.windows.seven_day.resetsAt, +at(1) + 5 * H);
  const far = mergeExecUsage(prev, execUsage({ ...OFF_INFO, status: 'rejected', resetsAt: s(24 * 365) }), at(1));
  assert.equal(far.resetsAt, +at(1) + 5 * H, 'a lying sandbox can pause work, never for more than 5 h at a time');
});

test('EXEC_LIMITED end to end: no failure post, no attempt, no run record; LIMIT_PAUSE until the reset with no probe; after it a fresh trusted probe and a run', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ug-x-'));
  fs.writeFileSync(path.join(home, 'repos.json'), '["x"]');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ exec: { enabled: true, base: 'C:\\ProgramData\\MuseOps\\PC1-exec', task: 'MuseOps-PC1Exec', limitMinutes: 45, budgetUsd: 5 } }));
  const ID = 'lim001'; const reset = +T0 + 2 * H;
  const row = { id: ID, status: 'open', by: 'you', via: 'Muse', for: 'Claude Code PC1', title: '[EXEC] write the report', details: 'Write it.', created_at: '2026-12-18T14:00:00Z', updated_at: '2026-12-18T14:00:00Z' };
  const board = { claims: [], posts: [], notices: [] };
  Object.assign(board, { claimTask: async (id) => { board.claims.push(id); return true; }, getTask: async (id) => ({ ...row, id }), postNotice: async (n) => { board.notices.push(n.kind); return true; },
    postResult: async (p) => { board.posts.push(p); return true; }, releaseTask: async () => {}, blockTask: async () => {}, boardRows: async () => [] });
  const probes = []; const runs = [];
  const results = [
    { status: 'LIMITED', outcome: 'EXEC_LIMITED', seconds: 60, code: null, finished: 0, links: {}, outbox: null, outboxWritten: true, until: iso(reset),
      usage: { status: 'rejected', resetsAt: reset / 1000, overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled', isUsingOverage: false, apiKeySource: 'none', unifiedWindows: { five_hour: { utilization: 1, resetsAt: reset / 1000, status: 'rejected' } } } },
    { status: 'DONE', outcome: 'EXITED_OK', seconds: 60, code: null, finished: 1, links: {}, outbox: null, outboxWritten: true, usage: { ...OFF_INFO, apiKeySource: 'none' } },
  ];
  const check = (now) => checkOnce({ home, now, env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks: async () => ({ open: [row], rows: [] }), freeMemImpl: () => 8e9, cleanupImpl: async () => 0, cpuImpl: async () => 1,
    canSee: async () => true, profile: resolveProfile('PC1'), postDaily: async () => false, devImpl: { board: async () => board },
    spawnImpl: () => { throw new Error('no Claude is spawned for an exec task'); },
    probeImpl: async (o) => { probes.push(o.now); return OFF_STREAM; },
    execImpl: { health: async () => ({ ok: true }), prepare: async () => ({ job: { repo: '' } }), run: async () => { runs.push(1); return results[runs.length - 1]; } } });
  Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy', MUSE_WORKER_CONFIG_DIR: home });
  try {
    assert.equal((await check(T0)).outcome, 'EXEC_LIMITED');
    const s = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'));
    const offAt = s.limits.billingOffAt;
    assert.deepEqual([s.runs.length, s.attempts[ID], s.limits.status, Math.abs(Date.parse(offAt) - +T0) < 5000], [0, undefined, 'rejected', true], 'run taken back, no attempt; the trusted off (from the probe) kept');
    assert.deepEqual(board.posts, [], 'nothing posted as a failure');
    for (const m of [10, 60, 119]) assert.equal((await check(at(m))).outcome, 'LIMIT_PAUSE');
    assert.deepEqual([probes.length, runs.length], [1, 1], 'no retry and no probe before the reset');
    assert.equal((await check(at(121))).outcome, 'EXITED_OK', 'after the reset: one fresh trusted probe, then the run');
    assert.deepEqual([probes.length, runs.length, probes[1].toISOString()], [2, 2, iso(at(121))]);
    const s2 = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'));
    assert.ok(Math.abs(Date.parse(s2.limits.billingOffAt) - +at(121)) < 5000, 'billingOffAt comes from the new trusted probe, never from the sandbox');
    assert.notEqual(s2.limits.billingOffAt, offAt);
  } finally { delete process.env.CROSSWALK_WORKER_KEY; delete process.env.MUSE_WORKER_CONFIG_DIR; }
});

test('daily report counts the guard reasons like the other safeguards', async () => {
  const { alertsFor, recordSkip } = await import('../lib.js');
  const { renderReport, pcSection } = await import('../daily-report.js');
  let s = empty();
  for (const r of ['OVERAGE_GUARD', 'BILLING_UNKNOWN', 'BILLING_STALE', 'LIMIT_PAUSE']) s = recordSkip(s, r, T0);
  const a = alertsFor(s, '2026-12-18');
  assert.deepEqual([a.overageGuardHit, a.billingUnknownHit, a.billingStaleHit, a.limitPauseHit], [true, true, true, true]);
  const sec = pcSection({ date: '2026-12-18', runs: 0, minutes: 0, inactivity: { minutesByReason: { BILLING_UNKNOWN: 30 } }, alerts: a, latestUsageReading: { billing: 'on' }, generatedAt: iso(T0) }, 'PC1');
  assert.deepEqual([sec.blockedBy.BILLING_UNKNOWN, sec.overage], [30, true]);
  const body = renderReport([sec], { date: '2026-12-18' }).body;
  assert.match(body, /runs stopped: paid extra usage on/); assert.match(body, /runs stopped: billing status unknown/); assert.match(body, /PAID EXTRA USAGE ON/);
});

// Subscription only: an API key / auth token / cloud-provider switch outranks CLAUDE_CODE_OAUTH_TOKEN in Claude Code, so no Claude
// launch of either worker may carry one (review runs + billing probe: subscriptionOnly; sandbox: allowlisted env).
const BILLING_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_NEXT',
  'AWS_BEARER_TOKEN_BEDROCK', 'AWS_ACCESS_KEY_ID', 'AWS_PROFILE', 'GOOGLE_APPLICATION_CREDENTIALS', 'AZURE_OPENAI_KEY']; // L2: a prefix deny
test('subscription only: no API-billing variable reaches the probe, a review-style env, or the sandbox Claude', async () => {
  const dirty = Object.fromEntries(BILLING_VARS.map((k) => [k, 'x']));
  const kept = subscriptionOnly({ ...dirty, CLAUDE_CODE_OAUTH_TOKEN: 'sub', PATH: 'p' });
  for (const k of BILLING_VARS) assert.ok(!(k in kept), k);
  assert.deepEqual([kept.CLAUDE_CODE_OAUTH_TOKEN, kept.PATH], ['sub', 'p']);
  assert.equal(API_BILLING_VARS.test('CLAUDE_CODE_OAUTH_TOKEN'), false); assert.equal(API_BILLING_VARS.test('GOOGLE_APPLICATION_CREDENTIALS_X'), false);
  const saved = {}; for (const k of BILLING_VARS) { saved[k] = process.env[k]; process.env[k] = 'x'; }
  try {
    let seen = null;
    const spawnImpl = (exe, args, opts) => { seen = opts.env; const c = new EventEmitter(); c.stdout = new EventEmitter(); c.kill = () => {}; setImmediate(() => c.emit('close', 0)); return c; };
    await billingProbe({ cfg: D, home: os.tmpdir(), spawnImpl, timeoutMs: 5000 });
    for (const k of BILLING_VARS) assert.ok(seen && !(k in seen), 'probe env has ' + k);
  } finally { for (const k of BILLING_VARS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
  const sandbox = childEnv({ work: os.tmpdir(), token: 'sub', parentEnv: { ...dirty, SystemRoot: 'C:\\Windows', PATH: 'p' } });
  for (const k of BILLING_VARS) assert.ok(!(k in sandbox), 'sandbox env has ' + k);
  assert.equal(sandbox.CLAUDE_CODE_OAUTH_TOKEN, 'sub');
});

// ---------- Round 2 (security review) ----------
test('H1a: the init apiKeySource decides API billing: "none" = subscription, anything else = API_BILLING, missing = unknown', () => {
  const api = readingFromStream(`${JSON.stringify({ type: 'system', subtype: 'init', apiKeySource: 'ANTHROPIC_API_KEY' })}\n${evOnly(OFF_INFO)}`, T0);
  assert.deepEqual([api.billing, api.apiKeySource, usageGate(api, T0).reason], ['api', 'ANTHROPIC_API_KEY', 'API_BILLING']);
  assert.equal(readingFromStream(evOnly(OFF_INFO), T0).billing, 'unknown', 'no init line = unknown');
  assert.equal(readingFromStream(`${JSON.stringify({ type: 'system', subtype: 'init' })}\n${evOnly(OFF_INFO)}`, T0).billing, 'unknown', 'init without apiKeySource = unknown');
  const initOnly = readingFromStream(JSON.stringify({ type: 'system', subtype: 'init', apiKeySource: 'apiKeyHelper' }), T0);
  assert.deepEqual([initOnly.billing, initOnly.sawEvent], ['api', false]);
  assert.deepEqual([apiBillingOf('none'), apiBillingOf('/login managed key'), apiBillingOf(''), apiBillingOf(undefined)], ['off', 'api', 'unknown', 'unknown']);
  // API billing beats a limit pause: it is a stop, not a wait.
  const both = readingFromStream(`${JSON.stringify({ type: 'system', subtype: 'init', apiKeySource: 'x' })}\n${evOnly({ ...OFF_INFO, status: 'rejected', resetsAt: (+T0 + H) / 1000 })}`, T0);
  assert.equal(usageGate(both, T0).reason, 'API_BILLING');
  // Exec: the sandbox's apiKeySource counts the same way (untrusted), missing = unknown.
  assert.deepEqual(usageGate(mergeExecUsage(offReading(T0), execUsage({ ...OFF_INFO, apiKeySource: 'ANTHROPIC_API_KEY' }), T0), T0), { reason: 'API_BILLING' });
  assert.equal(mergeExecUsage(offReading(T0), execUsage(OFF_INFO), T0).billing, 'unknown', 'no apiKeySource from the sandbox = unknown');
  assert.equal(mergeExecUsage({ ...offReading(T0), billing: 'unknown' }, execUsage({ ...OFF_INFO, apiKeySource: 'none' }), T0).billing, 'unknown');
});

test('L3: the WORST of all usage events of one run counts, not the last', () => {
  const r = readingFromStream([INIT_LINE, evOnly({ ...OFF_INFO, overageStatus: 'allowed', unifiedWindows: { five_hour: { utilization: 0.9, resetsAt: (+T0 + 2 * H) / 1000, status: 'rejected' } } }),
    evOnly({ ...OFF_INFO, unifiedWindows: { five_hour: { utilization: 0.2, resetsAt: (+T0 + H) / 1000, status: 'allowed' } } })].join('\n'), T0);
  assert.deepEqual([r.billing, r.windows.five_hour.utilization, r.windows.five_hour.status, r.windows.five_hour.resetsAt], ['on', 0.9, 'rejected', +T0 + 2 * H]);
  const p = readingFromStream([INIT_LINE, evOnly({ ...OFF_INFO, status: 'rejected', resetsAt: (+T0 + 3 * H) / 1000 }), evOnly(OFF_INFO)].join('\n'), T0);
  assert.deepEqual([p.status, p.resetsAt, usageGate(p, T0).reason], ['rejected', +T0 + 3 * H, 'LIMIT_PAUSE']);
});

test('H1b: a trusted run without a usage event or apiKeySource leaves billing unknown (the old "off" is not kept as valid)', async () => {
  const prev = offReading(T0);
  const none = afterTrustedRun(prev, null, at(1));
  assert.deepEqual([none.billing, none.billingOffAt, usageGate(none, at(1)).reason], ['unknown', undefined, 'BILLING_UNKNOWN']);
  assert.equal(afterTrustedRun(prev, readingFromStream(INIT_LINE, at(1)), at(1)).billing, 'unknown', 'init but no usage event');
  assert.equal(afterTrustedRun(prev, readingFromStream(evOnly(OFF_INFO), at(1)), at(1)).billing, 'unknown', 'usage event but no init');
  assert.equal(afterTrustedRun({ ...prev, billing: 'on' }, null, at(1)).billing, 'on', 'an on stays on');
  // End to end: the probe says off, the run prints nothing about usage, so the next check stops (no new probe within 30 min).
  const r = rig({ probe: () => OFF_STREAM, runOut: () => '' });
  assert.equal((await r.check(T0)).outcome, 'EXITED_OK');
  assert.notEqual((await r.check(at(12))).outcome, 'EXITED_OK');
  assert.deepEqual([r.probes.length, r.runs.length, r.state().limits.billing], [1, 1, 'unknown']);
});

test('H1c/H1d: every launch passes an explicit --setting-sources user; a dedicated identity adds --strict-mcp-config; the probe has no MCP config', () => {
  assert.deepEqual(launchSettingsArgs({ settingsFile: 's', dedicated: true }), ['--settings', 's', '--setting-sources', 'user', '--strict-mcp-config']);
  assert.deepEqual(launchSettingsArgs({ settingsFile: 's', dedicated: false }), ['--settings', 's', '--setting-sources', 'user']);
  const p = probeArgs({ settingsFile: 's', dedicated: true });
  assert.deepEqual(p, ['-p', 'Reply with the single word OK.', '--max-turns', '1', '--tools', '', '--settings', 's', '--setting-sources', 'user', '--strict-mcp-config', '--max-budget-usd', '0.05', '--output-format', 'stream-json', '--verbose']);
});

test('H1d preflight: apiKeyHelper, a non-claudeai forceLoginMethod or an API env key in the worker user\'s settings = no launch, API_BILLING', async () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ug-pre-'));
  const w = (d, name, o) => { fs.writeFileSync(path.join(d, name), typeof o === 'string' ? o : JSON.stringify(o)); return d; };
  const files = (d) => [path.join(d, 'settings.json'), path.join(d, 'settings.local.json')];
  assert.equal(billingConfigProblem(files(dir())), '', 'no files = nothing to fear');
  assert.equal(billingConfigProblem(files(w(dir(), 'settings.json', { forceLoginMethod: 'claudeai', env: { CLAUDE_CODE_OAUTH_TOKEN: 'x', FOO: '1' } }))), '');
  assert.match(billingConfigProblem(files(w(dir(), 'settings.json', { apiKeyHelper: '/bin/key' }))), /^apiKeyHelper in settings\.json$/);
  assert.match(billingConfigProblem(files(w(dir(), 'settings.json', { forceLoginMethod: 'console' }))), /forceLoginMethod/);
  assert.match(billingConfigProblem(files(w(dir(), 'settings.local.json', { env: { ANTHROPIC_API_KEY: 'sk-secret-value' } }))), /^env ANTHROPIC_API_KEY in settings\.local\.json$/);
  assert.match(billingConfigProblem(files(w(dir(), 'settings.json', '{ not json'))), /not valid JSON/, 'unreadable = fail closed');
  // End to end: nothing is launched (no probe, no run) and the log names the key, never its value.
  const d = w(dir(), 'settings.json', { env: { ANTHROPIC_API_KEY: 'sk-secret-value' } });
  const r = rig({ probe: () => OFF_STREAM });
  const res = await checkOnce({ home: r.home, now: T0, env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks: async () => [task('a1')], freeMemImpl: () => 8e9, cleanupImpl: async () => 0, profile: resolveProfile('PC2'), postDaily: async () => false,
    spawnImpl: () => { throw new Error('no launch'); }, probeImpl: async () => { throw new Error('no probe'); }, claudeConfigDir: d });
  assert.equal(res.outcome, 'API_BILLING');
  assert.match(r.log(), /"event":"BILLING_CONFIG_UNSAFE","why":"env ANTHROPIC_API_KEY in settings.json"/);
  assert.doesNotMatch(r.log(), /sk-secret-value/);
});

test('H2: a failed run with a limit message, or a refusal without a usable reset = LIMITED and a 5 h pause; no failure, no attempt', async () => {
  const msg = '{"type":"result","is_error":true,"result":"Claude AI usage limit reached|1796835600"}';
  assert.equal(limitFailure({ text: msg, reading: null, now: T0 }), true);
  assert.equal(limitFailure({ text: '{"type":"result","is_error":false,"result":"rate limit in the code under review"}', reading: null, now: T0 }), false, 'only a failed run');
  assert.equal(limitFailure({ text: '', reading: readingFromStream(ev({ ...OFF_INFO, status: 'rejected' }), T0), now: T0, errored: true }), true, 'refused, no reset time');
  assert.equal(limitFailure({ text: '', reading: readingFromStream(ev({ ...OFF_INFO, status: 'rejected', resetsAt: (+T0 - H) / 1000 }), T0), now: T0, errored: true }), true, 'refused, reset already past');
  assert.equal(limitFailure({ text: '{"type":"result","is_error":true,"result":"tool failed"}', reading: null, now: T0 }), false);
  for (const runOut of [() => `${msg}\n`, () => `${ev({ ...OFF_INFO, status: 'rejected' })}\n`]) {
    const r = rig({ probe: () => OFF_STREAM, runCode: 1, runOut });
    assert.equal((await r.check(T0)).outcome, 'LIMITED');
    const s = r.state();
    assert.deepEqual([s.runs.at(-1).outcome, s.attempts.a1, consecutiveFailures(s, 'a1', at(1))], ['LIMITED', undefined, 0]);
    assert.ok(Math.abs(s.limits.resetsAt - (+T0 + 5 * H)) < 5000, 'a conservative 5 h pause');
    assert.deepEqual([(await r.check(at(60))).outcome, (await r.check(at(299))).outcome], ['LIMIT_PAUSE', 'LIMIT_PAUSE']);
    assert.deepEqual([r.probes.length, r.runs.length], [1, 1], 'no retry and no probe during the pause');
  }
  // The probe itself refused with a limit message: pause, do not probe again every 30 min.
  const p = rig({ probe: () => `${INIT_LINE}\n${msg}\n` });
  assert.equal((await p.check(T0)).outcome, 'LIMIT_PAUSE');
  assert.equal((await p.check(at(45))).outcome, 'LIMIT_PAUSE');
  assert.equal(p.probes.length, 1);
});

test('N1: a sandbox report of ACTUAL paid or API use is sticky: no probe clears it; only a sandbox "unknown" is probed, at most every 3 h', async () => {
  for (const [u, fields] of [[{ ...OFF_INFO, overageStatus: 'allowed', apiKeySource: 'none' }, ['overageStatus']], [{ ...OFF_INFO, isUsingOverage: true, apiKeySource: 'none' }, ['isUsingOverage']],
    [{ ...OFF_INFO, overageEnabled: true, apiKeySource: 'none' }, ['overageEnabled']], [{ ...OFF_INFO, apiKeySource: 'ANTHROPIC_API_KEY' }, ['apiKeySource']]]) {
    const m = mergeExecUsage(offReading(T0), execUsage(u), T0);
    assert.deepEqual([m.billingSticky, m.billingSource], [fields, undefined], JSON.stringify(u));
    assert.deepEqual(decideRun({ now: at(1), openRows: [task('a1')], state: { ...empty(), limits: m } }), { action: 'SKIP', reason: m.billing === 'api' ? 'API_BILLING' : 'OVERAGE_GUARD' }, 'no probe');
  }
  // End to end: the sandbox shows paid use; hours later, work waiting, still no probe and no run; the log names the field only.
  const r = rig({ probe: () => OFF_STREAM });
  fs.writeFileSync(path.join(r.home, 'state.json'), JSON.stringify({ ...empty(), limits: mergeExecUsage(offReading(T0), execUsage({ ...OFF_INFO, isUsingOverage: true, apiKeySource: 'none' }), T0) }));
  for (const m of [1, 200, 600]) assert.equal((await r.check(at(m))).outcome, 'OVERAGE_GUARD');
  assert.deepEqual([r.probes.length, r.runs.length], [0, 0]);
  // A sandbox 'unknown' (missing fields, other reason): probed, at most every untrustedProbeMinutes (30; was 3 h, which froze all work).
  const unk = mergeExecUsage(offReading(T0), execUsage({ ...OFF_INFO, overageDisabledReason: 'other_reason', apiKeySource: 'none' }), T0);
  const d = decideRun({ now: at(1), openRows: [task('a1')], state: { ...empty(), limits: unk } });
  assert.deepEqual([unk.billing, unk.billingSource, unk.billingSticky, d.reason, d.untrusted, d.probe, d.probeMinMinutes], ['unknown', 'exec', undefined, 'BILLING_UNKNOWN', true, true, 30]);
  const r2 = rig({ probe: () => OFF_STREAM });
  fs.writeFileSync(path.join(r2.home, 'state.json'), JSON.stringify({ ...empty(), limits: unk, billingProbeAt: iso(at(-10)) }));
  assert.equal((await r2.check(at(1))).outcome, 'BILLING_UNKNOWN', 'probed 11 min ago: not again within 30 min');
  assert.equal(r2.probes.length, 0);
  assert.equal((await r2.check(at(21))).outcome, 'EXITED_OK', '31 min after the last probe: a trusted off clears it');
  assert.equal(r2.probes.length, 1);
});

test('N1 in the worker: the merge that makes it sticky is logged with the field names only', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ug-s-'));
  fs.writeFileSync(path.join(home, 'repos.json'), '["x"]');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ exec: { enabled: true, base: 'C:\\ProgramData\\MuseOps\\PC1-exec', task: 'MuseOps-PC1Exec', limitMinutes: 45, budgetUsd: 5 } }));
  const row = { id: 'stk001', status: 'open', by: 'you', via: 'Muse', for: 'Claude Code PC1', title: '[EXEC] x', details: 'x', created_at: '2026-12-18T14:00:00Z' };
  const board = { claimTask: async () => true, getTask: async (id) => ({ ...row, id }), postNotice: async () => true, postResult: async () => true, releaseTask: async () => {}, blockTask: async () => {}, boardRows: async () => [] };
  Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy', MUSE_WORKER_CONFIG_DIR: home });
  try {
    await checkOnce({ home, now: T0, env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks: async () => ({ open: [row], rows: [] }), freeMemImpl: () => 8e9, cleanupImpl: async () => 0, cpuImpl: async () => 1, canSee: async () => true,
      profile: resolveProfile('PC1'), postDaily: async () => false, devImpl: { board: async () => board }, spawnImpl: () => { throw new Error('no'); }, probeImpl: async () => OFF_STREAM,
      execImpl: { health: async () => ({ ok: true }), prepare: async () => ({ job: { repo: '' } }), run: async () => ({ status: 'DONE', outcome: 'EXITED_OK', seconds: 1, code: null, finished: 1, links: {}, outbox: null, outboxWritten: true, usage: { ...OFF_INFO, apiKeySource: 'sk-ant-should-not-appear' } }) } });
    const log = fs.readFileSync(path.join(home, 'worker.log'), 'utf8');
    assert.match(log, /"event":"EXEC_BILLING_STICKY","taskId":"stk001","fields":\["apiKeySource"\]/);
    assert.doesNotMatch(log, /sk-ant-should-not-appear/);
  } finally { delete process.env.CROSSWALK_WORKER_KEY; delete process.env.MUSE_WORKER_CONFIG_DIR; }
});

test('N2: only the CLI\'s own error result can say "limit"; assistant text never does; at most 3 LIMITED in a row per task', async () => {
  const assistant = '{"type":"assistant","message":{"content":[{"type":"text","text":"usage limit reached"}]}}\n{"type":"result","is_error":false,"result":"I hit the usage limit, honest"}';
  assert.equal(limitFailure({ text: assistant, reading: null, now: T0, errored: true }), false, 'a failed run whose text (not a CLI error) mentions the limit');
  assert.equal(limitFailure({ text: '{"type":"result","subtype":"error_during_execution","result":"rate limit exceeded"}', reading: null, now: T0 }), true, 'an error subtype counts');
  const msg = '{"type":"result","is_error":true,"result":"Claude AI usage limit reached|1796835600"}\n';
  const r = rig({ probe: () => OFF_STREAM, runCode: 1, runOut: () => msg });
  const outs = [];
  for (const m of [0, 301, 602, 903]) { const s = r.state ? (() => { try { return r.state(); } catch { return null; } })() : null; if (s) { s.limits = offReading(at(m)); fs.writeFileSync(path.join(r.home, 'state.json'), JSON.stringify(s)); } outs.push((await r.check(at(m), [task('a1')])).outcome); }
  assert.deepEqual(outs, ['LIMITED', 'LIMITED', 'LIMITED', 'EXITED_ERROR'], 'the 4th in a row is a normal failure');
  assert.match(fs.readFileSync(path.join(r.home, 'worker.log'), 'utf8'), /"event":"LIMITED_CAP"/);
  assert.equal(r.state().attempts.a1.count, 1, 'the failure counts an attempt');
});

test('N4: a billingProbeAt in the future: within one interval = just probed; further = invalid, probe allowed', async () => {
  const r = rig({ probe: () => OFF_STREAM });
  fs.writeFileSync(path.join(r.home, 'state.json'), JSON.stringify({ ...empty(), billingProbeAt: iso(at(20)) }));
  assert.equal((await r.check(T0)).outcome, 'BILLING_UNKNOWN');
  assert.equal(r.probes.length, 0);
  const r2 = rig({ probe: () => OFF_STREAM });
  fs.writeFileSync(path.join(r2.home, 'state.json'), JSON.stringify({ ...empty(), billingProbeAt: iso(at(600)) }));
  assert.equal((await r2.check(T0)).outcome, 'EXITED_OK');
  assert.equal(r2.probes.length, 1);
});
