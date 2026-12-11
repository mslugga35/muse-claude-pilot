import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  parseWorkerLog, readWorkerLog, parseAgentsStatus, observePc2, observeBoard, observePc1, heartbeatSweep, run, HB, resolveHeartbeatStateFile,
} from '../heartbeat.js';

const T0 = Date.parse('2026-12-11T15:00:00Z');
const at = (min) => new Date(T0 + min * 60000);
const line = (min, event = 'CHECK', extra = {}) => JSON.stringify({ ts: new Date(T0 + min * 60000).toISOString(), event, ...extra });
const logOf = (...ls) => ls.join('\n');

function fakeBoard() {
  const b = { tasks: [], posts: [], owner: [], done: [], reopened: [], n: 0, anchors: new Map(), failAdd: false, lostReply: false, failOpen: false, ownerKeys: new Map() };
  b.postAnchor = async ({ idempotencyKey }) => { if (!b.anchors.has(idempotencyKey)) b.anchors.set(idempotencyKey, `an${b.anchors.size + 1}`); return b.anchors.get(idempotencyKey); };
  b.addTask = async (t) => {
    if (b.failAdd) throw new Error('board down');
    b.n += 1; b.tasks.push({ ...t, id: `tk${b.n}` });
    if (b.lostReply) throw new Error('reply lost');
    return `tk${b.n}`;
  };
  b.findLinkedTask = async (anchorId) => {
    if (b.failOpen) throw new Error('open failed');
    const t = b.tasks.find((x) => x.post === anchorId);
    return t ? { id: t.id, title: t.title, done: b.done.some((d) => d.id === t.id) && !b.reopened.includes(t.id) } : null;
  };
  b.addPost = async (p) => { b.posts.push(p); };
  b.doneTask = async (id, note) => { b.done.push({ id, note }); };
  b.reopenTask = async (id) => { b.reopened.push(id); };
  b.ownerPost = async (p) => { if (!b.ownerKeys.has(p.key)) { b.ownerKeys.set(p.key, `ow${b.ownerKeys.size + 1}`); b.owner.push(p); } return b.ownerKeys.get(p.key); };
  return b;
}
const obsOf = (text, min) => { const l = parseWorkerLog(text, at(min)); return [observePc2(l, at(min)), observeBoard(l)]; };
const sweep = (text, min, state, board) => heartbeatSweep({ observations: obsOf(text, min), state, board, now: at(min) });
const types = (r) => r.actions.map((a) => `${a.type}:${a.key}`);

test('worker log: last CHECK/RUN_* line wins; bad lines and future lines never count as activity', () => {
  const l = parseWorkerLog(logOf(line(-50), 'garbage', line(-20, 'RUN_START'), line(-5, 'OTHER_EVENT'), line(120, 'CHECK')), at(0));
  assert.equal(l.lastTs, T0 - 20 * 60000);
  assert.equal(l.bad, 1);
  assert.equal(parseWorkerLog('', at(0)).lastTs, null);
  assert.equal(parseWorkerLog(JSON.stringify({ ts: 'nope', event: 'CHECK' }), at(0)).lastTs, null);
});

test('stale / fresh thresholds: 30 minutes for PC2', () => {
  assert.equal(observePc2(parseWorkerLog(line(-29), at(0)), at(0)).stale, false);
  assert.equal(observePc2(parseWorkerLog(line(-31), at(0)), at(0)).stale, true);
  assert.equal(observePc2(parseWorkerLog('', at(0)), at(0)).stale, true); // empty log = no evidence = alert, never silence
});

test('unreadable log fails closed: lastTs null, so the caller alerts', () => {
  const r = readWorkerLog(path.join(os.tmpdir(), 'no-such-dir', 'worker.log'), at(0));
  assert.equal(r.lastTs, null);
  assert.match(r.error, /unreadable/);
  assert.equal(observePc2(r, at(0)).stale, true);
  const big = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-'));
  const f = path.join(big, 'w.log'); fs.writeFileSync(f, line(-1));
  assert.equal(readWorkerLog(f, at(0), { ...fs, statSync: () => ({ size: HB.maxLogBytes + 1 }) }).lastTs, null);
});

test('board read failures: 6 in a row trigger; one success in between resets', () => {
  const fails = (n) => Array.from({ length: n }, (_, i) => line(-n + i, 'CHECK', { outcome: 'BOARD_READ_FAILED' }));
  assert.equal(observeBoard(parseWorkerLog(logOf(...fails(5)), at(0))).stale, false);
  assert.equal(observeBoard(parseWorkerLog(logOf(...fails(6)), at(0))).stale, true);
  assert.equal(observeBoard(parseWorkerLog(logOf(...fails(6), line(0, 'CHECK', { outcome: 'QUEUE_EMPTY' })), at(1))).stale, false);
  assert.equal(observeBoard(parseWorkerLog(logOf(...fails(6), line(0, 'RUN_START')), at(1))).stale, false);
});

