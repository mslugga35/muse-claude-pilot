// Execution role, broker side (P0-1218 Phase B; the binding contract is docs/architecture/EXEC-CONTRACT.md).
// The worker process (the key holder) claims an [EXEC] task, writes the job into <base>\in\<id>\, starts the keyless sandbox account's task
// (schtasks /Run, nothing else), reads back <base>\out\<id>.json + out\<id>\, checks every byte of it, publishes it to worker-changes and
// writes the board result into its own outbox, which the existing deliverOutbox posts and closes. No AI runs here, and nothing the sandbox
// wrote is executed, followed (links) or posted unchecked. Every outside call (git, schtasks, board, clock) is injected so tests use fakes.
// Planned children (D2): a task titled "[EXEC] [PLAN] ..." runs like any other. When it ends DONE and its results are published, fixed code reads
// the result file next-tasks.json (a JSON array of at most 3 { title, details }, 16 KB at most) and files each valid item as ONE [EXEC] task for
// this PC's own worker (planChildren). Each child is recorded in planned.json in the worker home: at most 3 per plan, 12 per PC per UTC day. That
// ledger is the only thing that makes a child trusted (lib.js isPlannedChild). A child is never a PLAN itself. A problem with the plan output is
// logged and skipped: it never changes the outcome of the task that wrote it.
// Automatic plans (D3): when the worker is idle, fixed code may file ONE "[EXEC] [PLAN] split <id>" task for a board task whose author wrote a
// NEEDS-SPLIT: line (fileAutoPlan). It is recorded in the same ledger with kind "plan"; plan jobs get no network-capable tool (job.plan, exec-runner.js).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { SAFE, tool, looksSecret, publishResults, windowsBadName } from './dev-run.js';
import { forbiddenPath, taskScope, parseOutbox, mentionsEmployer } from './isolation.js';
import { isPlan, WORKER_VIA, splitCandidate, selectSplitInput } from './lib.js';
import { plannedTask, AUTO_PLAN_TITLE } from '../wake-poller/lib.js';

export const EXEC_STATUSES = Object.freeze(['DONE', 'BLOCKED', 'FAILED', 'TIMED_OUT', 'ERROR']);
export const TEXT_EXT = Object.freeze(['.md', '.txt', '.json', '.csv', '.log', '.html', '.js', '.ts', '.py', '.ps1', '.sh', '.yml', '.yaml', '.xml', '.sql', '.css']);
// result: the runner adds a small `stats` object (coordinator note 2026-12-18), so the result file may be larger than the test runner's 4 KB.
// dirs/entries/depth (L1): the output tree is walked and copied, so its shape is capped too, not only its bytes.
export const EXEC_LIMITS = Object.freeze({ result: 16 * 1024, summary: 8 * 1024, files: 60, bytes: 1024 * 1024, patch: 1024 * 1024, reason: 200, dirs: 200, entries: 200, depth: 8, postSummary: 1500 });
/** A rejection with fixed words (safe to put in a reason). Anything else thrown (fs errors carry sandbox-chosen paths) maps to a code (L3). */
const fixed = (m) => Object.assign(new Error(m), { fixedWords: true });
export const whyOf = (e) => (e?.fixedWords ? e.message : /^E[A-Z0-9]{2,20}$/.test(String(e?.code || '')) ? `fs error ${e.code}` : 'fs error');
const statB = (io, p) => (io.lstat || fs.lstatSync)(p, { bigint: true });
const big = (v) => { try { return BigInt(v); } catch { return -1n; } };
const realOf = (io, p) => (io.realpath || fs.realpathSync.native || fs.realpathSync)(p);
const samePath = (a, b) => (process.platform === 'win32' ? String(a).toLowerCase() === String(b).toLowerCase() : a === b);
export const execOutboxDir = (home) => path.join(home, 'outbox-exec');
const ID = /^[a-z0-9]{6}$/;
const FAIL = new Set(['FAILED', 'TIMED_OUT', 'ERROR']);
const RESULTS_URL = (sha) => `https://github.com/mslugga35/worker-changes/tree/${sha}`;
const PATCH_URL = (sha, repo) => `https://github.com/mslugga35/worker-changes/blob/${sha}/${repo}.patch`;

/** progress.json (taskId, step, at), written whole at each step: a stale step beside a fresh heartbeat = HUNG. Never throws. */
export function writeProgress(home, taskId, step, at = new Date(), extra = {}) {
  try {
    const dir = path.join(home, 'exec'); fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'progress.json');
    fs.writeFileSync(`${f}.tmp`, JSON.stringify({ taskId, step, at: new Date(at).toISOString(), ...extra })); fs.renameSync(`${f}.tmp`, f);
  } catch { /* reporting only */ }
}

/** The one listed repo the task names (exactly one, as the general scope rule), or ''. Only then does the job get src\. */
export const execRepo = (task, repos) => taskScope({ title: '', details: `${task?.title || ''}\n${task?.details || ''}` }, repos)?.repo || '';
/** Does the task text ask for an independent review of a results-only run? */
export const asksReview = (task) => /\bindependent review\b/i.test(`${task?.title || ''}\n${task?.details || ''}`);

/**
 * Writes the job: in\<id>\job.json (job.tmp, then renamed, so the runner never sees half a job), with a fresh 32-hex nonce, and src\ only
 * when the task names exactly one listed repo: the broker's own shallow clone (dev-run prepare: read-only key, SAFE config), copied by git
 * checkout-index (files only, no .git, no link followed). An empty copy gets no src\ at all. Returns { nonce, job, clone }.
 */
