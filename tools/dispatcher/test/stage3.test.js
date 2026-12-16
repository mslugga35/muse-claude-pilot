import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { Ledger } from '../ledger.js';
import { check, format, SEEN_TTL } from '../message.js';
import { tick } from '../shadow.js';
import { route, isIsolated } from '../route.js';
import { dispatchTick, dryRunExecutor, liveExecutor, chooseExecutor, idleCostReport, makeMeter } from '../dispatch.js';

const T0 = new Date('2026-12-04T15:00:00Z');
const at = (m) => new Date(+T0 + m * 60000);
const KEY = 'ab'.repeat(32);

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'disp3-'));
  const file = path.join(home, 'ledger.db');
  const opened = [];
  t.after(() => {
    for (const l of opened) { try { l.close(); } catch { /* closed by the test */ } }
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, file, ledger: () => { const l = new Ledger(file); opened.push(l); return l; } };
}

const PC1 = 'Claude Code PC1';
const PC2 = 'Pilot Harness (Claude Code PC2)';
const task = (id, o = {}) => ({ id, status: 'open', for: PC1, by: 'you', via: 'Muse', title: `task ${id}`, created_at: '2026-12-04T14:58:00Z', ...o });
const seen = (m) => +at(m);
const ROSTER = [{ name: 'PC1', lastSeenAt: seen(0) }, { name: 'PC2', lastSeenAt: seen(0) }, { name: 'Muse', wakeable: true }];
const offline = (name) => ROSTER.map((r) => (r.name === name ? { name, lastSeenAt: seen(-600) } : r));
const ev = (l, id) => l.events(id).filter((e) => !e.startsWith('ACTION_')); // routing events only
const decide = (t, o = {}) => route({ task: t, roster: ROSTER, now: T0, ...o });

// Runs one tick at minute m and returns the decision for the (single) task plus the actions sent.
function ticker(t, { roster = ROSTER, executor = dryRunExecutor } = {}) {
  const s = setup(t);
  const ledger = s.ledger();
  let open = [];
  const run = async (m, o = {}) => {
    const r = await dispatchTick({ ledger, home: s.home, roster: o.roster || roster, executor: o.executor || executor, now: at(m), readTasks: async () => ({ open, rows: [] }) });
    return { d: r.decisions[0], actions: r.actions, r };
  };
  return { ...s, ledger, run, setOpen: (...rows) => { open = rows; } };
}

// ---- A. routing ----

test('routing: each class goes to its own agent; a pinned PC1 task never goes to PC2', () => {
  assert.deepEqual([decide(task('aa1')).type, decide(task('aa1')).agent], ['ASSIGN', 'PC1']);
  assert.equal(decide(task('aa2', { for: PC2 })).agent, 'PC2');
  assert.equal(decide(task('aa3', { for: 'claude code' })).agent, 'PC2', 'generic names belong to PC2, as in the worker');
  assert.equal(decide(task('aa4', { for: 'Muse' })).agent, 'Muse');
  const pc1Down = decide(task('aa5'), { roster: offline('PC1') });
  assert.deepEqual([pc1Down.type, pc1Down.agent], ['ASSIGN', 'PC1'], 'PC1 offline: still PC1 (the notice waits), never PC2');
  assert.equal(decide(task('aa6', { details: 'either PC [ANY-CLAUDE]' }), { roster: offline('PC1') }).agent, 'PC2', 'opt-in: any Claude worker');
  assert.equal(decide(task('aa7', { for: '' })).reason, 'UNASSIGNED');
  assert.equal(decide(task('aa8', { for: null, title: '[ANY-CLAUDE] tidy docs' })).type, 'ASSIGN');
  assert.equal(decide(task('aa9', { for: 'Claude Code PC1 session 1a2b3c4d (interactive)' })).reason, 'OTHER_AGENT');
  assert.equal(decide(task('ab1', { for: 'Codex' })).reason, 'UNKNOWN_ASSIGNEE');
  assert.equal(decide(task('ab2', { by: 'stranger' })).reason, 'UNTRUSTED');
  assert.equal(decide(task('ab3', { after: '2026-12-05T00:00:00Z' })).reason, 'NOT_YET');
  assert.equal(decide(task('ab4', { blocked: 'waiting on owner approval' })).reason, 'BLOCKED');
  assert.equal(decide({ id: 'bad id!' }).reason, 'BAD_ID');
});

