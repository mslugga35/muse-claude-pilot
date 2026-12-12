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
import { fail, usesBudget, backoffMs, maxRetries } from './outcomes.js';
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
    ? { powershell: path.join(sys, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), node: process.execPath, python: 'python.exe', bash: 'C:\\Program Files\\Git\\bin\\bash.exe' }
    : { powershell: 'pwsh', node: process.execPath, python: '/usr/bin/python3', bash: '/bin/bash' };
}
/** argv for one step file, by extension (the set PC1's verifier allows). */
export function commandFor(file, args, interp) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.ps1') return [interp.powershell, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args];
  if (ext === '.py') return [interp.python, '-I', '-X', 'utf8', file, ...args];
  if (['.js', '.mjs', '.cjs'].includes(ext)) return [interp.node, file, ...args];
  if (ext === '.sh') return [interp.bash, file, ...args];
  throw new Error(`no interpreter for ${ext}`);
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
      else { j.audit('request-conflict', { request_id: id, code: 'REQUEST_ID_CONFLICT', kept: prev.sha256, dropped: sha }); writeOutbox(d, `${id}.conflict-${sha.slice(0, 12)}`, { request_id: id, state: 'refused', code: 'REQUEST_ID_CONFLICT', reason: 'a different request already used this id; the original is unchanged' }); }
    } else { j.addRequest(id, bytes, sha); j.audit('request-received', { request_id: id, sha256: sha }); n += 1; }
    try { fs.rmSync(f, { force: true }); } catch { /* the next cycle sees a duplicate */ }
  }
  return n;
}

function writeOutbox(d, name, data) {
  if (!d.dirs.outbox) return;
  writeAtomic(path.join(d.dirs.outbox, `${name}.json`), redactWith({})(JSON.stringify({ machine: d.policy.machine, ...data }, null, 1)));
}

// ---------- request outcomes that never started a run ----------
function settle(j, d, req, f) {
  const id = req.request_id; const now = j.now().getTime();
  if (!f.retryable) {
    j.updateRequest(id, { state: 'refused', code: f.code, reason: f.reason, finished_at: j.iso() }, { event: 'refused', code: f.code });
    j.audit('request-refused', { request_id: id, code: f.code, reason: f.reason });
    writeOutbox(d, id, { request_id: id, state: 'refused', code: f.code, reason: f.reason });
    return;
  }
  const retries = (req.retries || 0) + (usesBudget(f.code) ? 1 : 0);
  if (retries > maxRetries(d.policy.retry)) return settle(j, d, { ...req, retries }, fail('GAVE_UP', `gave up after ${retries - 1} retries; last: ${f.code} ${f.reason}`));
  const base = now + backoffMs(Math.max(1, retries), d.policy.retry);
  const next = f.code === 'NOT_YET_VALID' && Date.parse(f.next_at) > now ? Math.max(Date.parse(f.next_at), now + 5000) : base;
  j.updateRequest(id, { state: 'waiting', code: f.code, reason: f.reason, retries, next_at: new Date(next).toISOString() }, { event: 'waiting', code: f.code });
  j.audit('request-waiting', { request_id: id, code: f.code, reason: f.reason, retries, next_at: new Date(next).toISOString() });
}

