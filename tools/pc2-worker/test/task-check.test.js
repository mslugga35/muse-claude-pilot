// The pre-dispatch check (task-check.js). Verdicts must equal the contract's own examples; warnings are tested with the wording of the tasks that
// really stopped in the night of 2026-12-21 and of tasks that really finished that day.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkTask, verdict } from '../task-check.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOC = path.join(HERE, '..', '..', '..', 'docs', 'architecture', 'ROUTING-CONTRACT.md');
const W = 'Claude Code PC1';
const task = (title, details, to = W) => ({ for: to, via: 'Muse', title, details });
const words = (t) => checkTask(t).warnings.map((w) => w.split(':')[0]);

test('the verdict equals every contract example that does not need a worker ledger', () => {
  const lines = /```routing-examples\r?\n([\s\S]*?)```/.exec(fs.readFileSync(DOC, 'utf8'))[1].split(/\r?\n/).filter((l) => l.trim());
  let n = 0;
  for (const l of lines) {
    const [pc, to, title, via, expect, ledger] = l.split('|').map((x) => x.trim());
    if (ledger) continue; // only the worker itself knows its ledger; a person never files such a task
    n += 1; assert.equal(verdict({ for: to, via, title, details: 'd' }, pc), expect, l);
  }
  assert.ok(n >= 15, `${n} examples compared`);
});

test('the tasks that stopped on 2026-12-21 are runnable by routing and each gets the warning that names its real cause', () => {
  const dev = '[DEV] mslugga35/muse-claude-pilot: ';
  for (const [t, want] of [
    [task(`${dev}land the checker`, 'Take the prototype from the worker-changes tree above into the repo. Rebuild each draft from its board task.\nDone when: tests pass'), 'INPUT_ELSEWHERE'], // zbee3f
    [task(`${dev}add the block to the CLAUDE.md the workers load`, 'Add this line.\nDone when: both lines are there'), 'PROTECTED_FILE'], // dh233w
    [task(`${dev}add docs/probe.md and open a draft PR`, 'Add one file. Push the branch and open a DRAFT pull request. Mark this task done.\nDone when: the PR exists'), 'NO_BOARD_OR_PUSH'], // v3lqag
    [task('[EXEC] write a marker file', '(1) claim this task; (2) create a file; (3) mark this task done with a note.\nDone when: the file exists'), 'NO_BOARD'], // hfoagy
    [task('[EXEC] find the source of the limit', 'Evidence from the installed code/logs only.\nDone when: the source is identified'), 'NEEDS_THE_PC'], // wmqhzp
    [task('[EXEC] reproduce the read failure', 'Run a read against the private repo from the affected machine.\nDone when: reproduced'), 'NEEDS_THE_PC'], // iwv6w2
  ]) { const r = checkTask(t); assert.equal(r.runnable, true, t.title); assert.ok(words(t).includes(want), `${t.title}: ${want}, got ${words(t)}`); }
});

test('tasks in the shape of work that finished get no warning', () => {
  const real = 'Rules: public pages only; read-only; never sign up, never log in. Change nothing on any site or repo.\nOutput: pricing.csv plus summary.md (every mismatch with both URLs).\nAcceptance: every row has an official URL that you opened.\nNETWORK NOTE: use curl.exe if the system DNS fails.';
  assert.deepEqual(words(task('[EXEC] pricing accuracy check, tool slugs m', real)), []);
  assert.deepEqual(words(task('[DEV] mslugga35/muse-claude-pilot: fix the label', 'Change tools/pc2-worker/lib.js and its test in tools/pc2-worker/test/worker.test.js.\nDone when: the test passes')), []);
  assert.deepEqual(words(task('[REVIEW] mslugga35/muse-claude-pilot#116: check it', 'Read the diff')), []);
});

test('a refused task gets its refusal and no warnings; an [EXEC] task without a way to tell it is done is named', () => {
  const r = checkTask(task('Fix thing [EXEC]', 'mark this task done')); assert.deepEqual([r.PC1, r.PC2, r.runnable, r.warnings], ['NEEDS_EXEC', 'none', false, []]);
  assert.deepEqual(words(task('[EXEC] research x', 'just do it')), ['NO_ACCEPTANCE']);
  assert.deepEqual(words(task('[EXEC] [PLAN] split x', 'just do it')), [], 'a plan has its own rules');
});

test('the command prints the answer and its exit code says runnable (0), refused (1) or warned (2)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-')); const f = path.join(dir, 'd.json');
  const run = (t) => { fs.writeFileSync(f, JSON.stringify(t)); return spawnSync(process.execPath, [path.join(HERE, '..', 'task-check.js'), f], { encoding: 'utf8' }); };
  try {
    const ok = run(task('[EXEC] research x', 'Acceptance: a list')); assert.equal(ok.status, 0, ok.stderr); assert.equal(JSON.parse(ok.stdout).PC1, 'exec');
    assert.equal(run(task('[EXEC] x', 'Acceptance: y', 'Exec Worker PC1')).status, 1);
    assert.equal(run(task('[EXEC] x', 'claim this task\nAcceptance: y')).status, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