test('owner tasks are never assigned to an agent, and leave nothing to send', async (t) => {
  for (const f of ['owner', 'Matt', 'Owner (Matt)']) assert.equal(decide(task('own1', { for: f })).reason, 'OWNER_TASK');
  const k = ticker(t);
  k.setOpen(task('own1', { for: 'owner' }));
  const { d, actions } = await k.run(0);
  assert.equal(d.reason, 'OWNER_TASK');
  assert.deepEqual(actions, []);
  assert.equal(k.ledger.assignment('own1'), undefined);
});

test('isolated (employer / job-search) tasks are skipped and leave no trace in the ledger', async (t) => {
  const words = ['SharePoint list', 'Formgen 9A', 'WJG form', 'oracle-hcm report', 'Oracle HCM absence report', 'oracle-hcm-suite purge', 'HCM Communicate', 'safety forms', 'dossier',
    'job search', 'interview prep', 'Claritev', 'mycheatsheet'];
  for (const w of words) assert.equal(decide(task('iso1', { title: w })).reason, 'ISOLATED', w);
  assert.equal(isIsolated(task('iso2', { details: 'see the formgen repo' })), true);
  const k = ticker(t);
  k.setOpen(task('iso3', { title: 'Fix the SharePoint flow' }));
  assert.equal((await k.run(0)).d.reason, 'ISOLATED');
  assert.equal(k.ledger.assignment('iso3'), undefined);
  assert.deepEqual(k.ledger.events('iso3'), []);
  assert.deepEqual(k.ledger.outbox(), []);
});

// ---- B. ACK levels and the timeout sequence ----

test('ACK: dispatcher-ACK in the first tick, agent-ACK when the assignee claims; time-to-ACK is recorded', async (t) => {
  const k = ticker(t);
  k.setOpen(task('ack1'));
  const first = await k.run(0);
  assert.equal(first.d.type, 'ASSIGN');
  assert.deepEqual(first.actions.map((a) => [a.key, a.result]), [['notify:ack1:g1:PC1:a1', 'DRY_RUN']]);
  assert.equal((await k.run(2)).d.type, 'ACK_PENDING');
  k.ledger.claim('ack1', 'PC1', at(3));
  assert.equal((await k.run(4)).d.type, 'ACKED');
  assert.equal((await k.run(5)).d.type, 'ACK_PENDING', 'an ACK is recorded once');
  assert.deepEqual(k.ledger.ackMetrics('ack1'), { agent: 'PC1', state: 'ACKED', attempt: 1, generation: 1, dispatchAckMs: 0, sinceCreatedMs: 2 * 60000, agentAckMs: 4 * 60000 });
  assert.deepEqual(ev(k.ledger, 'ack1'), ['DISPATCH_ACK', 'CLAIMED', 'AGENT_ACK']);
});

test('ACK: a board claim or the agent\'s own IN PROGRESS post also counts', async (t) => {
  const k = ticker(t);
  k.setOpen(task('ack2'));
  await k.run(0);
  k.setOpen(task('ack2', { status: 'claimed', claimed_by: PC1, claimed_at: '2026-12-04T15:00:30Z' }));
  assert.deepEqual([(await k.run(1)).d.type, k.ledger.assignment('ack2').state], ['ACKED', 'ACKED']);
  const harnessPost = [{ author: 'you', via_number: '1111-8527-2703-8497', via: 'pilot harness (claude code pc2)', brief: '[HARNESS] IN PROGRESS ack3', when: '2026-12-04T15:01:00Z' }];
  assert.equal(route({ task: task('ack3', { for: PC2 }), roster: ROSTER, rows: harnessPost, now: at(2) }).type, 'ACKED');
});

