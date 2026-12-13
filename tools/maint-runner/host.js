// The runner host v2 (DESIGN-v2.md sections 5-6). Runs as SYSTEM from the task MuseOps-Runner-<PC>, at startup and every
// 5 minutes, one instance at a time. One cycle:
//   1. lock, clock check, ingest inbox\ requests into admin-only secure\ (duplicates are no-ops)
//   2. RECONCILE the active run first: ask the executor what happened to the recorded launch (running / exited / lost) and
//      advance the state machine from that evidence; a step that finished is never re-run, a lost one is rolled back
//   3. when no run is active, start the oldest ready request: verify (approvals.js), fetch + pin scripts, launch
//   4. keep polling until the cycle budget ends; everything is persisted, so the next cycle (or a reboot) continues
// Recovery (rollback, resume) uses only the records written at run start; it never needs the board, GitHub or a fresh
// approval. Results go to outbox\<request_id>.json (redacted).
//
//   node host.js --cycle --config <trust\policy.json>                         one cycle (production)
//   node host.js --make-request --id <rid> --statement <file> --owner-sig <file> --author <principal>=<sigfile>
//                [--review <principal>=<sigfile> ...]                       print a museops.request/2 file
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from './canon.js';
import { verifyRequest, REQUEST_SCHEMA } from './approvals.js';
import { fail, usesBudget, backoffMs, maxRetries, UNTIL_EXPIRY } from './outcomes.js';
import { Journal, acquireLock, redactWith, writeAtomic, REQUEST_ID, FINAL } from './journal.js';
import { runAclPlan, runRevokePlan } from './trust.js';
import { mentionsEmployer } from '../pc2-worker/isolation.js';

const IS_WIN = process.platform === 'win32';
export const PHASES = Object.freeze(['preflight', 'entry', 'verify', 'rollback']);
const MAX_REQUEST = 256 * 1024;
const MAX_INGEST = 50;
export const SETTLE_MS = 2000; // an inbox file younger than this may still be being written
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** The one text form every script must have: strict UTF-8 (optional BOM), no NUL, no UTF-16. */
export function strictText(buf) {
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) throw new Error('UTF-16 script refused');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  if (text.includes('\u0000')) throw new Error('script contains NUL bytes');
  return text.replace(/^\uFEFF/, '');
}

export function defaultInterpreters() {
  const sys = process.env.SystemRoot || 'C:\\Windows';
  return IS_WIN
    ? { powershell: path.join(sys, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), node: process.execPath, python: null, bash: 'C:\\Program Files\\Git\\bin\\bash.exe' }
    : { powershell: 'pwsh', node: process.execPath, python: '/usr/bin/python3', bash: '/bin/bash' };
}
const BY_EXT = { '.ps1': 'powershell', '.py': 'python', '.js': 'node', '.mjs': 'node', '.cjs': 'node', '.sh': 'bash' };
/** ROUTINE: one fixed staged extension (and so one loader) per interpreter; the request never chooses it. */
const EXT_FOR = Object.freeze({ powershell: '.ps1', python: '.py', node: '.cjs', bash: '.sh' });
/**
 * argv for one step file. The interpreter is `key` when given (a ROUTINE operation: fixed by the owner-signed policy, never
 * by the file name); otherwise by extension (a PRIVILEGED job: the set PC1's verifier allows).
 */
export function commandFor(file, args, interp, key = null) {
  const k = key || BY_EXT[path.extname(file).toLowerCase()];
  // Interpreters are absolute, pinned paths (never a PATH lookup that a writable folder could hijack).
  if (!k || typeof interp[k] !== 'string' || !path.isAbsolute(interp[k])) throw new Error(`no pinned absolute interpreter for ${k || path.extname(file)}`);
  if (k === 'powershell') return [interp.powershell, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args];
  if (k === 'python') return [interp.python, '-I', '-X', 'utf8', file, ...args];
  if (k === 'node') return [interp.node, file, ...args];
  return [interp.bash, file, ...args];
}
/** The staged file name: its extension always matches the interpreter that runs it. */
function stagedName(phase, rel, key) {
  return key ? `${phase}${EXT_FOR[key]}` : `${phase}${path.extname(rel).toLowerCase()}`;
}
/**
 * The step environment: a fixed allowlist from the host plus the runner's own values; no profile paths are passed on.
 * (Windows adds the running account's own USERPROFILE/USERNAME to every process: under Task Scheduler that is the step's own
 * principal, never the host's or the owner's.)
 */
function stepEnv(run, phase, workDir) {
  const keep = IS_WIN ? ['SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'PATH', 'Path', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'COMPUTERNAME', 'PSModulePath'] : ['PATH', 'LANG'];
  const env = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  // a SYSTEM step gets a fixed System32-only PATH (no folder a standard user could write is ever searched)
  if (IS_WIN && run.run_as === 'system') {
    const sys = process.env.SystemRoot || 'C:\\Windows';
    delete env.Path; env.PATH = [path.join(sys, 'System32'), sys, path.join(sys, 'System32', 'WindowsPowerShell', 'v1.0')].join(';');
  }
  return { ...env, TEMP: path.join(workDir, 'tmp'), TMP: path.join(workDir, 'tmp'), MAINT_JOB_ID: run.job_id, MAINT_RUN_ID: run.run_id, MAINT_STEP: phase, MAINT_WORK_DIR: workDir, MAINT_ATTEMPT: String(run.attempt), MAINT_CAUSE: run.cause || '' };
}

/** Anonymous fetch of one file at an exact commit (public repos). Any failure is retryable; the hash check is not. */
export async function fetchRepoFile(repo, commit, file, fetchImpl = fetch) {
  const url = `https://raw.githubusercontent.com/${repo}/${commit}/${file.split('/').map(encodeURIComponent).join('/')}`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(30000), redirect: 'error' });
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 5 * 1024 * 1024) throw new Error('file too large');
  return buf;
}

