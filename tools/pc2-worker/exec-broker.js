// Execution role, broker side (P0-1218 Phase B; the binding contract is docs/architecture/EXEC-CONTRACT.md).
// The worker process (the key holder) claims an [EXEC] task, writes the job into <base>\in\<id>\, starts the keyless sandbox account's task
// (schtasks /Run, nothing else), reads back <base>\out\<id>.json + out\<id>\, checks every byte of it, publishes it to worker-changes and
// writes the board result into its own outbox, which the existing deliverOutbox posts and closes. No AI runs here, and nothing the sandbox
// wrote is executed, followed (links) or posted unchecked. Every outside call (git, schtasks, board, clock) is injected so tests use fakes.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { SAFE, tool, looksSecret, publishResults } from './dev-run.js';
import { forbiddenPath, taskScope, parseOutbox } from './isolation.js';

export const EXEC_STATUSES = Object.freeze(['DONE', 'BLOCKED', 'FAILED', 'TIMED_OUT', 'ERROR']);
export const TEXT_EXT = Object.freeze(['.md', '.txt', '.json', '.csv', '.log', '.html', '.js', '.ts', '.py', '.ps1', '.sh', '.yml', '.yaml', '.xml', '.sql', '.css']);
// result: the runner adds a small `stats` object (coordinator note 2026-12-18), so the result file may be larger than the test runner's 4 KB.
export const EXEC_LIMITS = Object.freeze({ result: 16 * 1024, summary: 8 * 1024, files: 60, bytes: 1024 * 1024, patch: 1024 * 1024, reason: 200 });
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
  const job = { taskId, nonce, title, details, repo, limitMinutes: exec.limitMinutes, budgetUsd: exec.budgetUsd, createdAt: new Date(jobAt).toISOString() };
  fs.writeFileSync(path.join(dir, 'job.tmp'), JSON.stringify(job));
  fs.renameSync(path.join(dir, 'job.tmp'), path.join(dir, 'job.json'));
  writeProgress(home, taskId, 'job written', new Date(jobAt), { jobAt: new Date(jobAt).toISOString() });
  return { nonce, job, jobAt, clone: repo ? clone : null };
}

/** Did the runner start this run at or after the broker wrote the job (jobAt, ms)? runStartedAt must be a strict ISO time with Z. */
export const startedAfterJob = (r, jobAt) => typeof r?.runStartedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(r.runStartedAt)
  && Number.isFinite(jobAt) && Date.parse(r.runStartedAt) >= jobAt;
/**
 * The answer to THIS job, or null. A result with another nonce, or one whose run started before this job was written, answers an earlier job
 * of the same task (the broker cannot delete out\, it is the sandbox's), so it is not an answer yet: the runner overwrites it when it takes
 * this job.
 */
