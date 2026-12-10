import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseWorkerLog, parseAgentActivity, evaluate, run, HEARTBEAT } from '../heartbeat.js';

const T0 = Date.parse('2026-12-10T12:00:00Z');
const at = (min) => new Date(T0 + min * 60000);
const line = (min, event = 'CHECK', extra = {}) => JSON.stringify({ ts: new Date(T0 + min * 60000).toISOString(), event, ...extra });
const logOf = (...l) => `${l.join('\n')}\n`;
const agents = (min) => JSON.stringify({ agents: [{ name: 'Claude Code PC1', last_seen_at: new Date(T0 + min * 60000).toISOString() }, { name: 'Muse' }] });

/** In-memory board: every write recorded; post and task adds deduped like the server where the real one dedupes. */
function fakeBoard({ failOn = [] } = {}) {
  const b = { tasks: {}, posts: [], owner: [], done: [], reopened: [], n: 0, keys: new Map(), anchorTask: new Map() };
  const guard = (w) => { if (failOn.includes(w)) throw new Error(`${w} down`); };
  b.postAnchor = async ({ idempotencyKey }) => { guard('postAnchor'); if (!b.keys.has(idempotencyKey)) b.keys.set(idempotencyKey, `a${++b.n}0000`); return b.keys.get(idempotencyKey); };
  b.addTask = async ({ title, post }) => { guard('addTask'); const id = `t${++b.n}0000`; b.tasks[id] = { id, title, done: false, post }; b.anchorTask.set(post, id); return id; };
  b.findLinkedTask = async (a) => { const id = b.anchorTask.get(a); return id ? { id, title: b.tasks[id].title, done: b.tasks[id].done } : null; };
  b.doneTask = async (id) => { b.tasks[id].done = true; b.done.push(id); };
  b.reopenTask = async (id) => { b.tasks[id].done = false; b.reopened.push(id); };
  b.addPost = async (a) => { b.posts.push(a); };
  b.ownerPost = async ({ key, brief }) => { if (!b.keys.has(key)) { b.keys.set(key, `o${++b.n}0000`); b.owner.push({ key, brief }); } return b.keys.get(key); };
  return b;
}
const env = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-')); return { dir: d, stateFile: path.join(d, 'heartbeat-state.json') }; };
const open = (b) => Object.values(b.tasks).filter((t) => !t.done);
const src = ({ log = logOf(line(-1)), ag = agents(-1) } = {}) => ({ readLog: async () => (typeof log === 'function' ? log() : log), readAgents: async () => (typeof ag === 'function' ? ag() : ag) });
const go = (e, board, min, s) => run({ sources: s, board, stateFile: e.stateFile, now: at(min) });

test('parseWorkerLog: newest CHECK/RUN time and trailing BOARD_READ_FAILED streak', () => {
  const r = parseWorkerLog(logOf(line(-30, 'CHECK'), line(-20, 'TASK_BLOCKED'), line(-10, 'CHECK', { outcome: 'BOARD_READ_FAILED' }), line(-5, 'CHECK', { outcome: 'BOARD_READ_FAILED' })));
  assert.equal(r.lastActivityTs, T0 - 5 * 60000);
  assert.equal(r.boardFailStreak, 2);
  assert.equal(parseWorkerLog(logOf(line(-9, 'CHECK', { outcome: 'BOARD_READ_FAILED' }), line(-5, 'CHECK', { outcome: 'IDLE' }))).boardFailStreak, 0);
  assert.equal(parseWorkerLog('').lastActivityTs, null);
  assert.throws(() => parseWorkerLog('garbage\nmore garbage'), /no readable line/);
});

test('parseAgentActivity: fail closed on unknown shapes', () => {
  assert.equal(parseAgentActivity(agents(-3), 'Claude Code PC1'), T0 - 3 * 60000);
  assert.equal(parseAgentActivity(JSON.stringify({ agents: [{ name: 'Claude Code PC1' }] }), 'Claude Code PC1'), null);
  assert.throws(() => parseAgentActivity('not json', 'Claude Code PC1'), /not JSON/);
  assert.throws(() => parseAgentActivity('{}', 'Claude Code PC1'), /no agents list/);
  assert.throws(() => parseAgentActivity(agents(0), 'Nobody'), /not listed/);
  assert.throws(() => parseAgentActivity(JSON.stringify({ agents: [{ name: 'Claude Code PC1', last_seen_at: 'soon' }] }), 'Claude Code PC1'), /not a time/);
});