export async function prepareExec({ home, workDir, base, taskId, task, repos, machine, exec, prepare, run = tool, clock = Date.now, nonce = crypto.randomBytes(16).toString('hex') }) {
  if (!ID.test(taskId) || !/^PC[12]$/.test(machine) || !/^[0-9a-f]{32}$/.test(nonce)) throw new Error('bad exec job');
  if (!fs.existsSync(path.join(base, 'in'))) throw new Error('exec not installed');
  const title = String(task?.title || '').slice(0, 300); const details = String(task?.details || '').slice(0, 20000);
  let repo = execRepo(task, repos);
  const clone = repo ? await prepare({ home, workDir, taskId, repo, details: `${title}\n\n${details}`, machine, run }) : null;
  const dir = path.join(base, 'in', taskId);
  // Exactly one job waits at a time (the runner purges out\ before each job): anything else in in\ (a job left by a crashed check) goes
  // first. The broker owns in\; the sandbox can only read it.
  for (const name of fs.readdirSync(path.join(base, 'in'))) fs.rmSync(path.join(base, 'in', name), { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  if (clone) {
    const src = path.join(dir, 'src');
    fs.mkdirSync(src);
    await run('git', [...SAFE, '-C', clone.dir, 'checkout-index', '--all', '--force', `--prefix=${src.replace(/\\/g, '/')}/`]);
    if (!fs.readdirSync(src).length) { fs.rmSync(src, { recursive: true, force: true }); repo = ''; } // never an empty src\
  }
  // jobAt: when the broker wrote this job. A result counts only when the runner started its run at or after it (runStartedAt), so an answer
  // to an earlier job of the same task can never be taken for this one, even with a reused nonce. Kept in prep and in progress.json.
  const jobAt = clock();
  // M3: what out\<id>.json was when this job was written (null = absent). That file is the sandbox's leftover, not an answer: as long as it
  // is still the same file (ino, mtime), it is never read or judged, even when it is unsafe (a link left there would else end the next job).
  const pre = resultSnapshot(path.join(base, 'out', `${taskId}.json`));
  const job = { taskId, nonce, title, details, repo, plan: isPlan(task), limitMinutes: Math.min(exec.limitMinutes, EXEC_MAX_MINUTES), budgetUsd: exec.budgetUsd, createdAt: new Date(jobAt).toISOString() };
  fs.writeFileSync(path.join(dir, 'job.tmp'), JSON.stringify(job));
  fs.renameSync(path.join(dir, 'job.tmp'), path.join(dir, 'job.json'));
  writeProgress(home, taskId, 'job written', new Date(jobAt), { jobAt: new Date(jobAt).toISOString() });
  return { nonce, job, jobAt, pre, clone: repo ? clone : null };
}
/** L6: no exec run is longer than this, whatever the config says (lib.js execConfig refuses more, this is the second line). */
export const EXEC_MAX_MINUTES = 45;
/** lstat (no follow, bigint) of a sandbox file: { ino, mtimeNs } as strings, or null when it is absent. */
export function resultSnapshot(file, io = {}) {
  try { const st = statB(io, file); return { ino: String(st.ino), mtimeNs: String(st.mtimeNs ?? st.mtimeMs) }; } catch { return null; }
}

/** Did the runner start this run at or after the broker wrote the job (jobAt, ms)? runStartedAt must be a strict ISO time with Z. */
export const startedAfterJob = (r, jobAt) => typeof r?.runStartedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(r.runStartedAt)
  && Number.isFinite(jobAt) && Date.parse(r.runStartedAt) >= jobAt;
/**
 * The answer to THIS job, or null. A result with another nonce, or one whose run started before this job was written, answers an earlier job
 * of the same task (the broker cannot delete out\, it is the sandbox's), so it is not an answer yet: the runner overwrites it when it takes
 * this job.
 */
export function readExecResult(file, { taskId, nonce, jobAt, pre = null }, io = {}) {
  let buf;
  try {
    const out = path.dirname(file);
    plainDir(out, io); // out\ itself
    let now; try { now = statB(io, file); } catch { return null; } // not written yet
    // M3: still the file that was there when the job was written: a leftover, never a verdict (not even "unsafe").
    if (pre && pre.ino === String(now.ino) && pre.mtimeNs === String(now.mtimeNs ?? now.mtimeMs)) return null;
    // H1: the path must resolve to itself under the broker's base (out\'s parent is admin-owned), checked after the open.
    buf = readPlain(file, EXEC_LIMITS.result, io, path.join(realOf(io, path.dirname(out)), 'out', path.basename(file)));
  } catch (e) { return { unsafe: whyOf(e) }; } // a link, a hard link or a swapped file is never "not answered yet"
  try {
    const r = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, ''));
    return r && typeof r === 'object' && !Array.isArray(r) && r.taskId === taskId && r.nonce === nonce && startedAfterJob(r, jobAt) ? r : null;
  } catch { return null; }
}

/**
 * Runner security review N1: every path the sandbox wrote is lstat-ed first and never followed. A folder must be a real folder (no symlink or
 * junction). A file must be a plain file with ONE link (nlink 1: a hard link could point at a file of another account), within its size
 * limit, and is read through one fd whose fstat must be the same file as the lstat (dev, ino, size, nlink), so a swap between the check and
 * the read is caught. Throws with fixed words on any violation. io = injectable fs calls (tests).
 */
export function plainDir(p, io = {}) {
  const st = statB(io, p);
  if (st.isSymbolicLink() || !st.isDirectory()) throw fixed('a link in the output');
  return st;
}
/**
 * expect (H1): the real path the file must have. After the open, fs.realpathSync(file) must be exactly that path, so a folder above it that
 * was swapped for a junction (lstat of the file itself does not see that) is caught. All stat numbers as bigint (ino is 64-bit on NTFS).
 */
export function readPlain(file, max, io = {}, expect = '') {
  const fstat = io.fstat || fs.fstatSync;
  const a = statB(io, file);
  if (a.isSymbolicLink() || !a.isFile()) throw fixed('a link or not a plain file in the output');
  if (big(a.nlink) !== 1n) throw fixed('a file with more than one link');
  if (big(a.size) > BigInt(max)) throw fixed('a file over its size limit');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const b = fstat(fd, { bigint: true });
    if (!b.isFile() || big(b.dev) !== big(a.dev) || big(b.ino) !== big(a.ino) || big(b.size) !== big(a.size) || big(b.nlink) !== big(a.nlink)) throw fixed('the file changed while it was read');
    if (expect && !samePath(realOf(io, file), expect)) throw fixed('a path that leads outside the output');
    const size = Number(b.size); const buf = Buffer.alloc(size); let n = 0;
    while (n < size) { const got = fs.readSync(fd, buf, n, size - n, n); if (!got) break; n += got; }
    if (n !== size) throw fixed('the file changed while it was read');
    return buf;
  } finally { fs.closeSync(fd); }
}

/**
 * H1: the output tree is never validated in place. Only when the sandbox task is not running (the caller checks), it is COPIED into a
 * broker-owned temp folder: every component lstat-ed (bigint, never followed: no symlink, junction or other reparse point, no hard link),
 * every folder and file realpath-checked against its expected place under <base>\out, names checked (L2), the shape capped (L1). Returns
 * the copy's path (the caller removes it) or null when out\<id>\ does not exist. Throws with fixed words (or an fs error code, whyOf).
 */
export function copyOutput({ base, taskId, io = {} }) {
  const out = path.join(base, 'out');
  const root = path.join(realOf(io, base), 'out'); // base is the broker's (admin-owned) folder
  const where = (p, parts) => { if (!samePath(realOf(io, p), path.join(root, ...parts))) throw fixed('a path that leads outside the output'); };
  plainDir(out, io); where(out, []);
  const src = path.join(out, taskId);
  let top; try { top = statB(io, src); } catch { return null; }
  if (top.isSymbolicLink() || !top.isDirectory()) throw fixed('output folder is a link');
  const dst = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-copy-'));
  let dirs = 0; let files = 0; let bytes = 0;
  const cap = EXEC_LIMITS.bytes + EXEC_LIMITS.summary + EXEC_LIMITS.patch;
  const walk = (rel) => {
    if (rel.length > EXEC_LIMITS.depth) throw fixed('output too deep');
    if ((dirs += 1) > EXEC_LIMITS.dirs) throw fixed('too many folders in the output');
    const here = path.join(src, ...rel);
    plainDir(here, io); where(here, [taskId, ...rel]);
    const names = fs.readdirSync(here);
    if (names.length > EXEC_LIMITS.entries) throw fixed('too many entries in one folder');
    if (rel.length) fs.mkdirSync(path.join(dst, ...rel));
    for (const name of names) {
      if (!/^[\w.\- ]+$/.test(name) || windowsBadName(name)) throw fixed('a protected or odd file name');
      const p = path.join(here, name); const st = statB(io, p);
      if (st.isSymbolicLink()) throw fixed('a link in the output');
      if (st.isDirectory()) { walk([...rel, name]); continue; }
      if (!st.isFile()) throw fixed('not a plain file in the output');
      if ((files += 1) > EXEC_LIMITS.files + 2) throw fixed('too many files or too large'); // + summary.md, change.patch
      const buf = readPlain(p, Math.min(EXEC_LIMITS.bytes, cap - bytes), io, path.join(root, taskId, ...rel, name));
      bytes += buf.length;
      fs.writeFileSync(path.join(dst, ...rel, name), buf, { flag: 'wx' });
    }
  };
  try { walk([]); } catch (e) { fs.rmSync(dst, { recursive: true, force: true }); throw e; }
  return dst;
}

