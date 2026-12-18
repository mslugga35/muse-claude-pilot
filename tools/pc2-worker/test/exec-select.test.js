// P0-1218 Phase B, broker side: the execution role's names and task selection (docs/architecture/EXEC-CONTRACT.md, "Board routing").
import { billed } from '../testkit/billing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { NAMES, matchName, isOurs, isExecName, execName } from '../names.js';
import { MACHINE_PROFILES, WORKER_DEFAULTS as D, harnessTasks, reviewTasks, execTasks, refusedTasks, execConfig, execActive, decideRun as decideRunGated } from '../lib.js';
const decideRun = billed(decideRunGated); // a fresh trusted "extra usage off" reading (testkit/billing.mjs)

const EXEC = Object.freeze({ enabled: true, base: 'C:\\ProgramData\\MuseOps\\PC1-exec', task: 'MuseOps-PC1Exec', limitMinutes: 45, budgetUsd: 5 });
const REPOS = ['x', 'muse-claude-pilot'];
const PC1 = { ...D, ...MACHINE_PROFILES.PC1, reviewOnly: true, repos: REPOS };
const PC2 = { ...D, ...MACHINE_PROFILES.PC2, reviewOnly: true, repos: REPOS };
const ON1 = { ...PC1, exec: EXEC };
const ON2 = { ...PC2, exec: { ...EXEC, base: 'C:\\ProgramData\\MuseOps\\PC2-exec', task: 'MuseOps-PC2Exec' } };
const NOON = new Date('2026-12-18T17:00:00Z');
const task = (id, forName, title, over = {}) => ({ id, status: 'open', by: 'you', via: 'Muse', for: forName, title, details: 'do it', created_at: `2026-12-18T1${id.length % 10}:00:00Z`, ...over });
const ids = (rows) => rows.map((t) => t.id);

test('harness-names.json names exactly one exec name per machine', () => {
  assert.deepEqual([NAMES.machines.PC1.exec, NAMES.machines.PC2.exec], ['Exec Worker PC1', 'Exec Worker PC2']);
  assert.deepEqual([execName('PC1'), execName('PC2'), execName('PC9')], ['Exec Worker PC1', 'Exec Worker PC2', '']);
});

test('the review role never matches an exec name: own machine = other, other machine = null, variants too', () => {
  for (const [cfg, own, other] of [[PC1, 'Exec Worker PC1', 'Exec Worker PC2'], [PC2, 'Exec Worker PC2', 'Exec Worker PC1']]) {
    for (const n of [own, own.toLowerCase(), ` ${own} `, own.replace('Worker ', 'Worker-'), `${own.replace(/ PC\d/, '')} (${own.slice(-3)})`, `${own} please`]) {
      assert.ok(!['exact', 'variant', 'unknown'].includes(matchName(n, cfg)), `${cfg.machine} review must not take ${n}: ${matchName(n, cfg)}`);
      assert.equal(isOurs(n, cfg), false);
    }
    assert.equal(matchName(own, cfg), 'other');
    assert.equal(matchName(other, cfg), null);
  }
});

test('the exec role matches only its own exact name: never the review names, never a variant, never the other machine', () => {
  assert.equal(isExecName('Exec Worker PC1', PC1), true);
  assert.equal(isExecName('  exec worker pc1 ', PC1), true, 'case and outer spaces only');
  for (const n of ['Exec Worker PC2', 'Exec-Worker PC1', 'Exec Worker (PC1)', 'Exec Worker PC1 please', 'Claude Code PC1', 'PC1', 'Exec Worker', '', null, undefined, { toString: null }, 42]) {
    assert.equal(isExecName(n, PC1), false, typeof n === 'string' ? n : typeof n);
  }
  for (const n of NAMES.machines.PC2.names) assert.equal(isExecName(n, PC2), false, n);
  assert.equal(isExecName('Exec Worker PC1', PC2), false);
});

test('both names on one machine never match each other\'s role (PC1 and PC2)', () => {
  for (const cfg of [PC1, PC2]) {
    const m = NAMES.machines[cfg.machine];
    for (const n of m.names) assert.equal(isExecName(n, cfg), false, `exec role takes review name ${n}`);
    assert.equal(isExecName(m.preferred, cfg), false);
    assert.equal(isOurs(m.exec, cfg), false, `review role takes exec name ${m.exec}`);
  }
});