// ---------- ingest ----------
function ingest(j, d) {
  let names = [];
  try { names = fs.readdirSync(d.dirs.inbox); } catch { return 0; }
  let n = 0;
  for (const name of names) {
    const m = /^([a-z0-9][a-z0-9-]{5,63})\.json$/.exec(name);
    const f = path.join(d.dirs.inbox, name);
    if (!m) continue;
    if (n >= MAX_INGEST) break; // a flood waits for the next cycle
    let bytes;
    try {
      const st = fs.lstatSync(f);
      if (!st.isFile() || st.nlink !== 1 || st.size > MAX_REQUEST) { j.audit('inbox-skipped', { name, reason: 'not a plain single-link file under 256 KB' }); fs.rmSync(f, { force: true }); continue; }
      if (Date.now() - st.mtimeMs < SETTLE_MS) continue; // possibly still being written: next cycle
      // One handle: the file read is the file that was checked (not a link swapped in between).
      const fd = fs.openSync(f, 'r');
      try {
        const fst = fs.fstatSync(fd);
        if (fst.ino !== st.ino || fst.dev !== st.dev || fst.size !== st.size || fst.nlink !== 1) { j.audit('inbox-skipped', { name, reason: 'file changed while it was opened' }); continue; }
        bytes = Buffer.alloc(fst.size);
        let off = 0;
        while (off < bytes.length) { const r = fs.readSync(fd, bytes, off, bytes.length - off, off); if (r <= 0) break; off += r; }
        if (off !== bytes.length) continue;
      } finally { fs.closeSync(fd); }
    } catch { continue; } // being written: next cycle
    const id = m[1]; const sha = sha256(bytes);
    const prev = j.request(id);
    if (prev) {
      if (prev.sha256 === sha) j.audit('request-duplicate', { request_id: id, state: prev.state });
      else { j.audit('request-conflict', { request_id: id, code: 'REQUEST_ID_CONFLICT', kept: prev.sha256, dropped: sha }); writeOutbox(d, `${id}.conflict-${sha.slice(0, 12)}`, { request_id: id, state: 'refused', code: 'REQUEST_ID_CONFLICT', reason: 'a different request already used this id; the original is unchanged' }, j); }
    } else { j.addRequest(id, bytes, sha); j.audit('request-received', { request_id: id, sha256: sha }); n += 1; }
    try { fs.rmSync(f, { force: true }); } catch { /* the next cycle sees a duplicate */ }
  }
  return n;
}

/** Notifications are best-effort (K3): the journal is the record; a failed outbox write is logged and never blocks. */
/**
 * Notifications never stop the journal (B1/K3): an outbox write that fails is audited and kept as PENDING in the secure
 * journal (secure\outbox-pending\), and every cycle retries the pending ones first. The caller always continues.
 */
function writeOutbox(d, name, data, j = null) {
  if (!d.dirs.outbox) return true;
  const text = redactWith({})(JSON.stringify({ machine: d.policy.machine, ...data }, null, 1));
  try { writeAtomic(path.join(d.dirs.outbox, `${name}.json`), text); return true; } catch (e) {
    // B1: the retry record is written FIRST and on its own; the audit line is separate and can never skip it
    let kept = false;
    try { if (j) { writeAtomic(path.join(j.dir, 'outbox-pending', `${name}.json`), text); kept = true; } } catch { /* reported below */ }
    try { j?.audit('outbox-write-failed', { name, kept_pending: kept, error: String(e.message).slice(0, 120) }); } catch { /* the return value decides */ }
    return kept; // false = neither delivered nor durably queued: the caller must not consider the notification done
  }
}
/** Retry every pending notification; each one is removed only after it reached the outbox. */
function flushPending(j, d) {
  const dir = path.join(j.dir, 'outbox-pending');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return; }
  for (const n of names) {
    try { writeAtomic(path.join(d.dirs.outbox, n), fs.readFileSync(path.join(dir, n))); fs.rmSync(path.join(dir, n), { force: true }); j.audit('outbox-delivered', { name: n }); } catch { /* next cycle */ }
  }
}

// ---------- request outcomes ----------
/**
 * The request's next state for a failure, computed ONCE. It is pure (no clock read inside, no write), so a close can store
 * it in its intent and a replay after a crash applies exactly the same values (no second retry charge, no moved next_at).
 */