test('no ACK: retry with backoff, then escalate to Muse; a pinned task is never reassigned to the other class member', async (t) => {
  const k = ticker(t, { roster: offline('PC1') });
  k.setOpen(task('tmo1'));
  const types = [];
  for (const m of [0, 4, 5, 10, 14, 15, 34, 35, 44, 45, 300]) types.push(`${m}:${(await k.run(m)).d.type}`);
  assert.deepEqual(types, ['0:ASSIGN', '4:ACK_PENDING', '5:RETRY', '10:ACK_PENDING', '14:ACK_PENDING', '15:RETRY', '34:ACK_PENDING',
    '35:ESCALATE', '44:ACK_PENDING', '45:PARK', '300:ACK_PENDING']);
  assert.deepEqual(k.ledger.outbox().map((a) => a.key), ['notify:tmo1:g1:PC1:a1', 'notify:tmo1:g1:PC1:a2', 'notify:tmo1:g1:PC1:a3', 'escalate:tmo1:g1:Muse:a3']);
  assert.deepEqual(ev(k.ledger, 'tmo1'), ['DISPATCH_ACK', 'RETRY', 'RETRY', 'ESCALATED', 'PARKED']);
  assert.equal(k.ledger.assignment('tmo1').agent, 'PC1');
});

test('no ACK on an [ANY-CLAUDE] task: retry -> escalate -> reassign to the other Claude worker, which then ACKs', async (t) => {
  const k = ticker(t, { roster: offline('PC2') });
  k.setOpen(task('tmo2', { title: '[ANY-CLAUDE] lint pass' }));
  for (const m of [0, 5, 15, 35]) await k.run(m);
  const ros = [{ name: 'PC1', lastSeenAt: seen(-600) }, { name: 'PC2', lastSeenAt: seen(44) }]; // PC1 went quiet, PC2 came back
  assert.equal((await k.run(44, { roster: ros })).d.type, 'ACK_PENDING', 'escalation grace');
  const re = await k.run(45, { roster: ros });
  assert.deepEqual([re.d.type, re.d.agent], ['REASSIGN', 'PC2']);
  assert.deepEqual(re.actions.map((a) => a.key), ['update:tmo2:g2:PC2:a1', 'notify:tmo2:g2:PC2:a1']);
  const a = k.ledger.assignment('tmo2');
  assert.deepEqual([a.agent, a.reassigned_from, a.generation, a.attempt], ['PC2', 'PC1', 2, 1]);
  k.ledger.claim('tmo2', 'PC2', at(46));
  assert.equal((await k.run(47, { roster: ros })).d.type, 'ACKED');
  assert.deepEqual(ev(k.ledger, 'tmo2'), ['DISPATCH_ACK', 'RETRY', 'RETRY', 'ESCALATED', 'REASSIGNED', 'CLAIMED', 'AGENT_ACK']);
});

test('a Muse task that is never acknowledged escalates to the owner queue (daily report), not to an interrupt', async (t) => {
  const k = ticker(t);
  k.setOpen(task('mus1', { for: 'Muse' }));
  for (const m of [0, 5, 15, 35]) await k.run(m);
  assert.equal(k.ledger.outbox().at(-1).key, 'escalate:mus1:g1:OWNER_QUEUE:a3');
});

test('a task claimed with a live lease is never reassigned or re-notified, however long it runs', async (t) => {
  const k = ticker(t);
  k.setOpen(task('hold1', { title: '[ANY-CLAUDE] long job' }));
  await k.run(0);
  const { fence } = k.ledger.claim('hold1', 'PC1', at(1));
  for (let m = 2; m <= 120; m += 4) {
    k.ledger.heartbeat('hold1', fence, at(m));
    assert.ok(['ACKED', 'ACK_PENDING'].includes((await k.run(m)).d.type));
  }
  assert.deepEqual(k.ledger.outbox().map((a) => a.key), ['notify:hold1:g1:PC1:a1']);
  assert.equal((await k.run(200)).d.reason, 'LEASE_LAPSED', 'a lapsed lease waits for recover(), never a reassign');
});

// ---- C. idempotency, concurrency, crash ----