test('fresh: both workers active gives no condition and no board write', async () => {
  const e = env(); const b = fakeBoard();
  const r = await go(e, b, 0, src({ log: logOf(line(-9)), ag: agents(-5) }));
  assert.equal(r.ok, true); assert.equal(r.conditions, 0); assert.deepEqual(r.actions, []); assert.equal(b.n, 0);
});

test('stale: PC2 silent > 30 min and PC1 silent > 10 min each make ONE task; thresholds are strict', async () => {
  assert.deepEqual((await evaluate({ sources: src({ log: logOf(line(-30)), ag: agents(-10) }), now: at(0) })).length, 0); // exactly at the limit: not stale
  const e = env(); const b = fakeBoard();
  const r = await go(e, b, 0, src({ log: logOf(line(-31)), ag: agents(-11) }));
  assert.deepEqual(r.actions.map((a) => a.type), ['CREATE', 'CREATE']);
  assert.equal(open(b).length, 2);
  assert.ok(open(b).every((t) => t.title.startsWith('[AUTOFAIL]')));
  assert.equal(b.owner.length, 0); // under 2 h: no owner post
});

test('no duplicate tasks across runs (persisted state), no owner post under 2 h', async () => {
  const e = env(); const b = fakeBoard(); const s = src({ log: logOf(line(-45)), ag: agents(-1) });
  await go(e, b, 0, s); await go(e, b, 3, s); await go(e, b, 6, s);
  assert.equal(open(b).length, 1); assert.equal(Object.keys(b.tasks).length, 1); assert.equal(b.owner.length, 0);
});

test('owner post once, only after 2 h of silence, in plain words', async () => {
  const e = env(); const b = fakeBoard(); const s = src({ log: logOf(line(-125)), ag: agents(-1) });
  const r = await go(e, b, 0, s);
  assert.deepEqual(r.actions.map((a) => a.type), ['CREATE', 'OWNER']);
  await go(e, b, 5, s);
  assert.equal(b.owner.length, 1);
  assert.match(b.owner[0].brief, /silent for more than 2 hours/);
  assert.doesNotMatch(b.owner[0].brief, /worker\.log|CHECK|BOARD_READ/);
});

test('owner post comes later when the task was opened before 2 h', async () => {
  const e = env(); const b = fakeBoard(); const log = logOf(line(-50));
  await go(e, b, 0, src({ log, ag: agents(-1) })); assert.equal(b.owner.length, 0);
  await go(e, b, 75, src({ log, ag: agents(74) })); assert.equal(b.owner.length, 1); // silent 125 min now
});

test('recovery closes the task; silence again within 7 days reopens the SAME task', async () => {
  const e = env(); const b = fakeBoard();
  await go(e, b, 0, src({ log: logOf(line(-45)) }));
  const [id] = Object.keys(b.tasks);
  const r = await go(e, b, 5, src({ log: logOf(line(4)), ag: agents(4) }));
  assert.deepEqual(r.actions.map((a) => a.type), ['CLOSE']); assert.equal(b.tasks[id].done, true);
  await go(e, b, 100, src({ log: logOf(line(4)), ag: agents(99) }));
  assert.equal(b.tasks[id].done, false); assert.deepEqual(b.reopened, [id]); assert.equal(Object.keys(b.tasks).length, 1);
});

test('unreadable log, unparseable log, unreadable agents: alert, never silence', async () => {
  const e1 = env(); const b1 = fakeBoard();
  await go(e1, b1, 0, src({ log: () => { throw new Error('cannot read worker.log: ENOENT'); }, ag: agents(-1) }));
  assert.equal(open(b1).length, 1); assert.match(b1.tasks[open(b1)[0].id].title, /heartbeat unreadable/);
  const e2 = env(); const b2 = fakeBoard();
  await go(e2, b2, 0, src({ log: 'garbage', ag: agents(-1) })); assert.equal(open(b2).length, 1);
  const e3 = env(); const b3 = fakeBoard();
  await go(e3, b3, 0, src({ log: logOf(line(-1)), ag: 'not json' })); assert.equal(open(b3).length, 1);
});

test('empty worker log counts as silent', async () => {
  const e = env(); const b = fakeBoard(); await go(e, b, 0, src({ log: '' })); assert.equal(open(b).length, 1);
});

