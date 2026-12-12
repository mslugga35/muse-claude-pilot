// Round 1 review fixes (PR #43). One test (or more) per finding; each failed before its fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { Ledger } from '../ledger.js';
import { check, format } from '../message.js';
import { route, available } from '../route.js';
import { dispatchTick, dryRunExecutor, liveExecutor, makeMeter } from '../dispatch.js';
import { isEmployerTask } from '../../pc2-worker/isolation.js';

const T0 = new Date('2026-12-04T15:00:00Z');
const at = (m) => new Date(+T0 + m * 60000);
const KEY = 'ab'.repeat(32);
const PC1 = 'Claude Code PC1';
const task = (id, o = {}) => ({ id, status: 'open', for: PC1, by: 'you', via: 'Muse', title: `task ${id}`, created_at: '2026-12-04T14:58:00Z', ...o });
const ROSTER = [{ name: 'PC1', wakeable: true }, { name: 'PC2', wakeable: true }, { name: 'Muse', wakeable: true }];

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'disp3r-'));
  const file = path.join(home, 'ledger.db');
  const opened = [];
  t.after(() => {
    for (const l of opened) { try { l.close(); } catch { /* closed by the test */ } }
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, file, ledger: (cfg) => { const l = new Ledger(file, cfg); opened.push(l); return l; } };
}

function ticker(t, { roster = ROSTER, executor = dryRunExecutor, ledgerCfg } = {}) {
  const s = setup(t);
  const ledger = s.ledger(ledgerCfg);
  let open = [];
  let reads = 0;
  const run = async (m, o = {}) => {
    const r = await dispatchTick({ ledger, home: s.home, roster: o.roster || roster, executor: o.executor || executor, now: at(m), workerHome: o.workerHome, cfg: o.cfg,
      meter: o.meter, readTasks: o.readTasks || (async () => { reads += 1; return { open, rows: [] }; }) });
    return { d: r.decisions[0], actions: r.actions, r };
  };
  return { ...s, ledger, run, reads: () => reads, setOpen: (...rows) => { open = rows; } };
}
const keys = (l, state) => l.outbox().filter((a) => !state || a.state === state).map((a) => a.key);
const counting = () => { const sent = []; return { sent, send: async (a) => { sent.push(a.key); return { ok: true }; } }; };

// 1. One shared isolation list, every text field.
test('1: isolation uses the worker\'s shared list on every field (Dataverse, LOTO, Power Automate, employer, repo/project/labels)', () => {
  for (const o of [{ title: 'Dataverse column batch' }, { title: 'LOTO form' }, { title: 'Update Power Automate flow' }, { title: 'Power Apps screen' },
    { title: 'lockout tagout sheet' }, { title: 'employer onboarding doc' }, { title: 'x', repo: 'wjg-tools' }, { title: 'x', project: 'Formgen' },
    { title: 'x', labels: ['ops', 'sharepoint'] }, { title: 'mycheatsheet export' }, { title: 'Claritev notes' }]) {
    assert.equal(route({ task: task('iso1', o), roster: ROSTER, now: T0 }).reason, 'ISOLATED', JSON.stringify(o));
  }
  assert.equal(isEmployerTask({ title: 'employer HR doc' }), true);
  assert.equal(isEmployerTask({ title: 'x', labels: ['dataverse'] }), true);
  assert.equal(route({ task: task('own2', { title: 'oracle-hcm-tables lead form' }), roster: ROSTER, now: T0 }).reason, 'ISOLATED', 'round 3: any Oracle HCM is isolated (fail closed)');
});

// 2. ACKED is not terminal; ACKs must come from an eligible assignee.
test('2a: a task released by its agent while still open is routed again (new generation), never lost', async (t) => {
  const k = ticker(t);
  k.setOpen(task('rel1'));
  await k.run(0);
  const { fence } = k.ledger.claim('rel1', 'PC1', at(1));
  assert.equal((await k.run(2)).d.type, 'ACKED');
  k.ledger.finish('rel1', fence, false, at(3));
  const again = await k.run(4);
  assert.deepEqual([again.d.type, again.d.agent], ['REQUEUE', 'PC1']);
  assert.ok(keys(k.ledger).includes('notify:rel1:g2:PC1:a1'));
  assert.equal(k.ledger.assignment('rel1').agent_ack_at, null);
});

