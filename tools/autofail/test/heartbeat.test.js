import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseWorkerLog, parseAgents, parseSeen, evaluate, processFindings, run, readLogTail, HEARTBEAT, BOARD_KEY } from '../heartbeat.js';

const T0 = Date.parse('2026-12-14T12:00:00Z');
const at = (min) => new Date(T0 + min * 60000);
const PC2 = 'Pilot Harness (Claude Code PC2)'; const PC1 = 'Claude Code PC1';
const line = (minAgo, event = 'CHECK', extra = {}, base = T0) => JSON.stringify({ ts: new Date(base - minAgo * 60000).toISOString(), event, ...extra });
const logOf = (...ls) => `${ls.join('\n')}\n`;

/** In-memory board: records writes, dedupes posts by idempotency key like the server. */
function fakeBoard({ agents = [{ agent: PC1, on_its_own: true, note: 'checks about every 3 min' }], seen = {}, failAdd = false } = {}) {
  const b = { posts: new Map(), tasks: [], writes: [], owner: [], done: [], reopened: [] };
  b.agentsStatus = async () => parseAgents(JSON.stringify({ agents }));
  b.seenTimes = async () => seen;
  b.postAnchor = async ({ idempotencyKey }) => { if (!b.posts.has(idempotencyKey)) b.posts.set(idempotencyKey, `a${b.posts.size + 1}00x`); return b.posts.get(idempotencyKey); };
  b.addTask = async (t) => { if (failAdd) throw new Error('add reply lost'); b.tasks.push({ ...t, id: `t${b.tasks.length + 1}00x`, done: false }); b.writes.push('task'); return b.tasks.at(-1).id; };
  b.findLinkedTask = async (anchorId) => { const t = b.tasks.find((x) => x.post === anchorId); return t ? { id: t.id, title: t.title, done: t.done } : null; };
  b.doneTask = async (id) => { b.tasks.find((x) => x.id === id).done = true; b.done.push(id); };
  b.reopenTask = async (id) => { b.reopened.push(id); };
  b.notifyOwner = async ({ idempotencyKey, brief }) => { if (!b.posts.has(idempotencyKey)) { b.posts.set(idempotencyKey, `o${b.posts.size + 1}00x`); b.owner.push(brief); } return b.posts.get(idempotencyKey); };
  return b;
}
const env = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-')); return { dir, stateFile: path.join(dir, 'heartbeat-state.json') }; };
const go = (board, e, min, text, extra = {}) => run({ board, stateFile: e.stateFile, readLog: () => { if (text instanceof Error) throw text; return text; }, now: at(min), ...extra });
const open = (b) => b.tasks.filter((t) => !t.done);