test('retry idempotency: the same key yields one action, and a failed send is retried under that same key', async (t) => {
  const s = setup(t);
  const l = s.ledger();
  const assign = () => ({ type: 'ASSIGN', agent: 'PC1' });
  const cfg = { ackWindowMs: 5 * 60000 };
  assert.deepEqual(l.step('idem1', T0, assign, cfg).queued, ['notify:idem1:g1:PC1:a1']);
  assert.deepEqual(l.step('idem1', T0, assign, cfg).queued, [], 'same key: nothing new queued');
  const board = new Map(); // a board that dedupes on idempotency_key, like Crosswalk
  let calls = 0;
  const send = async (a) => { calls += 1; if (calls === 1) throw new Error('board down'); board.set(a.key, (board.get(a.key) || 0) + 1); return { ok: true }; };
  const ex = liveExecutor({ home: s.home, workerHome: s.home, env: { DISPATCHER_LIVE: '1' }, send });
  const tickOnce = (m) => dispatchTick({ ledger: l, home: s.home, executor: ex, now: at(m), roster: ROSTER, readTasks: async () => ({ open: [task('idem1')], rows: [] }) });
  assert.equal((await tickOnce(1)).actions[0].result, 'FAILED');
  assert.equal((await tickOnce(2)).actions[0].result, 'SENT');
  assert.deepEqual((await tickOnce(3)).actions, [], 'delivered: never sent again');
  assert.deepEqual([...board], [['notify:idem1:g1:PC1:a1', 1]]);
  assert.equal(l.outbox()[0].tries, 2);
});

test('two dispatchers ticking at once (two processes, one database) assign the task exactly once', async (t) => {
  const { file, home, ledger } = setup(t);
  ledger();
  const dir = new URL('..', import.meta.url).href;
  const src = `import { Ledger } from ${JSON.stringify(dir + 'ledger.js')}; import { dispatchTick } from ${JSON.stringify(dir + 'dispatch.js')};
    const l = new Ledger(process.argv[1]); const task = ${JSON.stringify(task('race1'))};
    const r = await dispatchTick({ ledger: l, home: process.argv[2], now: new Date(${+T0}), roster: [{ name: 'PC1', wakeable: true }], readTasks: async () => ({ open: [task], rows: [] }) });
    console.log(r.decisions[0].type); l.close();`;
  const runs = await Promise.all(Array.from({ length: 4 }, () => promisify(execFile)(process.execPath, ['--no-warnings', '--input-type=module', '-e', src, file, home])));
  assert.deepEqual(runs.map((r) => r.stdout.trim()).sort(), ['ACK_PENDING', 'ACK_PENDING', 'ACK_PENDING', 'ASSIGN']);
  const l = ledger();
  assert.deepEqual(ev(l, 'race1'), ['DISPATCH_ACK']);
  assert.equal(l.outbox().length, 1);
});

test('two ledger handles in one process alternate ticks without a duplicate assignment', async (t) => {
  const s = setup(t);
  const [a, b] = [s.ledger(), s.ledger()];
  const open = [task('dup1'), task('dup2', { for: PC2 })];
  const run = (l, m) => dispatchTick({ ledger: l, home: s.home, roster: ROSTER, now: at(m), readTasks: async () => ({ open, rows: [] }) });
  await Promise.all([run(a, 0), run(b, 0)]);
  await Promise.all([run(b, 1), run(a, 1)]);
  assert.deepEqual(a.outbox().map((x) => x.key), ['notify:dup1:g1:PC1:a1', 'notify:dup2:g1:PC2:a1']);
});

test('crash after routing but before sending: a restart delivers the queued action once, nothing is lost or doubled', async (t) => {
  const s = setup(t);
  const a = s.ledger();
  const open = [task('crash1')];
  a.close();
  // A real crash: the process dies inside the send, after it claimed the action.
  const dir = new URL('..', import.meta.url).href;
  const src = `import { Ledger } from ${JSON.stringify(dir + 'ledger.js')}; import { dispatchTick } from ${JSON.stringify(dir + 'dispatch.js')};
    const l = new Ledger(process.argv[1]);
    await dispatchTick({ ledger: l, home: process.argv[2], now: new Date(${+T0}), roster: [{ name: 'PC1', wakeable: true }],
      executor: { mode: 'live', async execute() { process.exit(3); } }, readTasks: async () => ({ open: [${JSON.stringify(task('crash1'))}], rows: [] }) });`;
  await assert.rejects(promisify(execFile)(process.execPath, ['--no-warnings', '--input-type=module', '-e', src, s.file, s.home]));
  const b = s.ledger(); // restart
  const run = (m) => dispatchTick({ ledger: b, home: s.home, roster: ROSTER, now: at(m), readTasks: async () => ({ open, rows: [] }) });
  const r1 = await run(1);
  assert.equal(r1.decisions[0].type, 'ACK_PENDING', 'the assignment survived the crash');
  assert.deepEqual(r1.actions, [], 'the crashed sender still holds the action for its 2 min lease');
  assert.deepEqual((await run(3)).actions.map((x) => x.key), ['notify:crash1:g1:PC1:a1']);
  assert.deepEqual((await run(4)).actions, []);
  assert.deepEqual(ev(b, 'crash1'), ['DISPATCH_ACK']);
});