test('2b: another machine\'s lease on a PC1-pinned task never moves it to PC2; it is a conflict, escalated once', async (t) => {
  const k = ticker(t);
  k.setOpen(task('pin1'));
  await k.run(0);
  k.ledger.claim('pin1', 'PC2', at(1));
  const c = await k.run(2);
  assert.equal(c.d.type, 'CONFLICT');
  assert.equal(k.ledger.assignment('pin1').agent, 'PC1');
  await k.run(3);
  assert.deepEqual(keys(k.ledger).filter((x) => x.startsWith('escalate:')), ['escalate:pin1:g1:Muse:ac']);
});

test('2c: a board claim counts only from the assignee and only while fresh', () => {
  const a = { agent: 'PC1', state: 'PENDING', generation: 1, moves: 0, attempt: 1, next_retry_at: +at(5), created_at: Date.parse('2026-12-04T14:58:00Z') };
  const r = (o, now = at(1)) => route({ task: task('bc1', o), assignment: a, roster: ROSTER, now }).type;
  assert.equal(r({ claimed_by: PC1, claimed_at: '2026-12-04T15:00:00Z' }), 'ACKED');
  assert.equal(r({ status: 'claimed' }), 'ACK_PENDING', 'a claim with no claimer is not an ACK');
  assert.equal(r({ claimed_by: 'Pilot Harness (Claude Code PC2)', claimed_at: '2026-12-04T15:00:00Z' }), 'CONFLICT');
  assert.equal(r({ claimed_by: PC1, claimed_at: '2026-12-04T11:00:00Z' }, at(10)), 'RETRY', 'a 4 h old board claim is stale');
});

test('2d: a closed task that reopens is routed again from scratch', async (t) => {
  const k = ticker(t);
  k.setOpen(task('reo1'), task('keep1'));
  await k.run(0);
  k.setOpen(task('keep1')); // a complete, non-empty read without reo1
  await k.run(1);
  assert.equal(k.ledger.assignment('reo1').state, 'CLOSED');
  k.setOpen(task('reo1'), task('keep1'));
  const r = (await k.run(70)).r.decisions.find((d) => d.taskId === 'reo1'); // reopened after more than 1 h
  assert.deepEqual([r.type, r.reset], ['REQUEUE', true]);
  assert.equal(k.ledger.assignment('reo1').moves, 0);
});

// 3. Queued actions are re-checked against the current board before sending.
test('3: a queued notify for a task since made isolated, owner or closed is cancelled, never sent', async (t) => {
  for (const change of [(x) => ({ ...x, title: 'Formgen batch' }), (x) => ({ ...x, for: 'owner' }), () => null, (x) => ({ ...x, blocked: 'BLOCKED:LOCKED fence=g-1' })]) {
    const k = ticker(t);
    const { sent, send } = counting();
    const keep = task('keep9', { for: 'owner' }); // keeps the read non-empty: an empty read is a bad read (skip, not cancel)
    k.setOpen(task('toc1'), keep);
    await k.run(0, { executor: liveExecutor({ home: k.home, workerHome: k.home, env: {}, send }) }); // not live: stays queued
    const changed = change(task('toc1'));
    if (changed) k.setOpen(changed, keep); else k.setOpen(keep);
    const r = await k.run(1, { executor: liveExecutor({ home: k.home, workerHome: k.home, env: { DISPATCHER_LIVE: '1' }, send }) });
    assert.deepEqual(sent, []);
    assert.equal(r.actions[0]?.result, 'CANCELLED');
    assert.deepEqual(keys(k.ledger, 'CANCELLED'), ['notify:toc1:g1:PC1:a1']);
    assert.ok(k.ledger.events('toc1').includes('ACTION_CANCELLED'));
  }
});

