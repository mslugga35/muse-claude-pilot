import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
os.freemem = () => 8 * 1024 ** 3;
import { NAMES, matchName } from '../names.js';
import { MACHINE_PROFILES, WORKER_DEFAULTS as D, harnessTasks, refusedTasks, elsewhereTasks, decideRun, runPrompt } from '../lib.js';
import { checkOnce } from '../worker.js';

const PC1 = { ...D, ...MACHINE_PROFILES.PC1 }; const PC2 = { ...D, ...MACHINE_PROFILES.PC2 };
const NOON = new Date('2026-11-25T17:00:00Z');
const task = (id, forName, over = {}) => ({ id, status: 'open', by: 'you', via: 'Muse', for: forName, title: `t ${id}`, created_at: '2026-11-24T10:00:00Z', ...over });
const table = (cfg, rows) => { for (const [name, want] of rows) test(`${cfg.machine}: "${name}" -> ${want}`, () => assert.equal(matchName(name, cfg), want)); };

table(PC2, [
  ['Pilot Harness (Claude Code PC2)', 'exact'],
  ['pilot harness (claude code pc2)', 'exact'],
  ['Claude Code PC2', 'exact'],
  ['Pilot Harness', 'exact'], // missing parenthetical
  ['Claude', 'exact'],
  ['Claude Code (PC2)', 'variant'],
  ['Pilot Harness Claude Code PC2', 'variant'],
  ['CC PC2', 'variant'],
  ['CC Engineer (PC2)', 'variant'],
  ['the Pilot Harness on PC-2, please', 'variant'],
  ['claude code pc 2', 'variant'],
  ['Claude on MSLUGGA247', 'variant'],
  ['PC2', 'unknown'],
  ['PC2 dev box', 'unknown'],
  // never claimed: the other machine is named, whatever else matches
  ['Claude Code PC1', null],
  ['Pilot Harness (Claude Code PC1)', null],
  ['Claude Code (PC1/PC2)', null],
  ['Claude Code PC1/2', null],
  ['Claude Code PC2/1', null],
  ['Claude Code PC2 (not MSLUGGA35)', null],
  ['Claude PC3', null],
  // never claimed: other agents and people
  ['CC Engineer', null], // the cloud engineer, not a PC
  ['CC Engineer (Claude routine)', null],
  ['owner', null],
  ['Muse', null],
  ['lilSlug (Muse)', null],
  ['', null],
  [undefined, null],
  ['Claude Code PC2 session bd10fa3c (interactive)', 'other'],
  ['Codex (PC2)', 'other'],
  ['owner, at PC2', 'other'],
]);
table(PC1, [
  ['Claude Code PC1', 'exact'],
  ['CC PC1', 'variant'],
  ['claude code (pc1)', 'variant'],
  ['PC1', 'unknown'],
  ['Claude', null], // generic names stay with PC2
  ['Pilot Harness', null],
  ['Claude Code PC2', null],
  ['Claude Code (PC1/PC2)', null],
  ['Claude Code PC1 Launcher (interactive)', 'other'],
]);

test('one source of truth: profiles come from harness-names.json and every preferred name is an exact match for its machine only', () => {
  for (const [m, v] of Object.entries(NAMES.machines)) {
    assert.deepEqual([...MACHINE_PROFILES[m].harnessNames], v.names);
    for (const cfg of [PC1, PC2]) assert.equal(matchName(v.preferred, cfg), cfg.machine === m ? 'exact' : null);
  }
});

test('forgiving names never bypass the trust filter; a refusal is still reported', () => {
  const rows = [task('aa', 'CC PC2', { by: 'stranger' }), task('bb', 'PC2', { via: 'Somebody' }), task('cc', 'CC PC2')];
  assert.deepEqual(harnessTasks(rows, PC2).map((t) => t.id), ['cc']);
  assert.deepEqual(refusedTasks(rows, PC2).map((t) => t.id), ['aa', 'bb']);
});

test('a task for another agent on this machine is not claimed, and is listed so it cannot stall silently', () => {
  const rows = [task('aa', 'Claude Code PC2 session bd10fa3c (interactive)'), task('bb', 'Claude Code PC1'), task('cc', 'Claude')];
  assert.deepEqual(harnessTasks(rows, PC2).map((t) => t.id), ['cc']);
  assert.deepEqual(elsewhereTasks(rows, PC2), [{ id: 'aa', for: 'Claude Code PC2 session bd10fa3c (interactive)' }]);
});

test('decideRun reports a non-exact name and stays quiet on an exact one', () => {
  const run = (name) => decideRun({ now: NOON, openRows: [task('aa', name)], state: { runs: [], attempts: {} }, running: false, paused: false, cfg: PC2 });
  assert.equal(run('Claude Code PC2').named, undefined);
  assert.deepEqual(run('CC PC2').named, { match: 'variant', for: 'CC PC2' });
  assert.deepEqual(run('PC2 box').named, { match: 'unknown', for: 'PC2 box' });
});

test('the board note is asked for only on an unknown name, and board text never enters the prompt', () => {
  assert.doesNotMatch(runPrompt('abc123'), /NAME NOTE/);
  assert.match(runPrompt('abc123', { unknownName: true }), /NAME NOTE abc123/);
});

for (const [name, match, note] of [['PC2 dev box', 'unknown', true], ['CC PC2', 'variant', false], ['Claude Code PC2', undefined, false]]) {
  test(`checkOnce end to end: "${name}" is claimed, logged as ${match ?? 'nothing special'}, note requested: ${note}`, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'names-test-'));
    fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x');
    // config.json must not be able to turn this worker into the other machine
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ machine: 'PC1' }));
    let args;
    const spawnImpl = (_exe, a) => { args = a; const c = new EventEmitter(); c.pid = undefined; setImmediate(() => c.emit('exit', 0, null)); return c; };
    const r = await checkOnce({ home, now: NOON, env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks: async () => [task('zz9', name)], spawnImpl, profile: MACHINE_PROFILES.PC2 });
    assert.equal(r.taskId, 'zz9');
    const start = fs.readFileSync(path.join(home, 'worker.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((l) => l.event === 'RUN_START');
    assert.deepEqual(start.named, match && { match, for: name });
    assert.equal(/NAME NOTE/.test(args[1]), note);
    assert.ok(!args.join(' ').includes(name), 'assignee text never reaches the command line');
  });
}

test('the installer copies every file the worker imports', () => {
  const ps = fs.readFileSync(new URL('../install-worker.ps1', import.meta.url), 'utf8');
  for (const f of ['lib.js', 'worker.js', 'names.js', 'harness-names.json']) assert.ok(ps.includes(`'${f}'`), f);
});