const textOf = (buf) => (buf.includes(0) ? null : buf.toString('utf8'));
const addedLines = (patch) => patch.split('\n').filter((l) => l.startsWith('+')).join('\n');
/**
 * Checks a result as the contract says. Any failure = { ok: false, why } (fixed words, no content), and the caller makes it ERROR and
 * publishes nothing. Unknown fields are ignored (the runner adds `stats`). For DONE/BLOCKED: out\<id>\ holds only summary.md, files\ and
 * change.patch; no links anywhere (lstat); files\ = exactly the listed files, text extensions, no protected names, 60 files and 1 MB at most;
 * summary 8 KB; the patch only when the job had src\ and hasPatch says so, text only; looksSecret on all of it.
 */
export function validateExecResult({ base, taskId, nonce, jobAt, job, raw, env = process.env, io = {} }) {
  const no = (why) => ({ ok: false, why });
  if (!raw || raw.taskId !== taskId || raw.nonce !== nonce || !startedAfterJob(raw, jobAt)) return no('not the answer to this job');
  if (!EXEC_STATUSES.includes(raw.status)) return no('unknown status');
  if (typeof raw.reason !== 'string' || raw.reason.length > EXEC_LIMITS.reason) return no('bad reason');
  if (!Number.isInteger(raw.seconds) || raw.seconds < 0) return no('bad seconds');
  if (!Array.isArray(raw.files) || raw.files.length > EXEC_LIMITS.files || !raw.files.every((f) => typeof f === 'string')) return no('bad file list');
  if (typeof raw.hasPatch !== 'boolean') return no('bad hasPatch');
  if (looksSecret(raw.reason, env)) return no('reason looks like a secret');
  const stats = statsOf(raw.stats);
  const head = { ok: true, status: raw.status, reason: raw.reason, seconds: raw.seconds, stats, summary: '', files: [], patch: '' };
  if (FAIL.has(raw.status)) return head; // nothing of it is published
  // H1: validate and read only the broker's own copy (copyOutput), never the sandbox's folder in place.
  let dir;
  try { dir = copyOutput({ base, taskId, io }); } catch (e) { return no(whyOf(e)); }
  if (!dir) return raw.files.length || raw.hasPatch ? no('output folder missing') : head;
  const found = []; let total = 0;
  const walk = (rel) => {
    const here = path.join(dir, 'files', ...rel.split('/').filter(Boolean));
    plainDir(here); // the copy: broker-owned, still checked
    for (const name of fs.readdirSync(here)) {
      const r = rel ? `${rel}/${name}` : name; const p = path.join(dir, 'files', ...r.split('/')); const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) throw fixed('a link in the output');
      if (st.isDirectory()) { walk(r); continue; }
      if (!st.isFile()) throw fixed('not a plain file in the output');
      if (!/^[\w.\-/ ]+$/.test(r) || forbiddenPath(r) || r.split('/').some(windowsBadName)) throw fixed('a protected or odd file name');
      if (!TEXT_EXT.includes(path.extname(r).toLowerCase())) throw fixed('a file that is not text');
      if (found.length + 1 > EXEC_LIMITS.files || total + st.size > EXEC_LIMITS.bytes) throw fixed('too many files or too large');
      const buf = readPlain(p, EXEC_LIMITS.bytes - total); total += buf.length;
      const text = textOf(buf);
      if (text === null) throw fixed('binary content');
      if (looksSecret(text, env)) throw fixed('a file looks like a secret');
      found.push({ rel: r, content: text });
    }
  };
  let summary = ''; let patch = '';
  try {
    for (const name of fs.readdirSync(dir)) {
      const st = fs.lstatSync(path.join(dir, name));
      if (st.isSymbolicLink()) return no('a link in the output');
      if (name === 'files' && st.isDirectory()) walk('');
      else if (name === 'summary.md' && st.isFile()) {
        if (st.size > EXEC_LIMITS.summary) return no('summary too large');
        const t = textOf(readPlain(path.join(dir, name), EXEC_LIMITS.summary));
        if (t === null || looksSecret(t, env)) return no('summary is binary or looks like a secret');
        summary = t;
      } else if (name === 'change.patch' && st.isFile()) {
        if (st.size > EXEC_LIMITS.patch) return no('patch too large');
        const t = textOf(readPlain(path.join(dir, name), EXEC_LIMITS.patch));
        if (t === null || /^GIT binary patch$|^Binary files /m.test(t)) return no('patch is not text');
        if (looksSecret(addedLines(t), env)) return no('patch looks like a secret'); // added lines only: context is the project's own text
        patch = t;
      } else return no('unexpected entry in the output');
    }
  } catch (e) { return no(whyOf(e)); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const listed = [...new Set(raw.files.map((f) => f.replace(/\\/g, '/')))].sort();
  if (listed.length !== raw.files.length || JSON.stringify(listed) !== JSON.stringify(found.map((f) => f.rel).sort())) return no('files differ from the list');
  if (raw.hasPatch !== !!patch) return no('hasPatch does not match the output');
  if (patch && !job?.repo) return no('a patch without a source copy');
  return { ...head, summary, files: found, patch };
}
/**
 * What the sandbox left out of the results, from its `reason` (exec-runner.js countsReason and the patch notes). The reason comes from the
 * sandbox, so only its known fixed phrases and a number of at most 4 digits pass; anything else is ignored. '' = nothing was left out.
 */
export function leftOut(reason) {
  const out = [];
  for (const part of String(reason || '').split('; ')) {
    const n = /^(\d{1,4}) (files dropped: (?:not text|looks secret|over limit|protected name|odd name|changed while reading)|links removed|binary files excluded)$/.exec(part);
    if (n) out.push(`${Number(n[1])} ${n[2]}`);
    else if (/^patch (?:failed(?:: (?:copy|init|add|commit|compare|diff))?|dropped: (?:protected name|too large|looks secret))$/.test(part)) out.push(part);
  }
  return out.join('; ');
}
/**
 * The sandbox's `usage` (EXEC-CONTRACT "usage"), validated strictly: only the whitelisted keys are kept (unknown keys dropped); a known key with
 * a value of the wrong type (string over 40 characters, a number that is not finite, a non-boolean flag, a window that is not an object)
 * drops the WHOLE usage: null, which the worker treats as billing unknown. Missing = null too.
 */
