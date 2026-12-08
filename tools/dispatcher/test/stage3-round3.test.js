// Review round 3 fixes (PR #43). Each test failed before its fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Ledger } from '../ledger.js';
import { route } from '../route.js';
import { dispatchTick, dryRunExecutor, liveExecutor, makeMeter, instrumentFetch } from '../dispatch.js';
import { isEmployerTask } from '../../pc2-worker/isolation.js';

const T0 = new Date('2026-12-04T15:00:00Z');
const at = (m) => new Date(+T0 + m * 60000);
const PC1 = 'Claude Code PC1';
const task = (id, o = {}) => ({ id, status: 'open', for: PC1, by: 'you', via: 'Muse', title: `task ${id}`, created_at: '2026-12-04T14:58:00Z', ...o });
const ROSTER = [{ name: 'PC1', wakeable: true }, { name: 'PC2', wakeable: true }, { name: 'Muse', wakeable: true }];
const decide = (t, o = {}) => route({ task: t, roster: ROSTER, now: T0, ...o });

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'disp3x-'));
  const file = path.join(home, 'ledger.db');
  const opened = [];
  t.after(() => {
    for (const l of opened) { try { l.close(); } catch { /* closed by the test */ } }
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, file, ledger: () => { const l = new Ledger(file); opened.push(l); return l; } };
}
function ticker(t) {
  const s = setup(t);
  const ledger = s.ledger();
  let board = { open: [], rows: [] };
  const run = (m, o = {}) => dispatchTick({ ledger, home: s.home, workerHome: s.home, roster: ROSTER, executor: o.executor || dryRunExecutor, now: at(m), readTasks: async () => board });
  return { ...s, ledger, run, setBoard: (b) => { board = b; }, setOpen: (...rows) => { board = { open: rows, rows: [] }; } };
}
const truncated = (...rows) => Object.assign(rows, { truncated: true });

// M1
test('M1: Oracle HCM and HCM Communicate are isolated without any WJG word; unanchored wjg still matches; isolation never loosened', () => {
  for (const title of ['oracle-hcm report', 'Oracle HCM absence report', 'OracleHCM export', 'oracle_hcm-tables lead form', 'hcm_communicate campaign', 'mywjgapp fix']) {
    assert.equal(decide(task('m1a', { title })).reason, 'ISOLATED', title);
  }
});

// N1
test('N1: an empty, malformed or truncated read never closes assignments, so the next tick does not requeue everything', async (t) => {
  const k = ticker(t);
  k.setOpen(task('n1a'), task('n1b'));
  await k.run(0);
  k.setOpen(); // empty list while assignments exist: a bad read, not "everything closed"
  await k.run(1);
  for (const bad of [{ open: null }, { open: 'x' }, {}, null]) {
    k.setBoard(bad);
    assert.equal((await k.run(2)).outcome, 'BOARD_READ_FAILED', JSON.stringify(bad));
  }
  k.setBoard({ open: truncated(task('n1a')), rows: [] });
  await k.run(3);
  assert.deepEqual(['n1a', 'n1b'].map((id) => k.ledger.assignment(id).state), ['PENDING', 'PENDING']);
  k.setOpen(task('n1a'), task('n1b'));
  assert.deepEqual((await k.run(4)).decisions.map((d) => d.type), ['ACK_PENDING', 'ACK_PENDING'], 'no requeue storm');
  k.setOpen(task('n1a')); // a real close: n1b left a complete, non-empty list
  await k.run(4.5);
  assert.equal(k.ledger.assignment('n1b').state, 'CLOSED');
});

test('N1: a reopen within 1 h keeps the move count; after 1 h it starts fresh', async (t) => {
  const k = ticker(t);
  k.setOpen(task('n1c'), task('zz1'));
  await k.run(0);
  k.setOpen(task('zz1'));
  await k.run(1);
  k.setOpen(task('n1c'), task('zz1'));
  const quick = (await k.run(20)).decisions[0];
  assert.deepEqual([quick.type, quick.reset], ['REQUEUE', false]);
  assert.equal(k.ledger.assignment('n1c').moves, 1);
  k.setOpen(task('zz1'));
  await k.run(21);
  k.setOpen(task('n1c'), task('zz1'));
  const late = (await k.run(90)).decisions[0];
  assert.deepEqual([late.type, late.reset], ['REQUEUE', true]);
  assert.equal(k.ledger.assignment('n1c').moves, 0);
});