test('parseAgentsStatus reads the real tasks status shape and fails closed on anything else', () => {
  const text = JSON.stringify({ agents: [{ agent: 'Claude Code PC1', on_its_own: true, note: 'checks about every 2 min', open: 0 }, { agent: 'Claude', on_its_own: false, note: 'not checking on its own yet' }] });
  assert.deepEqual(parseAgentsStatus(text, 'Claude Code PC1'), { present: true, onItsOwn: true, intervalMin: 2 });
  assert.deepEqual(parseAgentsStatus(text, 'Claude'), { present: true, onItsOwn: false, intervalMin: null });
  assert.equal(parseAgentsStatus(text, 'Nobody').present, false);
  assert.throws(() => parseAgentsStatus('not json', 'x'), /not JSON/);
  assert.throws(() => parseAgentsStatus('{"kind":"status"}', 'x'), /no agents list/);
  assert.equal(observePc1({ present: true, onItsOwn: true, intervalMin: 2 }).stale, false);
  assert.equal(observePc1({ present: true, onItsOwn: true, intervalMin: 15 }).stale, true);
  assert.equal(observePc1({ present: true, onItsOwn: false, intervalMin: null }).stale, true);
  assert.equal(observePc1({ present: false, onItsOwn: false, intervalMin: null }).stale, true);
});

test('stale worker: ONE task for Muse, no owner post before 2 h, no duplicate across runs', async () => {
  const st = {}; const b = fakeBoard(); const text = line(-40);
  const r1 = await sweep(text, 0, st, b);
  assert.deepEqual(types(r1), ['CREATE:pc2']);
  assert.equal(b.tasks.length, 1);
  assert.equal(b.tasks[0].for, 'Muse');
  assert.match(b.tasks[0].title, /^\[AUTOFAIL\]\[HEARTBEAT\] PC2 worker silent/);
  assert.equal(b.owner.length, 0);
  const r2 = await sweep(text, 5, st, b);
  const r3 = await sweep(text, 10, st, b);
  assert.deepEqual([...r2.actions, ...r3.actions], []);
  assert.equal(b.tasks.length, 1);
});

test('owner post only when silent > 2 h, exactly once', async () => {
  const st = {}; const b = fakeBoard(); const text = line(0);
  await sweep(text, 125, st, b);  // silent 125 min
  assert.equal(b.owner.length, 1);
  assert.match(b.owner[0].brief, /\?/);
  await sweep(text, 130, st, b);
  await sweep(text, 400, st, b);
  assert.equal(b.owner.length, 1);
  assert.equal(b.tasks.length, 1);
});

test('recovery closes the task on the next active check, and a later stall reopens the SAME task', async () => {
  const st = {}; const b = fakeBoard();
  await sweep(line(-40), 0, st, b);
  const r = await sweep(logOf(line(-40), line(3)), 5, st, b);
  assert.deepEqual(types(r), ['CLOSE:pc2']);
  assert.match(b.done[0].note, /^auto-closed/);
  assert.equal(st.heartbeat.pc2.taskId, undefined);
  const r2 = await sweep(logOf(line(3)), 50, st, b); // silent again 47 min later
  assert.deepEqual(types(r2), ['REOPEN:pc2']);
  assert.deepEqual(b.reopened, ['tk1']);
  assert.equal(b.tasks.length, 1); // flapping never makes a second task
});

test('a stall after the 7-day reopen window is a NEW outage with a new task', async () => {
  const st = {}; const b = fakeBoard();
  await sweep(line(-40), 0, st, b);
  await sweep(line(3), 5, st, b);
  const r = await sweep(line(8 * 24 * 60), 8 * 24 * 60 + 60, st, b);
  assert.deepEqual(types(r), ['CREATE:pc2']);
  assert.equal(b.tasks.length, 2);
});

test('lost task-add reply: next run adopts the task through the anchor post, never duplicates', async () => {
  const st = {}; const b = fakeBoard(); b.lostReply = true;
  const r1 = await sweep(line(-40), 0, st, b);
  assert.equal(r1.errors.length, 1);
  assert.equal(b.tasks.length, 1);
  b.lostReply = false;
  const r2 = await sweep(line(-40), 5, st, b);
  assert.deepEqual(types(r2), ['ADOPT:pc2']);
  assert.equal(b.tasks.length, 1);
});