export function execUsage(u) {
  if (!u || typeof u !== 'object' || Array.isArray(u)) return null;
  const has = (o, k) => Object.hasOwn(o, k);
  const str = (v) => typeof v === 'string' && v.length <= 40; const num = (v) => typeof v === 'number' && Number.isFinite(v);
  const out = {};
  for (const k of ['status', 'rateLimitType', 'overageStatus', 'overageDisabledReason', 'apiKeySource']) if (has(u, k)) { if (!str(u[k])) return null; out[k] = u[k]; }
  if (has(u, 'resetsAt')) { if (!num(u.resetsAt)) return null; out.resetsAt = u.resetsAt; }
  for (const k of ['overageEnabled', 'isUsingOverage']) if (has(u, k)) { if (typeof u[k] !== 'boolean') return null; out[k] = u[k]; }
  if (has(u, 'unifiedWindows')) {
    const w = u.unifiedWindows; if (!w || typeof w !== 'object' || Array.isArray(w)) return null;
    out.unifiedWindows = {};
    for (const name of ['five_hour', 'seven_day']) {
      if (!has(w, name)) continue;
      const x = w[name]; if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
      const y = {};
      for (const k of ['utilization', 'resetsAt']) if (has(x, k)) { if (!num(x[k])) return null; y[k] = x[k]; }
      if (has(x, 'status')) { if (!str(x.status)) return null; y.status = x.status; }
      out.unifiedWindows[name] = y;
    }
  }
  return out;
}
const toMsAt = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? (n < 1e11 ? n * 1000 : n) : null; };
/**
 * When the subscription limit was reached during the run (ms), or null. Only a refused window counts (N2: never the run's text, which the model
 * writes): a future reset = that reset (the latest); no usable reset = a conservative 5 h from now. The worker caps any of these at 5 h (M4).
 */
export const LIMIT_FALLBACK_MS = 5 * 3600000;
export function limitReachedUntil(usage, nowMs) {
  if (!usage) return null;
  let until = null;
  for (const w of [{ status: usage.status, resetsAt: usage.resetsAt }, ...Object.values(usage.unifiedWindows || {})]) {
    if (!/rejected/.test(String(w.status || ''))) continue;
    const at = toMsAt(w.resetsAt);
    until = Math.max(until || 0, at && nowMs < at ? at : nowMs + LIMIT_FALLBACK_MS);
  }
  return until;
}

/** Fixed numbers and one fixed word only from the runner's stats (logged, never posted). */
function statsOf(s) {
  if (!s || typeof s !== 'object') return undefined;
  const tools = s.tools && typeof s.tools === 'object' ? Object.values(s.tools).filter(Number.isInteger).reduce((a, b) => a + b, 0) : undefined;
  // The sandbox wrote these: a number in range or one of Claude's own end words, nothing else.
  const cost = typeof s.costUsd === 'number' && s.costUsd >= 0 && s.costUsd <= 1000 ? s.costUsd : undefined;
  const ended = ['success', 'error_during_execution', 'error_max_turns', 'error_max_budget_usd', 'error_max_structured_output_retries'].includes(s.ended) ? s.ended : s.ended === undefined ? undefined : 'other';
  return { toolCalls: tools, claudeSeconds: Number.isInteger(s.claudeSeconds) ? s.claudeSeconds : undefined,
    ...(cost !== undefined ? { costUsd: cost } : {}), ...(Number.isInteger(s.turns) && s.turns >= 0 && s.turns <= 100000 ? { turns: s.turns } : {}), ...(ended ? { ended } : {}) };
}

/** One result entry in the exec outbox, in the exact shape parseOutbox accepts (checked here first), written whole (tmp, rename). */
export function writeExecOutbox(home, entry) {
  const text = JSON.stringify(entry);
  const p = parseOutbox(text, entry.taskId);
  if (!p.ok) throw new Error(`outbox entry refused: ${p.reason}`);
  const dir = execOutboxDir(home); fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${entry.taskId}.json`);
  fs.writeFileSync(`${f}.tmp`, text); fs.renameSync(`${f}.tmp`, f);
  return f;
}
const plainWords = (s, n) => String(s || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
/**
 * M2: the sandbox's own words never reach a brief, a triage task or a body as free text. Its BLOCKED reason becomes one fixed category word;
 * its summary goes into the BODY only: links and @ removed, backticks made plain (no way out of the fence), cut at 1500 characters, in a
 * code fence. The whole summary.md is in the published results.
 */
const NEEDS = [['credentials', /credential|password|secret|token|api.?key|\bkeys?\b|log.?in|sign.?in|2fa|mfa|oauth/i], ['production', /\bprod|deploy|live (site|server|system)|server/i],
  ['owner decision', /owner|approv|decid|permission|spend|pay|purchase/i], ['network', /network|internet|offline|blocked site|firewall/i]];
export const needsWord = (reason) => NEEDS.find(([, re]) => re.test(String(reason || '')))?.[0] || 'scope';
export function fencedSummary(s) {
  const t = String(s || '').replace(/\r/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ')
    .replace(/\b[a-z][a-z0-9+.-]{1,20}:\/\/\S*/gi, '[link removed]').replace(/\bwww\.\S+/gi, '[link removed]').replace(/@/g, ' at ').replace(/`/g, "'");
  const cut = t.length > EXEC_LIMITS.postSummary ? `${t.slice(0, EXEC_LIMITS.postSummary)}\n[cut: the whole summary is in the results]` : t;
  return ['```text', cut || '(no summary)', '```'].join('\n');
}

// ---- Planned children (D2) ----
export const PLAN_FILE = 'next-tasks.json';
export const PLAN_LIMITS = Object.freeze({ file: 16 * 1024, items: 3, perPlan: 3 });
export const plannedFile = (home) => path.join(home, 'planned.json');
const CHILD_ID = /^[a-z0-9]{6}$/;
const LEDGER_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
// Two kinds of entry. A child (no kind, or "child"): { planId, at, machine, parent? }. An automatic plan (D3): { kind: "plan", parent, at, machine }.
// Older ledgers hold only children without kind or parent; they stay valid. Any other kind, or a missing or malformed field, is malformed.
const ledgerEntryOk = (id, e) => {
  if (!CHILD_ID.test(id) || !e || typeof e !== 'object' || Array.isArray(e) || !LEDGER_AT.test(e.at) || !/^PC\d{1,2}$/.test(e.machine)) return false;
  if (e.kind === 'plan') return CHILD_ID.test(e.parent);
  if (e.kind !== undefined && e.kind !== 'child') return false;
  return CHILD_ID.test(e.planId) && (e.parent === undefined || CHILD_ID.test(e.parent));
};
const isPlanEntry = (e) => e?.kind === 'plan';
/**
 * planned.json: { "<task id>": { planId, at, machine, parent? } | { kind: "plan", parent, at, machine } }. { ledger } when it is missing (= empty) or whole; { ledger: {}, bad } when it
 * cannot be read or any entry is malformed. A ledger that cannot be trusted is never partly used: no child is trusted from it, and no new
 * child is filed on top of it (the caps could not be counted).
 */