// ---------- start ----------
async function start(j, d, req) {
  const id = req.request_id; const attempt = (req.attempts || 0) + 1;
  const scratch = path.join(d.dirs.secure, 'staging', `${id}-${attempt}-${process.pid}`);
  let v;
  try {
    v = await verifyRequest({ bytes: j.requestBytes(id), requestId: id, policy: d.policy, journal: j, now: j.now(), scratch, allowedSigners: d.allowedSigners, ssh: d.verify.ssh, owner: d.verify.owner });
  } catch (e) { v = fail('HOST_ERROR', `verification crashed: ${String(e.message).slice(0, 120)}`); } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  if (!v.ok) return settle(j, d, req, v);
  const st = v.statement;
  // Fetch and pin every step script: exact commit, sha256 from the signed statement, strict UTF-8, employer scan.
  const fileKey = (rel) => Object.keys(st.files).find((k) => k.toLowerCase() === rel.toLowerCase());
  const steps = {};
  for (const phase of PHASES) {
    const rel = st[phase];
    if (rel === null || rel === undefined) continue;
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
  // Create the run: everything recovery needs is written here, before anything runs.
  const runId = `${id}-a${attempt}`;
  const runDir = path.join(d.dirs.runs, runId);
  const run = {
    run_id: runId, request_id: id, job_id: st.id, seq: st.seq, statement_sha256: v.statementSha, statement: st, run_as: st.run_as,
    secrets: st.secrets || [], args: st.args || [], author: v.author, reviewers: v.reviewers, attempt, state: 'running', phase: null, launch: null,
    launches: 0, rollback_tries: 0, cause: null, run_dir: runDir, started_at: j.iso(), deadline: new Date(j.now().getTime() + st.timeout_min * 60000).toISOString(), steps: {},
  };
  fs.mkdirSync(path.join(j.runDir(runId), 'pristine'), { recursive: true });
  for (const [phase, s] of Object.entries(steps)) {
    const name = `${phase}${path.extname(s.rel).toLowerCase()}`;
    fs.writeFileSync(j.pristinePath(runId, name), s.buf);
    run.steps[phase] = { rel: s.rel, sha256: s.sha, name, file: path.join(runDir, 'steps', name) };
  }
  j.saveRun(run);
  j.recordSeq(st.id, st.seq);
  j.updateRequest(id, { state: 'running', code: null, reason: null, run_id: runId, attempts: attempt }, { event: 'start', run_id: runId });
  for (const sub of ['steps', 'work', path.join('work', 'tmp'), 'secret']) fs.mkdirSync(path.join(runDir, sub), { recursive: true });
  try { d.applyAcl(runAclPlan({ runDir, runAs: run.run_as, jobSid: d.jobSid })); } catch (e) { return finish(j, d, run, 'interrupted', `could not set the run folder ACLs (${e.message}); nothing ran`, { requeue: true, retryCode: 'HOST_ERROR' }); }
  j.audit('job-start', { request_id: id, run_id: runId, job_id: st.id, seq: st.seq, run_as: st.run_as, author: v.author, reviewers: v.reviewers, attempt });
  return launchPhase(j, d, run, run.steps.preflight ? 'preflight' : 'entry');
}

// ---------- launch one phase ----------
async function launchPhase(j, d, run0, phase) {
  let run = j.run(run0.run_id);
  const s = run.steps[phase];
  const pristine = fs.readFileSync(j.pristinePath(run.run_id, s.name));
  if (sha256(pristine) !== s.sha256) return finish(j, d, run, 'rollback-failed', `the stored ${phase} script no longer matches its signed hash; needs the owner`);
  // The staged copy is what the job account can read; if anything changed it, the pristine bytes go back.
  let staged = null;
  try { staged = fs.readFileSync(s.file); } catch { /* first launch */ }
  if (!staged || sha256(staged) !== s.sha256) { fs.writeFileSync(s.file, pristine); if (staged) j.audit('step-file-restored', { run_id: run.run_id, phase }); }
  if (phase === 'entry') j.countRun(run.job_id, run.seq); // a run is counted when its entry starts
  const n = run.launches + 1;
  const handle = d.executor.handleFor(run, phase, n);
  const workDir = path.join(run.run_dir, 'work');
  const spec = { argv: commandFor(s.file, run.args, d.interp), cwd: workDir, env: stepEnv(run, phase, workDir), secret_file: null, log_file: path.join(workDir, `${phase}-${n}.log`) };
  const patch = { phase, launch: handle, launches: n, phase_started_at: j.iso() };
  if (phase === 'rollback') patch.rollback_deadline = new Date(j.now().getTime() + run.statement.timeout_min * 60000).toISOString();
  run = j.updateRun(run.run_id, patch); // persisted BEFORE launch: a crash from here on is reconciled by handle
  if (run.secrets.length) {
    try {
      const vals = await d.secrets(run.secrets);
      spec.secret_file = path.join(run.run_dir, 'secret', `${phase}-${n}.json`);
      fs.writeFileSync(spec.secret_file, JSON.stringify(vals));
    } catch { return stepEnded(j, d, run, { ok: false, why: 'the secret store could not be read' }); }
  }
  const specFile = path.join(run.run_dir, 'steps', `${phase}-${n}.spec.json`);
  fs.writeFileSync(specFile, JSON.stringify(spec));
  try {
    const h2 = await d.executor.launch(handle, specFile, run);
    run = j.updateRun(run.run_id, { launch: h2 });
  } catch (e) { return stepEnded(j, d, run, { ok: false, why: `launch failed: ${String(e.message).slice(0, 120)}` }); }
  j.audit('step-launched', { run_id: run.run_id, phase, launch: n });
  return 'progress';
}

// ---------- reconcile + advance the active run ----------
async function advance(j, d, run) {
  if (!run.phase || !run.launch) return launchPhase(j, d, run, run.steps.preflight ? 'preflight' : 'entry'); // crashed before the first launch
  const ev = await d.executor.inspect(run.launch);
  if (ev.state === 'running') {
    const deadline = Date.parse(run.phase === 'rollback' ? run.rollback_deadline : run.deadline);
    if (j.now().getTime() < deadline) return 'waiting';
    await d.executor.kill(run.launch, run);
    return stepEnded(j, d, run, { ok: false, why: `timeout (${run.statement.timeout_min} min), process tree killed` });
  }
  if (ev.state === 'exited') return stepEnded(j, d, run, { ok: ev.code === 0, why: `exit ${ev.code}` });
  return lost(j, d, run);
}

function clearSecrets(run) { try { for (const f of fs.readdirSync(path.join(run.run_dir, 'secret'))) fs.rmSync(path.join(run.run_dir, 'secret', f), { force: true }); } catch { /* none */ } }
const maxAttempts = (p) => (Number.isSafeInteger(p.max_attempts) && p.max_attempts >= 1 && p.max_attempts <= 5 ? p.max_attempts : 2);

async function afterStep(j, d, run) {
  try { await d.executor.cleanup(run.launch, run); } catch { /* the next launch name is new anyway */ }
  clearSecrets(run);
}

async function stepEnded(j, d, run, res) {
  await afterStep(j, d, run);
  const phase = run.phase;
  j.audit('step-ended', { run_id: run.run_id, phase, ok: res.ok, why: res.why });
  if (phase === 'preflight') return res.ok ? launchPhase(j, d, run, 'entry') : finish(j, d, run, 'failed', `preflight failed (${res.why}); nothing changed`);
  if (phase === 'entry') return res.ok ? launchPhase(j, d, run, 'verify') : rollback(j, d, run, 'failed', `entry failed (${res.why})`);
  if (phase === 'verify') return res.ok ? finish(j, d, run, 'succeeded', 'entry and a fresh verify both exited 0') : rollback(j, d, run, 'failed', `verify failed (${res.why})`);
  // rollback
  if (!res.ok) return finish(j, d, run, 'rollback-failed', `${run.cause_reason}; ROLLBACK FAILED (${res.why})`);
  if (run.cause === 'interrupted' && run.attempt < maxAttempts(d.policy)) return finish(j, d, run, 'interrupted', `${run.cause_reason}; rolled back; a fresh run follows`, { requeue: true });
  return finish(j, d, run, 'rolled-back', `${run.cause_reason}; rolled back`);
}

async function rollback(j, d, run, cause, reason) {
  const r = j.updateRun(run.run_id, { cause, cause_reason: reason });
  if (!r.steps.rollback) return finish(j, d, r, 'rollback-failed', `${reason}; no rollback script: state unknown, needs the owner`);
  return launchPhase(j, d, r, 'rollback');
}

/** The recorded launch is gone (reboot, crash, killed): never re-run blind. */
async function lost(j, d, run) {
  j.audit('step-lost', { run_id: run.run_id, phase: run.phase });
  await afterStep(j, d, run);
  if (run.phase === 'preflight') {
    return run.attempt < maxAttempts(d.policy)
      ? finish(j, d, run, 'interrupted', 'interrupted during preflight; nothing changed', { requeue: true })
      : finish(j, d, run, 'failed', 'interrupted during preflight again; nothing changed');
  }
  if (run.phase === 'rollback') {
    if ((run.rollback_tries || 0) < 1) { j.updateRun(run.run_id, { rollback_tries: (run.rollback_tries || 0) + 1 }); return launchPhase(j, d, run, 'rollback'); }
    return finish(j, d, run, 'rollback-failed', `${run.cause_reason}; the rollback was interrupted twice`);
  }
  return rollback(j, d, run, 'interrupted', `interrupted during ${run.phase}`);
}

/**
 * Close a run. Order matters for crash consistency: every request-side effect (disable, requeue or final state, outbox) is
 * written BEFORE the run is marked final, so a crash in between leaves the run active and the next cycle repeats this
 * (each effect is idempotent) instead of leaving a request stuck in "running".
 */
async function finish(j, d, run, state, reason, { requeue = false, retryCode = 'INTERRUPTED' } = {}) {
  clearSecrets(run);
  if (run.run_as === 'job') { try { d.applyAcl(runRevokePlan({ runDir: run.run_dir, jobSid: d.jobSid })); } catch (e) { j.audit('acl-revoke-failed', { run_id: run.run_id, error: String(e.message).slice(0, 120) }); } }
  if (state === 'rollback-failed') j.disable(run.job_id, run.seq, reason);
  const id = run.request_id;
  if (requeue) {
    const req = j.updateRequest(id, { state: 'waiting', code: retryCode, reason, next_at: j.iso() }, { event: 'requeued', run_id: run.run_id });
    if (retryCode !== 'INTERRUPTED') settle(j, d, req, fail(retryCode, reason));
    j.audit('job-requeued', { request_id: id, run_id: run.run_id, reason });
  } else {
    j.updateRequest(id, { state, code: null, reason, finished_at: j.iso() }, { event: state, run_id: run.run_id });
    writeOutbox(d, id, { request_id: id, run_id: run.run_id, job_id: run.job_id, seq: run.seq, state, reason, author: run.author, reviewers: run.reviewers, finished_at: j.iso() });
    j.audit('job-finished', { request_id: id, run_id: run.run_id, job_id: run.job_id, state, reason });
  }
  j.updateRun(run.run_id, { state, reason, finished_at: j.iso() });
  return 'progress';
}

// ---------- the cycle ----------
/**
 * deps: { policy, dirs: { secure, runs, inbox, outbox }, allowedSigners, verify: { ssh, owner }, executor, fetchRepo,
 *         secrets: async names => values, applyAcl: plan => void, jobSid, interp, now, budgetMs, tickMs, lockStaleMs }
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
    summary.ingested = ingest(j, deps);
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
      const req = j.nextReady();
      if (!req) break;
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