export function disposition(req, f, policy, nowMs) {
  if (!f.retryable) return { state: 'refused', code: f.code, reason: f.reason, finished_at: new Date(nowMs).toISOString(), outbox: true };
  // an outage outside the runner (GitHub, the verifier) costs no budget until `until` (the statement's expiry, capped)
  const free = UNTIL_EXPIRY.has(f.code) && f.until && Date.parse(f.until) > nowMs;
  // the counter still grows (it sets the backoff); only the give-up is suspended while the outage is free
  const retries = (req.retries || 0) + (usesBudget(f.code) ? 1 : 0);
  if (!free && retries > maxRetries(policy.retry)) return { state: 'refused', code: 'GAVE_UP', reason: `gave up after ${retries - 1} retries; last: ${f.code} ${f.reason}`, retries, finished_at: new Date(nowMs).toISOString(), outbox: true };
  const base = nowMs + backoffMs(Math.max(1, retries), policy.retry);
  const next = f.code === 'NOT_YET_VALID' && Date.parse(f.next_at) > nowMs ? Math.max(Date.parse(f.next_at), nowMs + 5000) : base;
  return { state: 'waiting', code: f.code, reason: f.reason, retries, next_at: new Date(next).toISOString() };
}
/** Apply a stored disposition: every field is a plain set, so applying it twice equals applying it once. */
function applyDisposition(j, d, id, disp, key, outboxExtra = {}) {
  const patch = { state: disp.state, code: disp.code ?? null, reason: disp.reason };
  for (const k of ['retries', 'next_at', 'finished_at']) if (disp[k] !== undefined) patch[k] = disp[k];
  j.updateRequest(id, patch, { event: disp.state, code: disp.code ?? null, key });
  return disp.outbox ? writeOutbox(d, id, { request_id: id, state: disp.state, code: disp.code ?? null, reason: disp.reason, finished_at: disp.finished_at, ...outboxExtra }, j) : true;
}
/** Until when an outside outage is retried for free: the (unverified) statement expiry, never more than 30 days. */
function retryUntil(j, req) {
  const cap = Date.parse(req.received_at) + 30 * 86400000;
  let exp = NaN;
  try { exp = Date.parse(JSON.parse(Buffer.from(JSON.parse(j.requestBytes(req.request_id)).statement, 'base64')).expires); } catch { /* unknown: budget applies */ }
  return Number.isFinite(exp) && Number.isFinite(cap) ? new Date(Math.min(exp, cap)).toISOString() : null;
}
function settle(j, d, req, f) {
  if (UNTIL_EXPIRY.has(f.code)) f = { ...f, until: retryUntil(j, req) };
  const disp = disposition(req, f, d.policy, j.now().getTime());
  applyDisposition(j, d, req.request_id, disp, `settle:${j.iso()}`);
  j.audit(disp.state === 'waiting' ? 'request-waiting' : 'request-refused', { request_id: req.request_id, code: disp.code, reason: disp.reason, retries: disp.retries, next_at: disp.next_at });
}

// ---------- start ----------
async function start(j, d, req) {
  const id = req.request_id; const attempt = (req.attempts || 0) + 1;
  const scratch = path.join(d.dirs.secure, 'staging', `${id}-${attempt}-${process.pid}`);
  let v;
  try {
    v = await verifyRequest({ bytes: j.requestBytes(id), requestId: id, policy: d.policy, journal: j, now: j.now(), scratch, allowedSigners: d.allowedSigners, ssh: d.verify.ssh, owner: d.verify.owner, standing: d.standing });
  } catch (e) { v = fail('HOST_ERROR', `verification crashed: ${String(e.message).slice(0, 120)}`); } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  if (!v.ok) return settle(j, d, req, v);
  const st = v.statement;
  // Fetch and pin every step script: exact commit, sha256 from the signed statement, strict UTF-8, employer scan.
  const fileKey = (rel) => Object.keys(st.files).find((k) => k.toLowerCase() === rel.toLowerCase());
  const steps = {};
  const interpKey = v.cls === 'routine' ? v.op.interpreter : null;
  for (const phase of PHASES) {
    const rel = st[phase];
    if (rel === null || rel === undefined) continue;
    try { commandFor(rel, [], d.interp, interpKey); } catch (e) { return settle(j, d, req, fail('NO_INTERPRETER', `${rel}: ${e.message} (the policy must pin an absolute interpreter path)`)); }
    let buf;
    try { buf = Buffer.from(await d.fetchRepo(st.repo, st.commit, rel)); } catch (e) { return settle(j, d, req, fail('SOURCE_UNAVAILABLE', `fetch ${rel}@${st.commit.slice(0, 7)}: ${String(e.message).slice(0, 120)}`)); }
    const want = st.files[fileKey(rel)];
    if (sha256(buf) !== want) return settle(j, d, req, fail('TAMPERED_SCRIPT', `${rel}@${st.commit.slice(0, 7)} does not match its signed sha256`));
    let text;
    try { text = strictText(buf); } catch (e) { return settle(j, d, req, fail('BAD_SCRIPT_TEXT', `${rel}: ${e.message}`)); }
    if (mentionsEmployer(text)) return settle(j, d, req, fail('EMPLOYER_ISOLATED', `${rel} names employer / job-search resources`));
    steps[phase] = { rel, sha: want, buf };
  }
  if ((st.secrets || []).length) {
    try { await d.secrets(st.secrets); } catch (e) { return settle(j, d, req, fail('SECRET_STORE_UNAVAILABLE', String(e.message).slice(0, 120))); }
  }
  // S1: the gate again at the commitment point (verification and fetching may have taken a while).
  if (!(await gate(j, d)).ok) return settle(j, d, req, fail('BUSY', 'quarantined: the boundary proof or the post-check fails; held until it passes'));
  // T1: the signed window is checked AFTER the gate (the last thing that can take time) and before the run is created.
  const t = j.now().getTime();
  if (t >= Date.parse(st.expires)) return settle(j, d, req, fail('EXPIRED', 'the statement expired before the run could start'));
  if (t < Date.parse(st.not_before)) return settle(j, d, req, { ...fail('NOT_YET_VALID', 'not yet valid'), next_at: st.not_before });
  // Create the run in state "preparing": everything recovery needs is written before anything else changes.
  const runId = `${id}-a${attempt}`;
  const runDir = path.join(d.dirs.runs, runId);
  const run = {
    run_id: runId, request_id: id, job_id: st.id, seq: st.seq, statement_sha256: v.statementSha, statement: st, run_as: st.run_as, interp_key: interpKey, operation: v.cls === 'routine' ? st.operation : null,
    cls: v.cls, secrets: st.secrets || [], args: st.args || [], author: v.author, reviewers: v.reviewers, attempt, state: 'preparing', phase: null, launch: null, next: null,
    launches: 0, cause: null, run_dir: runDir, started_at: j.iso(), deadline: new Date(t + st.timeout_min * 60000).toISOString(), steps: {},
  };
  fs.mkdirSync(path.join(j.runDir(runId), 'pristine'), { recursive: true });
  for (const [phase, s] of Object.entries(steps)) {
    const name = stagedName(phase, s.rel, interpKey);
    writeAtomic(j.pristinePath(runId, name), s.buf);
    run.steps[phase] = { rel: s.rel, sha256: s.sha, name, file: path.join(runDir, 'steps', name) };
  }
  j.saveRun(run);
  return prepare(j, d, run);
}