export function readExecResult(file, { taskId, nonce, jobAt }, io = {}) {
  let buf;
  try {
    plainDir(path.dirname(file), io); // out\ itself
    try { (io.lstat || fs.lstatSync)(file); } catch { return null; } // not written yet
    buf = readPlain(file, EXEC_LIMITS.result, io);
  } catch (e) { return { unsafe: String(e.message).slice(0, 60) }; } // a link, a hard link or a swapped file is never "not answered yet"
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
  const st = (io.lstat || fs.lstatSync)(p);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('a link in the output');
  return st;
}
export function readPlain(file, max, io = {}) {
  const lstat = io.lstat || fs.lstatSync; const fstat = io.fstat || fs.fstatSync;
  const a = lstat(file);
  if (a.isSymbolicLink() || !a.isFile()) throw new Error('a link or not a plain file in the output');
  if (a.nlink !== 1) throw new Error('a file with more than one link');
  if (a.size > max) throw new Error('a file over its size limit');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const b = fstat(fd);
    if (!b.isFile() || b.dev !== a.dev || b.ino !== a.ino || b.size !== a.size || b.nlink !== a.nlink) throw new Error('the file changed while it was read');
    const buf = Buffer.alloc(b.size); let n = 0;
    while (n < b.size) { const got = fs.readSync(fd, buf, n, b.size - n, n); if (!got) break; n += got; }
    if (n !== b.size) throw new Error('the file changed while it was read');
    return buf;
  } finally { fs.closeSync(fd); }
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
  const dir = path.join(base, 'out', taskId);
  const lstat = io.lstat || fs.lstatSync;
  try { plainDir(path.join(base, 'out'), io); } catch (e) { return no(e.message); }
  let top;
  try { top = lstat(dir); } catch { top = null; }
  if (!top) return raw.files.length || raw.hasPatch ? no('output folder missing') : head;
  if (top.isSymbolicLink() || !top.isDirectory()) return no('output folder is a link');
  const found = []; let total = 0;
  const walk = (rel) => {
    const here = path.join(dir, 'files', ...rel.split('/').filter(Boolean));
    plainDir(here, io); // every subfolder, before it is listed
    for (const name of fs.readdirSync(here)) {
      const r = rel ? `${rel}/${name}` : name; const p = path.join(dir, 'files', ...r.split('/')); const st = lstat(p);
      if (st.isSymbolicLink()) throw new Error('a link in the output');
      if (st.isDirectory()) { walk(r); continue; }
      if (!st.isFile()) throw new Error('not a plain file in the output');
      if (!/^[\w.\-/ ]+$/.test(r) || forbiddenPath(r)) throw new Error('a protected or odd file name');
      if (!TEXT_EXT.includes(path.extname(r).toLowerCase())) throw new Error('a file that is not text');
      if (found.length + 1 > EXEC_LIMITS.files || total + st.size > EXEC_LIMITS.bytes) throw new Error('too many files or too large');
      const buf = readPlain(p, EXEC_LIMITS.bytes - total, io); total += buf.length;
      const text = textOf(buf);
      if (text === null) throw new Error('binary content');
      if (looksSecret(text, env)) throw new Error('a file looks like a secret');
      found.push({ rel: r, content: text });
    }
  };
  let summary = ''; let patch = '';
  try {
    for (const name of fs.readdirSync(dir)) {
      const st = lstat(path.join(dir, name));
      if (st.isSymbolicLink()) return no('a link in the output');
      if (name === 'files' && st.isDirectory()) walk('');
      else if (name === 'summary.md' && st.isFile()) {
        if (st.size > EXEC_LIMITS.summary) return no('summary too large');
        const t = textOf(readPlain(path.join(dir, name), EXEC_LIMITS.summary, io));
        if (t === null || looksSecret(t, env)) return no('summary is binary or looks like a secret');
        summary = t;
      } else if (name === 'change.patch' && st.isFile()) {
        if (st.size > EXEC_LIMITS.patch) return no('patch too large');
        const t = textOf(readPlain(path.join(dir, name), EXEC_LIMITS.patch, io));
        if (t === null || /^GIT binary patch$|^Binary files /m.test(t)) return no('patch is not text');
        if (looksSecret(addedLines(t), env)) return no('patch looks like a secret'); // added lines only: context is the project's own text
        patch = t;
      } else return no('unexpected entry in the output');
    }
  } catch (e) { return no(String(e.message).slice(0, 60)); }
  const listed = [...new Set(raw.files.map((f) => f.replace(/\\/g, '/')))].sort();
  if (listed.length !== raw.files.length || JSON.stringify(listed) !== JSON.stringify(found.map((f) => f.rel).sort())) return no('files differ from the list');
  if (raw.hasPatch !== !!patch) return no('hasPatch does not match the output');
  if (patch && !job?.repo) return no('a patch without a source copy');
  return { ...head, summary, files: found, patch };
}
/** Fixed numbers only from the runner's stats (logged, never posted). */
function statsOf(s) {
  if (!s || typeof s !== 'object') return undefined;
  const tools = s.tools && typeof s.tools === 'object' ? Object.values(s.tools).filter(Number.isInteger).reduce((a, b) => a + b, 0) : undefined;
  return { toolCalls: tools, claudeSeconds: Number.isInteger(s.claudeSeconds) ? s.claudeSeconds : undefined };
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
const needsNote = (reason) => (/needs:/i.test(reason) ? plainWords(reason, 200) : `needs: ${plainWords(reason, 190) || '(not stated)'}`);

/**
 * One exec run after the claim and the job: start the sandbox task, wait for its answer (limit + 5 min), check it, publish, write the outbox
 * entry and, when due, the Muse triage task. Never throws. Returns { status, outcome, seconds, code: null, finished }.
 * Failure handling (contract broker step 3, built on the existing failure streak, lib.js consecutiveFailures): priorFailures = this task's
 * failed runs in a row BEFORE this one. First failure: nothing is posted, the claim is given back (shared-queue task only: release drops an
 * assignee) and a later check retries once under the normal backoff. Second failure in a row: BLOCKED with the failure note + one triage.
 */
export async function runExec({ home, base, exec, machine, workDir, taskId, task, prep, priorFailures = 0, unassigned = false, board, publish, run = tool, publishResultsImpl = publishResults, io = {},
  sleep = (ms) => new Promise((ok) => { setTimeout(ok, ms); }), pollMs = 5000, clock = Date.now, log = () => {}, env = process.env }) {
  const started = clock();
  const step = (s) => writeProgress(home, taskId, s, new Date(clock()));
  let status; let reason = ''; let checked = null;
  try {
    step('starting');
    try { await run('schtasks', ['/Run', '/TN', `\\${exec.task}`]); } catch { status = 'ERROR'; reason = 'the sandbox task could not be started'; }
    if (!status) {
      step('waiting');
      const file = path.join(base, 'out', `${taskId}.json`);
      let raw = null;
      for (const end = started + (exec.limitMinutes + 5) * 60000; !raw && clock() < end;) { raw = readExecResult(file, { taskId, nonce: prep.nonce, jobAt: prep.jobAt }, io); if (!raw) await sleep(pollMs); }
      if (!raw) { status = 'TIMED_OUT'; reason = 'no result within the time limit'; } else if (raw.unsafe) {
        status = 'ERROR'; reason = `result rejected: ${raw.unsafe}`; log('EXEC_REJECTED', { taskId, why: raw.unsafe });
      } else {
        step('validating');
        checked = validateExecResult({ base, taskId, nonce: prep.nonce, jobAt: prep.jobAt, job: prep.job, raw, env, io });
        if (!checked.ok) { status = 'ERROR'; reason = `result rejected: ${checked.why}`; log('EXEC_REJECTED', { taskId, why: checked.why }); checked = null; } else ({ status, reason } = checked);
        if (checked?.stats) log('EXEC_STATS', { taskId, ...checked.stats });
      }
    }
  } finally {
    // Consumed, timed out or failed: the job leaves in\ at once (job.json + src), so an answered job never looks waiting again.
    try { fs.rmSync(path.join(base, 'in', taskId), { recursive: true, force: true }); } catch { /* the next prepareExec clears in\ */ }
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
      if (status === 'DONE') { status = 'ERROR'; reason = `publish failed${links.patch ? ' after the patch was saved' : ''}`; }
    }
  }

  let outboxStatus = null; let brief = ''; let body = ''; let triage = null;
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
    // The patch link is in the first line so the approvals export carries it: apply derives the patch WRITER from that post's via_number.
    brief = `[EXEC ${machine}] exec run done. Results: ${links.results}${links.patch ? ` Patch: ${links.patch}` : ''}`;
    body = ['Untrusted output of an exec run: AI-written in the keyless sandbox, checked by fixed code only.', '',
      `Results (summary.md + files): ${links.results}`, ...(links.patch ? [`Patch for mslugga35/${prep.job.repo} (not applied): ${links.patch}`] : []),
      ...(links.patch || asksReview(task) ? [`Review task: ${review || 'not created'}`] : []), '', 'Summary:', checked.summary || '(no summary)'].join('\n');
  } else if (status === 'BLOCKED') {
    outboxStatus = 'BLOCKED'; triage = 'BLOCKED';
    brief = `[EXEC ${machine}] exec run blocked, ${needsNote(reason)}`;
    body = ['Untrusted output of an exec run: AI-written in the keyless sandbox, checked by fixed code only.', '', ...(links.results ? [`Results: ${links.results}`, ''] : []),
      'Summary:', checked.summary || '(no summary)'].join('\n');
  } else if (priorFailures + 1 >= 2) {
    outboxStatus = 'BLOCKED'; triage = 'FAILED_TWICE';
    brief = `[EXEC ${machine}] exec run failed twice: ${status}, ${plainWords(reason, 200)}`;
    body = `The exec run of this task failed in two runs in a row (last: ${status}). Nothing was published. Muse has a triage task.`;
  }
  if (outboxStatus) {
    step('outbox');
    try { writeExecOutbox(home, { taskId, status: outboxStatus, brief: plainWords(brief, 480), body: body.slice(0, 15000) }); } catch (e) { log('EXEC_OUTBOX_FAILED', { taskId, error: String(e.message).slice(0, 80) }); }
  }
  if (triage) {
    try { log('EXEC_TRIAGE', { taskId, kind: triage, result: await (await board()).addExecTriage({ machine, taskId, kind: triage, reason }) }); } catch (e) { log('EXEC_TRIAGE_FAILED', { taskId, error: String(e.message).slice(0, 80) }); }
  }
  if (FAIL.has(status) && !triage) {
    // First failure: retried once by a later check (decideRun backoff). An assigned task keeps its claim until the lease ends.
    try { if (unassigned) await (await board()).releaseTask(taskId); } catch { /* the lease runs out by itself */ }
    log('EXEC_RETRY_LATER', { taskId, status, released: unassigned });
  }
  step(`ended ${status}`);
  return { status, outcome: FAIL.has(status) ? 'EXITED_ERROR' : 'EXITED_OK', seconds: Math.round((clock() - started) / 1000), code: null, finished: outboxStatus === 'DONE' ? 1 : 0, links };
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
  try { await run('schtasks', ['/Query', '/TN', `\\${task}`]); } catch { return { ok: false, why: 'sandbox task missing' }; }
  return { ok: true };
}

