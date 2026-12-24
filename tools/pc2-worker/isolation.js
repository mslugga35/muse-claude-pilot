// Employer isolation, enforced in code (owner 2026-12-04): WJG/Formgen/employer and job-search work never reaches the
// autonomous worker, whatever the prompt says. Two layers, both deterministic:
//   1. isEmployerTask(task): the worker refuses such a task before any AI run (decideRun never picks it).
//   2. guard.js: a PreToolUse hook on every tool call of the headless run. Any tool input that names an employer path or
//      system, any non-board MCP tool, file: URLs, and any change to the guard or Claude settings is blocked (exit 2).
//      Unreadable input or a crash is blocked too (fail closed).
// This is defence in depth. The real boundary is the OS: worker-identity.ps1 runs the worker as its own standard Windows
// user, which cannot read Matt's profile (employer folders, ~/.secrets, browser profiles, Credential Manager) at all.
// Personal projects with similar words stay allowed: oracle-hcm-tables / hcm-tables.com is Matt's own site.

import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EMPLOYER_PATTERNS = Object.freeze([
  /sharepoint/i, /formgen/i, /\bwjg/i, /oracle-hcm-suite/i, /power[\s_-]?automate/i, /dataverse/i, /power[\s_-]?apps/i,
  /safety[\s_-]?forms?\b/i, /lockout[\s_-]?tagout/i, /\bloto\b/i, /dossier/i, /job[\s_-]?search/i, /\binterview(s|ing)?\b/i,
  /hcm[\s_-]?communicate/i, /\.wjg/i, /wjgei/i,
]);

export function mentionsEmployer(text) {
  const s = String(text || '');
  return EMPLOYER_PATTERNS.some((re) => re.test(s));
}

