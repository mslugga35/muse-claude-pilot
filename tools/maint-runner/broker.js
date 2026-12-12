// The maintenance broker: one cycle per scheduled start (Task Scheduler every 5 min + at boot on Windows, a systemd timer on
// Linux). It is NOT a remote shell. It runs a job only when the gate (gate.js) has verified approvals bound to the job's exact
// hash. Script jobs run here, as the broker's own unprivileged identity. Privileged jobs are named operations handed to the
// JEA endpoint (Windows) or to maint-op through sudo (Linux); that side checks the approval again on its own.
//
//   node broker.js --cycle --config <policy.json>      one cycle
//   node broker.js --hash <manifest.json>              print the manifest hash and the owner's one-tap option text
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { manifestHash, parseJson, ownerOption, agentApprovalLine, isHash } from './canon.js';
import { checkJob } from './gate.js';
import { Journal, acquireLock, redactWith, TERMINAL } from './journal.js';
import { materialize, runScriptJob, rollbackOnly, defaultInterpreters, killTree } from './runner.js';
import { OPERATIONS } from './manifest.js';

const MAX_FILE = 1024 * 1024;
const MAX_JOBS_PER_CYCLE = 10;

// ---------- job sources ----------
/** A folder of <id>.json manifests and optional <id>.approval.json records. */
export function dirSource(dir) {
  return async () => {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return []; }
    const read = (n) => { const f = path.join(dir, n); const st = fs.lstatSync(f); if (!st.isFile() || st.size > MAX_FILE) throw new Error('not a plain small file'); return fs.readFileSync(f, 'utf8'); };
    const out = [];
    for (const n of names.filter((x) => /^[a-z0-9][a-z0-9-]{2,63}\.json$/.test(x))) {
      const ap = n.replace(/\.json$/, '.approval.json');
      try { out.push({ origin: `dir:${n}`, manifest: read(n), record: names.includes(ap) ? read(ap) : null }); } catch { /* skipped, audited by caller */ }
    }
    return out;
  };
}
/** Job files on the board under maint/<machine>/ (read-only key). */
export function boardSource(board, prefix) {
  return async () => {
    const paths = await board.listJobFiles(prefix);
    const out = [];
    for (const p of paths.filter((x) => !x.endsWith('.approval.json'))) {
      const ap = p.replace(/\.json$/, '.approval.json');
      out.push({ origin: `board:${p}`, manifest: await board.getJobFile(p), record: paths.includes(ap) ? await board.getJobFile(ap) : null });
    }
    return out;
  };
}