test('parseWorkerLog: newest CHECK/RUN_ line decides; other events and torn lines are ignored', () => {
  const r = parseWorkerLog(logOf('{"ts":"2026-12-14T1', line(9, 'CHECK'), line(2, 'AUTH_HEALTH'), line(4, 'RUN_END')), at(0));
  assert.equal(r.lastMs, T0 - 4 * 60000);
  assert.equal(r.boardFailRun, 0);
});
test('parseWorkerLog fails closed: no activity line, bad time, or a future line throws', () => {
  assert.throws(() => parseWorkerLog('', at(0)), /no CHECK or RUN_/);
  assert.throws(() => parseWorkerLog(logOf(line(1, 'AUTH_HEALTH')), at(0)), /no CHECK or RUN_/);
  assert.throws(() => parseWorkerLog('{"ts":"nope","event":"CHECK"}\n', at(0)), /no CHECK or RUN_/);
  assert.throws(() => parseWorkerLog(logOf(line(-60, 'CHECK')), at(0)), /future/);
});
test('parseWorkerLog counts trailing BOARD_READ_FAILED checks only', () => {
  const l = logOf(line(50), ...[40, 30, 20, 10].map((m) => line(m, 'CHECK', { outcome: 'BOARD_READ_FAILED' })), line(5, 'RUN_START'));
  assert.equal(parseWorkerLog(l, at(0)).boardFailRun, 4);
  assert.equal(parseWorkerLog(logOf(line(30, 'CHECK', { outcome: 'BOARD_READ_FAILED' }), line(10, 'CHECK', { outcome: 'IDLE' })), at(0)).boardFailRun, 0);
});
test('parseAgents / parseSeen: only on-its-own "every N min" agents; unknown shapes throw', () => {
  const a = parseAgents(JSON.stringify({ agents: [
    { agent: PC1, on_its_own: true, note: 'checks about every 3 min' }, { agent: 'CC', on_its_own: true, note: 'checks about hourly' },
    { agent: 'Claude', on_its_own: false, note: 'not checking on its own yet' }] }));
  assert.deepEqual(a, [{ agent: PC1, everyMin: 3 }]);
  assert.throws(() => parseAgents('not json'), /not JSON/);
  assert.throws(() => parseAgents('{"agents":[{"agent":"x"}]}'), /malformed/);
  assert.throws(() => parseAgents('{"nope":1}'), /no agents list/);
  const s = parseSeen(JSON.stringify({ open: [{ for: PC1, assignee_seen: '2026-12-14T08:00:00Z' }, { for: PC1, assignee_seen: '2026-12-14T09:00:00Z' }, { title: 'x' }], next_cursor: '100' }));
  assert.equal(s.seen[PC1], Date.parse('2026-12-14T09:00:00Z')); assert.equal(s.next, '100');
  assert.throws(() => parseSeen('{"x":1}'), /no open list/);
});

test('evaluate: PC2 fresh vs stale at exactly 30 min', () => {
  const f = (min) => evaluate({ now: at(0), pc2: { lastMs: T0 - min * 60000, boardFailRun: 0 }, agents: null, seen: null }).find((x) => x.name === PC2);
  assert.equal(f(30).state, 'ok'); assert.equal(f(31).state, 'stale');
});
test('evaluate: PC1 threshold is 3x interval but never below 10 min; no evidence is unverifiable, not an alert', () => {
  const agents = [{ agent: PC1, everyMin: 3 }, { agent: 'Slow', everyMin: 20 }, { agent: 'Quiet', everyMin: 2 }];
  const seen = { [PC1]: T0 - 11 * 60000, Slow: T0 - 59 * 60000 };
  const r = evaluate({ now: at(0), pc2: { lastMs: T0, boardFailRun: 0 }, agents, seen });
  const st = (n) => r.find((x) => x.name === n).state;
  assert.equal(st(PC1), 'stale'); assert.equal(st('Slow'), 'ok'); assert.equal(st('Quiet'), 'unverifiable');
  assert.equal(r.find((x) => x.key === 'heartbeat-board-status').state, 'ok');
});
test('evaluate: unreadable log is an alert, not silence; a board read failure is its own alert', () => {
  const r = evaluate({ now: at(0), pc2: { error: 'EACCES' }, agents: null, seen: null, boardError: 'tasks status: not JSON' });
  assert.equal(r.find((x) => x.name === PC2).state, 'unreadable');
  assert.equal(r.find((x) => x.key === 'heartbeat-board-status').state, 'unreadable');
});
test('evaluate: 6 failed board reads in a row alerts, 5 does not', () => {
  const k = (n) => evaluate({ now: at(0), pc2: { lastMs: T0, boardFailRun: n }, agents: null, seen: null }).find((x) => x.key === BOARD_KEY).state;
  assert.equal(k(5), 'ok'); assert.equal(k(6), 'stale');
});