export function readPlanned(home) {
  let text;
  try { text = fs.readFileSync(plannedFile(home), 'utf8'); } catch (e) { return e?.code === 'ENOENT' ? { ledger: {} } : { ledger: {}, bad: 'unreadable' }; }
  let j;
  try { j = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return { ledger: {}, bad: 'not valid JSON' }; }
  if (!j || typeof j !== 'object' || Array.isArray(j) || !Object.entries(j).every(([id, e]) => ledgerEntryOk(id, e))) return { ledger: {}, bad: 'malformed' };
  return { ledger: j };
}
/** The child ids this worker filed (lib.js cfg.plannedIds). Missing = empty; unreadable = empty and logged, never a crash. Automatic plans are not children. */
export function plannedIds(home, log = () => {}) {
  const r = readPlanned(home);
  if (r.bad) log('PLANNED_LEDGER_UNREADABLE', { why: r.bad });
  return new Set(Object.entries(r.ledger).filter(([, e]) => !isPlanEntry(e)).map(([id]) => id));
}
/** The ids of the automatic plans this worker filed (lib.js cfg.autoPlanIds): entries of kind "plan". Same failure rules as plannedIds (logged once there, silent here). */
export function autoPlanIds(home) {
  return new Set(Object.entries(readPlanned(home).ledger).filter(([, e]) => isPlanEntry(e)).map(([id]) => id));
}
function writePlanned(home, ledger) {
  const f = plannedFile(home); fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(ledger, null, 2)); fs.renameSync(`${f}.tmp`, f); // atomic: a crash never leaves half a ledger
}
/**
 * After a PLAN task ended DONE and its results are published: files the valid items of its next-tasks.json (checked.files, already validated
 * text) as [EXEC] tasks for this PC's own worker, through board().addPlannedTask. Returns the new task ids. NEVER throws and never changes the
 * run's outcome: a bad file creates nothing (EXEC_PLAN_REFUSED), a bad item is skipped (EXEC_PLAN_ITEM_REFUSED, with a fixed reason, never its
 * text), a board or ledger failure stops the rest (EXEC_PLAN_FAILED / EXEC_PLAN_LEDGER_FAILED). Caps are counted from the ledger BEFORE each
 * task is filed: 3 per plan, 12 per machine per UTC day. Each child is written to the ledger right after the board names it.
 */
export async function planChildren({ home, machine, taskId, task, checked, board, clock = Date.now, log: logIt = () => {} }) {
  const created = [];
  const log = (e, d) => { try { logIt(e, d); } catch { /* a failing log line changes nothing */ } };
  try {
    if (!isPlan(task) || !Array.isArray(checked?.files)) return created;
    const file = checked.files.find((f) => f.rel === PLAN_FILE);
    if (!file) return created;
    const refuse = (why) => { log('EXEC_PLAN_REFUSED', { taskId, why }); return created; };
    if (Buffer.byteLength(file.content, 'utf8') > PLAN_LIMITS.file) return refuse('file over 16 KB');
    let items; try { items = JSON.parse(file.content.replace(/^\uFEFF/, '')); } catch { return refuse('not valid JSON'); }
    if (!Array.isArray(items)) return refuse('not an array');
    if (items.length > PLAN_LIMITS.items) return refuse('more than 3 items');
    if (!items.length) return created;
    const { ledger, bad } = readPlanned(home);
    if (bad) return refuse(`ledger ${bad}`);
    // The task this plan split: the input of an automatic plan (its ledger entry names it), else the plan itself. Recorded on every child.
    const parent = isPlanEntry(ledger[taskId]) ? ledger[taskId].parent : taskId;
    const count = (pred) => Object.values(ledger).filter(pred).length;
    let cw = null;
    for (const [index, item] of items.entries()) {
      const skip = (why) => log('EXEC_PLAN_ITEM_REFUSED', { taskId, index, why });
      const p = plannedTask(item, mentionsEmployer);
      if (!p.ok) { skip(p.why); continue; }
      if (count((e) => !isPlanEntry(e) && e.planId === taskId) >= PLAN_LIMITS.perPlan) { skip('plan cap reached'); continue; }
      let id;
      try {
        cw ||= await board();
        id = await cw.addPlannedTask({ machine, planId: taskId, title: p.title, details: p.details, employer: mentionsEmployer });
      } catch (e) { log('EXEC_PLAN_FAILED', { taskId, index, error: String(e?.message).slice(0, 80) }); break; }
      if (typeof id !== 'string' || !CHILD_ID.test(id) || Object.hasOwn(ledger, id)) { log('EXEC_PLAN_FAILED', { taskId, index, error: 'the board named no new task' }); break; }
      // The board's reply text alone is not enough: read the task back and require what was sent, made by this worker for the owner's account, open.
      let seen = null; try { seen = await cw.getTask(id); } catch { seen = null; }
      if (!seen || seen.id !== id || seen.title !== p.title || String(seen.via || '').trim().toLowerCase() !== WORKER_VIA[machine] || seen.by !== 'you' || seen.status !== 'open') {
        log('EXEC_PLAN_FAILED', { taskId, index, error: 'child not verified' }); break;
      }
      ledger[id] = { planId: taskId, parent, at: new Date(clock()).toISOString(), machine };
      try { writePlanned(home, ledger); } catch (e) { log('EXEC_PLAN_LEDGER_FAILED', { taskId, index, child: id, error: whyOf(e) }); break; }
      created.push(id);
      log('EXEC_PLAN_CREATED', { taskId, index, child: id });
    }
  } catch (e) { log('EXEC_PLAN_FAILED', { taskId, error: String(e?.message).slice(0, 80) }); }
  return created;
}

/**
 * Idle-trigger gates that come from the ledger (D3), in the order they are checked. { ok: true, ledger } or { ok: false, why } with a fixed word.
 * An unreadable or malformed planned.json stops refills: without it nobody can tell which parents were already split. No count per day.
 */
export function autoPlanLedgerGate({ home }) {
  const { ledger, bad } = readPlanned(home);
  if (bad) return { ok: false, why: `ledger ${bad}` };
  return { ok: true, ledger };
}
/**
 * D3: files ONE automatic plan for `input` (a row chosen by selectSplitInput) through board().addAutoPlan, and records it in planned.json as
 * { kind: "plan", parent, at, machine }. NEVER throws. Order, each step failing closed with a fixed word and nothing ledgered:
 * the ledger gates; the parent read again from the board (getTask) and checked by the same rules (splitCandidate) and not split in the last
 * ever; the board writes the task; its id has the board's shape and is not in the ledger; the task is READ BACK and must have the exact title,
 * this worker's own label, the owner's account and status open. Returns { ok: true, id } or { ok: false, why }.
 */