// C3
test('C3: on a truncated read a queued action for a task missing from the snapshot is skipped, not cancelled', async (t) => {
  const k = ticker(t);
  const sent = [];
  const live = liveExecutor({ home: k.home, workerHome: k.home, env: { DISPATCHER_LIVE: '1' }, send: async (a) => { sent.push(a.key); return { ok: true }; } });
  const notLive = liveExecutor({ home: k.home, workerHome: k.home, env: {}, send: async () => ({ ok: true }) });
  k.setOpen(task('c3a'), task('zz2'));
  await k.run(0, { executor: notLive });
  k.setBoard({ open: truncated(task('zz2')), rows: [] });
  const r = await k.run(1, { executor: live });
  assert.deepEqual(r.actions.filter((a) => a.key.includes('c3a')), []);
  assert.equal(k.ledger.outbox().find((a) => a.key === 'notify:c3a:g1:PC1:a1').state, 'QUEUED');
  k.setOpen(task('c3a'), task('zz2'));
  await k.run(2, { executor: live });
  assert.ok(sent.includes('notify:c3a:g1:PC1:a1'));
});

// N2
test('N2: a ledger from the a5ae8c5 era upgrades in place and ticks; its dry-run rows are not mistaken for sent', async (t) => {
  const s = setup(t);
  const old = new DatabaseSync(s.file);
  old.exec(`CREATE TABLE leases (task_id TEXT PRIMARY KEY, state TEXT NOT NULL, machine TEXT, fence INTEGER NOT NULL, started_at INTEGER, expires_at INTEGER, losses INTEGER NOT NULL DEFAULT 0, beats INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE seen (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE ticks (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, outcome TEXT NOT NULL, task_id TEXT);
    CREATE TABLE audit (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, event TEXT NOT NULL, task_id TEXT, machine TEXT, fence INTEGER, detail TEXT);
    CREATE TABLE assignments (task_id TEXT PRIMARY KEY, agent TEXT, state TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1,
      attempt INTEGER NOT NULL DEFAULT 0, created_at INTEGER, first_seen_at INTEGER NOT NULL, assigned_at INTEGER, notified_at INTEGER,
      next_retry_at INTEGER, escalated_at INTEGER, reassigned_from TEXT, dispatch_ack_at INTEGER, agent_ack_at INTEGER, fence_token TEXT, recheck_at INTEGER);
    CREATE TABLE outbox (key TEXT PRIMARY KEY, task_id TEXT NOT NULL, kind TEXT NOT NULL, agent TEXT, payload TEXT, created_at INTEGER NOT NULL,
      tries INTEGER NOT NULL DEFAULT 0, sent_at INTEGER, result TEXT);
    CREATE TABLE tick_cost (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, wall_ms REAL NOT NULL, cpu_us INTEGER NOT NULL, bytes_read INTEGER NOT NULL,
      net_calls INTEGER NOT NULL, model_calls INTEGER NOT NULL, actions INTEGER NOT NULL);
    INSERT INTO assignments (task_id, agent, state, generation, attempt, first_seen_at, assigned_at, next_retry_at, dispatch_ack_at)
      VALUES ('old1', 'PC1', 'PENDING', 1, 1, ${+T0}, ${+T0}, ${+at(5)}, ${+T0}), ('old2', 'PC1', 'PENDING', 1, 1, ${+T0}, ${+T0}, ${+at(5)}, ${+T0});
    INSERT INTO outbox (key, task_id, kind, agent, payload, created_at, tries, sent_at, result) VALUES
      ('notify:old1:g1:PC1:a1', 'old1', 'notify', 'PC1', '{"generation":1,"attempt":1}', ${+T0}, 1, ${+T0}, 'SENT'),
      ('notify:old2:g1:PC1:a1', 'old2', 'notify', 'PC1', '{"generation":1,"attempt":1}', ${+T0}, 1, ${+T0}, 'DRY_RUN');`);
  old.close();
  const l = s.ledger();
  const sent = [];
  const live = liveExecutor({ home: s.home, workerHome: s.home, env: { DISPATCHER_LIVE: '1' }, send: async (a) => { sent.push(a.key); return { ok: true }; } });
  const r = await dispatchTick({ ledger: l, home: s.home, workerHome: s.home, roster: ROSTER, executor: live, now: at(1), readTasks: async () => ({ open: [task('old1'), task('old2')], rows: [] }) });
  assert.notEqual(r.outcome, 'ERROR');
  assert.deepEqual(r.decisions.map((d) => d.type), ['ACK_PENDING', 'ACK_PENDING']);
  assert.deepEqual(sent, ['notify:old2:g1:PC1:a1'], 'the old SENT row is not re-sent; the old dry-run row is delivered');
  assert.deepEqual(l.outbox().map((a) => a.state), ['SENT', 'SENT']);
  assert.equal(l.assignment('old1').moves, 0);
});