test('crash inside a routing step rolls back completely; the next tick routes the task once', async (t) => {
  const s = setup(t);
  const l = s.ledger();
  assert.throws(() => l.step('crash2', T0, () => { throw new Error('mid-step'); }, { ackWindowMs: 1 }));
  assert.throws(() => l.step('crash2', T0, () => ({ type: 'ASSIGN', agent: 'Mallory' }), { ackWindowMs: 1 }), /bad agent/);
  assert.equal(l.assignment('crash2'), undefined);
  assert.deepEqual(l.outbox(), []);
  const r = await dispatchTick({ ledger: l, home: s.home, roster: ROSTER, now: T0, readTasks: async () => ({ open: [task('crash2')], rows: [] }) });
  assert.equal(r.decisions[0].type, 'ASSIGN');
  assert.equal(l.outbox().length, 1);
});

// ---- D. coexistence with the repo claim guard ----

test('LOCKED by the claim guard: blocked, not failed; no retries while locked, fence kept, fresh ACK window after', async (t) => {
  const k = ticker(t, { roster: offline('PC1') });
  k.setOpen(task('lock1'));
  await k.run(0);
  k.setOpen(task('lock1', { blocked: 'BLOCKED:LOCKED fence=g-42 (repo muse-claude-pilot)' }));
  const locked = await k.run(1);
  assert.deepEqual([locked.d.type, locked.d.fence], ['LOCKED', 'g-42']);
  for (let m = 6; m <= 60; m += 5) assert.equal((await k.run(m)).d.type, 'LOCKED');
  assert.equal(k.ledger.assignment('lock1').fence_token, 'g-42');
  assert.equal(k.ledger.outbox().length, 1, 'no retry storm while locked');
  k.setOpen(task('lock1'));
  assert.equal((await k.run(61)).d.type, 'ACK_PENDING');
  assert.equal((await k.run(65)).d.type, 'ACK_PENDING');
  assert.equal((await k.run(66)).d.type, 'RETRY');
  assert.deepEqual(ev(k.ledger, 'lock1'), ['DISPATCH_ACK', 'LOCKED', 'UNLOCKED', 'RETRY']);
  const viaField = route({ task: task('lock2', { blocked: 'BLOCKED:LOCKED', fence: 'g-77', lock_expires_at: '2026-12-04T15:30:00Z' }), roster: ROSTER, now: T0 });
  assert.deepEqual([viaField.type, viaField.fence, viaField.recheckAt], ['LOCKED', 'g-77', Date.parse('2026-12-04T15:30:00Z')]);
});

// ---- stop flag and live gating ----

test('the stop flag halts the live executor; without DISPATCHER_LIVE=1 nothing is ever sent', async (t) => {
  const s = setup(t);
  const l = s.ledger();
  let sent = 0;
  const send = async () => { sent += 1; return { ok: true }; };
  const open = [task('stp1'), task('stp2', { for: PC2 })];
  const run = (ex, m) => dispatchTick({ ledger: l, home: s.home, roster: ROSTER, executor: ex, now: at(m), readTasks: async () => ({ open, rows: [] }) });
  assert.equal(chooseExecutor({ home: s.home, env: {}, send }).mode, 'dry-run');
  assert.equal(chooseExecutor({ home: s.home, workerHome: s.home, env: { DISPATCHER_LIVE: '1' }, send }).mode, 'live');
  const notLive = liveExecutor({ home: s.home, workerHome: s.home, env: {}, send });
  assert.deepEqual((await run(notLive, 0)).actions.map((a) => a.result), ['NOT_LIVE', 'NOT_LIVE']);
  // The flag appears after the first send: the second action is not sent and stays queued.
  const live = liveExecutor({ home: s.home, workerHome: s.home, env: { DISPATCHER_LIVE: '1' }, send: async (a) => { await send(a); fs.writeFileSync(path.join(s.home, 'STOP'), ''); return { ok: true }; } });
  const r = await run(live, 1);
  assert.equal(r.outcome, 'STOP_FLAG');
  assert.equal(sent, 1);
  assert.equal(l.pendingActions(at(2)).length, 1);
  assert.equal((await run(live, 2)).outcome, 'STOP_FLAG');
  assert.equal(sent, 1);
  assert.deepEqual(await live.execute(l.pendingActions(at(2))[0]), { ok: false, refused: true, result: 'STOP_FLAG' });
});

