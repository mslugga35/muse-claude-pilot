// Shadow-run entry point (tick.js): one tick, dry run unless live is explicitly enabled, no secrets in output.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { main, loadRoster, DEFAULT_ROSTER, boardKey, etDayStart } from '../tick.js';

const T0 = new Date('2026-12-04T15:00:00Z');
const SECRET = 'cwk_SECRET_do_not_print_0123456789';
const task = (id, o = {}) => ({ id, status: 'open', for: 'Claude Code PC1', by: 'you', via: 'Muse', title: `task ${id}`, created_at: '2026-12-04T14:58:00Z', ...o });

function sandbox(t) {
  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'tick-'));
  t.after(() => fs.rmSync(local, { recursive: true, force: true }));
  const lines = [];
  const home = path.join(local, 'muse-dispatcher');
  const workerHome = path.join(local, 'muse-ops-worker');
  fs.mkdirSync(workerHome, { recursive: true });
  const run = (o = {}) => main({ env: { LOCALAPPDATA: local, CROSSWALK_POLLER_KEY: SECRET, ...o.env }, argv: o.argv || [], now: o.now || T0,
    readTasks: o.readTasks || (async () => ({ open: [task('tk1')], rows: [] })), send: o.send || null, log: (s) => lines.push(s) });
  return { local, home, workerHome, lines, run };
}

test('the sample roster has Muse, Claude Code PC1, Claude Code PC2 and the PC2 worker; PC2 liveness comes from the worker state file', (t) => {
  const doc = JSON.parse(fs.readFileSync(DEFAULT_ROSTER, 'utf8'));
  assert.deepEqual(doc.agents.map((a) => a.label), ['Muse', 'Claude Code PC1', 'Claude Code PC2', 'Pilot Harness (Claude Code PC2)']);
  const s = sandbox(t);
  fs.writeFileSync(path.join(s.workerHome, 'state.json'), '{}');
  const r = loadRoster(DEFAULT_ROSTER, { workerHome: s.workerHome });
  assert.deepEqual(r.map((a) => [a.name, a.class, a.wakeable]), [['Muse', 'muse', true], ['PC1', 'claude', false], ['PC2', 'claude', false]]);
  assert.ok(Number.isFinite(r[2].lastSeenAt) && r[1].lastSeenAt === null);
  const bom = path.join(s.local, 'bom.json');
  fs.writeFileSync(bom, `${String.fromCharCode(0xfeff)}${fs.readFileSync(DEFAULT_ROSTER, 'utf8')}`); // as Windows editors save it
  assert.equal(loadRoster(bom).length, 3);
  const bad = path.join(s.local, 'bad.json');
  for (const agents of [[{ label: 'x', agent: 'PC3', class: 'claude', machine: null }], [{ label: 'x', agent: 'Muse', class: 'claude', machine: null }], []]) {
    fs.writeFileSync(bad, JSON.stringify({ agents }));
    assert.throws(() => loadRoster(bad), /roster/);
  }
});

test('one tick: dry run by default, writes only under LOCALAPPDATA\\muse-dispatcher, logs a summary line and a daily scorecard', async (t) => {
  const s = sandbox(t);
  const sent = [];
  const out = await s.run({ send: async (a) => { sent.push(a); return { ok: true }; } });
  assert.equal(out.mode, 'dry-run');
  assert.equal(out.outcome, 'ROUTED');
  assert.deepEqual(out.decisions, { ASSIGN: 1 });
  assert.deepEqual(out.actions, { DRY_RUN: 1 });
  assert.ok(Number.isInteger(out.ms));
  assert.deepEqual(sent, [], 'nothing sent without DISPATCHER_LIVE=1');
  assert.deepEqual(fs.readdirSync(s.local).sort(), ['muse-dispatcher', 'muse-ops-worker']);
  assert.deepEqual(fs.readdirSync(s.workerHome), [], 'the worker folder is never written');
  const files = fs.readdirSync(s.home).sort();
  assert.deepEqual(files, ['dispatch.db', `scorecard-${etDayStart(T0).date}.json`, 'ticks.log']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.home, 'ticks.log'), 'utf8').trim()).outcome, 'ROUTED');
  const card = JSON.parse(fs.readFileSync(path.join(s.home, `scorecard-${etDayStart(T0).date}.json`), 'utf8'));
  assert.equal(card.date, '2026-12-04');
  assert.equal(card.ticks, 1);
  assert.equal(card.events.DISPATCH_ACK, 1);
  assert.equal(card.idleCost.modelCalls, 0);
  assert.ok(card.notMeasured.includes('lostTasks'));
  assert.equal(etDayStart(T0).from, Date.parse('2026-12-04T05:00:00Z'), 'ET midnight in December is 05:00Z');
});

