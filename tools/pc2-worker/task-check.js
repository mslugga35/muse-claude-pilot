// Will a worker take this task, and can it finish it? Run it on a draft BEFORE the task is written (c4igy2).
//   node tools/pc2-worker/task-check.js draft.json     draft: { "for": "...", "via": "Muse", "title": "...", "details": "..." }
// Two answers, kept apart on purpose:
// 1. verdict: what the workers' own selection code says (harnessTasks / refusedTasks), so it cannot drift from what they do.
// 2. warnings: the task would be taken but asks for something its kind of run does not have. On 2026-12-21 every one of the failed night tasks
//    was routed correctly and stopped for this reason, so the verdict alone would have passed them all. A warning is a hint from the wording,
//    never a refusal: read it, then change the task or keep it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MACHINE_PROFILES, WORKER_DEFAULTS, harnessTasks, refusedTasks, isExecTask, isPlan } from './lib.js';
import { forbiddenPath, taskScope } from './isolation.js';

// Public repositories only: a development run clones without a sign-in (ROUTING-CONTRACT.md section 3).
export const DEV_REPOS = ['dailyaibetting', 'dawnbrief', 'muse-claude-pilot', 'titlescore'];
/** The repositories a worker accepts: its installed repos.json where this PC has one, else null (then only the public ones are known). */
export function installedRepos(root = path.join(process.env.ProgramData || 'C:\\ProgramData', 'MuseOps')) {
  for (const pc of ['PC1', 'PC2']) try { const r = JSON.parse(fs.readFileSync(path.join(root, pc, 'repos.json'), 'utf8')); if (Array.isArray(r) && r.length) return r; } catch { /* not this PC */ }
  return null;
}
const cfg = (pc, repos) => ({ ...WORKER_DEFAULTS, ...MACHINE_PROFILES[pc], reviewOnly: true, repos: repos || DEV_REPOS, execKey: false,
  exec: { enabled: true, base: `C:\\ProgramData\\MuseOps\\${pc}-exec`, task: `MuseOps-${pc}Exec`, limitMinutes: 45, budgetUsd: 5 } });

/** 'exec' | 'dev' | 'review' = taken; a refusal word of ROUTING-CONTRACT.md section 4; 'none' = not addressed to this PC's worker. */
export function verdict(task, pc, repos = null) {
  const row = { ...task, id: 'draft1', status: 'open', by: 'you', created_at: '2026-01-01T00:00:00Z' }; const c = cfg(pc, repos);
  if (harnessTasks([row], c).length) return isExecTask(row, c) ? 'exec' : taskScope(row, c.repos)?.kind;
  return refusedTasks([row], c)[0]?.why || 'none';
}

const BOARD = /\b(claim this task|mark (this|the) task (as )?done|post (a|the) result\b|result post\b|(this|the) task is checked off)/i;
const PUSH = /\bpush (it|the|a|to|your)\b|\b(open|create|raise)\b.{0,20}\b(pr|pull request)\b/i;
const MACHINE = /\b(installed (worker )?(code|files|config\w*)|worker'?s? logs?|code\/logs|credentialed|sign(ed)?-in session|private repo(sitory)?)\b/i;
const ELSEWHERE = /\bworker-changes tree\b|\bfrom its board task\b/i;

/** What the text asks for that this kind of run cannot do. Fixed sentences, so a warning never repeats the task's own words. */
export function warnings(task, kind) {
  const text = `${task.title || ''}\n${task.details || ''}`; const out = [];
  if (kind === 'dev') {
    const names = (text.match(/[\w.\\/-]+/g) || []).map((n) => n.replace(/^(\.?[\\/])+|[\\/.]+$/g, '')).filter((n) => /\w/.test(n) && !/[\\/]{2}|(^|[\\/])\.\.?([\\/]|$)/.test(n)); // no URLs, no "./" or ".."
    if (names.some((n) => forbiddenPath(n))) out.push('PROTECTED_FILE: names a file a development run may not change (CLAUDE.md, .github, env files). The whole change would be dropped: use an interactive session.');
    if (BOARD.test(text) || PUSH.test(text)) out.push('NO_BOARD_OR_PUSH: a development run only edits files. The worker saves the patch, runs the tests and reports: leave out claim, post, push, pull request and done.');
    if (ELSEWHERE.test(text)) out.push('INPUT_ELSEWHERE: needs text from the board or another repository. The run sees one repository and this task: put the input in the details.');
  }
  if (kind === 'dev' && !DEV_REPOS.includes(/^\s*\[DEV\]\s+mslugga35\/([\w.-]+)/i.exec(task.title || '')?.[1])) out.push('PRIVATE_REPO: a development run clones without a sign-in, so only a public repository works. Use an interactive session.');
  if (kind === 'exec') {
    if (BOARD.test(text)) out.push('NO_BOARD: the sandbox cannot reach the board and ends BLOCKED when asked to. The worker publishes the files and closes the task: ask for files only.');
    if (PUSH.test(text)) out.push('NO_PUSH: the sandbox has no GitHub sign-in. Use [DEV] for a repository change.');
    if (MACHINE.test(text)) out.push('NEEDS_THE_PC: names installed code, logs, a sign-in or a private repository. The sandbox has the public internet and its own folder: use an interactive session.');
  }
  if (kind === 'exec' && isPlan(task) === false && !/^(acceptance|done when):/im.test(task.details || '')) out.push('NO_ACCEPTANCE: no line that starts with "Acceptance:" or "Done when:".');
  return out;
}

export function checkTask(task, repos = null) {
  const by = Object.fromEntries(['PC1', 'PC2'].map((pc) => [pc, verdict(task, pc, repos)]));
  const kind = Object.values(by).find((v) => ['exec', 'dev', 'review'].includes(v));
  // Without a repos.json a SCOPE for a private repository may be wrong: say so instead of guessing.
  const unsure = !repos && Object.values(by).includes('SCOPE') ? ['REPOS_UNKNOWN: no installed repos.json here, so only the public repositories are known. A listed private one may be accepted for [REVIEW].'] : [];
  return { ...by, runnable: !!kind, warnings: kind ? warnings(task, kind) : unsure };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = checkTask(JSON.parse(fs.readFileSync(process.argv[2], 'utf8')), installedRepos());
  console.log(JSON.stringify(r, null, 2)); process.exitCode = !r.runnable ? 1 : r.warnings.length ? 2 : 0;
}