// ---- E. stage 2 security-review fixes ----

test('E1: machine and task id are validated on every public ledger method', (t) => {
  const l = setup(t).ledger();
  assert.throws(() => l.claim('abc123', 'PC3', T0), /bad machine/);
  assert.throws(() => l.claim('abc123', { toString: () => 'PC1' }, T0), /bad machine/);
  for (const bad of ['x', 'a b', '../x', 'a'.repeat(21), 42, {}]) {
    for (const fn of [() => l.claim(bad, 'PC1', T0), () => l.get(bad), () => l.events(bad), () => l.heartbeat(bad, 1, T0), () => l.finish(bad, 1, true, T0),
      () => l.revive(bad, T0), () => l.recordTick(T0, 'X', bad), () => l.assignment(bad), () => l.step(bad, T0, () => ({ type: 'SKIP' }), {})]) assert.throws(fn, /bad task id/);
  }
  assert.ok(new Ledger(':memory:', { machines: ['PC9'] }).claim('abc123', 'PC9', T0), 'the allowlist is configurable');
});

test('E2: heartbeats never shorten a lease, and a beat that cannot extend it still stops recovery', (t) => {
  const l = setup(t).ledger();
  const { fence } = l.claim('abc123', 'PC1', T0);
  l.heartbeat('abc123', fence, at(9));
  l.heartbeat('abc123', fence, at(2)); // delayed, out of order
  assert.equal(l.get('abc123').expires_at, +at(19));
  const r = l.recover(at(19), () => { l.heartbeat('abc123', fence, at(1)); return 'stopped'; });
  assert.equal(r[0].result, 'CHANGED');
  assert.equal(l.get('abc123').state, 'HELD');
  assert.equal(l.recover(at(19), async () => 'stopped')[0].result, 'UNKNOWN_KEPT', 'an async probe is never trusted');
});

test('E3: mail check returns ok:false (never throws) on bad keys and bodies; the key must decode to 32 bytes', (t) => {
  const ledger = setup(t).ledger();
  const body = format({ id: 'POC-010', machine: 'PC2', task: 'abc123', issued: '2026-12-04T15:00:00Z' }, KEY);
  const why = (mail, o = { key: KEY }) => check(mail, { ...o, machine: 'PC2', now: T0, ledger }).reason;
  for (const key of [null, undefined, 123, {}, [], 'k'.repeat(32), 'ab'.repeat(31), '']) assert.equal(why({ body }, { key }), 'NO_KEY', String(key));
  for (const mail of [null, undefined, {}, { body: null }, { body: 42 }, { body: ['x'] }, { subject: 5, body: {} }]) assert.equal(why(mail), 'BAD_FORMAT');
  assert.equal(check({ body }, { key: Buffer.from(KEY, 'hex'), machine: 'PC2', now: T0, ledger }).ok, true, 'a Buffer key works');
  assert.equal(check({ body: format({ id: 'POC-011', machine: 'PC2', task: 'abc123', issued: '2026-12-04T15:00:00Z' }, Buffer.from(KEY, 'hex').toString('base64')) }, { key: KEY, machine: 'PC2', now: T0, ledger }).ok, true, 'base64 and hex of one key agree');
  assert.throws(() => format({}, 'short'), /32 bytes/);
});

test('E4: seen ids are pruned after MAX_AGE + SKEW, and an expired replay is still refused', (t) => {
  const s = setup(t);
  const ledger = s.ledger();
  const fields = { id: 'POC-020', machine: 'PC2', task: 'abc123', issued: '2026-12-04T15:00:00Z' };
  const body = format(fields, KEY);
  assert.equal(check({ body }, { key: KEY, machine: 'PC2', now: T0, ledger }).ok, true);
  assert.equal(SEEN_TTL, 24 * 3600000 + 5 * 60000);
  assert.equal(ledger.pruneSeen(at(60), SEEN_TTL), 0);
  const later = new Date(+T0 + SEEN_TTL + 1);
  assert.equal(ledger.pruneSeen(later, SEEN_TTL), 1);
  assert.equal(check({ body }, { key: KEY, machine: 'PC2', now: later, ledger }).reason, 'EXPIRED');
});