/** Idempotent: counters, request state, folders and ACLs; only then is the run launchable. */
async function prepare(j, d, run) {
  j.recordSeq(run.job_id, run.seq);
  j.updateRequest(run.request_id, { state: 'running', code: null, reason: null, run_id: run.run_id, attempts: run.attempt }, { event: 'start', run_id: run.run_id });
  for (const sub of ['steps', 'work', path.join('work', 'tmp'), 'secret']) fs.mkdirSync(path.join(run.run_dir, sub), { recursive: true });
  try { d.applyAcl(runAclPlan({ runDir: run.run_dir, runAs: run.run_as, jobSid: d.jobSid })); } catch (e) {
    return finalize(j, d, run, 'interrupted', `could not set the run folder ACLs (${String(e.message).slice(0, 100)}); nothing ran`, { requeue: true, retryCode: 'HOST_ERROR' });
  }
  const r = j.updateRun(run.run_id, { state: 'running' });
  j.audit('job-start', { request_id: run.request_id, run_id: run.run_id, job_id: run.job_id, seq: run.seq, run_as: run.run_as, author: run.author, reviewers: run.reviewers, attempt: run.attempt });
  return plan(j, d, r, r.steps.preflight ? 'preflight' : 'entry');
}

// ---------- the run state machine: ONE rule ----------
// A phase is either NOT DISPATCHED (run.next = { phase, tries, at }) and may be retried, the bounded counter living in the
// same journal write as the state; or DISPATCHED (run.launch set in the same write that clears run.next) and is NEVER
// dispatched again. A dispatched phase is resolved only from evidence (executor.inspect): running = wait; exited = its exit
// code; lost or still unclear = it failed: a forward phase is rolled back from the local signed record, a lost rollback
// ends as rollback-failed with an alert. The deadline is checked once, at dispatch, and handed to the executor as the
// step's own time limit. A finished run is ONE journal record (run.close) written together with its final state; applying
// it (seal, request, outbox) is idempotent and repeated until run.close.done.
const FORWARD = ['preflight', 'entry', 'verify'];
const MAX_TRIES = 5; // not-dispatched retries of a forward phase (secret store unavailable)
const MAX_TRIES_ROLLBACK = 24; // a rollback waits much longer for its prerequisites before it is reported as failed
const maxAttempts = (p) => (Number.isSafeInteger(p.max_attempts) && p.max_attempts >= 1 && p.max_attempts <= 5 ? p.max_attempts : 2);

/** Decide the next phase: one write. A crash after it resumes the same decision. */
function plan(j, d, run, phase, patch = {}) {
  return dispatch(j, d, j.updateRun(run.run_id, { ...patch, next: { phase, tries: 0, at: j.iso() } }));
}
function planRollback(j, d, run, cause, reason) {
  if (!run.steps.rollback) return finalize(j, d, j.updateRun(run.run_id, { cause, cause_reason: reason }), 'rollback-failed', `${reason}; no rollback script: state unknown, needs the owner`, { alert: true });
  return plan(j, d, run, 'rollback', { cause, cause_reason: reason });
}