// N3 + C2
test('N3/C2: a board claim with a missing, unreadable or far-future claimed_at fails closed (held, no ACK, no notice)', () => {
  const a = { agent: 'PC1', state: 'PENDING', generation: 1, moves: 0, attempt: 1, next_retry_at: +at(5) };
  const r = (o, now = at(10)) => route({ task: task('n3a', o), assignment: a, roster: ROSTER, now });
  for (const claimed_at of [undefined, null, '', 'yesterday', 12345n.toString() + 'x']) {
    assert.equal(r({ claimed_by: PC1, claimed_at }).reason, 'CLAIM_AGE_UNKNOWN', String(claimed_at));
  }
  assert.equal(r({ claimed_by: PC1, claimed_at: '2026-12-04T16:10:00Z' }).reason, 'CLAIM_AGE_UNKNOWN', '1 h in the future: not an ACK');
  assert.equal(r({ claimed_by: PC1, claimed_at: '2026-12-04T15:14:00Z' }).type, 'ACKED', '4 min ahead is within the 5 min skew');
  assert.equal(decide(task('n3b', { claimed_by: PC1 })).reason, 'CLAIM_AGE_UNKNOWN', 'no assignment yet: still not routed');
});

// N4
test('N4: claimAction respects next_try_at (a backed-off action cannot be claimed early)', async (t) => {
  const k = ticker(t);
  const fail = liveExecutor({ home: k.home, workerHome: k.home, env: { DISPATCHER_LIVE: '1' }, send: async () => ({ ok: false }) });
  k.setOpen(task('n4a'));
  await k.run(0, { executor: fail });
  assert.equal(k.ledger.outbox()[0].tries, 1);
  assert.equal(k.ledger.claimAction('notify:n4a:g1:PC1:a1', 'other', at(0.5), 60000), false);
  assert.equal(k.ledger.claimAction('notify:n4a:g1:PC1:a1', 'other', at(1), 60000), true);
});

// N5
test('N5: isolation scans every non-id field, nested objects and arrays included; unreadable shapes fail closed', () => {
  const base = { id: 'n5a', title: 'tidy' };
  for (const extra of [{ labels: [{ name: 'ops' }, { name: 'Formgen' }] }, { description: 'WJG roster' }, { body: 'see SharePoint' }, { notes: ['a', ['b', ['dataverse']]] },
    { summary: 'LOTO' }, { tags: ['x', 'interview prep'] }, { url: 'https://example.com/formgen/9a' }, { meta: { deep: { deeper: { text: 'power automate' } } } }]) {
    assert.equal(isEmployerTask({ ...base, ...extra }), true, JSON.stringify(extra));
  }
  assert.equal(isEmployerTask(base), false);
  assert.equal(isEmployerTask({ id: 'sharepoint1', title: 'tidy' }), false, 'the id itself is not scanned');
  const cyclic = { ...base, meta: {} };
  cyclic.meta.self = cyclic;
  assert.equal(isEmployerTask(cyclic), true, 'cyclic: fail closed');
  let deep = { text: 'x' };
  for (let i = 0; i < 50; i += 1) deep = { deep };
  assert.equal(isEmployerTask({ ...base, deep }), true, 'too deep: fail closed');
});

// N6
test('N6: live mode needs the worker home; the fetch meter restores fetch once and never to null', () => {
  assert.throws(() => liveExecutor({ home: '.', env: { DISPATCHER_LIVE: '1' }, send: async () => true }), /workerHome/);
  const real = globalThis.fetch;
  const restore = instrumentFetch(makeMeter());
  assert.notEqual(globalThis.fetch, real);
  restore();
  restore();
  const again = instrumentFetch(makeMeter());
  const other = instrumentFetch(makeMeter());
  again();
  again(); // a double restore must not remove another meter's wrapper or null out fetch
  assert.notEqual(globalThis.fetch, real, 'the other meter is still counting');
  other();
  assert.equal(globalThis.fetch, real);
});

// Verification nits
test('A1: an empty read while assignments exist skips queued actions (never cancels them) and closes nothing', async (t) => {
  const k = ticker(t);
  const sent = [];
  const notLive = liveExecutor({ home: k.home, workerHome: k.home, env: {}, send: async () => ({ ok: true }) });
  const live = liveExecutor({ home: k.home, workerHome: k.home, env: { DISPATCHER_LIVE: '1' }, send: async (a) => { sent.push(a.key); return { ok: true }; } });
  k.setOpen(task('a1a'));
  await k.run(0, { executor: notLive });
  k.setOpen();
  const r = await k.run(1, { executor: live });
  assert.deepEqual(r.actions, []);
  assert.equal(k.ledger.outbox()[0].state, 'QUEUED');
  assert.equal(k.ledger.assignment('a1a').state, 'PENDING');
  k.setOpen(task('a1a'));
  await k.run(2, { executor: live });
  assert.deepEqual(sent, ['notify:a1a:g1:PC1:a1']);
});

test('A3: isEmployerTask fails closed on anything that is not a task object', () => {
  for (const v of [null, undefined, 'formgen', 42, true]) assert.equal(isEmployerTask(v), true, String(v));
  assert.equal(route({ task: null, roster: ROSTER, now: T0 }).type, 'SKIP');
});