// A review of the guard's own code quotes its keyword list as regex literals (dhicy4, 12-15). In a board post, a regex literal
// with flags inside backticks (`/sharepoint/i`) is code, not a reference to employer work, so it is left out of the check.
// Only that form: a plain word, a path (no slash, colon or tilde in the body) or any text outside backticks still blocks.
const CODE_SPAN = /```[\s\S]*?```|`[^`\n]*`/g;
// The literal must stand alone (start of a token, flags end it): `/srv/formgen/i` or `~/dossier/i` are paths and still block.
const REGEX_LITERAL = /(?<![^\s`,;([])\/[^/\s:~`]+\/[gimsuy]+(?![\w/\\.~:-])/g;
// Only the guard's own patterns, by exact source: any other text shaped like a literal can carry a name and still blocks.
const OWN_SOURCES = new Set(EMPLOYER_PATTERNS.map((r) => r.source));
export function withoutQuotedPatterns(text) {
  return String(text || '').replace(CODE_SPAN, (span) => span.replace(REGEX_LITERAL, (m) => (OWN_SOURCES.has(m.slice(1, m.lastIndexOf('/'))) ? ' ' : m)));
}

/** True when a board task is employer / job-search work (title, details or any text field). */
export function isEmployerTask(task) {
  if (!task || typeof task !== 'object') return false;
  return mentionsEmployer([task.title, task.details, task.blocked, task.note].filter(Boolean).join('\n'));
}

// Reviews-only rules for a dedicated identity (owner v52). Second layer behind the run's own tool list: exact command forms and
// exact board actions, so text planted in a pull request cannot steer the run to another task, repo, room or person.
// The board's MCP tools, by exact name. The board server renamed them between 2026-12-20 and 2026-12-21 (tasks became
// tasks_assign_and_check_off_work, and so on), and the old exact-name rule refused every board call of a review run
// (e3nls0, p493kw). Both names are listed; any other name, including a future rename, stays blocked (fail closed).
export const BOARD_TOOLS = Object.freeze({
  tasks: Object.freeze(['mcp__crosswalk__tasks', 'mcp__crosswalk__tasks_assign_and_check_off_work']),
  read: Object.freeze(['mcp__crosswalk__read', 'mcp__crosswalk__read_messages_notes_and_calendar']),
  post: Object.freeze(['mcp__crosswalk__post', 'mcp__crosswalk__post_a_message_or_note']),
});
/** 'tasks', 'read' or 'post' for an allowed board tool name, else ''. */
export function boardTool(tool) {
  for (const [kind, names] of Object.entries(BOARD_TOOLS)) if (names.includes(tool)) return kind;
  return '';
}
const TASK_READ = ['list', 'get', 'status'];
const TASK_OWN = ['claim', 'done', 'block']; // never release: it drops the task's assignee
const POST_KEYS = ['crosswalk', 'brief', 'body', 'task', 'for', 'reply_to', 'agent', 'idempotency_key', 'fyi', 'follows_write_rules'];
const POST_FOR = /^(muse|lilslug \(muse\)|pilot harness( \(claude code pc2\))?)$/i;
// A result may also go back to the one agent that assigned this task (passed to the guard by the worker, never by the run).
const REPLY_TO = /^claude code pc\d{1,2}( session [0-9a-f]{8} \(interactive\))?$/i;
export const replyTarget = (via) => (REPLY_TO.test(String(via || '').trim()) ? String(via).trim() : '');
// The owner's project list (repos.json next to config.json; the worker can read it, not change it): ["repo", ...]. Anything not listed,
// and anything with an employer name whatever the list says, is refused. No list = no work. The GitHub key's own repository list is the
// second, separate lock.
export function readRepos(json) {
  let o; try { o = JSON.parse(String(json).replace(/^\uFEFF/, '')); } catch { o = null; }
  return Array.isArray(o) ? o.filter(repoOk) : [];
}
export function repoOk(r) {
  if (typeof r !== 'string' || !/^[A-Za-z0-9][\w.-]{0,99}$/.test(r) || mentionsEmployer(r)) return false;
  const s = r.toLowerCase().replace(/[-_.]/g, ''); // my_wjg-app, oracle_hcm_suite...
  return !/wjg|griffin|sharepoint|formgen|powerautomate|powerapps|dataverse|jobsearch|interview|oeresearch/.test(s) && !(s.includes('oraclehcm') && s !== 'oraclehcmtables'); // hcm-tables.com is the owner's own site
}
export function reviewAllowed(title, repos) {
  const r = reviewRepo(title).toLowerCase();
  return !!r && (repos || []).some((x) => x.toLowerCase() === r);
}
// Controlled development (owner v55): the files no run may change (they run code, steer agents or hold secrets).
export function parseDevTask(title, repos) {
  const m = /^\s*\[DEV\]\s+mslugga35\/([A-Za-z0-9][\w.-]*):\s+(\S.*)$/.exec(String(title || ''));
  return m && (repos || []).includes(m[1]) && repoOk(m[1]) ? { repo: m[1], title: m[2].trim() } : null;
}
/**
 * What kind of run a task needs (owner 2026-12-12: "Remove the unnecessary restriction based on task titles. Use actual task
 * authorization, capabilities and assignment metadata instead"). WHO may assign is decided in harnessTasks; this only picks tools:
 *   review   [REVIEW] <listed repo>#n: reads that repo, posts a verdict
 *   dev      [DEV] <listed repo>: edits a throwaway copy, no shell, no board
 *   general  everything else: the board, plus read-only GitHub for the ONE listed repo the task names (none or several = no repo)
 * null = refused: it asks for a review or development, but names no repo this worker has. A general run has no shell, no file edits and no
 * board files, so it could only end blocked (2026-12-13: PC2 blocked such tasks that way, e.g. "[DEV] pickleballcourts-app#8: ...").
 */
export function taskScope(task, repos) {
  const title = String(task?.title || '');
  const dev = parseDevTask(title, repos);
  if (dev) return { kind: 'dev', repo: dev.repo };
  if (reviewAllowed(title, repos)) return { kind: 'review', repo: reviewRepo(title) };
  if (/^\s*\[(DEV|REVIEW)\b/i.test(title)) return null;
  const named = new Set([...`${title}\n${task?.details || ''}`.matchAll(/mslugga35\/([A-Za-z0-9][\w.-]*)/g)].map((m) => m[1].replace(/\.+$/, '').replace(/\.git$/, '').toLowerCase()));
  const listed = (repos || []).filter((r) => repoOk(r) && named.has(r.toLowerCase()));
  return { kind: 'general', repo: named.size === 1 && listed.length === 1 ? listed[0] : '' };
}
export function forbiddenPath(rel) {
  const parts = String(rel).replace(/\\/g, '/').toLowerCase().split('/').map((p) => p.replace(/[ .]+$/, '')); // Windows drops trailing dots and spaces
  if (parts.some((p) => !p || p.includes(':') || p.includes('~') || ['.git', '.github', '.claude', '.husky', '.vscode', '.devcontainer', 'node_modules'].includes(p))) return true;
  return /^(\.gitmodules|\.lfsconfig|\.gitattributes|\.gitconfig|\.mcp\.json|claude(\.local)?\.md|agents\.md|codeowners|\.npmrc|\.env(\..*)?|\.dev\.vars(\..*)?)$/.test(parts[parts.length - 1]);
}
/** Is this an ordinary file inside the run's own clone? */
export function editableFile(file, root) {
  if (!root || typeof file !== 'string' || !path.win32.isAbsolute(file)) return false;
  const rel = path.win32.relative(path.win32.resolve(root), path.win32.resolve(file));
  return !!rel && !rel.startsWith('..') && !path.win32.isAbsolute(rel) && !forbiddenPath(rel);
}
/** Read, Glob and Grep of a development run stay inside its own clone: what it reads can end up in a public repo. */
function readsInside(tool, input, root) {
  const inside = (p) => {
    if (typeof p !== 'string' || /^[\\/]{2}/.test(p)) return false;
    const rel = path.win32.relative(path.win32.resolve(root), path.win32.resolve(root, p));
    return !rel.startsWith('..') && !path.win32.isAbsolute(rel);
  };
  if (/^read$/i.test(tool)) return inside(input.file_path);
  if (input.path !== undefined && !inside(input.path)) return false;
  return [/^glob$/i.test(tool) ? input.pattern : undefined, input.glob].every((g) => g === undefined || (typeof g === 'string' && !/\.\.|^[\\/~]|:/.test(g)));
}
/**
 * The folder where Claude Code saves this run's own oversized tool results, from the hook payload (written by Claude Code, not by the
 * model). It is the only local folder a review or general run needs: repository files come through gh-file.js. '' = none.
 */
export function ownResults(payload) {
  const m = /^(.*[\\/]([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}))\.jsonl$/i.exec(String(payload?.transcript_path ?? ''));
  return m && m[2] === payload.session_id && path.win32.isAbsolute(m[1]) ? `${m[1]}\\tool-results` : '';
}
const READ_KEYS = ['action', 'crosswalk', 'peek', 'scope', 'filter', 'cursor', 'budget_tokens', 'limit', 'query', 'agent'];
const REPO = '-R mslugga35/[A-Za-z0-9][A-Za-z0-9._-]*';
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function reviewReaderPath() { return fileURLToPath(new URL('./gh-file.js', import.meta.url)).replace(/\\/g, '/'); }
const BASH_FORMS = [
  new RegExp(`^gh pr view \\d{1,6} ${REPO}( --json [A-Za-z,]+)?$`),
  new RegExp(`^gh pr diff \\d{1,6} ${REPO}( --name-only)?$`),
  new RegExp(`^gh pr checks \\d{1,6} ${REPO}$`),
  new RegExp(`^node ${escapeRe(reviewReaderPath())} [A-Za-z0-9][A-Za-z0-9._-]* [0-9a-f]{7,40} ([A-Za-z0-9._@/-]+|"[A-Za-z0-9._@()[\\] /-]+")$`),
];
/** The one repo a review task is about, from its title. A review run can read that repo and no other. */
export function reviewRepo(title) {
  return (/^\s*\[REVIEW\]\s+mslugga35\/([A-Za-z0-9][\w.-]*)#\d{1,6}\b/i.exec(String(title || '')) || [])[1] || '';
}
// Read from its fixed position in the two command forms, never searched for: a quoted path may contain spaces and "-R".
const READER_REPO = new RegExp(`^node ${escapeRe(reviewReaderPath())} ([\\w.-]+) `);
const commandRepo = (c) => (/^gh pr [a-z]+ \d+ -R mslugga35\/([\w.-]+)(?: |$)/.exec(c) || READER_REPO.exec(c) || [])[1];
/** Why this post is refused, or null. */
function postBlock(input, taskId, { replyTo, self, otherIds }) {
  // The daily numbers are posted by fixed code only; a run may not imitate them or take their one-per-day key.
  if (/\[\s*DAILY(?![a-z0-9])|daily-worker-summary/i.test(`${input.brief} ${input.body}`) || /^\s*(daily|worker)-/i.test(String(input.idempotency_key ?? ''))) return 'only the worker itself posts the daily numbers';
  const plain = (s) => String(s ?? '').normalize('NFKC').replace(/\p{Cf}+/gu, '').replace(/\s+/g, ' ');
  if (/^[^\p{L}\p{N}]*(ACK|PROGRESS|ENDED)\b/iu.test(plain(input.brief)) || /Posted by the worker itself/i.test(plain(input.body))) return 'only the worker itself posts pickup, progress and end notices';
  // Names the field: without it a run that only added a stray "action" could not correct itself and gave its finished work up (2026-12-13).
  const extra = Object.keys(input).filter((k) => !POST_KEYS.includes(k));
  if (extra.length) return `plain posts to museclaudepilot only. Post again without ${extra.slice(0, 5).map((k) => `"${k.replace(/[^\w-]/g, '').slice(0, 30)}"`).join(', ')}; allowed fields: ${POST_KEYS.join(', ')}`;
  if (input.crosswalk !== 'museclaudepilot') return 'plain posts to museclaudepilot only: set crosswalk to "museclaudepilot"';
  if (input.agent !== undefined && !(typeof input.agent === 'string' && /^(claude code pc\d{1,2}|pilot harness \(claude code pc2\))$/i.test(input.agent) && (!self || input.agent.toLowerCase() === self.toLowerCase()))) return 'a post may only carry the worker\'s own name';
  // The worker reads its own posts as the state of the tasks their first line names, so a run may name no other open task there.
  if (/T-\d{8}-\d{2}/i.test(plain(input.brief))) return 'the first line may name no T-... task alias: put it in the body';
  if (otherIds.some((id) => new RegExp(`(^|[^a-z0-9])${id}($|[^a-z0-9])`, 'i').test(plain(input.brief)))) return 'the first line may name no other open task: put other task ids in the body';
  if (input.follows_write_rules !== undefined && typeof input.follows_write_rules !== 'boolean') return 'plain posts to museclaudepilot only';
  if (input.task !== undefined && input.task !== taskId) return 'a post may only link its own task';
  if (input.for !== undefined && ![].concat(input.for).every((n) => typeof n === 'string' && (POST_FOR.test(n) || (replyTo && n.trim().toLowerCase() === replyTo.toLowerCase())))) return 'posts may only be addressed to Muse, Pilot Harness or whoever assigned this task';
  return null;
}
export const OUTBOX_STATUS = Object.freeze(['READY FOR REVIEW', 'BLOCKED', 'DONE']);
const OUTBOX_KEYS = ['taskId', 'status', 'brief', 'body', 'for'];
export const OUTBOX_MAX_BYTES = 64 * 1024; // one limit for the guard (bytes written) and the worker (bytes read)
/**
 * The one shape of a result file (owner v137), checked by the guard when the run writes it AND by the worker when it reads it back, so a
 * file the run was allowed to write is a file the worker accepts. Reasons are fixed words: no file content in them.
 */
export function parseOutbox(raw, taskId) {
  let e; try { e = JSON.parse(String(raw).replace(/^\uFEFF/, '')); } catch { return { ok: false, reason: 'not valid JSON' }; }
  const no = (reason) => ({ ok: false, reason });
  if (!e || typeof e !== 'object' || Array.isArray(e)) return no('not a JSON object');
  if (Object.keys(e).some((k) => !OUTBOX_KEYS.includes(k))) return no('unknown field (allowed: taskId, status, brief, body, for)');
  if (e.taskId !== taskId) return no('taskId is not this task');
  if (!OUTBOX_STATUS.includes(e.status)) return no('status must be READY FOR REVIEW, BLOCKED or DONE');
  if (typeof e.brief !== 'string' || !e.brief.replace(/\s+/g, ' ').trim()) return no('brief is empty');
  if (e.brief.length > 500) return no('brief is longer than 500 characters');
  if (typeof e.body !== 'string') return no('body must be text');
  if (e.body.length > 15000) return no('body is longer than 15000 characters');
  if (e.for !== undefined && (typeof e.for !== 'string' || e.for.length > 80)) return no('for must be a short text');
  return { ok: true, e };
}
/** The one file a run may write (owner v137): its own result outbox file, named exactly. Same file only: no \.., 8.3, trailing dot or stream form equals it. */
export function sameOutboxFile(file, outbox) {
  if (typeof file !== 'string' || typeof outbox !== 'string' || !outbox || !path.win32.isAbsolute(file) || !path.win32.isAbsolute(outbox)) return false;
  return path.win32.resolve(file).toLowerCase() === path.win32.resolve(outbox).toLowerCase();
}
/** A Write of the run's own result file (named by the worker for this task), never in a development run. */
const isOutboxWrite = (tool, input, taskId, devRoot, outbox) => /^write$/i.test(tool) && !devRoot && sameOutboxFile(input.file_path, outbox) && !!taskId
  && path.win32.basename(outbox).toLowerCase() === `${taskId}.json`.toLowerCase();
/**
 * Why a result file from the outbox may not be posted, or null. The same checks as for a post the AI makes itself (postBlock and the
 * employer words), run by the worker before it posts the file for the run.
 */
export function outboxBlock(post, taskId, { replyTo = '', self = '', otherIds = [] } = {}) {
  const input = { crosswalk: 'museclaudepilot', brief: post.brief, body: post.body, task: taskId, idempotency_key: post.idempotency_key, ...(post.for ? { for: post.for } : {}) };
  const why = postBlock(input, taskId, { replyTo: replyTarget(replyTo), self, otherIds: otherIds.filter((x) => /^[a-z0-9]{6}$/.test(x) && x !== taskId) });
  if (why) return why;
  if (mentionsEmployer(JSON.stringify({ ...input, body: withoutQuotedPatterns(input.body) }))) return 'employer-isolated text';
  return null;
}
function reviewBlock(tool, input, taskId, devRoot, repo, { replyTo = '', self = '', otherIds = [], results = '', outbox = '' } = {}) {
  if (devRoot) { // a development run edits files and nothing else: no shell at all, and fixed code (dev-run.js) finishes the task
    if (/^(bash|powershell)$/i.test(tool)) return 'a development run has no shell';
    if (/^web(fetch|search)$/i.test(tool)) return 'a development run has no web access'; // second lock behind --tools: its copy may be a private project
    if (/^(read|glob|grep)$/i.test(tool) && !readsInside(tool, input, devRoot)) return 'a development run may only read its own copy';
    if (/^mcp__/i.test(tool)) return 'a development run has no board access'; // its edits can end up in a public repo; fixed code claims, reports and closes the task
  } else if (/^(read|glob|grep)$/i.test(tool)) {
    // Text planted in a pull request must not make a run read this account's files (its keys are among them) and post them to the board.
    const target = /^read$/i.test(tool) ? input.file_path : input.path;
    if (!results || typeof target !== 'string' || !path.win32.isAbsolute(target) || !readsInside(tool, input, results)) return 'this run may only read its own saved tool results; read repository files with the gh-file.js command';
  }
  // The one exception: Write of the run's own result file (named by the worker), nothing else in the call, and not in a development run.
  const outboxWrite = isOutboxWrite(tool, input, taskId, devRoot, outbox);
  if (outboxWrite) {
    if (typeof input.content !== 'string' || Buffer.byteLength(input.content) > OUTBOX_MAX_BYTES || Object.keys(input).some((k) => !['file_path', 'content'].includes(k))) return 'the result file takes only file_path and content (at most 64 KB)';
    const p = parseOutbox(input.content, taskId);
    if (!p.ok) return `the result file is rejected: ${p.reason}. This refusal is not final: correct the file and write it again`;
  }
  if (/^(edit|write|multiedit|notebookedit)$/i.test(tool) && !outboxWrite && !editableFile(input.file_path ?? input.notebook_path, devRoot)) return 'only ordinary files in this run\'s own copy may be changed (the result file is the one other file a run may write)';
  const board = boardTool(tool);
  if (/^mcp__/i.test(tool) && !board) return 'this worker may only use board tasks, read and post';
  if (board === 'tasks' && !TASK_READ.includes(input.action) && !(TASK_OWN.includes(input.action) && taskId && input.id === taskId)) return 'this worker may only claim, block or finish its own task';
  if (board === 'post') {
    const why = postBlock(input, taskId, { replyTo, self, otherIds });
    // These rules are about the form of a post, so a corrected one is welcome: runs gave finished results up after one refusal (2026-12-13).
    if (why) return `${why}. This refusal is not final: correct the post and send it again`;
  }
  if (board === 'read' && (!['all', 'new', 'search'].includes(input.action) || !['museclaudepilot', 'museclaudepilot/tasks'].includes(input.crosswalk) || Object.keys(input).some((k) => !READ_KEYS.includes(k)))) return 'only the museclaudepilot board may be read';
  if (/^(bash|powershell)$/i.test(tool) && !(tool === 'Bash' && BASH_FORMS.some((re) => re.test(String(input.command ?? ''))))) return 'only the exact review commands are allowed';
  if (tool === 'Bash' && (!repo || String(commandRepo(input.command)).toLowerCase() !== repo.toLowerCase())) return 'a review may only read the repo its own task names';
  return null;
}

/** Hook decision for one PreToolUse payload: { block: bool, reason }. */
// legacy = the worker still runs as Matt (no dedicated identity yet): it posts through the account's crosswalk connector.
// taskId = the run's own board task (dedicated identity); without it no task can be claimed or changed.
export function guardDecision(raw, { legacy = false, taskId = '', devRoot = '', repo = '', replyTo = '', self = '', otherIds = [], outbox = '' } = {}) {
  let p;
  try { p = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return { block: true, reason: 'isolation-guard: unreadable hook input (fail closed)' }; }
  if (!p || typeof p !== 'object') return { block: true, reason: 'isolation-guard: empty hook input (fail closed)' };
  const tool = String(p.tool_name || '');
  const blob = JSON.stringify(p.tool_input ?? {}) + ' ' + tool;
  // Only the board's MCP server may be used (Gmail, Drive, other connectors can reach employer mail and files).
  const board = legacy ? /^mcp__(claude_ai_)?crosswalk__/i : /^mcp__crosswalk__/i;
  if (/^mcp__/i.test(tool) && !board.test(tool)) return { block: true, reason: 'isolation-guard: only the board (crosswalk) MCP tools are allowed in worker runs' };
  if (!legacy) {
    const why = reviewBlock(tool, p.tool_input && typeof p.tool_input === 'object' ? p.tool_input : {}, taskId, devRoot, repo, { replyTo: replyTarget(replyTo), self, otherIds: otherIds.filter((x) => /^[a-z0-9]{6}$/.test(x) && x !== taskId), results: ownResults(p), outbox });
    if (why) return { block: true, reason: `isolation-guard: ${why}` };
    // Nothing that opens the worker's own sign-ins. File tools only: a review may mention these words in its post.
    if (/^(bash|read|glob|grep)$/i.test(tool) && /changes-key|muse-ops-worker[\\/]+(drive-|auth-health|push-check)|MuseOps[\\/]+PC\d[\\/]+drive\.json|~\d+[\\/]|GitHub CLI|hosts\.yml|\.git-credentials|\.credentials\.json/i.test(blob)) return { block: true, reason: 'isolation-guard: sign-ins and tokens are off limits' };
  }
  // No local files through the web tools.
  if (/^web(fetch|search)$/i.test(tool) && /file:/i.test(blob)) return { block: true, reason: 'isolation-guard: file: URLs are not allowed' };
  // The run may not touch its own guard, its settings, or any Claude settings file (cannot switch the guard off), nor its
  // stored keys or the helper that reads the board key.
  // The content of the run's own result file is report text, not a path or a command: a review of this very code must be able to name its files
  // (i8z7yl: 5 finished reviews were refused here and lost). Its path and every other field are still checked, and so is every other tool.
  const input = p.tool_input && typeof p.tool_input === 'object' ? p.tool_input : {};
  const named = !legacy && isOutboxWrite(tool, input, taskId, devRoot, outbox) ? JSON.stringify({ ...input, content: '' }) + ' ' + tool : blob;
  if (/isolation(-settings)?\.js(on)?|guard\.js|board-headers|[\\/]+\.claude[\\/]+settings|disableAllHooks|muse-ops-worker[\\/]+(app|isolation|config|board-mcp|creds)/i.test(named)) return { block: true, reason: 'isolation-guard: the worker may not change its guard or settings' };
  // Only the post's free text (body), on the raw string; every other field is checked as is.
  const checked = boardTool(tool) === 'post' && typeof input.body === 'string' ? JSON.stringify({ ...input, body: withoutQuotedPatterns(input.body) }) + ' ' + tool : blob;
  if (mentionsEmployer(checked)) return { block: true, reason: 'isolation-guard: employer-isolated (WJG/Formgen/employer or job-search). This worker never touches that work; block the task with the note "employer-isolated: owner handles directly".' };
  return { block: false };
}