// 4. Bounded delivery retries; a send result is derived from ok; bounded reassignment.
test('4a: a send that keeps failing is retried with backoff, then marked FAILED and escalated once; {} / false / undefined never count as sent', async (t) => {
  for (const reply of [{}, false, undefined, { ok: 'yes' }]) {
    const k = ticker(t);
    let calls = 0;
    const ex = liveExecutor({ home: k.home, workerHome: k.home, env: { DISPATCHER_LIVE: '1' }, send: async (a) => { calls += 1; return a.kind === 'escalate' ? { ok: true } : reply; } });
    k.setOpen(task('fail1', { for: 'Muse' }));
    for (let m = 0; m <= 40; m += 1) await k.run(m, { executor: ex, cfg: { ackWindowMs: 600 * 60000 } }); // no ACK retries in this window
    const box = k.ledger.outbox();
    assert.equal(box.find((a) => a.key === 'notify:fail1:g1:Muse:a1').state, 'FAILED', JSON.stringify(reply));
    assert.equal(box.find((a) => a.key === 'notify:fail1:g1:Muse:a1').tries, 5);
    assert.equal(box.find((a) => a.key === 'escalate:fail1:g1:OWNER_QUEUE:af').state, 'SENT');
    assert.ok(calls < 40, 'backoff: not one send per tick');
  }
});

test('4b: an [ANY-CLAUDE] task nobody acknowledges moves at most twice, then parks (no PC1<->PC2 ping-pong)', async (t) => {
  const k = ticker(t);
  k.setOpen(task('png1', { title: '[ANY-CLAUDE] chore' }));
  for (let m = 0; m <= 600; m += 5) await k.run(m);
  assert.equal(keys(k.ledger).filter((x) => x.startsWith('update:')).length, 2);
  assert.equal(k.ledger.assignment('png1').state, 'PARKED');
  const before = k.ledger.outbox().length;
  for (let m = 605; m <= 900; m += 5) await k.run(m);
  assert.equal(k.ledger.outbox().length, before);
});

// 5. Concurrent delivery.
test('5: two dispatchers delivering at once send each key exactly once', async (t) => {
  const { file, home, ledger } = setup(t);
  ledger();
  const log = path.join(home, 'sent.log');
  const dir = new URL('..', import.meta.url).href;
  const src = `import fs from 'node:fs'; import { Ledger } from ${JSON.stringify(dir + 'ledger.js')}; import { dispatchTick, liveExecutor } from ${JSON.stringify(dir + 'dispatch.js')};
    const l = new Ledger(process.argv[1]); const task = ${JSON.stringify(task('cd1'))};
    const ex = liveExecutor({ home: process.argv[2], workerHome: process.argv[2], env: { DISPATCHER_LIVE: '1' }, send: async (a) => { fs.appendFileSync(process.argv[3], a.key + '\\n'); await new Promise((r) => setTimeout(r, 50)); return { ok: true }; } });
    await dispatchTick({ ledger: l, home: process.argv[2], executor: ex, now: new Date(${+T0}), roster: [{ name: 'PC1', wakeable: true }], readTasks: async () => ({ open: [task], rows: [] }) });
    l.close();`;
  await Promise.all(Array.from({ length: 4 }, () => promisify(execFile)(process.execPath, ['--no-warnings', '--input-type=module', '-e', src, file, home, log])));
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['notify:cd1:g1:PC1:a1']);
});

// 6. Dry run, then cut over to live.
test('6: a dry-run action is shown once and still delivered after the cutover to live', async (t) => {
  const k = ticker(t);
  const { sent, send } = counting();
  k.setOpen(task('cut1'));
  assert.deepEqual((await k.run(0)).actions.map((a) => a.result), ['DRY_RUN']);
  assert.deepEqual((await k.run(1)).actions, [], 'not repeated in dry run');
  const live = liveExecutor({ home: k.home, workerHome: k.home, env: { DISPATCHER_LIVE: '1' }, send });
  assert.deepEqual((await k.run(2, { executor: live })).actions.map((a) => a.result), ['SENT']);
  await k.run(3, { executor: live });
  assert.deepEqual(sent, ['notify:cut1:g1:PC1:a1']);
});