async function dispatch(j, d, run0) {
  let run = j.run(run0.run_id);
  const { phase, tries } = run.next;
  const now = j.now().getTime();
  const s = run.steps[phase];
  const pristine = fs.readFileSync(j.pristinePath(run.run_id, s.name));
  if (sha256(pristine) !== s.sha256) return finalize(j, d, run, 'rollback-failed', `the stored ${phase} script no longer matches its signed hash; needs the owner`, { alert: true });
  // The staged copy is what the job account can read; if anything changed it, the pristine bytes go back.
  let staged = null;
  try { staged = fs.readFileSync(s.file); } catch { /* first launch */ }
  if (!staged || sha256(staged) !== s.sha256) { writeAtomic(s.file, pristine); if (staged) j.audit('step-file-restored', { run_id: run.run_id, phase }); }
  let vals = null;
  if (run.secrets.length) {
    try { vals = await d.secrets(run.secrets); } catch (e) {
      // NOT DISPATCHED: safe to retry, bounded; the counter is written with the state
      const t = tries + 1;
      j.audit('dispatch-retry', { run_id: run.run_id, phase, tries: t, reason: String(e.message).slice(0, 120) });
      if (t > (phase === 'rollback' ? MAX_TRIES_ROLLBACK : MAX_TRIES)) {
        if (phase === 'rollback') return finalize(j, d, run, 'rollback-failed', `${run.cause_reason}; the rollback could not be started (secret store unavailable)`, { alert: true });
        if (phase === 'verify') return planRollback(j, d, run, 'failed', 'verify could not be started (secret store unavailable)');
        return finalize(j, d, run, 'failed', `${phase} could not be started (secret store unavailable); nothing more ran`);
      }
      j.updateRun(run.run_id, { next: { phase, tries: t, at: new Date(now + backoffMs(t, d.policy.retry)).toISOString() } });
      return 'waiting';
    }
  }
  // The one deadline check, AFTER every await above (the secret read can be slow): a forward phase is never dispatched after
  // the run deadline, and gets only what is left of it.
  let limitMs = run.statement.timeout_min * 60000;
  if (FORWARD.includes(phase)) {
    limitMs = Date.parse(run.deadline) - j.now().getTime();
    if (limitMs <= 0) {
      vals = null;
      if (phase === 'verify' && run.probe) return planRollback(j, d, run, 'interrupted', 'interrupted during entry; the deadline passed before verify could check it');
      return phase === 'verify' ? planRollback(j, d, run, 'failed', 'deadline passed before verify') : finalize(j, d, run, 'failed', `deadline passed before ${phase} started; nothing more ran`);
    }
  }
  if (d.maxStepMs) limitMs = Math.min(limitMs, d.maxStepMs); // tests only
  if (phase === 'entry') {
    // One charge per RUN, and the signed cap is checked at the charge itself.
    const r = j.reserveRun(run.job_id, run.seq, run.run_id, run.statement.max_runs, run.statement.period_days);
    if (!r.ok) return finalize(j, d, run, 'failed', `max_runs (${run.statement.max_runs}) reached before the entry started; nothing more ran`);
  }
  const n = run.launches + 1;
  const handle = { ...d.executor.handleFor(run, phase, n), timeout_min: Math.max(1, Math.ceil(limitMs / 60000)) };
  const workDir = path.join(run.run_dir, 'work');
  const secretFile = vals ? path.join(run.run_dir, 'secret', `${phase}-${n}.json`) : null;
  const spec = { argv: commandFor(s.file, run.args, d.interp, run.interp_key || null), cwd: workDir, env: stepEnv(run, phase, workDir), secret_file: secretFile, log_file: path.join(workDir, `${phase}-${n}.out.log`), err_file: path.join(workDir, `${phase}-${n}.err.log`), timeout_ms: limitMs };
  // DISPATCHED: from this write on, the phase is resolved from evidence only and never dispatched again.
  run = j.updateRun(run.run_id, { phase, launch: handle, launches: n, next: null, ended: null, phase_started_at: j.iso(), secret_files: [...(run.secret_files || []), ...(secretFile ? [secretFile] : [])] });
  if (secretFile) { fs.writeFileSync(secretFile, JSON.stringify(vals)); vals = null; }
  const specFile = path.join(run.run_dir, 'steps', `${phase}-${n}.spec.json`);
  writeAtomic(specFile, JSON.stringify(spec));
  try { run = j.updateRun(run.run_id, { launch: await d.executor.launch(handle, specFile, run) }); } catch (e) {
    j.audit('launch-error', { run_id: run.run_id, phase, error: String(e.message).slice(0, 120) }); // evidence decides what happened
  }
  j.audit('step-launched', { run_id: run.run_id, phase, launch: n });
  return 'progress';
}

// ---------- reconcile + advance the active run ----------
async function advance(j, d, run) {
  if (run.state === 'preparing') return prepare(j, d, run);
  if (run.next) return j.now().getTime() < Date.parse(run.next.at) ? 'waiting' : dispatch(j, d, run);
  if (!run.launch) return plan(j, d, run, run.steps.preflight ? 'preflight' : 'entry');
  if (run.ended && run.ended.name === run.launch.name) return resolve(j, d, run); // recorded before a crash
  const ev = await d.executor.inspect(run.launch);
  if (ev.state === 'running') return 'waiting'; // the step's own time limit (set at dispatch) ends it
  const res = ev.state === 'exited' ? { ok: ev.code === 0, why: `exit ${ev.code}` } : { ok: false, lost: true, why: 'lost (reboot, crash, launch error or killed)' };
  j.audit('step-ended', { run_id: run.run_id, phase: run.phase, ...res });
  return resolve(j, d, j.updateRun(run.run_id, { ended: { name: run.launch.name, phase: run.phase, ...res } }));
}

