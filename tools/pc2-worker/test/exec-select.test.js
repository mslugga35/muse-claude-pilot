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
// ON1/ON2: exec with its OWN board key (creds\crosswalk-exec-key.bin): tasks name 'Exec Worker PCn'. SH1/SH2: only the shared worker key
// (production since 12-18, owner: no new key): tasks name the worker's own label. See the P0-1218 overnight tests at the end.
const ON1 = { ...PC1, exec: EXEC, execKey: true };
const ON2 = { ...PC2, exec: { ...EXEC, base: 'C:\\ProgramData\\MuseOps\\PC2-exec', task: 'MuseOps-PC2Exec' }, execKey: true };
const SH1 = { ...ON1, execKey: false };
const SH2 = { ...ON2, execKey: false };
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
  assert.deepEqual(refused.map((r) => [r.id, r.why]), [['ex0007', 'EXEC_NOT_INSTALLED'], ['ex0001', 'EXEC_NOT_INSTALLED'], ['ex0004', 'EXEC_NOT_INSTALLED'], ['ex0005', 'EXEC_NOT_INSTALLED'],
    ['ex0006', 'EXEC_NOT_INSTALLED'], ['ex0008', 'EXEC_NOT_INSTALLED'], ['ex0009', 'EXEC_NOT_INSTALLED']], 'an [EXEC] task says exec is not installed, whichever name it carries (12-19: never NEEDS_EXEC, which says "title it [EXEC]")');
  const on = refusedTasks(ROWS, ON1).filter((r) => r.id.startsWith('ex'));
  assert.deepEqual(on.filter((r) => r.why !== 'EXEC_ROUTE').map((r) => [r.id, r.why]), [['ex0004', 'SCOPE'], ['ex0005', 'SCOPE'], ['ex0006', 'SCOPE'], ['ex0008', 'SCOPE'], ['ex0009', 'SCOPE']], 'wrong kind for the exec name = SCOPE');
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

// ---- P0-1218 overnight 12-18/19: [EXEC] tasks addressed to the worker labels were never taken (logged NEEDS_EXEC all night on PC1), and a
// task for 'Exec Worker PC1' was claimed and refused by the board (CLAIM_LOST, jsktdb). With the shared key the label is the route. ----
const OVERNIGHT = [ // the shapes of the real rows (ids, labels, titles as on the board 12-19)
  task('nrdo0q', 'Claude Code PC1', '[EXEC] Comprehensive inventory: PC1 + PC2 + Hetzner', { created_at: '2026-12-02T10:57:35Z' }),
  task('s8buws', 'Claude Code PC1', '[EXEC] an older migrated PC1 task', { via: 'lilSlug (Muse)', created_at: '2026-12-05T10:00:00Z' }),
  task('j81j0o', 'Pilot Harness (Claude Code PC2)', '[EXEC] PC2 disk analysis: full survey + safe cleanup list', { via: 'Claude Code PC2 session 1949e3f9 (interactive)', created_at: '2026-12-07T16:36:37Z' }),
  task('jsktdb', 'Exec Worker PC1', '[EXEC] P0-1218 V8 route test', { via: 'Claude Code PC1 session 597f8c1e (interactive)', created_at: '2026-12-19T13:30:00Z' }),
];

test('shared key: [EXEC] for the worker\'s own label is taken (older migrated tasks too, oldest first); the other PC\'s label is not', () => {
  assert.deepEqual(ids(execTasks(OVERNIGHT, SH1)), ['nrdo0q', 's8buws']);
  assert.deepEqual(ids(execTasks(OVERNIGHT, SH2)), ['j81j0o']);
  assert.deepEqual(ids(harnessTasks(OVERNIGHT, SH1)), ['nrdo0q', 's8buws']);
  const d = decideRun({ now: NOON, openRows: OVERNIGHT, state: { runs: [], attempts: {} }, running: false, paused: false, cfg: SH1 });
  assert.deepEqual([d.action, d.taskId], ['RUN', 'nrdo0q']);
  assert.deepEqual(ids(execTasks(OVERNIGHT, SH1).concat(execTasks(OVERNIGHT, SH2))).sort(), ['j81j0o', 'nrdo0q', 's8buws'], 'each task on exactly one PC');
});