test('execConfig: valid = frozen copy; missing, disabled, extra keys, wrong machine, bad paths or numbers = off', () => {
  assert.deepEqual(execConfig(EXEC, 'PC1'), EXEC);
  assert.ok(Object.isFrozen(execConfig(EXEC, 'PC1')));
  assert.equal(execConfig({ ...EXEC, base: 'C:\\ProgramData\\MuseOps\\PC1-exec\\' }, 'PC1').base, EXEC.base);
  for (const [why, raw, m] of [['missing', undefined, 'PC1'], ['null', null, 'PC1'], ['array', [], 'PC1'], ['disabled', { ...EXEC, enabled: false }, 'PC1'], ['enabled as text', { ...EXEC, enabled: 'true' }, 'PC1'],
    ['extra key', { ...EXEC, claudePath: 'x' }, 'PC1'], ['other machine', EXEC, 'PC2'], ['other machine base', { ...EXEC, base: 'C:\\ProgramData\\MuseOps\\PC2-exec' }, 'PC1'],
    ['relative base', { ...EXEC, base: 'MuseOps\\PC1-exec' }, 'PC1'], ['dotdot base', { ...EXEC, base: 'C:\\x\\..\\PC1-exec' }, 'PC1'], ['unc base', { ...EXEC, base: '\\\\srv\\PC1-exec' }, 'PC1'],
    ['wrong task', { ...EXEC, task: 'MuseOps-PC1Tests' }, 'PC1'], ['task of PC2', { ...EXEC, task: 'MuseOps-PC2Exec' }, 'PC1'],
    ['limit too long', { ...EXEC, limitMinutes: 61 }, 'PC1'], ['L6: limit over 45 min', { ...EXEC, limitMinutes: 46 }, 'PC1'], ['limit not integer', { ...EXEC, limitMinutes: 4.5 }, 'PC1'], ['budget zero', { ...EXEC, budgetUsd: 0 }, 'PC1'], ['budget high', { ...EXEC, budgetUsd: 50 }, 'PC1'],
    ['missing field', { enabled: true, base: EXEC.base, task: EXEC.task, limitMinutes: 45 }, 'PC1']]) {
    assert.equal(execConfig(raw, m), null, why);
  }
  assert.equal(execActive({ ...ON1, reviewOnly: false }), false, 'only a dedicated identity');
  assert.equal(execActive({ ...PC1, exec: null }), false);
});

const ROWS = [
  task('ex0001', 'Exec Worker PC1', '[EXEC] run the report'),
  task('ex0002', '', '[EXEC] shared queue work'),
  task('ex0003', 'Exec Worker PC2', '[EXEC] for the other PC'),
  task('ex0004', 'Exec Worker PC1', '[REVIEW] mslugga35/x#4 @abcdef1'),
  task('ex0005', 'Exec Worker PC1', 'no kind at all'),
  task('ex0006', 'Exec Worker PC1', '[DEV] mslugga35/x: change it'),
  task('ex0007', 'Claude Code PC1', '[EXEC] addressed to the review name'),
  task('ex0008', 'Exec Worker PC1', '[EXEC]no space'),
  task('ex0009', 'Exec Worker PC1', '[exec] lower case'),
  task('rv0001', 'Claude Code PC1', '[REVIEW] mslugga35/x#1 @abcdef1'),
  task('rv0002', '', '[DEV] mslugga35/x: a shared dev task'),
  task('gn0001', 'Claude Code PC1', 'a general task'),
];

test('exec on: the exec role takes ONLY [EXEC] tasks for its exact name or unassigned; never review, dev or general', () => {
  assert.deepEqual(ids(execTasks(ROWS, ON1)), ['ex0001', 'ex0002']);
  assert.deepEqual(ids(execTasks(ROWS, ON2)).sort(), ['ex0002', 'ex0003']);
});