/** Remove every secret handoff the host wrote for this run (tracked by path), each on its own; returns what survived. */
function clearSecrets(run) {
  const left = [];
  for (const f of run.secret_files || []) {
    try { fs.rmSync(f, { force: true }); } catch { /* checked below */ }
    // lstat, not existsSync: a dangling link or an unreadable entry still counts as present
    try { fs.lstatSync(f); left.push(path.basename(f)); } catch (e) { if (e.code !== 'ENOENT') left.push(path.basename(f)); }
  }
  return left;
}

async function resolve(j, d, run) {
  // Containment before anything new starts: the launch is removed, no job-account process survives, no handoff is left.
  const c = await d.executor.cleanup(run.launch, run).catch((e) => ({ ok: false, reason: e.message }));
  if (!c || !c.ok) { j.audit('containment-failed', { run_id: run.run_id, phase: run.phase, reason: c?.reason || 'cleanup not confirmed' }); return 'waiting'; }
  const left = clearSecrets(run);
  if (left.length) { j.audit('secret-cleanup-failed', { run_id: run.run_id, files: left }); return 'waiting'; }
  const e = run.ended; const phase = run.phase;
  if (phase === 'rollback') {
    if (e.lost) return finalize(j, d, run, 'rollback-failed', `${run.cause_reason}; the rollback's outcome is unknown (never dispatched twice)`, { alert: true });
    if (!e.ok) return finalize(j, d, run, 'rollback-failed', `${run.cause_reason}; ROLLBACK FAILED (${e.why})`, { alert: true });
    if (run.cause === 'interrupted' && run.attempt < maxAttempts(d.policy)) return finalize(j, d, run, 'interrupted', `${run.cause_reason}; rolled back; a fresh run follows`, { requeue: true });
    return finalize(j, d, run, 'rolled-back', `${run.cause_reason}; rolled back`, { alert: !!run.alert });
  }
  if (e.lost && phase === 'preflight') {
    return run.attempt < maxAttempts(d.policy)
      ? finalize(j, d, run, 'interrupted', 'interrupted during preflight; nothing changed', { requeue: true })
      : finalize(j, d, run, 'failed', 'interrupted during preflight again; nothing changed');
  }
  // A lost entry is never re-dispatched. Its actual effect is checked from evidence: a fresh verify run decides between
  // COMPLETE (the change is in place) and ROLLBACK (it is not, or only partly).
  if (e.lost && phase === 'entry') return plan(j, d, run, 'verify', { probe: true, cause: 'interrupted', cause_reason: 'interrupted during entry' });
  if (e.lost) return planRollback(j, d, run, 'interrupted', `interrupted during ${phase}`);
  if (phase === 'preflight') return e.ok ? plan(j, d, run, 'entry') : finalize(j, d, run, 'failed', `preflight failed (${e.why}); nothing changed`);
  if (phase === 'entry') return e.ok ? plan(j, d, run, 'verify') : planRollback(j, d, run, 'failed', `entry failed (${e.why})`);
  if (!e.ok) return run.probe ? planRollback(j, d, run, 'interrupted', 'interrupted during entry; verify shows it incomplete') : planRollback(j, d, run, 'failed', `verify failed (${e.why})`);
  // Mandatory post-check after every job (N8): Bypass Permissions and the drift check must survive it, or it is rolled back.
  const pc = postCheck(j, d, run);
  if (!pc.ok) return planRollback(j, d, j.updateRun(run.run_id, { alert: true }), 'failed', `post-check failed after the job (${pc.reason})`);
  return finalize(j, d, run, 'succeeded', run.probe ? 'entry was interrupted; a fresh verify confirmed the change is in place (complete); post-check passed' : 'entry and a fresh verify both exited 0; post-check passed', { checked: true });
}

/**
 * The mandatory post-check (postcheck.js). Anything but a clean pass fails (fail closed), including a missing checker.
 * run = null is the gate before a NEW job: while it fails, the host is quarantined (no new jobs; recovery continues).
 */
function postCheck(j, d, run) {
  let r;
  try { r = typeof d.postCheck === 'function' ? d.postCheck(run) : { ok: false, reason: 'no post-check is configured' }; } catch (e) { r = { ok: false, reason: `post-check crashed (${String(e.message).slice(0, 80)})` }; }
  if (!r || r.ok !== true) r = { ok: false, reason: r?.reason || 'post-check did not pass' };
  j.audit('post-check', { run_id: run ? run.run_id : null, ok: r.ok, reason: r.reason });
  return r; // a run's alert is written by its close, AFTER the final state is saved (K3)
}
/**
 * The gate before a NEW job (quarantine): the OS boundary proof (deps.boundaryProbe: the real-token probe as the job
 * account, run once per host start, i.e. per cycle; missing = not proven) and the post-check must both pass. Failure
 * holds new jobs only; recovery never waits on it.
 */
