// The routing contract (docs/architecture/ROUTING-CONTRACT.md) is executable: every example line runs through the real selection code
// for its PC with the production configuration (shared worker key, exec on). P0-1218, 12-19: the contract the code followed and the names
// dispatchers wrote had drifted apart, and no test compared them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MACHINE_PROFILES, WORKER_DEFAULTS as D, harnessTasks, execTasks, refusedTasks, isExecTask, reviewTasks, splitCandidate, isDuetStep } from '../lib.js';
import { taskScope } from '../isolation.js';

const DOC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'docs', 'architecture', 'ROUTING-CONTRACT.md');
const REPOS = ['muse-claude-pilot', 'dawnbrief', 'titlescore', 'dailyaibetting'];
const exec = (pc) => ({ enabled: true, base: `C:\\ProgramData\\MuseOps\\${pc}-exec`, task: `MuseOps-${pc}Exec`, limitMinutes: 45, budgetUsd: 5 });
const CFG = { PC1: { ...D, ...MACHINE_PROFILES.PC1, reviewOnly: true, repos: REPOS, exec: exec('PC1'), execKey: false },
  PC2: { ...D, ...MACHINE_PROFILES.PC2, reviewOnly: true, repos: REPOS, exec: exec('PC2'), execKey: false } };

function examples() {
  const block = /```routing-examples\r?\n([\s\S]*?)```/.exec(fs.readFileSync(DOC, 'utf8'));
  assert.ok(block, 'ROUTING-CONTRACT.md has a routing-examples block');
  return block[1].split(/\r?\n/).filter((l) => l.trim()).map((l) => {
    const [pc, forName, title, via, expect, ledger] = l.split('|').map((x) => x.trim());
    return { pc, forName, title, via, expect, ledger: ledger === 'ledger', plan: ledger === 'plan', line: l }; // optional 6th column: the task's id is in this worker's planned.json, as a child ("ledger", D2) or as an automatic plan ("plan", D3)
  });
}

function verdict({ pc, forName, title, via, ledger, plan }) {
  const cfg = ledger ? { ...CFG[pc], plannedIds: new Set(['ex1234']) } : plan ? { ...CFG[pc], autoPlanIds: new Set(['ex1234']) } : CFG[pc];
  const row = { id: 'ex1234', status: 'open', by: 'you', via, for: forName, title, details: 'details', created_at: '2026-12-19T10:00:00Z' };
  if (harnessTasks([row], cfg).length) return isExecTask(row, cfg) ? 'exec' : taskScope(row, cfg.repos)?.kind;
  const r = refusedTasks([row], cfg)[0];
  return r ? r.why : 'none';
}

test('ROUTING-CONTRACT.md examples: every line gives exactly the stated verdict on its PC', () => {
  const ex = examples();
  assert.ok(ex.length >= 12, 'the contract keeps its examples');
  for (const e of ex) assert.equal(verdict(e), e.expect, e.line);
});

test('ROUTING-CONTRACT.md covers every class and both PCs, and never sends an [EXEC] task to the exec name as a working route', () => {
  const ex = examples();
  for (const v of ['exec', 'dev', 'EXEC_ROUTE', 'NEEDS_EXEC', 'SENDER', 'INTERACTIVE_ONLY', 'SCOPE', 'EMPLOYER', 'none']) assert.ok(ex.some((e) => e.expect === v), `an example for ${v}`);
  for (const pc of ['PC1', 'PC2']) assert.ok(ex.some((e) => e.pc === pc && e.expect === 'exec' && e.forName), `${pc}: a named [EXEC] route that works`);
  assert.ok(!ex.some((e) => /^Exec Worker/.test(e.forName) && e.expect === 'exec'), 'no example claims the exec name works with the shared key');
  assert.equal(execTasks([{ id: 'ab1234', status: 'open', by: 'you', via: 'Muse', for: 'Exec Worker PC1', title: '[EXEC] x' }], CFG.PC1).length, 0);
});