export async function fileAutoPlan({ home, machine, input, cfg, board, clock = Date.now, log: logIt = () => {} }) {
  const log = (e, d) => { try { logIt(e, d); } catch { /* a failing log line changes nothing */ } };
  const no = (why) => { log('IDLE_PLAN_REFUSED', { parent: String(input?.id || '').slice(0, 6), why }); return { ok: false, why }; };
  try {
    if (!/^PC[12]$/.test(machine) || !input || !CHILD_ID.test(String(input.id))) return no('bad input');
    const gate = autoPlanLedgerGate({ home });
    if (!gate.ok) return no(gate.why);
    const { ledger } = gate;
    const cw = await board();
    // The rows the choice came from may be old or cut: read the parent again and require the same things of it.
    let fresh = null; try { fresh = await cw.getTask(input.id); } catch { fresh = null; }
    if (!fresh || fresh.id !== input.id || !splitCandidate(fresh, cfg) || selectSplitInput([fresh], cfg, ledger)?.id !== input.id) return no('parent no longer eligible');
    let id;
    try { id = await cw.addAutoPlan({ machine, parentId: fresh.id, parentTitle: fresh.title, parentDetails: fresh.details, employer: mentionsEmployer }); } catch (e) { return no(`board write failed: ${String(e?.message).slice(0, 60)}`); }
    if (typeof id !== 'string' || !CHILD_ID.test(id) || Object.hasOwn(ledger, id)) return no('the board named no new task');
    let seen = null; try { seen = await cw.getTask(id); } catch { seen = null; }
    const want = `[EXEC] [PLAN] split ${fresh.id}`;
    if (!seen || seen.id !== id || seen.title !== want || !AUTO_PLAN_TITLE.test(seen.title) || String(seen.via || '').trim().toLowerCase() !== WORKER_VIA[machine] || seen.by !== 'you' || seen.status !== 'open') return no('plan not verified');
    ledger[id] = { kind: 'plan', parent: fresh.id, at: new Date(clock()).toISOString(), machine };
    try { writePlanned(home, ledger); } catch (e) {
      // The task exists on the board but cannot be trusted or counted. Blocked here by the worker itself (existing blockTask, fixed words), so an
      // open orphan does not hold the trigger for ever (looksLikeAutoPlan ignores a blocked task).
      try { await cw.blockTask(id, 'plan could not be recorded'); log('IDLE_PLAN_ORPHAN_BLOCKED', { plan: id }); } catch { log('IDLE_PLAN_ORPHAN_BLOCK_FAILED', { plan: id }); }
      return no(`ledger write failed: ${whyOf(e)}`);
    }
    log('IDLE_PLAN_CREATED', { plan: id, parent: fresh.id });
    return { ok: true, id };
  } catch (e) { return no(`error: ${String(e?.message).slice(0, 60)}`); }
}

/** The sandbox task's state (schtasks /Query /FO LIST /V): 'Running' when any Status line says so, else the first state, '' when unknown. */
export async function sandboxTaskStatus({ task, run = tool }) {
  let out; try { out = String(await run('schtasks', ['/Query', '/TN', `\\${task}`, '/FO', 'LIST', '/V'])); } catch { return ''; }
  const states = [...out.matchAll(/^\s*Status:[ \t]*(\S[^\r\n]*?)\s*$/gim)].map((m) => m[1]);
  return states.some((s) => /^Running$/i.test(s)) ? 'Running' : states[0] || '';
}
/** Known and not running. An unknown state counts as running (fail closed: nothing of out\ is read, no new run is started). */
const idle = (s) => !!s && !/^Running$/i.test(s);
/** How long the sandbox task may take to be seen running. schtasks /Run also succeeds when Windows then refuses the sign-in (1909 lockout, Dec 22). */
export const EXEC_START_MINUTES = 3;

/**
 * One exec run after the claim and the job: start the sandbox task, wait for its answer (limit + 5 min), check it, publish, write the outbox
 * entry and, when due, the Muse triage task. Never throws. Returns { status, outcome, seconds, code: null, finished, links, outbox }.
 * Failure handling (contract broker step 3, built on the existing failure streak, lib.js consecutiveFailures): priorFailures = this task's
 * failed runs in a row BEFORE this one. First failure: nothing is posted, the claim is given back (shared-queue task only: release drops an
 * assignee) and a later check retries once under the normal backoff. Second failure in a row: BLOCKED with the failure note + one triage.
 * M4: the sandbox task already running (a hung run, a manual start) = outcome EXEC_BUSY: nothing started, posted, released or blocked.
 * usage: the sandbox's validated usage report (execUsage; null = missing or invalid), returned for the worker's tighten-only merge. A run that
 * reached the subscription limit and is not DONE = outcome EXEC_LIMITED (see below).
 * After the time limit a still-running sandbox task is ended (schtasks /End on its own exec task only, never earlier).
 * H1: out\ is read only while the sandbox task is NOT running, and only through a broker-owned copy (validateExecResult, copyOutput).
 */