test('E nits: undatable runs count as live, the PAUSE file reaches decideRun, many ticks do not overflow the scorecard', async (t) => {
  const s = setup(t);
  const o = { ledger: s.ledger(), home: s.home, workerState: { runs: [], attempts: {} }, now: T0, freeMemoryMB: 4000,
    readTasks: async () => ({ open: [{ id: 'abc123', status: 'open', for: PC2, by: 'you', via: 'Muse', title: 'x', created_at: '2026-12-01T00:00:00Z' }], rows: [] }) };
  assert.equal((await tick({ ...o, workerState: { runs: [{ taskId: 'zz9', startedAt: 'garbage' }] } })).outcome, 'RUN_IN_PROGRESS');
  assert.equal((await tick({ ...o, paused: true })).outcome, 'PAUSED');
  fs.writeFileSync(path.join(s.home, 'PAUSE'), '');
  assert.equal((await tick(o)).outcome, 'PAUSED');
  const { scorecard } = await import('../shadow.js');
  const l = new Ledger(':memory:');
  for (let i = 0; i < 200000; i += 1) l.recordTick(+T0 + i, 'IDLE');
  assert.equal(scorecard({ ledger: l, workerRuns: [], from: T0, to: at(60) }).ticks, 200000);
  l.close();
});

test('E: the audit table is append-only, and a stage 2 database upgrades in place', (t) => {
  const s = setup(t);
  const old = new DatabaseSync(s.file);
  old.exec(`CREATE TABLE leases (task_id TEXT PRIMARY KEY, state TEXT NOT NULL, machine TEXT, fence INTEGER NOT NULL, started_at INTEGER, expires_at INTEGER, losses INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE audit (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, event TEXT NOT NULL, task_id TEXT, machine TEXT, fence INTEGER);
    INSERT INTO leases VALUES ('old1', 'HELD', 'PC2', 3, 0, 1, 0); INSERT INTO audit (at, event, task_id) VALUES (0, 'CLAIMED', 'old1');`);
  old.close();
  const l = s.ledger();
  assert.equal(l.get('old1').beats, 0);
  assert.deepEqual(l.events('old1'), ['CLAIMED']);
  const raw = new DatabaseSync(s.file);
  assert.throws(() => raw.exec("UPDATE audit SET event = 'X'"), /append-only/);
  assert.throws(() => raw.exec('DELETE FROM audit'), /append-only/);
  raw.close();
});

// ---- F. idle cost, zero model calls ----

test('idle ticks make zero model calls and no network beyond the one board read; the cost report is per hour', async (t) => {
  const s = setup(t);
  const l = s.ledger();
  const realFetch = globalThis.fetch;
  let stray = 0;
  globalThis.fetch = async () => { stray += 1; throw new Error('no network in a tick'); };
  t.after(() => { globalThis.fetch = realFetch; });
  const readTasks = async (meter) => { meter.net(2048); return { open: [task('idl1', { for: 'owner' })], rows: [] }; };
  for (let m = 0; m < 60; m += 5) {
    const meter = makeMeter();
    const r = await dispatchTick({ ledger: l, home: s.home, roster: ROSTER, now: at(m), readTasks, meter });
    assert.equal(r.outcome, 'IDLE');
    assert.equal(meter.modelCalls, 0);
    assert.equal(r.cost.netCalls, 1);
  }
  assert.equal(stray, 0);
  const rep = idleCostReport(l, T0, at(60));
  assert.equal(rep.idleTicks, 12);
  assert.equal(rep.modelCalls, 0);
  assert.deepEqual([rep.perHour.ticks, rep.perHour.netCalls, rep.perHour.bytesRead], [12, 12, 24576]);
  assert.ok(rep.perHour.cpuMs >= 0 && rep.perHour.wallMs > 0);
  // Static guard: no dispatcher module can start a process or reach a model.
  for (const f of ['ledger.js', 'route.js', 'dispatch.js', 'message.js']) {
    const src = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /child_process|\bspawn\(|execFile|claude -p|runPrompt|@anthropic-ai/i, f);
  }
});
