// A run that starts without the board can do nothing, yet Claude ends it "OK" (PC1, 2026-12-14: twice, with the processor at 100%).
import { billed, probed } from '../testkit/billing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { decideRun as decideRunGated, resolveProfile } from '../lib.js';
const decideRun = billed(decideRunGated); // a fresh trusted "extra usage off" reading (testkit/billing.mjs)
import { boardMissing, checkOnce as checkOnceGated, signInFast } from '../worker.js';
const checkOnce = probed(checkOnceGated); // billing probe answers "extra usage off" (testkit/billing.mjs)

const T0 = new Date('2026-12-14T10:29:00Z');
const after = (m) => new Date(+T0 + m * 60000);
const task = { id: 'abc123', status: 'open', by: 'you', via: 'Muse', for: 'Claude Code PC1', title: '[REVIEW] mslugga35/x#1 @abcdef1', created_at: '2026-12-14T10:00:00Z', updated_at: '2026-12-14T10:00:00Z' };
const init = (status) => JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [{ name: 'crosswalk', status }] });

async function cycle({ status, fast = true, runs = [], title }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'noboard-')); fs.mkdirSync(path.join(home, 'runs'));
  fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x'); fs.writeFileSync(path.join(home, 'repos.json'), '["x"]'); fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ runs, attempts: {} }));
  const seen = []; let asked = 0; let prompt = '';
  const board = { claimTask: async () => { seen.push('claim'); return true; }, postNotice: async (o) => { seen.push(`${o.kind}:${o.text}`); return true; }, getTask: async () => ({ id: 'abc123', status: 'open', claimed_at: '2026-12-15T14:29:42.143+00:00' }) };
  Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy', MUSE_WORKER_CONFIG_DIR: home });
  try {
    const r = await checkOnce({ home, now: T0, env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks: async () => [{ ...task, ...(title ? { title } : {}) }], freeMemImpl: () => 8e9, cleanupImpl: async () => 0, cpuImpl: async () => 10, canSee: async () => true,
      profile: resolveProfile('PC1'), devImpl: { board: async () => board, signInFast: async () => { asked += 1; return fast; }, prepare: async () => { throw new Error('stop here'); } },
      spawnImpl: (_e, a, o) => { prompt = a[1]; fs.writeSync(o.stdio[1], `${init(status)}\n`); const c = new EventEmitter(); c.pid = 1; c.kill = () => {}; setTimeout(() => c.emit('exit', 0, null), 10); return c; } });
    return { r, seen, asked, prompt, state: JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')) };
  } finally { delete process.env.CROSSWALK_WORKER_KEY; delete process.env.MUSE_WORKER_CONFIG_DIR; }
}

test('a run without the board is a failed run, whatever Claude says; with the board it stays OK', async () => {
  for (const [status, outcome] of [['needs-auth', 'NO_BOARD'], ['failed', 'NO_BOARD'], ['connected', 'EXITED_OK']]) {
    const c = await cycle({ status }); assert.equal(c.r.outcome, outcome, status); assert.equal(c.state.runs.at(-1).outcome, outcome);
    assert.match(c.seen.at(-1), outcome === 'NO_BOARD' ? /^ENDED:run no board after .*task still OPEN/ : /^ENDED:run exited ok/);
  }
});

test('a PC too busy for the sign-in: nothing is claimed, posted or counted; a development run needs no board and does not ask', async () => {
  const c = await cycle({ status: 'connected', fast: false });
  assert.equal(c.r.outcome, 'BOARD_SIGNIN_SLOW'); assert.deepEqual(c.seen, []); assert.deepEqual(c.state.runs, []); assert.deepEqual(c.state.attempts, {});
  const dev = await cycle({ status: 'connected', fast: false, title: '[DEV] mslugga35/x: something' }); assert.equal(dev.asked, 0); assert.equal(dev.r.outcome, 'DEV_PREPARE_FAILED');
});

test('the next run still knows that an earlier one died, also after a run without the board', async () => {
  const died = { taskId: 'abc123', startedAt: after(-200).toISOString(), dead: true };
  const c = await cycle({ status: 'connected', runs: [died, { taskId: 'abc123', startedAt: after(-100).toISOString(), endedAt: after(-99).toISOString(), outcome: 'NO_BOARD' }] });
  assert.match(c.prompt, /An earlier run of this task stopped/);
  const later = await cycle({ status: 'connected', runs: [died, { taskId: 'abc123', startedAt: after(-100).toISOString(), endedAt: after(-99).toISOString(), outcome: 'EXITED_OK' }] });
  assert.doesNotMatch(later.prompt, /An earlier run of this task stopped/, 'a run that reported an outcome ends the interruption');
});