// 7. PAUSE.
test('7: a PAUSE file (dispatcher or worker home) stops the tick before the board read and stops the live executor', async (t) => {
  const k = ticker(t);
  k.setOpen(task('pau1'));
  const wh = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-'));
  t.after(() => fs.rmSync(wh, { recursive: true, force: true }));
  fs.writeFileSync(path.join(wh, 'PAUSE'), '');
  assert.equal((await k.run(0, { workerHome: wh })).r.outcome, 'PAUSED');
  fs.writeFileSync(path.join(k.home, 'PAUSE'), '');
  assert.equal((await k.run(1)).r.outcome, 'PAUSED');
  assert.equal(k.reads(), 0);
  const { send } = counting();
  const r = await liveExecutor({ home: k.home, workerHome: k.home, env: { DISPATCHER_LIVE: '1' }, send }).execute({ key: 'notify:x:g1:PC1:a1', kind: 'notify' });
  assert.deepEqual([r.ok, r.result], [false, 'PAUSED']);
});

// 8. LOCKED needs the structured marker and never downgrades a live ACK.
test('8: only BLOCKED:LOCKED with a fence token is a lock; a live ACK is never downgraded or double-audited', async (t) => {
  const r = (blocked) => route({ task: task('lk1', { blocked }), roster: ROSTER, now: T0 });
  assert.equal(r('waiting on fence repair').reason, 'BLOCKED');
  assert.equal(r('BLOCKED:LOCKED').reason, 'BLOCKED', 'no fence token');
  assert.equal(r('LOCKED by someone').reason, 'BLOCKED');
  assert.equal(r('BLOCKED:LOCKED fence=g-9').type, 'LOCKED');
  const k = ticker(t);
  k.setOpen(task('lk2'));
  await k.run(0);
  k.ledger.claim('lk2', 'PC1', at(1));
  k.setOpen(task('lk2', { blocked: 'BLOCKED:LOCKED fence=g-9' }));
  assert.equal((await k.run(2)).d.type, 'ACKED');
  assert.equal((await k.run(3)).d.acked, true);
  assert.equal(k.ledger.assignment('lk2').state, 'ACKED');
  assert.deepEqual(k.ledger.events('lk2').filter((e) => !e.startsWith('ACTION_')), ['DISPATCH_ACK', 'CLAIMED', 'AGENT_ACK']);
});

// 9. Cold start race.
test('9: processes opening a brand-new ledger file at once all succeed; exactly one claim wins', async (t) => {
  const { file } = setup(t);
  const mod = new URL('../ledger.js', import.meta.url).href;
  const src = `import { Ledger } from ${JSON.stringify(mod)}; const l = new Ledger(process.argv[1]); console.log(l.claim('abc123', 'PC1', Date.now()) ? 'WON' : 'LOST'); l.close();`;
  const runs = await Promise.all(Array.from({ length: 8 }, () => promisify(execFile)(process.execPath, ['--no-warnings', '--input-type=module', '-e', src, file])));
  assert.deepEqual(runs.map((x) => x.stdout.trim()).sort(), [...Array(7).fill('LOST'), 'WON']);
});

// 10. check() never throws.
test('10: mail check reports LEDGER_ERROR instead of throwing when the ledger is missing or busy', () => {
  const body = format({ id: 'POC-030', machine: 'PC2', task: 'abc123', issued: '2026-12-04T15:00:00Z' }, KEY);
  assert.equal(check({ body }, { key: KEY, machine: 'PC2', now: T0 }).reason, 'LEDGER_ERROR');
  const busy = { firstSeen() { throw new Error('SQLITE_BUSY'); } };
  assert.equal(check({ body }, { key: KEY, machine: 'PC2', now: T0, ledger: busy }).reason, 'LEDGER_ERROR');
});

// 11. Private db handle; audited state changes.
test('11: the database handle is private; probe extensions and deliveries are audited', async (t) => {
  const k = ticker(t);
  assert.equal(k.ledger.db, undefined);
  k.ledger.claim('aud1', 'PC1', T0);
  k.ledger.recover(at(10), () => 'running');
  assert.ok(k.ledger.events('aud1').includes('PROBE_RUNNING'));
  k.setOpen(task('aud2'));
  await k.run(0);
  assert.ok(k.ledger.events('aud2').includes('ACTION_DRY_RUN'));
  const raw = new DatabaseSync(k.file);
  assert.throws(() => raw.exec("UPDATE audit SET event = 'X'"), /append-only/);
  raw.close();
});