test('board down on create: error reported, state stays pending, nothing duplicated when it returns', async () => {
  const st = {}; const b = fakeBoard(); b.failAdd = true;
  const r1 = await sweep(line(-40), 0, st, b);
  assert.equal(r1.errors.length, 1);
  b.failAdd = false;
  const r2 = await sweep(line(-40), 5, st, b);
  assert.deepEqual(types(r2), ['CREATE:pc2']);
  assert.equal(b.tasks.length, 1);
  assert.equal(b.anchors.size, 1); // the anchor post idempotency key is reused
});

test('an unreadable anchor never creates a second task', async () => {
  const st = {}; const b = fakeBoard(); b.lostReply = true;
  await sweep(line(-40), 0, st, b);
  b.lostReply = false; b.failOpen = true;
  const r = await sweep(line(-40), 5, st, b);
  assert.equal(r.errors.length, 1);
  assert.equal(b.tasks.length, 1);
});

test('board unreachable (6 failed reads) gets its own task, separate from the worker', async () => {
  const st = {}; const b = fakeBoard();
  const text = logOf(...Array.from({ length: 6 }, (_, i) => line(-6 + i, 'CHECK', { outcome: 'BOARD_READ_FAILED' })));
  const r = await sweep(text, 0, st, b);
  assert.deepEqual(types(r), ['CREATE:board']);
  assert.match(b.tasks[0].title, /board reads failing/);
});

test('secrets in the evidence line are redacted before they reach the board', async () => {
  const st = {}; const b = fakeBoard();
  const o = [{ key: 'pc2', stale: true, silentSince: null, reason: `log unreadable token=${['sk', 'live', 'abcdefghijklmnop'].join('_')}` }];
  await heartbeatSweep({ observations: o, state: st, board: b, now: at(0) });
  assert.doesNotMatch(b.tasks[0].details, /abcdefghijklmnop/);
});

test('label keeps test titles, tags and keys apart from production', async () => {
  const st = {}; const b = fakeBoard();
  await heartbeatSweep({ observations: obsOf(line(-40), 0), state: st, board: b, now: at(0), label: 'TEST' });
  assert.match(b.tasks[0].title, /^\[AUTOFAIL\]\[TEST\]\[HEARTBEAT\]/);
  assert.throws(() => resolveHeartbeatStateFile({ label: '../x' }), /bad label/);
});

test('run(): state file, lock, dry run writes nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-'));
  const stateFile = path.join(dir, 'heartbeat-state.json'); const b = fakeBoard();
  const readLog = () => parseWorkerLog(line(-40), at(0));
  const dry = await run({ board: b, readLog, stateFile, now: at(0), dryRun: true });
  assert.ok(dry.ok); assert.equal(b.tasks.length, 0); assert.equal(fs.existsSync(stateFile), false);
  assert.deepEqual(dry.actions.map((a) => a.type), ['CREATE']);
  const real = await run({ board: b, readLog, stateFile, now: at(0) });
  assert.ok(real.ok); assert.equal(b.tasks.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).heartbeat.pc2.taskId, 'tk1');
  fs.writeFileSync(`${stateFile}.lock`, JSON.stringify({ token: 'x', at: at(0).toISOString() }));
  const locked = await run({ board: b, readLog, stateFile, now: at(1) });
  assert.equal(locked.skipped, 'LOCKED');
});

test('run(): unreadable tasks status adds no PC1 verdict (no alert, no close) and reports an error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-'));
  const b = fakeBoard();
  const r = await run({ board: b, readLog: () => parseWorkerLog(line(-1), at(0)), readStatus: async () => parseAgentsStatus('garbage', 'Claude Code PC1'), stateFile: path.join(dir, 's.json'), now: at(0) });
  assert.equal(r.ok, false); assert.equal(b.tasks.length, 0);
  assert.match(r.errors[0], /^pc1 status/);
});

test('CLI dry run on a stale log prints WOULD CREATE and touches nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-'));
  const log = path.join(dir, 'worker.log'); fs.writeFileSync(log, `${line(-90)}\n`);
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'heartbeat-run.js');
  const r = spawnSync(process.execPath, [cli, '--dry-run', '--label', 'TEST', '--now', at(0).toISOString(), '--worker-log', log, '--state-dir', dir], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /STALE PC2 worker/);
  assert.match(r.stdout, /WOULD CREATE pc2/);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['worker.log']);
  const bad = spawnSync(process.execPath, [cli, '--now', at(0).toISOString()], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(bad.status, 2);
});