export async function runExec({ home, base, exec, machine, workDir, taskId, task, prep, priorFailures = 0, unassigned = false, allowLimited = true, board, publish, run = tool, publishResultsImpl = publishResults, io = {},
  sleep = (ms) => new Promise((ok) => { setTimeout(ok, ms); }), pollMs = 5000, clock = Date.now, log = () => {}, env = process.env, status: taskStatus = () => sandboxTaskStatus({ task: exec.task, run }) }) {
  const started = clock();
  const step = (s) => writeProgress(home, taskId, s, new Date(clock()));
  // reason: fixed broker words, or the sandbox's own (checked.reason, only for the category word). note: what may be posted.
  let status; let reason = ''; let note = ''; let checked = null; let usage = null; let notStarted = false; // usage: the sandbox's own report, validated (execUsage); null = unknown
  const limit = Math.min(exec.limitMinutes, EXEC_MAX_MINUTES);
  try {
    step('starting');
    const before = await taskStatus();
    if (!idle(before)) {
      log('EXEC_BUSY', { taskId, state: before || 'unknown' });
      step('busy');
      return { status: 'BUSY', outcome: 'EXEC_BUSY', seconds: Math.round((clock() - started) / 1000), code: null, finished: 0, links: {}, outbox: null };
    }
    try { await run('schtasks', ['/Run', '/TN', `\\${exec.task}`]); } catch { status = 'ERROR'; note = reason = 'the sandbox task could not be started'; }
    if (!status) {
      step('waiting');
      const file = path.join(base, 'out', `${taskId}.json`);
      const ctx = { taskId, nonce: prep.nonce, jobAt: prep.jobAt, pre: prep.pre || null };
      let raw = null; let seenRunning = false; let ran = false; // ran: seen running, or an answer is there
      for (const end = started + (limit + 5) * 60000; !raw && clock() < end;) {
        if (readExecResult(file, ctx, io)) {
          ran = true;
          // H1: an answer is there; it is read (again) and its folder copied only once the sandbox task has stopped.
          if (idle(await taskStatus())) raw = readExecResult(file, ctx, io);
          else if (!seenRunning) { seenRunning = true; step('waiting for the sandbox to stop'); }
        } else if (!ran) {
          // Only a known "not running" counts; an unknown state keeps waiting (the time limit below still holds).
          const now = await taskStatus();
          if (/^Running$/i.test(now)) ran = true;
          else if (idle(now) && clock() - started > EXEC_START_MINUTES * 60000 && !readExecResult(file, ctx, io)) {
            status = 'ERROR'; notStarted = true; note = reason = 'the sandbox task was not seen running'; log('EXEC_NOT_STARTED', { taskId, state: now });
            break;
          }
        }
        if (!raw) await sleep(pollMs);
      }
      if (status) { /* not started: nothing to read and nothing to end */ } else if (!raw) {
        status = 'TIMED_OUT'; note = reason = 'no result within the time limit';
        // M4: a run that hangs past its limit is ended, by the broker, on its own exec task, only now.
        if (!idle(await taskStatus())) {
          try { await run('schtasks', ['/End', '/TN', `\\${exec.task}`]); log('EXEC_ENDED_HUNG', { taskId }); } catch { log('EXEC_END_FAILED', { taskId }); }
        }
      } else if (raw.unsafe) {
        status = 'ERROR'; note = reason = `result rejected: ${raw.unsafe}`; log('EXEC_REJECTED', { taskId, why: raw.unsafe });
      } else {
        usage = execUsage(raw.usage);
        step('validating');
        checked = validateExecResult({ base, taskId, nonce: prep.nonce, jobAt: prep.jobAt, job: prep.job, raw, env, io });
        if (!checked.ok) { status = 'ERROR'; note = reason = `result rejected: ${checked.why}`; log('EXEC_REJECTED', { taskId, why: checked.why }); checked = null; } else {
          ({ status, reason } = checked);
          note = status === 'BLOCKED' ? `needs: ${needsWord(reason)}` : `the sandbox reported ${status}`;
        }
        if (checked?.stats) log('EXEC_STATS', { taskId, ...checked.stats });
      }
    }
  } finally {
    // Consumed, timed out or failed: the job leaves in\ at once (job.json + src), so an answered job never looks waiting again.
    try { fs.rmSync(path.join(base, 'in', taskId), { recursive: true, force: true }); } catch { /* the next prepareExec clears in\ */ }
  }

  // The subscription limit was reached during the run (a refused window with a future reset) and the job did not finish: not a failure of the
  // task. Nothing is posted or published, no triage, the claim of a shared-queue task is given back; the worker counts no attempt and waits
  // for the reset (its merged reading gives LIMIT_PAUSE), so the job is not retried before then.
  // N2: allowLimited false = this task was LIMITED maxLimitedInARow times in a row: now a normal failure.
  const limitedUntil = status !== 'DONE' && allowLimited ? limitReachedUntil(usage, clock()) : null;
  if (limitedUntil) {
    try { if (unassigned) await (await board()).releaseTask(taskId); } catch { /* the lease runs out by itself */ }
    log('EXEC_LIMITED', { taskId, status, until: new Date(limitedUntil).toISOString(), released: unassigned });
    step('limited');
    return { status: 'LIMITED', outcome: 'EXEC_LIMITED', seconds: Math.round((clock() - started) / 1000), code: null, finished: 0, links: {}, outbox: null, outboxWritten: true, usage, until: new Date(limitedUntil).toISOString() };
  }

  const links = {}; let review = '';
  if (status === 'DONE' || (status === 'BLOCKED' && (checked.summary || checked.files.length))) {
    step('publishing');
    try {
      // The patch first: the existing dev publish re-checks it (changeProblem) and may refuse it; then nothing at all is published.
      if (status === 'DONE' && checked.patch) {
        const pf = `${prep.clone.dir}.exec.patch`; fs.writeFileSync(pf, checked.patch);
        try { await run('git', [...SAFE, '-C', prep.clone.dir, 'apply', '--whitespace=nowarn', pf]); } finally { fs.rmSync(pf, { force: true }); }
        const title = String(task?.title || '').replace(/^\s*\[EXEC\]\s*/, '');
        const r = await publish({ clone: prep.clone, taskId, repo: prep.job.repo, title });
        if (!r?.sha) throw new Error(`patch refused: ${String(r?.refused || 'unknown').slice(0, 60)}`);
        links.patch = PATCH_URL(r.sha, prep.job.repo); links.patchSha = r.sha;
      }
      const r = await publishResultsImpl({ home, workDir, taskId, machine, summary: checked.summary, files: checked.files, run });
      links.results = RESULTS_URL(r.sha); links.resultsSha = r.sha;
    } catch (e) {
      log('EXEC_PUBLISH_FAILED', { taskId, error: String(e.message).slice(0, 80), patchSaved: !!links.patch });
      if (status === 'DONE') { status = 'ERROR'; note = reason = `publish failed${links.patch ? ' after the patch was saved' : ''}`; }
    }
  }

  let outboxStatus = null; let brief = ''; let body = ''; let triage = null;
  const UNTRUSTED = 'Untrusted output of an exec run: AI-written in the keyless sandbox, checked by fixed code only. The summary below is the sandbox\'s text (links and at-signs removed, cut).';
  if (status === 'DONE') {
    try {
      const b = await board();
      if (links.patchSha) {
        review = (await b.requestChangeReview({ machine, taskId, repo: prep.job.repo, sha: links.patchSha, tests: null })).review;
        // The same fixed SAVED writer line as a DEV change (Crosswalk.postSaved, same key), BEFORE the DONE result: apply-change (B2) accepts
        // a patch's writer only from that line, so without it an exec patch could never be applied.
        if (!(await b.postSaved({ machine, taskId, repo: prep.job.repo, sha: links.patchSha }))) log('EXEC_SAVED_POST_FAILED', { taskId });
      }
      else if (asksReview(task)) review = await b.requestResultsReview({ machine, taskId, sha: links.resultsSha });
    } catch (e) { log('EXEC_REVIEW_FAILED', { taskId, error: String(e.message).slice(0, 80) }); }
    outboxStatus = 'DONE';
    // A run can end DONE although a file it made was left out (P0-1218, ovk43f: the summary named a table nobody received). Say so, and always the file count.
    const missing = leftOut(checked.reason);
    if (missing) log('EXEC_FILES_LEFT_OUT', { taskId, what: missing });
    brief = `[EXEC ${machine}] exec run done${missing ? ', INCOMPLETE RESULTS' : ''}. Results: ${links.results}${links.patch ? ` Patch: ${links.patch}` : ''}`;
    body = [UNTRUSTED, '', `Results (summary.md + files): ${links.results}`, `Files published besides summary.md: ${checked.files.length}`,
      ...(missing ? [`LEFT OUT by the safety checks: ${missing}. Do not rely on a file the summary names before you have seen it.`] : []), ...(links.patch ? [`Patch for mslugga35/${prep.job.repo} (not applied): ${links.patch}`] : []),
      ...(links.patch || asksReview(task) ? [`Review task: ${review || 'not created'}`] : []), '', 'Summary:', fencedSummary(checked.summary)].join('\n');
  } else if (status === 'BLOCKED') {
    outboxStatus = 'BLOCKED'; triage = 'BLOCKED';
    brief = `[EXEC ${machine}] exec run blocked, ${note}`;
    body = [UNTRUSTED, '', ...(links.results ? [`Results: ${links.results}`, ''] : []), 'Summary:', fencedSummary(checked.summary)].join('\n');
  } else if (!notStarted && priorFailures + 1 >= 2) { // a sandbox that never started says nothing about the task: it stays open for the retry
    outboxStatus = 'BLOCKED'; triage = 'FAILED_TWICE';
    brief = `[EXEC ${machine}] exec run failed twice: ${status}, ${plainWords(note, 200)}`;
    body = `The exec run of this task failed in two runs in a row (last: ${status}). Nothing was published. Muse has a triage task.`;
  }
  let outboxWritten = !outboxStatus;
  if (outboxStatus) {
    step('outbox');
    // L5: the result is published; losing this entry would re-run a finished job. Tried 3 times; a failure is returned (the worker records it
    // in its state, which holds the task) and logged.
    for (let i = 0; i < 3 && !outboxWritten; i += 1) {
      try { writeExecOutbox(home, { taskId, status: outboxStatus, brief: plainWords(brief, 480), body: body.slice(0, 15000) }); outboxWritten = true; } catch (e) {
        log('EXEC_OUTBOX_FAILED', { taskId, attempt: i + 1, error: whyOf(e) });
        if (i < 2) await sleep(Math.min(pollMs, 1000));
      }
    }
  }
  // D2: a PLAN that ended DONE (results published, entry written first) may file its child tasks. After the entry, so the result is safe whatever
  // happens here; planChildren never throws, and the catch is only a second line: a plan problem never changes this run's outcome.
  if (status === 'DONE' && checked && isPlan(task)) {
    step('planning');
    try { await planChildren({ home, machine, taskId, task, checked, board, clock, log }); } catch { /* never changes the outcome */ }
  }
  if (triage) {
    try { log('EXEC_TRIAGE', { taskId, kind: triage, result: await (await board()).addExecTriage({ machine, taskId, kind: triage, reason: note }) }); } catch (e) { log('EXEC_TRIAGE_FAILED', { taskId, error: String(e.message).slice(0, 80) }); }
  }
  if (FAIL.has(status) && !triage) {
    // First failure: retried once by a later check (decideRun backoff). An assigned task keeps its claim until the lease ends.
    try { if (unassigned) await (await board()).releaseTask(taskId); } catch { /* the lease runs out by itself */ }
    log('EXEC_RETRY_LATER', { taskId, status, why: plainWords(String(reason || note || 'unknown'), 120), released: unassigned }); // gb4fi4: the reason was kept nowhere
  }
  step(`ended ${status}`);
  // Not started: no Claude ran, so its missing usage says nothing about billing (the next task needs no probe).
  return { status, outcome: FAIL.has(status) ? 'EXITED_ERROR' : 'EXITED_OK', seconds: Math.round((clock() - started) / 1000), code: null, finished: outboxStatus === 'DONE' ? 1 : 0, links, outbox: outboxStatus, outboxWritten, usage, notStarted, claudeRan: notStarted || (checked && !checked.stats && usage == null && /^start gate: /.test(String(checked.reason || ''))) ? false : (checked ? true : null) };
}