test('exec off (no object, invalid object or not a dedicated identity): no exec task is taken and the addressed ones are refused EXEC_NOT_INSTALLED', () => {
  for (const cfg of [PC1, { ...PC1, exec: null }, { ...ON1, reviewOnly: false }]) {
    assert.deepEqual(execTasks(ROWS, cfg), []);
    assert.ok(!ids(harnessTasks(ROWS, cfg)).some((id) => id.startsWith('ex') && id !== 'ex0007'), 'never claimed (ex0007 names the review role, whose legacy rule is unchanged)');
  }
  const refused = refusedTasks(ROWS, PC1).filter((r) => r.id.startsWith('ex'));
  assert.deepEqual(refused.map((r) => [r.id, r.why]), [['ex0007', 'NEEDS_EXEC'], ['ex0001', 'EXEC_NOT_INSTALLED'], ['ex0004', 'EXEC_NOT_INSTALLED'], ['ex0005', 'EXEC_NOT_INSTALLED'],
    ['ex0006', 'EXEC_NOT_INSTALLED'], ['ex0008', 'EXEC_NOT_INSTALLED'], ['ex0009', 'EXEC_NOT_INSTALLED']], 'the review name keeps its own reason; the exec name says exec is not installed');
  const on = refusedTasks(ROWS, ON1).filter((r) => r.id.startsWith('ex'));
  assert.deepEqual(on.filter((r) => r.why !== 'NEEDS_EXEC').map((r) => [r.id, r.why]), [['ex0004', 'SCOPE'], ['ex0005', 'SCOPE'], ['ex0006', 'SCOPE'], ['ex0008', 'SCOPE'], ['ex0009', 'SCOPE']], 'wrong kind for the exec name = SCOPE');
});

test('the review role is unchanged with exec on: same tasks, same order, same refusals for its own rows', () => {
  for (const [off, on] of [[PC1, ON1], [PC2, ON2]]) {
    assert.deepEqual(ids(reviewTasks(ROWS, on)), ids(harnessTasks(ROWS, off)));
    assert.deepEqual(ids(harnessTasks(ROWS, on)).filter((id) => !id.startsWith('ex')), ids(harnessTasks(ROWS, off)));
    const ownRows = (r) => r.filter((x) => !x.id.startsWith('ex'));
    assert.deepEqual(ownRows(refusedTasks(ROWS, on)), ownRows(refusedTasks(ROWS, off)));
  }
  assert.equal(harnessTasks(ROWS, PC1).length, reviewTasks(ROWS, PC1).length);
});

test('trust filters apply to exec: account, label, session label; interactive-only marker and employer isolation apply first', () => {
  const rows = [
    task('tr0001', 'Exec Worker PC1', '[EXEC] stranger account', { by: 'stranger' }),
    task('tr0002', 'Exec Worker PC1', '[EXEC] unknown label', { via: 'Somebody' }),
    task('tr0003', 'Exec Worker PC1', '[EXEC] from a session', { via: 'Claude Code PC1 session 0123abcd (interactive)' }),
    task('tr0004', 'Exec Worker PC1', '[EXEC] INTERACTIVE SESSION ONLY: do not take'),
    task('tr0005', 'Exec Worker PC1', '[EXEC] DO NOT CLAIM FROM WORKER'),
    task('tr0006', 'Exec Worker PC1', '[EXEC] update the sharepoint list'),
    task('tr0007', 'Exec Worker PC1', '[EXEC] fine', { details: 'formgen form 9A' }),
    task('tr0008', '', '[EXEC] shared but untrusted', { by: 'stranger' }),
    task('tr0009', 'Exec Worker PC1', '[EXEC] quoted marker', { details: 'mentions INTERACTIVE SESSION ONLY in prose' }),
  ];
  assert.deepEqual(ids(execTasks(rows, ON1)), ['tr0003', 'tr0009']);
  const why = Object.fromEntries(refusedTasks(rows, ON1).map((r) => [r.id, r.why]));
  assert.deepEqual(why, { tr0001: 'SENDER', tr0002: 'SENDER', tr0004: 'INTERACTIVE_ONLY', tr0005: 'INTERACTIVE_ONLY', tr0006: 'EMPLOYER', tr0007: 'EMPLOYER' });
});

test('oldest first, merged with the review queue; decideRun picks an exec task and reports its exact name quietly', () => {
  const rows = [task('new001', 'Exec Worker PC1', '[EXEC] newer', { created_at: '2026-12-18T12:00:00Z' }), task('rev001', 'Claude Code PC1', '[REVIEW] mslugga35/x#1 @abcdef1', { created_at: '2026-12-18T11:00:00Z' }),
    task('old001', 'Exec Worker PC1', '[EXEC] older', { created_at: '2026-12-18T10:00:00Z' })];
  assert.deepEqual(ids(harnessTasks(rows, ON1)), ['old001', 'rev001', 'new001']);
  const d = decideRun({ now: NOON, openRows: rows, state: { runs: [], attempts: {} }, running: false, paused: false, cfg: ON1 });
  assert.deepEqual([d.action, d.taskId, d.named], ['RUN', 'old001', undefined]);
  const off = decideRun({ now: NOON, openRows: rows, state: { runs: [], attempts: {} }, running: false, paused: false, cfg: PC1 });
  assert.equal(off.taskId, 'rev001', 'exec off: only the review task');
});