test('live mode is reachable only with DISPATCHER_LIVE=1 and a sender, and is refused while STOP or PAUSE exists', async (t) => {
  const s = sandbox(t);
  const sent = [];
  const send = async (a) => { sent.push(a.key); return { ok: true }; };
  for (const v of [undefined, '', '0', 'true', 'yes', ' 1']) {
    assert.equal((await s.run({ env: { DISPATCHER_LIVE: v }, send })).mode, 'dry-run', String(v));
  }
  assert.equal((await s.run({ env: { DISPATCHER_LIVE: '1' } })).mode, 'dry-run (live requested; no sender in stage 3)', 'the CLI as shipped has no sender');
  assert.deepEqual(sent, []);
  fs.writeFileSync(path.join(s.home, 'STOP'), '');
  const stopped = await s.run({ env: { DISPATCHER_LIVE: '1' }, send });
  assert.deepEqual([stopped.mode, stopped.outcome], ['live', 'STOP_FLAG']);
  fs.rmSync(path.join(s.home, 'STOP'));
  fs.writeFileSync(path.join(s.workerHome, 'PAUSE'), '');
  assert.equal((await s.run({ env: { DISPATCHER_LIVE: '1' }, send })).outcome, 'PAUSED');
  assert.deepEqual(sent, [], 'refused under STOP and PAUSE');
  fs.rmSync(path.join(s.workerHome, 'PAUSE'));
  const live = await s.run({ env: { DISPATCHER_LIVE: '1' }, send, now: new Date(+T0 + 60000) });
  assert.equal(live.mode, 'live');
  assert.equal(sent.length, 1, 'with DISPATCHER_LIVE=1, a sender and no flags it does send (the fake sender here)');
});

test('the board key never appears in any output, and a key file inside the repo is refused', async (t) => {
  const s = sandbox(t);
  await s.run();
  await s.run({ readTasks: async () => { throw new Error(`401 for key ${SECRET}`); } });
  await s.run({ argv: ['--roster', path.join(s.local, 'missing.json')] });
  const everything = [...s.lines, ...fs.readdirSync(s.home).filter((f) => !f.endsWith('.db')).map((f) => fs.readFileSync(path.join(s.home, f), 'utf8'))].join('\n');
  assert.ok(!everything.includes(SECRET));
  assert.equal(JSON.parse(s.lines[1]).outcome, 'BOARD_READ_FAILED');
  assert.equal(JSON.parse(s.lines[2]).outcome, 'CONFIG_ERROR');
  const repoFile = fileURLToPath(new URL('../roster.json', import.meta.url));
  assert.throws(() => boardKey({ CROSSWALK_POLLER_KEY_FILE: repoFile }), /outside the repo/);
  const outside = path.join(s.local, 'key.txt');
  fs.writeFileSync(outside, `${SECRET}\n`);
  assert.equal(boardKey({ CROSSWALK_POLLER_KEY_FILE: outside }), SECRET);
  const viaFile = await main({ env: { LOCALAPPDATA: s.local, CROSSWALK_POLLER_KEY_FILE: repoFile }, now: T0, log: () => {} });
  assert.equal(viaFile.outcome, 'CONFIG_ERROR');
  assert.equal((await main({ env: {}, log: () => {} })).outcome, 'CONFIG_ERROR', 'no LOCALAPPDATA: refuse, never write to the current folder');
});

test('CLI: `node tick.js` with no key runs one tick, prints one JSON line, makes no board call', async (t) => {
  const s = sandbox(t);
  const cli = fileURLToPath(new URL('../tick.js', import.meta.url));
  const env = { ...process.env, LOCALAPPDATA: s.local };
  delete env.CROSSWALK_POLLER_KEY;
  delete env.CROSSWALK_POLLER_KEY_FILE;
  delete env.DISPATCHER_LIVE;
  const r = await promisify(execFile)(process.execPath, ['--no-warnings', cli], { env });
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 1);
  const o = JSON.parse(lines[0]);
  assert.deepEqual([o.outcome, o.mode, o.netCalls, o.modelCalls], ['BOARD_READ_FAILED', 'dry-run', 0, 0]);
});
