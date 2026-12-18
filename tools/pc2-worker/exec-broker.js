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
export function writeProgress(home, taskId, step, at = new Date()) {
  try {
    const dir = path.join(home, 'exec'); fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'progress.json');
    fs.writeFileSync(`${f}.tmp`, JSON.stringify({ taskId, step, at: new Date(at).toISOString() })); fs.renameSync(`${f}.tmp`, f);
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
export async function prepareExec({ home, workDir, base, taskId, task, repos, machine, exec, prepare, run = tool, now = new Date(), nonce = crypto.randomBytes(16).toString('hex') }) {
  if (!ID.test(taskId) || !/^PC[12]$/.test(machine) || !/^[0-9a-f]{32}$/.test(nonce)) throw new Error('bad exec job');
  if (!fs.existsSync(path.join(base, 'in'))) throw new Error('exec not installed');
  const title = String(task?.title || '').slice(0, 300); const details = String(task?.details || '').slice(0, 20000);
  let repo = execRepo(task, repos);
  const clone = repo ? await prepare({ home, workDir, taskId, repo, details: `${title}\n\n${details}`, machine, run }) : null;
  const dir = path.join(base, 'in', taskId);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  if (clone) {
    const src = path.join(dir, 'src');
    fs.mkdirSync(src);
    await run('git', [...SAFE, '-C', clone.dir, 'checkout-index', '--all', '--force', `--prefix=${src.replace(/\\/g, '/')}/`]);
    if (!fs.readdirSync(src).length) { fs.rmSync(src, { recursive: true, force: true }); repo = ''; } // never an empty src\
  }
  const job = { taskId, nonce, title, details, repo, limitMinutes: exec.limitMinutes, budgetUsd: exec.budgetUsd, createdAt: new Date(now).toISOString() };
  fs.writeFileSync(path.join(dir, 'job.tmp'), JSON.stringify(job));
  fs.renameSync(path.join(dir, 'job.tmp'), path.join(dir, 'job.json'));
  return { nonce, job, clone: repo ? clone : null };
}

/**
 * The answer to THIS job, or null. A result with another nonce answers an earlier job of the same task (the broker cannot delete out\, it
 * is the sandbox's), so it is not an answer yet: the runner overwrites it when it takes this job.
 */
export function readExecResult(file, { taskId, nonce }) {
  try {
    const st = fs.lstatSync(file); if (!st.isFile() || st.size > EXEC_LIMITS.result) return null;
    const r = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return r && typeof r === 'object' && !Array.isArray(r) && r.taskId === taskId && r.nonce === nonce ? r : null;
  } catch { return null; }
}

const textOf = (buf) => (buf.includes(0) ? null : buf.toString('utf8'));
const addedLines = (patch) => patch.split('\n').filter((l) => l.startsWith('+')).join('\n');
/**
 * Checks a result as the contract says. Any failure = { ok: false, why } (fixed words, no content), and the caller makes it ERROR and
 * publishes nothing. Unknown fields are ignored (the runner adds `stats`). For DONE/BLOCKED: out\<id>\ holds only summary.md, files\ and
 * change.patch; no links anywhere (lstat); files\ = exactly the listed files, text extensions, no protected names, 60 files and 1 MB at most;
 * summary 8 KB; the patch only when the job had src\ and hasPatch says so, text only; looksSecret on all of it.
 */
export function validateExecResult({ base, taskId, nonce, job, raw, env = process.env }) {
  const no = (why) => ({ ok: false, why });
  if (!raw || raw.taskId !== taskId || raw.nonce !== nonce) return no('not the answer to this job');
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
  let top;
  try { top = fs.lstatSync(dir); } catch { top = null; }
  if (!top) return raw.files.length || raw.hasPatch ? no('output folder missing') : head;
  if (top.isSymbolicLink() || !top.isDirectory()) return no('output folder is a link');
  const found = []; let total = 0;
  const walk = (rel) => {
    for (const name of fs.readdirSync(path.join(dir, 'files', ...rel.split('/').filter(Boolean)))) {
      const r = rel ? `${rel}/${name}` : name; const st = fs.lstatSync(path.join(dir, 'files', ...r.split('/')));
      if (st.isSymbolicLink()) throw new Error('a link in the output');
      if (st.isDirectory()) { walk(r); continue; }
      if (!st.isFile()) throw new Error('not a plain file in the output');
      if (!/^[\w.\-/ ]+$/.test(r) || forbiddenPath(r)) throw new Error('a protected or odd file name');
      if (!TEXT_EXT.includes(path.extname(r).toLowerCase())) throw new Error('a file that is not text');
      total += st.size;
      if (found.length + 1 > EXEC_LIMITS.files || total > EXEC_LIMITS.bytes) throw new Error('too many files or too large');
      const text = textOf(fs.readFileSync(path.join(dir, 'files', ...r.split('/'))));
      if (text === null) throw new Error('binary content');
      if (looksSecret(text, env)) throw new Error('a file looks like a secret');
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
        const t = textOf(fs.readFileSync(path.join(dir, name)));
        if (t === null || looksSecret(t, env)) return no('summary is binary or looks like a secret');
        summary = t;
      } else if (name === 'change.patch' && st.isFile()) {
        if (st.size > EXEC_LIMITS.patch) return no('patch too large');
        const t = textOf(fs.readFileSync(path.join(dir, name)));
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
export async function runExec({ home, base, exec, machine, workDir, taskId, task, prep, priorFailures = 0, unassigned = false, board, publish, run = tool, publishResultsImpl = publishResults,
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
      for (const end = started + (exec.limitMinutes + 5) * 60000; !raw && clock() < end;) { raw = readExecResult(file, { taskId, nonce: prep.nonce }); if (!raw) await sleep(pollMs); }
      if (!raw) { status = 'TIMED_OUT'; reason = 'no result within the time limit'; } else {
        step('validating');
        checked = validateExecResult({ base, taskId, nonce: prep.nonce, job: prep.job, raw, env });
        if (!checked.ok) { status = 'ERROR'; reason = `result rejected: ${checked.why}`; log('EXEC_REJECTED', { taskId, why: checked.why }); checked = null; } else ({ status, reason } = checked);
        if (checked?.stats) log('EXEC_STATS', { taskId, ...checked.stats });
      }
    }
  } finally { try { fs.rmSync(path.join(base, 'in', taskId), { recursive: true, force: true }); } catch { /* next job overwrites it */ } }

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
      if (links.patchSha) review = (await b.requestChangeReview({ machine, taskId, repo: prep.job.repo, sha: links.patchSha, tests: null })).review;
      else if (asksReview(task)) review = await b.requestResultsReview({ machine, taskId, sha: links.resultsSha });
    } catch (e) { log('EXEC_REVIEW_FAILED', { taskId, error: String(e.message).slice(0, 80) }); }
    outboxStatus = 'DONE';
    brief = `exec run done (role exec). Results: ${links.results}`;
    body = ['Untrusted output of an exec run: AI-written in the keyless sandbox, checked by fixed code only.', '',
      `Results (summary.md + files): ${links.results}`, ...(links.patch ? [`Patch for mslugga35/${prep.job.repo} (not applied): ${links.patch}`] : []),
      ...(links.patch || asksReview(task) ? [`Review task: ${review || 'not created'}`] : []), '', 'Summary:', checked.summary || '(no summary)'].join('\n');
  } else if (status === 'BLOCKED') {
    outboxStatus = 'BLOCKED'; triage = 'BLOCKED';
    brief = `exec run blocked (role exec), ${needsNote(reason)}`;
    body = ['Untrusted output of an exec run: AI-written in the keyless sandbox, checked by fixed code only.', '', ...(links.results ? [`Results: ${links.results}`, ''] : []),
      'Summary:', checked.summary || '(no summary)'].join('\n');
  } else if (priorFailures + 1 >= 2) {
    outboxStatus = 'BLOCKED'; triage = 'FAILED_TWICE';
    brief = `exec run failed twice (role exec): ${status}, ${plainWords(reason, 200)}`;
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