/** Anonymous fetch of one file at an exact commit (public repos). */
export async function fetchRepoFile(repo, commit, file, fetchImpl = fetch) {
  const url = `https://raw.githubusercontent.com/${repo}/${commit}/${file.split('/').map(encodeURIComponent).join('/')}`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(30000), redirect: 'error' });
  if (res.status !== 200) throw new Error(`fetch ${repo}@${commit.slice(0, 7)}:${file} HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 5 * MAX_FILE) throw new Error('file too large');
  return buf;
}

// ---------- privileged adapters ----------
const FN = Object.keys(OPERATIONS);
// The Windows endpoint also has the two script-job lifecycle functions (not manifest operations, not on Linux).
export const JEA_FUNCTIONS = Object.freeze([...FN, 'Start-ApprovedJob', 'Stop-ApprovedJob']);
/** The exact PowerShell text the broker runs for one JEA call, or null. Built only from a listed name and a validated hash. */
export function jeaCommand(op, hash, configurationName = 'MuseOps.Maint') {
  if (!JEA_FUNCTIONS.includes(op) || !isHash(hash)) return null;
  return `$ErrorActionPreference='Stop'; $sb=[scriptblock]::Create('${op} -ManifestSha256 ${hash}'); `
    + `Invoke-Command -ComputerName localhost -ConfigurationName ${configurationName} -ScriptBlock $sb`;
}
const kebab = (n) => n.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
function lastJson(stdout) {
  const lines = String(stdout).trim().split(/\r?\n/).reverse();
  for (const l of lines) { try { const o = JSON.parse(l); if (o && typeof o.state === 'string') return o; } catch { /* not it */ } }
  return null;
}
/** Windows: one named function of the MuseOps.Maint JEA endpoint, called over loopback WinRM as the broker identity. */
export function jeaAdapter({ powershell = defaultInterpreters().powershell, configurationName = 'MuseOps.Maint', timeoutMs = 4 * 3600000 } = {}) {
  return async (op, hash) => {
    const cmd = jeaCommand(op, hash, configurationName);
    if (!cmd) return { state: 'refused', reason: 'bad operation or hash' };
    const r = await spawnAsync(powershell, ['-NoProfile', '-NonInteractive', '-Command', cmd], timeoutMs);
    return lastJson(r.stdout) || { state: 'failed', reason: `JEA call failed (exit ${r.status}${r.timedOut ? ', timed out' : ''})` };
  };
}
/** Linux reference: sudoers allows exactly one root-owned dispatcher; it accepts only the named operations. */
export function sudoAdapter({ maintOp = '/opt/museops/maint/bin/maint-op', timeoutMs = 4 * 3600000, sudo = 'sudo' } = {}) {
  return async (op, hash) => {
    if (!FN.includes(op) || !isHash(hash)) return { state: 'refused', reason: 'bad operation or hash' };
    const r = await spawnAsync(sudo, ['-n', maintOp, kebab(op), hash], timeoutMs);
    return lastJson(r.stdout) || { state: 'failed', reason: `maint-op failed (exit ${r.status}${r.timedOut ? ', timed out' : ''})` };
  };
}
/** Async child (never spawnSync here: the broker must keep beating its lock and job status while an operation runs). */
export function spawnAsync(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    let stdout = ''; let timedOut = false;
    let child;
    try { child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { resolve({ status: -1, stdout: '' }); return; }
    const t = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    child.stdout.on('data', (d) => { if (stdout.length < 1024 * 1024) stdout += d.toString('utf8'); });
    child.on('error', () => { clearTimeout(t); resolve({ status: -1, stdout, timedOut }); });
    child.on('close', (code) => { clearTimeout(t); resolve({ status: code, stdout, timedOut }); });
  });
}

// ---------- secrets ----------
/** Windows: secrets.ps1 decrypts the named DPAPI (LocalMachine) files the broker identity may read. */
export function dpapiSecrets({ store, powershell = defaultInterpreters().powershell, script = fileURLToPath(new URL('./secrets.ps1', import.meta.url)) }) {
  return async (names) => {
    if (!names.length) return {};
    const r = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Action', 'Get', '-Store', store, '-Names', names.join(',')], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    if (r.status !== 0) throw new Error('secret store: a named secret is missing or not readable');
    return JSON.parse(r.stdout);
  };
}
/** Linux reference: one root-provisioned file per name, readable only by the broker user. */
export function fileSecrets(dir) {
  return async (names) => Object.fromEntries(names.map((n) => {
    const f = path.join(dir, n);
    const st = fs.lstatSync(f);
    if (!st.isFile() || (process.platform !== 'win32' && (st.mode & 0o077))) throw new Error(`secret ${n}: missing or readable by others`);
    return [n, fs.readFileSync(f, 'utf8').trim()];
  }));
}

// ---------- the cycle ----------
function readStored(journal, hash) {
  const d = journal.jobDir(hash);
  try {
    return { manifest: parseJson(fs.readFileSync(path.join(d, 'manifest.json'), 'utf8')), record: (() => { try { return parseJson(fs.readFileSync(path.join(d, 'approval.json'), 'utf8')); } catch { return null; } })() };
  } catch { return null; }
}
function storedFiles(journal, hash) {
  const d = path.join(journal.jobDir(hash), 'work', 'steps');
  const files = {};
  try { for (const f of fs.readdirSync(d)) files[path.parse(f).name] = path.join(d, f); } catch { /* none */ }
  return files;
}

/**
 * deps: { policy, dataDir, sources: [async () => [{origin, manifest, record}]], getTask, readVerdictFile, fetchRepo,
 *         secrets: async names => {name: value}, privileged: async (op, hash) => {state, reason}, reporter?, now, interp, tickMs }
 * Returns a summary { ran, refused, pending, recovered, skipped }.
 */
export async function cycle(deps) {
  const { policy, dataDir, now = () => new Date() } = deps;
  const journal = new Journal(dataDir, { now });
  const lock = acquireLock(dataDir, { now, staleMs: deps.lockStaleMs ?? 600000 });
  if (!lock) { journal.audit('cycle-skipped', { reason: 'another broker cycle holds the lock' }); return { skipped: true }; }
  const summary = { ran: 0, refused: 0, pending: 0, recovered: 0, skipped: false, jobs: [] };
  try {
    journal.audit('cycle-start', { machine: policy.machine, pid: process.pid });
    // 1. Recovery: we hold the lock, so any job still marked running belongs to a broker that died (crash, reboot, kill).
    for (const st of journal.all().filter((s) => s.state === 'running')) {
      lock.beat();
      let stored = readStored(journal, st.hash);
      if (stored) { try { if (manifestHash(stored.manifest) !== st.hash) stored = null; } catch { stored = null; } } // never trust a changed stored copy
      let res = { state: 'failed', reason: 'interrupted; job files missing or changed' };
      if (stored && stored.manifest.kind === 'script' && deps.scriptExecutor === 'endpoint') {
        // The job identity's host rolls back (and retries if allowed) when it is started again for this hash.
        journal.update(st.hash, { state: 'queued', reason: 'interrupted; the job host rolls back on restart', interrupted_at: now().toISOString() });
        journal.audit('job-interrupted', { hash: st.hash, id: st.id, result: 'queued-for-host-recovery', retry: true });
        summary.recovered += 1;
        continue;
      }
      if (stored && stored.manifest.kind === 'script') {
        let secrets = {};
        try { secrets = await deps.secrets(stored.manifest.secrets || []); } catch { /* rollback without secrets */ }
        res = await rollbackOnly({ manifest: stored.manifest, hash: st.hash, workDir: path.join(journal.jobDir(st.hash), 'work'), files: storedFiles(journal, st.hash), secrets, redact: redactWith(secrets), interp: deps.interp });
      } else if (stored) res = { state: 'failed', reason: 'interrupted privileged operation; the endpoint journal holds its own rollback result' };
      const retry = stored?.manifest.retry_on_interrupt && (st.attempts || 1) < (stored.manifest.max_attempts || 2) && res.state === 'rolled-back';
      journal.update(st.hash, { state: retry ? 'queued' : res.state, reason: res.reason, interrupted_at: now().toISOString(), finished_at: retry ? undefined : now().toISOString() });
      journal.audit('job-interrupted', { hash: st.hash, id: st.id, result: res.state, retry: !!retry });
      summary.recovered += 1;
    }
    // 2. Candidates: every source, then jobs queued for a retry.
    const cands = [];
    for (const src of deps.sources || []) {
      try { cands.push(...await src()); } catch (e) { journal.audit('source-error', { error: String(e.message).slice(0, 200) }); }
    }
    for (const st of journal.all().filter((s) => s.state === 'queued')) {
      const stored = readStored(journal, st.hash);
      if (stored) cands.push({ origin: 'retry', manifest: stored.manifest, record: stored.record });
    }
    const seen = new Set();
    for (const c of cands) {
      if (summary.ran >= MAX_JOBS_PER_CYCLE) break;
      lock.beat();
      let manifest; let record = null;
      try { manifest = typeof c.manifest === 'string' ? parseJson(c.manifest) : c.manifest; } catch { journal.audit('manifest-unreadable', { origin: c.origin }); continue; }
      try { record = c.record ? (typeof c.record === 'string' ? parseJson(c.record) : c.record) : null; } catch { record = null; }
      let hash;
      try { hash = manifestHash(manifest); } catch { journal.audit('manifest-unhashable', { origin: c.origin }); continue; }
      if (seen.has(hash)) continue; seen.add(hash);
      const prev = journal.read(hash);
      if (prev && TERMINAL.includes(prev.state)) continue; // idempotent: an exact manifest runs at most once
      const g = await checkJob({ manifest, record, policy, now: now(), getTask: deps.getTask, readVerdictFile: deps.readVerdictFile });
      if (g.state === 'other-machine') continue;
      if (g.state === 'refused') {
        journal.write(hash, { hash, id: manifest?.id, state: 'refused', reason: g.reason, origin: c.origin, finished_at: now().toISOString() });
        journal.audit('job-refused', { hash, id: manifest?.id, reason: g.reason });
        summary.refused += 1; summary.jobs.push({ hash, state: 'refused', reason: g.reason });
        continue;
      }
      if (!g.ok) {
        if (!prev || prev.reason !== g.reason) journal.audit('job-pending-approval', { hash, id: manifest.id, reason: g.reason });
        journal.write(hash, { hash, id: manifest.id, state: 'pending-approval', reason: g.reason, class: g.cls, origin: c.origin, owner_option: ownerOption(hash), agent_line: agentApprovalLine(hash) });
        summary.pending += 1; summary.jobs.push({ hash, state: 'pending-approval', reason: g.reason });
        continue;
      }
      const res = await execute({ ...deps, journal, lock, manifest, record, hash, gate: g, prev, origin: c.origin });
      summary.ran += 1; summary.jobs.push({ hash, state: res.state, reason: res.reason });
    }
    journal.audit('cycle-end', { ran: summary.ran, refused: summary.refused, pending: summary.pending, recovered: summary.recovered });
    return summary;
  } finally { lock.release(); }
}

const HOST_TERMINAL = ['succeeded', 'failed', 'rolled-back', 'rollback-failed'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function writeBundle(dataDir, hash, manifest, record) {
  const inbox = path.join(dataDir, 'inbox');
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(path.join(inbox, `${hash}.json`), JSON.stringify({ manifest, approval: record }));
}
/**
 * Windows production path for script jobs: the endpoint (Start-ApprovedJob) re-checks the approval, stages the scripts
 * and starts them as the dedicated job identity. The job-writable status file is only a liveness hint here. The RESULT comes
 * from Stop-ApprovedJob, which reads the host's exit code recorded by Task Scheduler. A run that had to be stopped before it
 * finished (hung host, deadline, forged "done") comes back 'queued': the next cycle starts it again in recovery mode, where
 * the host rolls back first (retrying only if the manifest allows it and the rollback verified).
 */
async function runViaEndpoint({ hash, manifest, record, deps, beat }) {
  const statusFile = path.join(deps.policy.runs_dir, hash, 'work', 'status.json');
  const readHint = () => { try { const s = JSON.parse(fs.readFileSync(statusFile, 'utf8')); return s && s.hash === hash ? s : null; } catch { return null; } };
  writeBundle(deps.dataDir, hash, manifest, record);
  let res;
  try { res = await deps.privileged('Start-ApprovedJob', hash); } catch (e) { res = { state: 'failed', reason: `endpoint: ${e.message}` }; }
  if (res.replay && HOST_TERMINAL.includes(res.state)) return { state: res.state, reason: res.reason }; // finished before: endpoint's record
  if (res.state !== 'started') return res;
  const attempt = Number(res.attempt) || 1;
  const steps = Object.values(manifest.steps);
  const stepSec = (st) => st.timeout_sec || manifest.timeout_sec || 3600;
  // a recovery start can run the rollback twice (rollback first, then again after a failed retry)
  const deadline = Date.now() + (steps.reduce((a, st) => a + stepSec(st), 0) + (manifest.steps.rollback ? stepSec(manifest.steps.rollback) : 0) + 300) * 1000;
  const graceMs = deps.hostGraceMs ?? 180000; // no host heartbeat for this long = the host itself is hung
  const t0 = Date.now();
  let why = null;
  for (;;) {
    await sleep(deps.tickMs || 5000);
    beat();
    const st = readHint();
    const mine = st && st.attempt === attempt ? st : null;
    if (mine && HOST_TERMINAL.includes(mine.state)) break; // looks done: Stop reads the real exit code
    const hb = mine ? Date.parse(mine.heartbeat_at) : t0;
    if (Date.now() > deadline) { why = 'job host over its deadline'; break; }
    if (Date.now() - hb > graceMs) { why = 'job host stopped beating (hung or killed)'; break; }
  }
  let stop;
  try { stop = await deps.privileged('Stop-ApprovedJob', hash); } catch (e) { stop = { state: 'failed', reason: e.message }; }
  if (stop.state !== 'stopped') return { state: 'failed', reason: `CLEANUP FAILED after the job (${stop.reason}); the job identity may still be running: needs the owner` };
  const hint = readHint();
  if (HOST_TERMINAL.includes(stop.result)) return { state: stop.result, reason: `${stop.reason}${hint?.reason ? `; job reported: ${String(hint.reason).slice(0, 200)}` : ''}`, steps: hint?.steps };
  // Not finished when stopped: recovery (rollback first) on the next cycle, bounded by the endpoint's start count.
  return { state: 'queued', reason: `${why || 'stopped before it finished'}; stopped by the broker; the host rolls back on the next start` };
}

async function execute({ journal, lock, manifest, record, hash, gate, prev, origin, now = () => new Date(), ...deps }) {
  const dir = journal.jobDir(hash);
  const work = path.join(dir, 'work');
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  if (record) fs.writeFileSync(path.join(dir, 'approval.json'), JSON.stringify(record, null, 2));
  const attempts = (prev?.attempts || 0) + 1;
  const beat = () => { journal.update(hash, { heartbeat_at: now().toISOString() }); lock.beat(); };
  journal.write(hash, { hash, id: manifest.id, state: 'running', class: gate.cls, approvals: { agents: gate.agents, owner: gate.owner }, attempts, origin, pid: process.pid, started_at: now().toISOString(), heartbeat_at: now().toISOString() });
  journal.audit('job-start', { hash, id: manifest.id, class: gate.cls, agents: gate.agents, owner: gate.owner, attempt: attempts });
  let secrets = {}; let res;
  const viaEndpoint = manifest.kind === 'script' && deps.scriptExecutor === 'endpoint';
  try {
    if (!viaEndpoint) secrets = await deps.secrets(manifest.secrets || []); // endpoint jobs: the endpoint injects them
  } catch (e) { res = { state: 'failed', reason: `secrets: ${e.message}; nothing ran` }; }
  const redact = redactWith(secrets);
  if (!res && viaEndpoint) {
    res = await runViaEndpoint({ hash, manifest, record, deps, beat });
  } else if (!res && manifest.kind === 'script') {
    let files;
    try { ({ files } = await materialize(manifest, work, deps.fetchRepo)); } catch (e) { res = { state: 'failed', reason: `${String(e.message).slice(0, 300)}; nothing ran` }; }
    if (files) res = await runScriptJob({ manifest, hash, workDir: work, files, secrets, redact, interp: deps.interp, onTick: beat, tickMs: deps.tickMs, attempt: attempts });
  } else if (!res) {
    writeBundle(deps.dataDir, hash, manifest, record);
    const t = setInterval(beat, deps.tickMs || 10000);
    try { res = await deps.privileged(manifest.operation.name, hash); } catch (e) { res = { state: 'failed', reason: `endpoint: ${e.message}` }; } finally { clearInterval(t); }
  }
  res = { ...res, reason: redact(String(res.reason ?? '')) };
  const final = journal.update(hash, { state: res.state, reason: res.reason, steps: res.steps, finished_at: res.state === 'queued' ? undefined : now().toISOString() });
  journal.audit('job-finished', { hash, id: manifest.id, state: res.state, reason: res.reason, steps: res.steps }, redact);
  if (manifest.report_task && deps.reporter && res.state !== 'queued') {
    try { await deps.reporter(manifest.report_task, { ok: res.state === 'succeeded', id: manifest.id, hash, state: res.state, reason: res.reason }); journal.update(hash, { reported: true }); } catch { journal.audit('report-failed', { hash }); }
  }
  return final;
}

// ---------- CLI ----------
async function main(argv) {
  if (argv[0] === '--hash') {
    const h = manifestHash(parseJson(fs.readFileSync(argv[1], 'utf8')));
    console.log(JSON.stringify({ sha256: h, owner_option: ownerOption(h), agent_line: agentApprovalLine(h) }));
    return 0;
  }
  if (argv[0] !== '--cycle' || argv[1] !== '--config') { console.error('usage: broker.js --cycle --config <policy.json> | --hash <manifest.json>'); return 2; }
  const policy = parseJson(fs.readFileSync(argv[2], 'utf8'));
  const { MaintBoard } = await import('./board.js');
  const secrets = policy.secret_store_type === 'files' ? fileSecrets(policy.secret_store) : dpapiSecrets({ store: policy.secret_store });
  const keys = await secrets(['MAINT_BOARD_READ_KEY']);
  const board = new MaintBoard({ key: keys.MAINT_BOARD_READ_KEY, agent: `Maintenance Runner (${policy.machine})`, crosswalk: policy.crosswalk });
  // Connected on first use: local crash recovery never waits on the board.
  let connected = null;
  const ready = () => { connected ??= board.connect(); return connected; };
  const lazy = { listJobFiles: async (p) => { await ready(); return board.listJobFiles(p); }, getJobFile: async (p) => { await ready(); return board.getJobFile(p); } };
  const sources = (policy.sources || []).map((s) => (s.type === 'dir' ? dirSource(s.path) : boardSource(lazy, s.prefix)));
  let reporter = null;
  if (policy.report_results) {
    try {
      const w = await secrets(['MAINT_BOARD_WRITE_KEY']);
      const wb = new MaintBoard({ key: w.MAINT_BOARD_WRITE_KEY, agent: `Maintenance Runner (${policy.machine})`, crosswalk: policy.crosswalk });
      await wb.connect();
      reporter = (id, r) => wb.reportResult(id, r);
    } catch { reporter = null; }
  }
  // Job secrets never include the runner's own keys.
  // Script jobs on Windows get their secrets from the endpoint (job store), never from the broker's store.
  const jobSecrets = async (names) => {
    if (names.some((n) => /^MAINT_/.test(n))) throw new Error('reserved secret name');
    if (policy.script_executor === 'endpoint') return {};
    const v = await secrets(names);
    if (Object.values(v).some((x) => String(x).length < 8)) throw new Error('a secret value is shorter than 8 characters (refused: too short to redact safely)');
    return v;
  };
  const summary = await cycle({
    policy, dataDir: policy.data_dir, sources, getTask: async (id) => { await ready(); return board.getTask(id); }, scriptExecutor: policy.script_executor || 'local',
    readVerdictFile: async (name) => fs.readFileSync(path.join(policy.verdict_dir, path.basename(name))),
    fetchRepo: (r, c, f) => fetchRepoFile(r, c, f), secrets: jobSecrets, reporter, interp: { ...defaultInterpreters(), ...(policy.interpreters || {}) },
    privileged: policy.privileged_adapter === 'jea' ? jeaAdapter() : policy.privileged_adapter === 'sudo' ? sudoAdapter({ maintOp: policy.maint_op }) : async () => ({ state: 'refused', reason: 'no privileged endpoint on this machine' }),
  });
  console.log(JSON.stringify(summary));
  return 0;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(`broker: ${String(e.message).slice(0, 200)}`); process.exitCode = 1; });
}
