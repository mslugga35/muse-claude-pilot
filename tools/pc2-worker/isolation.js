// Employer isolation, enforced in code (owner 2026-12-04): WJG/Formgen/employer and job-search work never reaches the
// autonomous worker, whatever the prompt says. Two layers, both deterministic:
//   1. isEmployerTask(task): the worker refuses such a task before any AI run (decideRun never picks it).
//   2. guard.js: a PreToolUse hook on every tool call of the headless run. Any tool input that names an employer path or
//      system, any non-board MCP tool, file: URLs, and any change to the guard or Claude settings is blocked (exit 2).
//      Unreadable input or a crash is blocked too (fail closed).
// This is defence in depth. The real boundary is the OS: worker-identity.ps1 runs the worker as its own standard Windows
// user, which cannot read Matt's profile (employer folders, ~/.secrets, browser profiles, Credential Manager) at all.
// Personal projects with similar words stay allowed: oracle-hcm-tables / hcm-tables.com is Matt's own site.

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
// legacy = the worker still runs as Matt (no dedicated identity yet): it posts through the account's crosswalk connector.
export function guardDecision(raw, { legacy = false } = {}) {
  let p;
  try { p = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return { block: true, reason: 'isolation-guard: unreadable hook input (fail closed)' }; }
  if (!p || typeof p !== 'object') return { block: true, reason: 'isolation-guard: empty hook input (fail closed)' };
  const tool = String(p.tool_name || '');
  const blob = JSON.stringify(p.tool_input ?? {}) + ' ' + tool;
  // Only the board's MCP server may be used (Gmail, Drive, other connectors can reach employer mail and files).
  const board = legacy ? /^mcp__(claude_ai_)?crosswalk__/i : /^mcp__crosswalk__/i;
  if (/^mcp__/i.test(tool) && !board.test(tool)) return { block: true, reason: 'isolation-guard: only the board (crosswalk) MCP tools are allowed in worker runs' };
  // Dedicated identity: the board is for working its own task. It cannot add, reassign or delete tasks, or message outside the board.
  if (!legacy && /^mcp__crosswalk__tasks$/i.test(tool) && !['list', 'get', 'status', 'claim', 'release', 'done', 'block'].includes(p.tool_input?.action)) return { block: true, reason: 'isolation-guard: this worker may only read, claim, release, block or finish tasks' };
  if (!legacy && /^mcp__crosswalk__post$/i.test(tool) && p.tool_input?.to !== undefined) return { block: true, reason: 'isolation-guard: posts go to the board only' };
  // Nothing that prints or opens the worker's own sign-ins (GitHub token, Claude login).
  if (!legacy && /\bgh(\.exe)?["']?\s+(auth|config|secret)\b|GitHub CLI|hosts\.yml|\.git-credentials|\.credentials\.json|credential\s+(fill|get)/i.test(blob)) return { block: true, reason: 'isolation-guard: sign-ins and tokens are off limits' };
  // No local files through the web tools.
  if (/^web(fetch|search)$/i.test(tool) && /file:/i.test(blob)) return { block: true, reason: 'isolation-guard: file: URLs are not allowed' };
  // The run may not touch its own guard, its settings, or any Claude settings file (cannot switch the guard off), nor its
  // stored keys or the helper that reads the board key.
  if (/isolation(-settings)?\.js(on)?|guard\.js|board-headers|[\\/]+\.claude[\\/]+settings|disableAllHooks|muse-ops-worker[\\/]+(app|isolation|config|board-mcp|creds)/i.test(blob)) return { block: true, reason: 'isolation-guard: the worker may not change its guard or settings' };
  if (mentionsEmployer(blob)) return { block: true, reason: 'isolation-guard: employer-isolated (WJG/Formgen/employer or job-search). This worker never touches that work; block the task with the note "employer-isolated: owner handles directly".' };
  return { block: false };
}

