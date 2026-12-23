// ydtgul: p6057u was titled "[EXEC] [P0] ..." and also carried a NEEDS-SPLIT line. The sandbox took the whole program as one job, ended BLOCKED
// after 46 s, and it was not split either. A split parent is input for the planner, never a run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WORKER_DEFAULTS, MACHINE_PROFILES, execTasks, harnessTasks, refusedTasks, selectSplitInput, splitCandidate } from '../lib.js';

const cfg = { ...WORKER_DEFAULTS, ...MACHINE_PROFILES.PC2, reviewOnly: true, repos: ['x'], execKey: false, plannedIds: new Set(['chi1d1']), autoPlanIds: new Set(['plan01']),
  exec: { enabled: true, base: 'C:\\ProgramData\\MuseOps\\PC2-exec', task: 'MuseOps-PC2Exec', limitMinutes: 45, budgetUsd: 5 } };
const ME = 'Pilot Harness (Claude Code PC2)';
const row = (o) => ({ id: 'par3nt', status: 'open', by: 'you', via: 'lilSlug (Muse)', for: ME, title: '[EXEC] [P0] Rollout for all sites', details: 'NEEDS-SPLIT: one audit, then one build per site', created_at: '2026-12-23T09:40:00Z', updated_at: '2026-12-23T09:40:00Z', ...o });
const ran = (t) => [execTasks([t], cfg).length, harnessTasks([t], cfg).length];

test('an [EXEC] task that asks for a split is not run; it is the planner\'s input and shows up as refused, not silent', () => {
  const t = row();
  assert.deepEqual(ran(t), [0, 0]);
  assert.equal(splitCandidate(t, cfg), true);
  assert.equal(selectSplitInput([t], cfg, {})?.id, 'par3nt');
  assert.deepEqual(refusedTasks([t], cfg).map((r) => r.id), ['par3nt']);
});

test('it is not run after its split either', () => {
  assert.equal(selectSplitInput([row()], cfg, { plan01: { kind: 'plan', parent: 'par3nt' } }), null);
  assert.deepEqual(ran(row()), [0, 0]);
});

test('ordinary [EXEC] tasks still run: no marker, the words mid-line, the automatic plan and a planned child', () => {
  assert.deepEqual(ran(row({ details: 'Audit one site.' })), [1, 1]);
  assert.deepEqual(ran(row({ details: 'The parent had a NEEDS-SPLIT: line.' })), [1, 1]);
  assert.deepEqual(ran(row({ id: 'plan01', via: ME, title: '[EXEC] [PLAN] split par3nt', details: 'NEEDS-SPLIT: quoted parent' })), [1, 1]);
  assert.deepEqual(ran(row({ id: 'chi1d1', via: ME, title: '[EXEC] Audit site one', details: 'NEEDS-SPLIT: copied line' })), [1, 1]);
});

test('a marker from an author the splitter does not accept does not strand the task: it still runs', () => {
  const t = row({ via: 'Claude Code PC2 session 9be49f2a (interactive)' });
  assert.equal(splitCandidate(t, cfg), false);
  assert.deepEqual(ran(t), [1, 1]);
});