test('ROUTING-CONTRACT.md section 7 (planned children): the examples keep both sides, a ledger child runs and the same task without the ledger, from the other PC, or as a plan does not', () => {
  const ex = examples();
  for (const pc of ['PC1', 'PC2']) assert.ok(ex.some((e) => e.pc === pc && e.ledger && e.expect === 'exec'), `${pc}: a ledger child that runs`);
  assert.ok(ex.some((e) => !e.ledger && e.via === e.forName && e.expect === 'SENDER'), 'a worker-labelled task that is not in the ledger is refused');
  assert.ok(ex.some((e) => e.ledger && /\[PLAN\]/.test(e.title) && e.expect === 'SENDER'), 'a child that is a plan is refused even in the ledger');
  assert.ok(ex.some((e) => e.ledger && e.pc === 'PC1' && /PC2/.test(e.via) && e.expect === 'SENDER'), 'the other PC worker label is refused even in the ledger');
  assert.ok(ex.some((e) => !e.ledger && /\[PLAN\]/.test(e.title) && e.expect === 'exec'), 'a plan itself is a plain exec task');
});

test('ROUTING-CONTRACT.md section 7 (automatic plan): in the plan ledger it runs; the same title without the ledger, as another PC, with another title shape, or by a non-owner label does not', () => {
  const ex = examples().filter((e) => /^\[EXEC\] \[PLAN\] split [a-z0-9]{6}$/.test(e.title));
  for (const pc of ['PC1', 'PC2']) assert.ok(ex.some((e) => e.pc === pc && e.plan && e.expect === 'exec'), `${pc}: an automatic plan that runs`);
  assert.ok(ex.some((e) => !e.plan && e.via === e.forName && e.expect === 'SENDER'), 'the same title with this worker label but no ledger is refused');
  assert.ok(ex.some((e) => e.plan && e.pc === 'PC1' && /PC2/.test(e.via) && e.expect === 'SENDER'), 'the other PC label is refused even in the plan ledger');
  assert.ok(examples().some((e) => e.plan && /^\[EXEC\] \[PLAN\] split the research$/.test(e.title) && e.expect === 'SENDER'), 'another title shape is not an automatic plan, even in the plan ledger');
  assert.ok(ex.some((e) => !e.plan && /session/.test(e.via) && e.expect === 'exec'), 'a plain plan from a council session still runs (plans are plain exec tasks)');
  // the contract text names every limit the code enforces
  const doc = fs.readFileSync(DOC, 'utf8');
  for (const word of ['NEEDS-SPLIT:', 'Acceptance:', '2 checks in a row', '15 minutes', 'no count per day', 'split once, ever', 'PLAN_TOOLS', '3000', 'unsafe instruction', 'plan tools not restricted', 'delete `planned.json`']) assert.ok(doc.includes(word), word);
});

test('with a separate exec key (not installed today), the exec name is the route and the worker label is not', () => {
  for (const pc of ['PC1', 'PC2']) {
    const cfg = { ...CFG[pc], execKey: true };
    const row = (forName) => ({ id: 'ex1234', status: 'open', by: 'you', via: 'Muse', for: forName, title: '[EXEC] x', details: 'd', created_at: '2026-12-19T10:00:00Z' });
    assert.equal(execTasks([row(`Exec Worker ${pc}`)], cfg).length, 1, pc);
    assert.equal(execTasks([row(pc === 'PC1' ? 'Claude Code PC1' : 'Pilot Harness (Claude Code PC2)')], cfg).length, 0, pc);
    assert.equal(refusedTasks([row(pc === 'PC1' ? 'Claude Code PC1' : 'Pilot Harness (Claude Code PC2)')], cfg)[0].why, 'EXEC_ROUTE');
  }
});