test('6 BOARD_READ_FAILED checks in a row = one board-unreachable task, even though the worker is active; 5 is not enough', async () => {
  const f = (n) => logOf(...Array.from({ length: n }, (_, i) => line(-n + i, 'CHECK', { outcome: 'BOARD_READ_FAILED' })));
  const e5 = env(); const b5 = fakeBoard(); await go(e5, b5, 0, src({ log: f(5) })); assert.equal(open(b5).length, 0);
  const e = env(); const b = fakeBoard(); await go(e, b, 0, src({ log: f(6) }));
  assert.equal(open(b).length, 1); assert.match(open(b)[0].title, /board unreachable/);
  await go(e, b, 5, src({ log: logOf(line(4, 'CHECK', { outcome: 'IDLE' })) })); // recovers
  assert.equal(open(b).length, 0);
});

test('a lost task-add reply is adopted from its anchor, never duplicated', async () => {
  const e = env(); const b = fakeBoard(); const s = src({ log: logOf(line(-45)) });
  const real = b.addTask; let first = true;
  b.addTask = async (a) => { const id = await real(a); if (first) { first = false; throw new Error('reply lost'); } return id; };
  const r1 = await go(e, b, 0, s); assert.equal(r1.ok, false);
  const r2 = await go(e, b, 5, s);
  assert.equal(Object.keys(b.tasks).length, 1); assert.deepEqual(r2.actions.map((a) => a.type), ['ADOPT']);
});

test('board write failure leaves the condition retried next run', async () => {
  const e = env(); const b = fakeBoard({ failOn: ['postAnchor'] }); const s = src({ log: logOf(line(-45)) });
  const r = await go(e, b, 0, s); assert.equal(r.ok, false); assert.equal(open(b).length, 0);
  b.postAnchor = fakeBoard().postAnchor.bind(b);
  await go(e, b, 5, s); assert.equal(open(b).length, 1);
});

test('dry run writes nothing: no board call, no state file', async () => {
  const e = env(); const b = fakeBoard();
  const r = await run({ sources: src({ log: logOf(line(-45)) }), board: b, stateFile: e.stateFile, now: at(0), dryRun: true });
  assert.equal(r.actions[0].type, 'CREATE'); assert.equal(b.n, 0); assert.equal(fs.existsSync(e.stateFile), false);
});

test('a second concurrent run exits untouched (lock)', async () => {
  const e = env(); const b = fakeBoard();
  fs.writeFileSync(`${e.stateFile}.lock`, JSON.stringify({ token: 'x', at: at(0).toISOString() }));
  fs.utimesSync(`${e.stateFile}.lock`, at(0), at(0)); // a fresh lock relative to the run's clock
  const r = await go(e, b, 0, src({ log: logOf(line(-45)) }));
  assert.equal(r.skipped, 'LOCKED'); assert.equal(b.n, 0);
});

test('task text never carries a secret from log content', async () => {
  const e = env(); const b = fakeBoard();
  await go(e, b, 0, src({ log: () => { throw new Error('bad token=sk_live_ABCDEFGHIJ1234567890'); } }));
  assert.ok(!JSON.stringify(b.tasks).includes('sk_live_ABCDEFGHIJ'));
});

test('CLI: bad label and missing key exit 2; dry run with fixtures works with no key', () => {
  const cli = path.join(import.meta.dirname, '..', 'heartbeat-run.js');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hbcli-'));
  const lg = path.join(d, 'worker.log'); fs.writeFileSync(lg, `${JSON.stringify({ ts: '2020-01-01T00:00:00Z', event: 'CHECK' })}\n`);
  const fx = path.join(d, 'agents.json'); fs.writeFileSync(fx, agents(-1));
  const base = { ...process.env, CROSSWALK_AUTOFAIL_KEY: '' };
  assert.equal(spawnSync('node', [cli, '--label', 'bad label'], { env: base }).status, 2);
  assert.equal(spawnSync('node', [cli, '--dry-run'], { env: base }).status, 2);
  const r = spawnSync('node', [cli, '--dry-run', '--label', 'TEST', '--agents-fixture', fx, '--worker-log', lg, '--state-dir', d, '--now', '2026-12-10T12:00:00Z'], { env: base, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /WOULD CREATE heartbeat-PC2/); assert.equal(fs.existsSync(path.join(d, 'heartbeat-state-TEST.json')), false);
});

test('thresholds are the task\'s: PC2 30 min, PC1 10 min, owner 2 h, 6 failed checks', () => {
  assert.equal(HEARTBEAT.pc2StaleMs, 30 * 60000); assert.equal(HEARTBEAT.pc1StaleMs, 10 * 60000);
  assert.equal(HEARTBEAT.ownerAfterMs, 120 * 60000); assert.equal(HEARTBEAT.boardFailStreak, 6);
});