// ---- Approvals export for apply (B2) ----
export const APPROVAL = /^Position APPROVE [0-9a-f]{40} [a-z0-9]{6}$/;
const REVISION = /REVISION REQUIRED/;
const TASK_ID = /(^|[^a-z0-9])[a-z0-9]{6}([^a-z0-9]|$)/;
const WRITER = /blob\/[0-9a-f]{40}\//; // a saved-change post ("Change for <repo> saved for review", an exec result with a patch)
export const APPROVALS_MAX = 500;
/**
 * The review verdicts apply-change reads (B2): board posts (newest first, as the board returns them) whose first line is exactly
 * "Position APPROVE <sha> <task id>", or that say REVISION REQUIRED with a 6-character task id, and the posts that announce a saved change
 * (text contains blob/<40-hex sha>/): apply derives the patch's WRITER from those, so a reviewer on the same PC can never approve its own
 * PC's patch. via_number comes from the board's own field, never from the text. At most 500 in all, newest first. Pure.
 */
export function approvalPosts(rows) {
  const out = [];
  for (const r of rows || []) {
    if (out.length >= APPROVALS_MAX) break;
    if (!r || typeof r.id !== 'string' || typeof r.via_number !== 'string' || !r.via_number) continue;
    const text = String(r.brief ?? '').trim();
    if (!APPROVAL.test(text) && !(REVISION.test(text) && TASK_ID.test(text)) && !WRITER.test(text)) continue;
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