test('Duet files plain [EXEC] steps for one named PC, and nothing else (design m00qvs)', () => {
  const label = { PC1: 'Claude Code PC1', PC2: 'Pilot Harness (Claude Code PC2)' };
  for (const pc of ['PC1', 'PC2']) {
    const other = pc === 'PC1' ? 'PC2' : 'PC1';
    const step = { id: 'ab1234', status: 'open', by: 'you', via: 'Duet (Claude Duet)', for: label[pc], title: '[EXEC] Read ten fee pages', details: 'Acceptance: ten rows', created_at: '2026-12-29T10:00:00Z' };
    const taken = (change) => harnessTasks([{ ...step, ...change }], CFG[pc]).length;
    assert.equal(taken({}), 1, `${pc}: a plain step runs`);
    assert.equal(taken({ title: '[EXEC] How cities deploy dump stations' }), 1, 'the ordinary word deploy is fine');
    assert.equal(taken({ details: 'Step 1 of 12 of: Fee pages\n\nAcceptance: ten rows' }), 1, 'the line the board adds to a chain step does not matter');
    const no = {
      'another account': { by: 'someone' }, 'another spelling of the account': { by: 'You' }, 'no account': { by: undefined },
      'Duet alone': { via: 'Duet' }, 'a check-in routine': { via: 'Duet check-in (Claude routine)' }, 'Claude Duet': { via: 'Claude Duet' }, 'more text in the label': { via: 'Duet (Claude Duet) x' },
      'a plan': { title: '[EXEC] [PLAN] split this' }, 'a plan, lower case': { title: '[EXEC] read [plan] pages' }, urgent: { title: '[EXEC] [P0] now' },
      'the word DEPLOY': { title: '[EXEC] DEPLOY notes' }, 'a past NOT-BEFORE': { details: 'work\nNOT-BEFORE: 2026-12-01T10:00:00-05:00' }, 'NOT-BEFORE, indented and lower case': { details: '  not-before: 2027-01-01T10:00:00-05:00' }, 'the priority repository': { details: 'REPO: mslugga35/muse-claude-pilot' },
      'no kind tag': { title: 'Read ten fee pages' }, 'a tag in the middle': { title: 'x [EXEC] read' }, 'a lower case tag': { title: '[exec] read' }, 'no title': { title: undefined },
      'a split line': { details: 'work\nNEEDS-SPLIT: ten parts' }, unassigned: { for: undefined }, 'an empty assignee': { for: ' ' }, 'the other PC': { for: label[other] }, 'the exec name': { for: `Exec Worker ${pc}` },
    };
    for (const [why, change] of Object.entries(no)) {
      assert.equal(isDuetStep({ ...step, ...change }, CFG[pc]), false, `${pc}: ${why}`);
      assert.equal(taken(change), 0, `${pc}: not taken: ${why}`);
    }
    for (const title of ['[REVIEW] mslugga35/muse-claude-pilot#1 check it', '[DEV] mslugga35/muse-claude-pilot: fix it']) {
      assert.equal(reviewTasks([{ ...step, title }], CFG[pc]).length, 0, title);
      assert.equal(refusedTasks([{ ...step, title }], CFG[pc])[0].why, 'SENDER');
    }
    assert.equal(reviewTasks([step], CFG[pc]).length, 0, 'the review role never takes a Duet step');
    assert.equal(splitCandidate({ ...step, details: 'NEEDS-SPLIT: ten parts' }, CFG[pc]), false, 'a Duet task is never split');
    assert.equal(taken({ title: '[EXEC] update the sharepoint list' }), 0, 'employer isolation still applies');
    assert.equal(taken({ title: '[EXEC] INTERACTIVE SESSION ONLY: x' }), 0, 'the interactive marker still applies');
    assert.equal(refusedTasks([{ ...step, title: '[EXEC] INTERACTIVE SESSION ONLY: x' }], CFG[pc])[0].why, 'INTERACTIVE_ONLY', 'the refusal names the real reason, not SENDER');
  }
  assert.ok(!D.trustedVia.some((v) => /duet/.test(v)), 'Duet is not a trusted label');
});