async function gate(j, d) {
  if (!d.boundaryResult) {
    let p;
    try { p = typeof d.boundaryProbe === 'function' ? await d.boundaryProbe() : ['no boundary probe is configured']; } catch (e) { p = [`boundary probe crashed (${String(e.message).slice(0, 80)})`]; }
    d.boundaryResult = Array.isArray(p) ? p : ['boundary probe gave no result'];
    j.audit('boundary-probe', { proven: !d.boundaryResult.length, problems: d.boundaryResult.slice(0, 10) });
  }
  const b = [...(d.employerResult || []), ...d.boundaryResult];
  const r = b.length ? { ok: false, reason: `OS boundary not proven: ${b.join('; ').slice(0, 300)}` } : postCheck(j, d, null);
  if (!r.ok) writeOutbox(d, 'quarantine.alert', { alert: 'new jobs held (quarantine) until the boundary proof and the post-check pass', reason: r.reason }, j);
  return r;
}

/** The finished run: final state + its close record in ONE write, then applied (idempotently). */
function finalize(j, d, run, state, reason0, { requeue = false, retryCode = 'INTERRUPTED', alert: alert0 = false, checked = false } = {}) {
  // N8: the post-check runs on EVERY terminal path where any step ran (success already checked it before finalize).
  let reason = reason0; let alert = alert0;
  if (!checked && run.launches > 0) {
    const pc = postCheck(j, d, run);
    if (!pc.ok) { alert = true; reason = `${reason0}; post-check FAILS (${pc.reason}): quarantined, no new jobs until it passes`; }
  }
  const nowMs = j.now().getTime();
  const disp = requeue
    ? disposition(j.request(run.request_id), fail(retryCode, reason), d.policy, nowMs)
    : { state, code: null, reason, finished_at: new Date(nowMs).toISOString(), outbox: true };
  const r = j.updateRun(run.run_id, { state, reason, next: null, finished_at: new Date(nowMs).toISOString(), close: { key: `${run.run_id}:close`, disp, alert, done: false } });
  applyClose(j, d, r);
  return 'progress';
}

/**
 * Seal a run: no job-account access survives it. Logs are copied (capped) into secure\, the job-writable work and secret
 * trees are deleted (links are removed, never followed), and the job ACEs on the run folder are removed.
 */
export function sealRun(j, d, run) {
  if (clearSecrets(run).length) { j.audit('seal-failed', { run_id: run.run_id, error: 'a secret handoff could not be removed' }); return false; }
  if (run.run_as !== 'job') return true;
  try {
    const work = path.join(run.run_dir, 'work');
    const logs = path.join(j.runDir(run.run_id), 'logs');
    let names = [];
    try { names = fs.readdirSync(work, { withFileTypes: true }); } catch { /* none */ }
    for (const e of names) {
      if (!e.isFile() || !/^[a-z]+-\d+\.(out|err)\.log$/.test(e.name)) continue;
      const f = path.join(work, e.name);
      const st = fs.lstatSync(f);
      if (!st.isFile() || st.nlink !== 1) continue;
      const fd = fs.openSync(f, 'r');
      try { const b = Buffer.alloc(Math.min(st.size, 256 * 1024)); fs.readSync(fd, b, 0, b.length, 0); writeAtomic(path.join(logs, e.name), redactWith({})(b.toString('utf8'))); } finally { fs.closeSync(fd); }
    }
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(path.join(run.run_dir, 'secret'), { recursive: true, force: true });
    if (fs.existsSync(work) || fs.existsSync(path.join(run.run_dir, 'secret'))) throw new Error('a job-writable folder could not be removed');
    d.applyAcl(runRevokePlan({ runDir: run.run_dir, jobSid: d.jobSid }));
    return true;
  } catch (e) { j.audit('seal-failed', { run_id: run.run_id, error: String(e.message).slice(0, 160) }); return false; }
}

/** Apply a close record. Every effect is a plain set (or skipped when already done), so repeating it changes nothing. */
function applyClose(j, d, run) {
  const { disp, key, alert } = run.close;
  const sealed = sealRun(j, d, run);
  // The effects are applied once (close.applied, written after them). close.applied is set only when every notification is
  // delivered or durably queued (B1); otherwise the (idempotent) effects are applied again next cycle. The seal is retried
  // until confirmed. A close is done only when both hold.
  if (!run.close.applied) {
    if (run.state === 'rollback-failed') j.disable(run.job_id, run.seq, run.reason);
    let durable = applyDisposition(j, d, run.request_id, disp, key, { run_id: run.run_id, job_id: run.job_id, seq: run.seq, class: run.cls, author: run.author, reviewers: run.reviewers });
    if (alert) durable = writeOutbox(d, `${run.request_id}.alert`, { request_id: run.request_id, run_id: run.run_id, job_id: run.job_id, alert: 'needs the owner', state: run.state, reason: run.reason }, j) && durable;
    j.audit(disp.state === 'waiting' ? 'job-requeued' : 'job-finished', { request_id: run.request_id, run_id: run.run_id, job_id: run.job_id, state: run.state, reason: run.reason, key, notified: durable });
    if (durable) run = j.updateRun(run.run_id, { close: { ...run.close, applied: true } });
  }
  const done = sealed && run.close.applied === true;
  if (done) j.updateRun(run.run_id, { close: { ...run.close, done: true } });
  return done;
}