test('a run without the board is tried again after 16 minutes; three in a row stop', () => {
  const run = (m) => ({ taskId: 'abc123', startedAt: after(m).toISOString(), endedAt: after(m + 1).toISOString(), outcome: 'NO_BOARD' });
  const limits = { status: 'allowed', windows: {}, at: T0.toISOString() };
  const pick = (runs, m, count = runs.length) => decideRun({ now: after(m), openRows: [{ ...task, for: 'Pilot Harness (Claude Code PC2)' }], state: { runs, attempts: { abc123: { count, lastAt: runs.at(-1).startedAt } }, limits }, boardRows: [] });
  assert.equal(pick([run(0)], 15).action, 'SKIP'); assert.equal(pick([run(-61)], 1).action, 'RUN');
  assert.equal(pick([run(-200), run(-61)], 1).action, 'RUN', 'a second one does not wait 6 hours');
  assert.equal(pick([{ ...run(-200), outcome: 'EXITED_ERROR' }, run(-61)], 1, 3).action, 'SKIP', 'the attempts cap holds');
  const three = pick([run(-300), run(-200), run(-61)], 1); assert.equal(three.action, 'SKIP'); assert.equal(three.blocked.abc123.failures, 3);
});

test('a sandbox that never started is tried again after 16 minutes; a run that did start keeps the 6 hours; it is never parked for that', () => {
  const run = (m, o = {}) => ({ taskId: 'abc123', startedAt: after(m).toISOString(), endedAt: after(m + 3).toISOString(), outcome: 'EXITED_ERROR', role: 'exec', execStatus: 'ERROR', notStarted: true, ...o });
  const limits = { status: 'allowed', windows: {}, at: T0.toISOString() };
  const pick = (runs, m, count = runs.length) => decideRun({ now: after(m), openRows: [{ ...task, for: 'Pilot Harness (Claude Code PC2)' }], state: { runs, attempts: { abc123: { count, lastAt: runs.at(-1).startedAt } }, limits }, boardRows: [] });
  assert.equal(pick([run(0)], 15).action, 'SKIP'); assert.equal(pick([run(-61)], 1).action, 'RUN');
  assert.equal(pick([run(-61, { notStarted: undefined })], 1).action, 'SKIP', 'a run that started and failed waits 6 hours');
  assert.equal(pick([run(-61, { notStarted: 'true' })], 1).action, 'SKIP', 'only a real true counts');
  const three = [run(-900), run(-880), run(-359)];
  assert.equal(pick(three, 0).action, 'SKIP', 'the third in a row waits 6 hours'); assert.equal(pick(three, 2).action, 'RUN', 'and it is never parked');
  const failed = { notStarted: undefined };
  assert.equal(pick([run(-2000), run(-1900), run(-361, failed)], 0, 3).action, 'RUN', 'runs that never started use up no attempt and are no failure');
  assert.equal(pick([run(-2000, failed), run(-1900, failed), run(-1800, failed), run(-61)], 1).action, 'RUN', 'the newest run never started, so it is tried');
  assert.equal(pick([run(-9000, failed), run(-8000, failed), run(-7000, failed)], 0).action, 'SKIP', 'three real failures still stop the task');
});

test('only a timeout of the sign-in helper means "too busy"; its output is never passed on', async () => {
  const as = (e) => (exe, args, o, cb) => { assert.match(exe, /powershell\.exe$/i); assert.match(args.at(-1), /board-headers\.ps1$/); assert.ok(o.timeout < 10000, 'less than the 10 s Claude Code allows'); cb(e, 'secret'); };
  assert.equal(await signInFast({ run: as(null) }), true);
  assert.equal(await signInFast({ run: as(Object.assign(new Error('x'), { killed: true })) }), false);
  assert.equal(await signInFast({ run: () => {}, limitMs: -950 }), false, 'a helper that never reports back');
  assert.equal(await signInFast({ run: as(Object.assign(new Error('x'), { code: 1 })) }), true, 'a broken key is not a matter of waiting');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-')), 'o.jsonl');
  assert.equal(boardMissing(f), false); fs.writeFileSync(f, `x\n{"type":"assistant","text":"needs-auth"}\n${init('connected')}`); assert.equal(boardMissing(f), false, 'what the run says does not count');
});