// 12. A tick always leaves its row; errors are not idle.
test('12: a throwing executor, a failing cost write and a per-task error still leave a tick row; errors show as ERROR', async (t) => {
  const k = ticker(t, { ledgerCfg: { agents: ['PC2', 'Muse'] } }); // PC1 not allowed: routing that task throws
  k.setOpen(task('err1'));
  const meter = makeMeter();
  meter.netCalls = Symbol('unbindable');
  const r = await k.run(0, { meter, executor: { mode: 'x', async execute() { throw new Error('boom'); } } });
  assert.equal(r.r.outcome, 'ERROR');
  assert.equal(k.ledger.ticks(T0, at(1)).length, 1);
  const k2 = ticker(t);
  k2.setOpen(task('err2'));
  const r2 = await k2.run(0, { executor: { mode: 'x', async execute() { throw new Error('boom'); } } });
  assert.equal(r2.actions[0].result, 'FAILED');
  assert.equal(k2.ledger.ticks(T0, at(1)).length, 1);
});

// 13. The model-call meter counts.
test('13: a model call made during a tick is counted (so the zero in the idle test is real)', async (t) => {
  const k = ticker(t);
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, headers: { get: () => '10' } });
  t.after(() => { globalThis.fetch = real; });
  const readTasks = async () => { await fetch('https://api.anthropic.com/v1/messages'); await fetch('https://board.example/read'); return { open: [], rows: [] }; };
  const { r } = await k.run(0, { readTasks });
  assert.equal(r.cost.modelCalls, 1);
  assert.equal(r.cost.netCalls, 2);
  assert.equal((await k.run(1)).r.cost.modelCalls, 0);
});

// 14. Roster times.
test('14: a last-seen time in the future beyond the skew is not "available"; Date objects and ISO strings are accepted', () => {
  const cfg = { liveWindowMs: 15 * 60000, skewMs: 2 * 60000 };
  assert.equal(available({ name: 'PC1', lastSeenAt: at(10) }, T0, cfg), false);
  assert.equal(available({ name: 'PC1', lastSeenAt: +at(1) }, T0, cfg), true);
  assert.equal(available({ name: 'PC1', lastSeenAt: at(-3) }, T0, cfg), true);
  assert.equal(available({ name: 'PC1', lastSeenAt: '2026-12-04T14:55:00Z' }, T0, cfg), true);
  assert.equal(available({ name: 'PC1', lastSeenAt: 'garbage' }, T0, cfg), false);
});

// 15. History pruning.
test('15: tick and cost rows older than 14 days are pruned', async (t) => {
  const k = ticker(t);
  await k.run(0);
  await k.run(15 * 24 * 60);
  assert.equal(k.ledger.ticks(at(-1), at(1)).length, 0);
  assert.equal(k.ledger.costs(at(-1), at(1)).length, 0);
  assert.equal(k.ledger.ticks(at(15 * 24 * 60), at(15 * 24 * 60 + 1)).length, 1);
});

test('9b: processes upgrading the same stage 2 ledger at once all succeed (no duplicate-column race)', async (t) => {
  const { file } = setup(t);
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE leases (task_id TEXT PRIMARY KEY, state TEXT NOT NULL, machine TEXT, fence INTEGER NOT NULL, started_at INTEGER, expires_at INTEGER, losses INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE audit (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, event TEXT NOT NULL, task_id TEXT, machine TEXT, fence INTEGER);`);
  old.close();
  const mod = new URL('../ledger.js', import.meta.url).href;
  const src = `import { Ledger } from ${JSON.stringify(mod)}; const l = new Ledger(process.argv[1]); console.log(l.claim('abc123', 'PC1', Date.now()) ? 'WON' : 'LOST'); l.close();`;
  const runs = await Promise.all(Array.from({ length: 8 }, () => promisify(execFile)(process.execPath, ['--no-warnings', '--input-type=module', '-e', src, file])));
  assert.deepEqual(runs.map((x) => x.stdout.trim()).sort(), [...Array(7).fill('LOST'), 'WON']);
});