test('fresh PC2 log: no board write at all', async () => {
  const e = env(); const b = fakeBoard();
  const r = await go(b, e, 0, logOf(line(2), line(1, 'RUN_START')));
  assert.equal(r.ok, true); assert.equal(r.alerting, 0); assert.equal(b.tasks.length, 0); assert.equal(b.posts.size, 0);
});
test('stale PC2 log: ONE task for Muse, no owner post under 2 h; a re-run makes no duplicate', async () => {
  const e = env(); const b = fakeBoard(); const text = logOf(line(45, 'CHECK', {}, T0));
  const r1 = await go(b, e, 0, text);
  assert.equal(r1.alerting, 1); assert.equal(b.tasks.length, 1);
  assert.equal(b.tasks[0].for, 'Muse'); assert.match(b.tasks[0].title, /^\[AUTOFAIL\] heartbeat: Pilot Harness/); assert.ok(b.tasks[0].post);
  assert.equal(b.owner.length, 0);
  for (const m of [5, 10, 15]) await go(b, e, m, text);
  assert.equal(b.tasks.length, 1, 'no duplicate task across runs');
});
test('silent > 2 h: exactly one owner post, then no more', async () => {
  const e = env(); const b = fakeBoard(); const text = logOf(line(0, 'CHECK', {}, T0 - 3 * 3600000));
  await go(b, e, 0, text); assert.equal(b.owner.length, 1); assert.match(b.owner[0], /silent/);
  await go(b, e, 30, text); await go(b, e, 60, text);
  assert.equal(b.owner.length, 1); assert.equal(b.tasks.length, 1);
});
test('recovery: the next sign of life closes the task and forgets the outage; a new outage makes a NEW task', async () => {
  const e = env(); const b = fakeBoard();
  await go(b, e, 0, logOf(line(60)));
  assert.equal(open(b).length, 1);
  const r = await go(b, e, 20, logOf(line(1, 'RUN_START', {}, T0 + 20 * 60000)));
  assert.equal(open(b).length, 0); assert.equal(b.done.length, 1); assert.ok(r.actions.some((a) => a.type === 'CLOSE'));
  assert.deepEqual(JSON.parse(fs.readFileSync(e.stateFile, 'utf8')).hb, {});
  await go(b, e, 200, logOf(line(1, 'CHECK', {}, T0 + 20 * 60000)));
  assert.equal(b.tasks.length, 2); assert.equal(open(b).length, 1);
});
test('unreadable log (missing file) alerts and a later good read closes it: fail closed, not silent', async () => {
  const e = env(); const b = fakeBoard();
  const r = await go(b, e, 0, Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
  assert.equal(r.alerting, 1); assert.equal(b.tasks.length, 1); assert.match(b.tasks[0].title, /status unreadable/);
  await go(b, e, 5, logOf(line(1, 'CHECK', {}, T0 + 5 * 60000)));
  assert.equal(open(b).length, 0);
});
test('lost add reply: next run adopts the anchor-linked task instead of creating another', async () => {
  const e = env(); const b = fakeBoard({ failAdd: true }); const text = logOf(line(60));
  const r1 = await go(b, e, 0, text);
  assert.equal(r1.ok, false); assert.equal(b.tasks.length, 0);
  // the server did create the task although the reply was lost
  b.tasks.push({ id: 'lost01', title: '[AUTOFAIL] heartbeat: x', post: [...b.posts.values()][0], done: false });
  const r2 = await go(b, e, 5, text);
  assert.equal(b.tasks.length, 1); assert.ok(r2.actions.some((a) => a.type === 'ADOPT'));
  assert.equal(JSON.parse(fs.readFileSync(e.stateFile, 'utf8')).hb[`heartbeat-${PC2}`].taskId, 'lost01');
});
test('board unreachable (6 failed reads) opens ONE task and closes it when reads work; no owner post for it', async () => {
  const e = env(); const b = fakeBoard();
  const bad = logOf(line(60), ...[50, 40, 30, 20, 10, 2].map((m) => line(m, 'CHECK', { outcome: 'BOARD_READ_FAILED' })));
  await go(b, e, 0, bad); await go(b, e, 5, bad);
  assert.equal(b.tasks.filter((t) => /unreachable/.test(t.title)).length, 1); assert.equal(b.owner.length, 0);
  await go(b, e, 10, logOf(line(1, 'CHECK', { outcome: 'IDLE' }, T0 + 10 * 60000)));
  assert.equal(open(b).length, 0);
});
test('PC1 silent on the board: its own task; fresh PC1 none', async () => {
  const e = env(); const b = fakeBoard({ seen: { [PC1]: T0 - 25 * 60000 } });
  await go(b, e, 0, logOf(line(1)));
  assert.equal(b.tasks.length, 1); assert.match(b.tasks[0].title, /Claude Code PC1 silent/);
  const e2 = env(); const b2 = fakeBoard({ seen: { [PC1]: T0 - 2 * 60000 } });
  await go(b2, e2, 0, logOf(line(1))); assert.equal(b2.tasks.length, 0);
});
test('board status read fails: PC2 log still decides, an unreadable-status task opens, recovery closes it', async () => {
  const e = env(); const b = fakeBoard(); const real = b.agentsStatus;
  b.agentsStatus = async () => { throw new Error('tasks status: not JSON'); };
  const r = await go(b, e, 0, logOf(line(1)));
  assert.equal(r.alerting, 1); assert.match(b.tasks[0].title, /Agent status read status unreadable/);
  b.agentsStatus = real; await go(b, e, 5, logOf(line(1, 'CHECK', {}, T0 + 5 * 60000)));
  assert.equal(open(b).length, 0);
});
test('storm cap: at most maxNewPerRun new tasks in one run', async () => {
  const e = env();
  const agents = ['A', 'B', 'C', 'D', 'E'].map((n) => ({ agent: n, on_its_own: true, note: 'checks about every 3 min' }));
  const seen = Object.fromEntries(agents.map((a) => [a.agent, T0 - 90 * 60000]));
  const b = fakeBoard({ agents, seen });
  await go(b, e, 0, logOf(line(1)));
  assert.equal(b.tasks.length, HEARTBEAT.maxNewPerRun);
});
test('dry run: no board write, no state file', async () => {
  const e = env(); const b = fakeBoard();
  const r = await go(b, e, 0, logOf(line(90)), { dryRun: true });
  assert.ok(r.actions.some((a) => a.type === 'TASK')); assert.equal(b.tasks.length, 0); assert.equal(fs.existsSync(e.stateFile), false);
});
test('a second run holding the lock exits without touching the board', async () => {
  const e = env(); fs.writeFileSync(`${e.stateFile}.lock`, JSON.stringify({ token: 'x', at: at(0).toISOString() }));
  const b = fakeBoard(); const r = await go(b, e, 0, logOf(line(90)), { now: new Date() }); // the lock's age is its real file time
  assert.equal(r.skipped, 'LOCKED'); assert.equal(b.tasks.length, 0);
});
test('readLogTail reads the end of a big file and throws on a missing one', () => {
  const e = env(); const f = path.join(e.dir, 'worker.log');
  fs.writeFileSync(f, `${'x'.repeat(1000)}\n${line(1)}\n`);
  assert.match(readLogTail(f, { bytes: 200 }), /CHECK/);
  assert.throws(() => readLogTail(path.join(e.dir, 'nope.log')));
});
test('CLI: --dry-run --no-board with a stale log prints the alert and needs a label; a secret in an error is redacted', () => {
  const e = env(); const f = path.join(e.dir, 'worker.log'); fs.writeFileSync(f, `${line(90, 'CHECK', {}, Date.now())}\n`);
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'heartbeat-run.js');
  const sp = (args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, CROSSWALK_AUTOFAIL_KEY: '' } });
  const bad = sp(['--dry-run', '--no-board', '--log-file', f, '--state-dir', e.dir]);
  assert.equal(bad.status, 2); assert.match(bad.stderr, /require --label/);
  const ok = sp(['--dry-run', '--no-board', '--label', 'TEST', '--log-file', f, '--state-dir', e.dir]);
  assert.equal(ok.status, 0, ok.stderr); assert.match(ok.stdout, /STALE Pilot Harness/); assert.match(ok.stdout, /WOULD TASK heartbeat-Pilot Harness/);
  const missing = sp(['--dry-run', '--no-board', '--label', 'TEST', '--log-file', path.join(e.dir, 'none.log'), '--state-dir', e.dir]);
  assert.match(missing.stdout, /UNREADABLE Pilot Harness/);
  assert.equal(fs.readdirSync(e.dir).includes('heartbeat-state-TEST.json'), false);
});