// ---------- the cycle ----------
/**
 * deps: { policy, dirs: { secure, runs, inbox, outbox }, allowedSigners, verify: { ssh, owner }, executor, fetchRepo,
 *         secrets: async names => values, applyAcl: plan => void, postCheck: run => { ok, reason }, jobSid, interp, now,
 *         budgetMs, tickMs, lockStaleMs }
 */
export async function cycle(d) {
  const now = d.now || (() => new Date());
  const j = new Journal(d.dirs.secure, { now });
  const lock = acquireLock(d.dirs.secure, { now, staleMs: d.lockStaleMs ?? 600000 });
  if (!lock) { j.audit('cycle-skipped', { reason: 'another host cycle holds the lock' }); return { skipped: true }; }
  const deps = { interp: defaultInterpreters(), ...d };
  const until = Date.now() + (d.budgetMs ?? 240000);
  const summary = { skipped: false, ingested: 0, started: 0 };
  try {
    j.touchClock();
    flushPending(j, deps);
    // B3: the employer DENY check runs at EVERY host start, idle or not; a problem quarantines new jobs and alerts.
    try { deps.employerResult = typeof deps.employerCheck === 'function' ? deps.employerCheck() : []; } catch (e) { deps.employerResult = [`employer DENY check crashed (${String(e.message).slice(0, 80)})`]; }
    if (deps.employerResult.length) {
      j.audit('employer-deny-missing', { problems: deps.employerResult.slice(0, 10) });
      writeOutbox(deps, 'quarantine.alert', { alert: 'new jobs held (quarantine): employer isolation DENY missing', reason: deps.employerResult.join('; ').slice(0, 300) }, j);
    }
    try { summary.ingested = ingest(j, deps); } catch (e) { j.audit('ingest-error', { error: String(e.message).slice(0, 200) }); }
    for (let guard = 0; guard < 500; guard += 1) {
      lock.beat();
      const run = j.activeRun();
      if (run) {
        let r;
        try { r = await advance(j, deps, run); } catch (e) { j.audit('host-error', { run_id: run.run_id, error: String(e.message).slice(0, 200) }); break; }
        if (r === 'progress') continue;
        if (Date.now() >= until) break;
        await sleep(d.tickMs ?? 2000);
        continue;
      }
      // No new run while an earlier close is not fully applied (e.g. job-account access not yet removed).
      const open = j.openCloses().filter((r) => !applyClose(j, deps, r));
      if (open.length) { j.audit('isolation-pending', { runs: open.map((r) => r.run_id) }); break; }
      const req = j.nextReady();
      if (!req) break;
      // Quarantine gate: a NEW job starts only while the post-check passes (a missing checker holds new jobs too).
      if (!(await gate(j, deps)).ok) { j.audit('quarantined', { held: req.request_id }); summary.quarantined = true; break; }
      summary.started += 1;
      try { await start(j, deps, req); } catch (e) {
        // an unexpected error before any run exists: typed and retried with the budget, never a stuck queue
        const cur = j.request(req.request_id);
        const open = cur.run_id && j.run(cur.run_id) && !FINAL.includes(j.run(cur.run_id).state);
        if (open) j.audit('host-error', { request_id: cur.request_id, error: String(e.message).slice(0, 200) }); // the run is reconciled next
        else settle(j, deps, cur, fail('HOST_ERROR', `start failed: ${String(e.message).slice(0, 160)}`));
      }
    }
    j.audit('cycle-end', {});
    return summary;
  } finally { lock.release(); }
}

// ---------- CLI ----------
function makeRequest(argv) {
  const get = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const pair = (s) => { const i = s.indexOf('='); return { principal: s.slice(0, i), signature: fs.readFileSync(s.slice(i + 1), 'utf8') }; };
  const id = get('--id');
  if (!REQUEST_ID.test(String(id))) throw new Error('--id must match [a-z0-9][a-z0-9-]{5,63}');
  const reviews = argv.flatMap((a, i) => (a === '--review' ? [pair(argv[i + 1])] : []));
  return { schema: REQUEST_SCHEMA, request_id: id, statement: fs.readFileSync(get('--statement')).toString('base64'), owner_signature: fs.readFileSync(get('--owner-sig'), 'utf8'), author: pair(get('--author')), reviews };
}

async function main(argv) {
  if (argv[0] === '--make-request') { console.log(JSON.stringify(makeRequest(argv), null, 1)); return 0; }
  if (argv[0] !== '--cycle' || argv[1] !== '--config') { console.error('usage: host.js --cycle --config <policy.json> | --make-request ...'); return 2; }
  const { productionDeps } = await import('./production.js');
  const d = productionDeps(argv[2]);
  if (!d.ok) { console.error(`host: refused to run: ${d.reason}`); return 2; }
  console.log(JSON.stringify(await cycle(d.deps)));
  return 0;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(`host: ${String(e.message).slice(0, 200)}`); process.exitCode = 1; });
}