/**
 * Exec health, checked BEFORE any exec task is claimed (never claim-then-fail): the base folder is a real folder with in\ (the broker writes
 * there: a probe file is written and removed) and out\ (readable), and the sandbox task exists (schtasks /Query). { ok } or { ok: false, why }.
 */
export async function execHealth({ base, task, run = tool }) {
  const dir = (p) => { try { const st = fs.lstatSync(p); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; } };
  if (!dir(base) || !dir(path.join(base, 'in')) || !dir(path.join(base, 'out'))) return { ok: false, why: 'exec folders missing' };
  try { const probe = path.join(base, 'in', `.probe-${process.pid}`); fs.writeFileSync(probe, ''); fs.rmSync(probe); } catch { return { ok: false, why: 'in folder not writable' }; }
  try { fs.readdirSync(path.join(base, 'out')); } catch { return { ok: false, why: 'out folder not readable' }; }
  const state = await sandboxTaskStatus({ task, run });
  if (!state) return { ok: false, why: 'sandbox task missing' };
  // M4: the sandbox task is already running (a hung run, a manual start): exec is healthy but busy, so nothing is claimed this check.
  return idle(state) ? { ok: true } : { ok: true, busy: true };
}

// ---- Approvals export for apply (B2) ----
export const APPROVAL = /^Position APPROVE [0-9a-f]{40} [a-z0-9]{6}$/;
const REVISION = /REVISION REQUIRED/;
const TASK_ID = /(^|[^a-z0-9])[a-z0-9]{6}([^a-z0-9]|$)/;
// M1: only the fixed SAVED writer line (Crosswalk.postSaved), anchored at the start. A blob/<sha>/ anywhere else (an exec DONE result, a
// sandbox's text quoted in a post) is never a writer post.
export const WRITER = /^\[HARNESS PC[12]\] SAVED [a-z0-9]{6} \S+ blob\/[0-9a-f]{40}\//;
export const APPROVALS_MAX = 500;
/**
 * The review verdicts apply-change reads (B2): board posts (newest first, as the board returns them) whose first line is exactly
 * "Position APPROVE <sha> <task id>", or whose FIRST LINE says REVISION REQUIRED with a 6-character task id, and the fixed SAVED writer
 * posts (first line `[HARNESS PCn] SAVED <id> <repo> blob/<sha>/...`): apply derives the patch's WRITER from those, so a reviewer on the
 * same PC can never approve its own PC's patch. Text below the first line (where quoted or sandbox text lives) never makes a post match.
 * via_number comes from the board's own field, never from the text. At most 500 in all, newest first. Pure.
 */
export function approvalPosts(rows) {
  const out = [];
  for (const r of rows || []) {
    if (out.length >= APPROVALS_MAX) break;
    if (!r || typeof r.id !== 'string' || typeof r.via_number !== 'string' || !r.via_number) continue;
    const text = String(r.brief ?? '').trim();
    const first = text.split(/\r?\n/)[0];
    if (!APPROVAL.test(text) && !(REVISION.test(first) && TASK_ID.test(first)) && !WRITER.test(first)) continue;
    out.push({ id: r.id, via_number: r.via_number, when: String(r.when ?? ''), text: text.slice(0, 600) });
  }
  return out;
}
/** Writes <dir>\board-posts.json whole (tmp, rename). A missing folder = apply is not installed: skipped silently ('skipped'). */
export function exportApprovals({ dir, rows, now = new Date() }) {
  try { if (!fs.lstatSync(dir).isDirectory()) return 'skipped'; } catch { return 'skipped'; }
  const f = path.join(dir, 'board-posts.json');
  fs.writeFileSync(`${f}.tmp`, JSON.stringify({ exportedAt: new Date(now).toISOString(), posts: approvalPosts(rows) }));
  fs.renameSync(`${f}.tmp`, f);
  return 'written';
}
