// Employer isolation, enforced in code (owner 2026-12-04): WJG/Formgen/employer and job-search work never reaches the
// autonomous worker, whatever the prompt says. Two layers, both deterministic:
//   1. isEmployerTask(task): the worker refuses such a task before any AI run (decideRun never picks it).
//   2. isolation-guard (CLI below): a PreToolUse hook on every tool call of the headless run. Any tool input that names an
//      employer path or system is blocked (exit 2). Unreadable hook input is blocked too (fail closed).
// Personal projects with similar words stay allowed: oracle-hcm-tables / hcm-tables.com is Matt's own site.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const EMPLOYER_PATTERNS = Object.freeze([
  /sharepoint/i, /formgen/i, /\bwjg/i, /oracle-hcm-suite/i, /power[\s_-]?automate/i, /dataverse/i, /power[\s_-]?apps/i,
  /safety[\s_-]?forms?\b/i, /lockout[\s_-]?tagout/i, /\bloto\b/i, /dossier/i, /job[\s_-]?search/i, /\binterview(s|ing)?\b/i,
  /hcm[\s_-]?communicate/i, /\.wjg/i, /wjgei/i,
]);

export function mentionsEmployer(text) {
  const s = String(text || '');
  return EMPLOYER_PATTERNS.some((re) => re.test(s));
}

/** True when a board task is employer / job-search work (title, details or any text field). */
export function isEmployerTask(task) {
  if (!task || typeof task !== 'object') return false;
  return mentionsEmployer([task.title, task.details, task.blocked, task.note].filter(Boolean).join('\n'));
}

/** Hook decision for one PreToolUse payload: { block: bool, reason }. */
export function guardDecision(raw) {
  let p;
  try { p = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return { block: true, reason: 'isolation-guard: unreadable hook input (fail closed)' }; }
  if (!p || typeof p !== 'object') return { block: true, reason: 'isolation-guard: empty hook input (fail closed)' };
  const blob = JSON.stringify(p.tool_input ?? {}) + ' ' + String(p.tool_name || '');
  if (mentionsEmployer(blob)) return { block: true, reason: 'isolation-guard: employer-isolated (WJG/Formgen/employer or job-search). This worker never touches that work; block the task with the note "employer-isolated: owner handles directly".' };
  return { block: false };
}

// CLI: node isolation.js  (reads the hook payload on stdin; exit 2 = block, 0 = allow)
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch { /* empty */ }
  const d = guardDecision(raw);
  if (d.block) { process.stderr.write(d.reason + '\n'); process.exit(2); }
  process.exit(0);
}