test('shared key: never refused NEEDS_EXEC any more; [EXEC] for the exec name is refused EXEC_ROUTE (never a claim the board refuses)', () => {
  const why = (cfg) => Object.fromEntries(refusedTasks(OVERNIGHT, cfg).map((r) => [r.id, r.why]));
  assert.deepEqual(why(SH1), { jsktdb: 'EXEC_ROUTE' });
  assert.deepEqual(why(SH2), {});
  assert.deepEqual(ids(execTasks([task('ex0001', 'Exec Worker PC1', '[EXEC] x')], SH1)), [], 'not selected, so never claimed');
  assert.equal(refusedTasks([task('ex0004', 'Exec Worker PC1', '[REVIEW] mslugga35/x#4 @abcdef1')], SH1)[0].why, 'SCOPE', 'wrong kind keeps SCOPE');
});

test('shared key: only the exact worker label; never a generic name, a variant, a session or the other machine', () => {
  const take = (forName, cfg) => execTasks([task('ab1234', forName, '[EXEC] x')], cfg).length === 1;
  for (const n of ['Pilot Harness (Claude Code PC2)', 'pilot harness (claude code pc2)', '  Pilot Harness (Claude Code PC2) ']) assert.equal(take(n, SH2), true, n);
  for (const n of ['Claude', 'Claude Code', 'Pilot Harness', 'Claude Code PC2', 'Pilot Harness PC2', 'Exec Worker PC2', 'Claude Code PC2 (interactive)', 'Claude Code PC2 session 0123abcd (interactive)', 'Claude Code PC1']) assert.equal(take(n, SH2), false, n);
  for (const n of ['Claude Code PC1', ' claude code pc1 ']) assert.equal(take(n, SH1), true, n);
  for (const n of ['Claude', 'Claude Code', 'Claude Code PC1 (interactive)', 'Claude Code PC1 session 0123abcd (interactive)', 'PC1', 'Exec Worker PC1', 'Pilot Harness (Claude Code PC2)', 42]) assert.equal(take(n, SH1), false, String(n));
  assert.equal(take(null, SH1), true, 'null = unassigned (isUnassigned), the shared queue');
  assert.equal(take('', SH1), true, 'unassigned stays the shared queue');
});

test('shared key: the same trust filters, interactive-only marker and employer isolation as every exec task', () => {
  const rows = [
    task('tr0001', 'Claude Code PC1', '[EXEC] stranger account', { by: 'stranger' }),
    task('tr0002', 'Claude Code PC1', '[EXEC] unknown label', { via: 'Somebody' }),
    task('tr0004', 'Claude Code PC1', '[EXEC] INTERACTIVE SESSION ONLY: do not take'),
    task('tr0006', 'Claude Code PC1', '[EXEC] update the sharepoint list'),
    task('tr0010', 'Claude Code PC1', '[EXEC] fine'),
  ];
  assert.deepEqual(ids(execTasks(rows, SH1)), ['tr0010']);
  assert.deepEqual(Object.fromEntries(refusedTasks(rows, SH1).map((r) => [r.id, r.why])), { tr0001: 'SENDER', tr0002: 'SENDER', tr0004: 'INTERACTIVE_ONLY', tr0006: 'EMPLOYER' });
});

test('exec off: [EXEC] for the worker label is refused EXEC_NOT_INSTALLED, never NEEDS_EXEC; untitled tasks keep NEEDS_EXEC', () => {
  assert.deepEqual(execTasks(OVERNIGHT, PC1), []);
  assert.deepEqual(Object.fromEntries(refusedTasks(OVERNIGHT, PC1).map((r) => [r.id, r.why])), { nrdo0q: 'EXEC_NOT_INSTALLED', s8buws: 'EXEC_NOT_INSTALLED', jsktdb: 'EXEC_NOT_INSTALLED' });
  assert.equal(refusedTasks([task('gn0001', 'Claude Code PC1', 'a general task')], PC1)[0].why, 'NEEDS_EXEC');
});
