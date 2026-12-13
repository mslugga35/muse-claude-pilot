// Durable runner state (DESIGN-v2.md sections 5-6), all under the admin-only secure\ folder:
//   requests\<request_id>.bytes    the request exactly as ingested (immutable)
//   requests\<request_id>.json     its record: state, code, retries, next_at, attempts, run_id, history
//   runs\<run_id>\run.json         the active/finished run: verified statement, phase, launch handle, deadlines, cause
//   runs\<run_id>\pristine\<file>  the verified script bytes (what recovery runs; never re-fetched)
//   grants.json                    counters for verify-statement.ps1: seq per job id, runs per id@seq, disabled ids, last_seen
//   audit.jsonl                    append-only, redacted
// Every record write is temp + rename, so a crash or power cut never leaves half a record.
import fs from 'node:fs';
import path from 'node:path';
import { parseJson } from './canon.js';

export const FINAL = Object.freeze(['succeeded', 'failed', 'rolled-back', 'rollback-failed', 'refused', 'interrupted']);
export const REQUEST_ID = /^[a-z0-9][a-z0-9-]{5,63}$/;

/** Token shapes (as wake-poller redact()); 40/64-hex commit and content hashes stay readable (they are the evidence). */
export function redactBase(value) {
  return String(value)
    .replace(/sk-ant-[\w-]+/g, 'sk-ant-[REDACTED]')
    .replace(/Bearer\s+[\w.~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(ghp|gho|ghs|ghu|github_pat|xox[abprs]|sk|rk|whsec)_[A-Za-z0-9_]{8,}/g, '[REDACTED]')
    .replace(/[A-Za-z0-9_+=]{32,}/g, (m) => (/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(m) ? m : '[REDACTED]'));
}
/** Redact known secret values first (exact match), then generic token shapes. */
export function redactWith(secrets) {
  const vals = [...new Set(Object.values(secrets || {}).map(String).filter((v) => v.length >= 4))].sort((a, b) => b.length - a.length);
  return (text) => { let s = String(text); for (const v of vals) s = s.split(v).join('[SECRET]'); return redactBase(s); };
}

/** temp + fsync + rename: after a power cut the record is either the old or the new version, never half of one. */
export function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}
/** Missing = null. Present but unreadable = an error: a security record is never silently treated as absent (fail closed). */
function readJson(f) {
  let raw;
  try { raw = fs.readFileSync(f); } catch (e) { if (e.code === 'ENOENT') return null; throw new Error(`record unreadable: ${path.basename(f)} (${e.code})`); }
  try { return parseJson(raw); } catch { throw new Error(`record corrupt: ${path.basename(path.dirname(f))}/${path.basename(f)}; the host stops until it is repaired`); }
}

/** The journal format this runner reads. An older (or unmarked) journal is refused, never migrated (N6). */
export const JOURNAL_FORMAT = 'museops.journal/2';

export class Journal {
  constructor(secureDir, { now = () => new Date() } = {}) {
    this.dir = secureDir; this.now = now;
    const marker = path.join(secureDir, 'format.json');
    const fmt = readJson(marker);
    if (fmt === null) {
      let existing = [];
      // only a folder that does not exist yet is new; any other enumeration failure is fatal (never treated as fresh)
      try { existing = fs.readdirSync(secureDir).filter((n) => ['requests', 'runs', 'grants.json', 'audit.jsonl'].includes(n)); } catch (e) {
        if (e.code !== 'ENOENT') throw new Error(`journal: ${secureDir} cannot be read (${e.code}); the host stops (fail closed)`);
      }
      if (existing.length) throw new Error(`journal format: ${secureDir} holds a journal from an older runner (no format marker; found ${existing.join(', ')}). This runner does not migrate it: finish or abandon the old runs, archive that folder and start with an empty one.`);
      fs.mkdirSync(secureDir, { recursive: true });
      writeAtomic(marker, JSON.stringify({ format: JOURNAL_FORMAT }));
    } else if (fmt.format !== JOURNAL_FORMAT) {
      throw new Error(`journal format: ${secureDir} is ${String(fmt.format).slice(0, 40)}, this runner reads ${JOURNAL_FORMAT}; it does not migrate. Archive that folder and start with an empty one.`);
    }
    for (const d of ['requests', 'runs']) fs.mkdirSync(path.join(secureDir, d), { recursive: true });
  }
  iso() { return this.now().toISOString(); }
  audit(event, fields = {}, redact = redactBase) {
    fs.appendFileSync(path.join(this.dir, 'audit.jsonl'), `${redact(JSON.stringify({ ts: this.iso(), event, ...fields }))}\n`);
  }
  auditLines() { try { return fs.readFileSync(path.join(this.dir, 'audit.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } }

  // ----- requests -----
  reqFile(id) { if (!REQUEST_ID.test(id)) throw new Error('bad request id'); return path.join(this.dir, 'requests', `${id}.json`); }
  request(id) { return readJson(this.reqFile(id)); }
  requestBytes(id) { return fs.readFileSync(path.join(this.dir, 'requests', `${id}.bytes`)); }
  /** The record is the commit point: bytes left by a crash before it are simply overwritten on the next ingest. */
  addRequest(id, bytes, sha) {
    writeAtomic(path.join(this.dir, 'requests', `${id}.bytes`), bytes);
    return this.saveRequest({ request_id: id, sha256: sha, state: 'received', retries: 0, attempts: 0, received_at: this.iso(), history: [] });
  }
  saveRequest(rec) { writeAtomic(this.reqFile(rec.request_id), JSON.stringify(rec, null, 1)); return rec; }
  updateRequest(id, patch, note) {
    const r = { ...this.request(id), ...patch };
    // a replayed transition (same key) adds no second history entry
    if (note && !(note.key && (r.history || []).some((h) => h.key === note.key))) r.history = [...(r.history || []).slice(-30), { at: this.iso(), ...note }];
    return this.saveRequest(r);
  }
  requests() {
    let names = [];
    try { names = fs.readdirSync(path.join(this.dir, 'requests')); } catch { /* none */ }
    return names.filter((n) => n.endsWith('.json') && !n.endsWith('.tmp')).map((n) => readJson(path.join(this.dir, 'requests', n))).filter(Boolean);
  }
  /** Oldest request that may start now: received, or waiting whose next_at has passed. */
  nextReady() {
    const t = this.now().getTime();
    return this.requests()
      .filter((r) => r.state === 'received' || (r.state === 'waiting' && Date.parse(r.next_at) <= t))
      .sort((a, b) => Date.parse(a.received_at) - Date.parse(b.received_at) || a.request_id.localeCompare(b.request_id))[0] || null;
  }

  // ----- runs -----
  runDir(runId) { if (!/^[a-z0-9][a-z0-9-]{5,80}$/.test(runId)) throw new Error('bad run id'); return path.join(this.dir, 'runs', runId); }
  run(runId) { return readJson(path.join(this.runDir(runId), 'run.json')); }
  saveRun(run) { writeAtomic(path.join(this.runDir(run.run_id), 'run.json'), JSON.stringify(run, null, 1)); return run; }
  updateRun(runId, patch) { return this.saveRun({ ...this.run(runId), ...patch }); }
  pristinePath(runId, name) { return path.join(this.runDir(runId), 'pristine', name); }
  /** The one run that is not finished (one job at a time per PC). */
  activeRun() {
    let names = [];
    try { names = fs.readdirSync(path.join(this.dir, 'runs')); } catch { /* none */ }
    const open = names.map((n) => readJson(path.join(this.dir, 'runs', n, 'run.json'))).filter((r) => r && !FINAL.includes(r.state));
    return open.sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at))[0] || null;
  }
  /** Finished runs whose close record is not fully applied yet. */
  openCloses() {
    let names = [];
    try { names = fs.readdirSync(path.join(this.dir, 'runs')); } catch { /* none */ }
    return names.map((n) => readJson(path.join(this.dir, 'runs', n, 'run.json'))).filter((r) => r && FINAL.includes(r.state) && r.close && r.close.done !== true);
  }

  // ----- grant counters (input to verify-statement.ps1, kept by the host) -----
  grants() { return readJson(path.join(this.dir, 'grants.json')) || { seq: {}, runs: {}, disabled: {}, last_seen: null }; }
  saveGrants(g) { writeAtomic(path.join(this.dir, 'grants.json'), JSON.stringify(g, null, 1)); return g; }
  /** The clock may only move forward (verify-statement refuses a clock more than 5 min behind last_seen). */
  touchClock() {
    const g = this.grants(); const now = this.iso().replace(/\.\d{3}Z$/, 'Z');
    if (!g.last_seen || Date.parse(now) > Date.parse(g.last_seen)) { g.last_seen = now; this.saveGrants(g); }
    return g;
  }
  /**
   * The State hashtable for Test-RunnerStatement, scoped to ONE job id: seq replay/downgrade is judged per job id (an older
   * version of the same job never runs after a newer one) and runs are counted per id@seq (a newly signed version starts at
   * zero). A catalog signed in one batch can therefore be used in any order.
   */
  verifierState(jobId, seq, periodDays = 0) {
    const g = this.grants();
    const known = Number.isSafeInteger(g.seq[jobId]) ? g.seq[jobId] : null;
    const st = { max_seq: { job: known || 0 }, job_seq: {}, job_runs: {}, failed: [] };
    if (g.last_seen) st.last_seen = g.last_seen;
    if (known !== null) { st.job_seq[jobId] = known; st.job_runs[jobId] = this.runsOf(jobId, seq, periodDays); }
    return st;
  }
  recordSeq(jobId, seq) { const g = this.grants(); if (!(g.seq[jobId] >= seq)) g.seq[jobId] = seq; return this.saveGrants(g); }
  /**
   * One charge per run, capped. The ledger entry is { runs: [{ id, at }] }: every run charged, with when. The limit the
   * owner signed is max_runs within the whole validity (period_days 0) or within every rolling period_days window;
   * max_runs 0 = unlimited within the expiry. Reserving a run id that is already charged changes nothing. Any other shape
   * stops the host (no migration: the format marker already refused older journals).
   */
  ledger(g, k) {
    const v = g.runs[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && Array.isArray(v.runs) && v.runs.every((x) => x && typeof x.id === 'string' && Number.isFinite(Date.parse(x.at)))) return v;
    if (v === undefined) return { runs: [] };
    throw new Error(`grants: run ledger ${k} unreadable; the host stops until it is repaired`);
  }
  /** Runs charged inside the current window: the whole grant (periodDays 0) or the last periodDays days. */
  runsOf(jobId, seq, periodDays = 0) {
    const l = this.ledger(this.grants(), `${jobId}@${seq}`);
    if (!periodDays) return l.runs.length;
    const from = this.now().getTime() - periodDays * 86400000;
    return l.runs.filter((r) => Date.parse(r.at) > from).length;
  }
  reserveRun(jobId, seq, runId, maxRuns, periodDays = 0) {
    const g = this.grants(); const k = `${jobId}@${seq}`;
    const l = this.ledger(g, k);
    const used = this.runsOf(jobId, seq, periodDays);
    if (l.runs.some((r) => r.id === runId)) return { ok: true, used };
    if (!Number.isSafeInteger(maxRuns) || maxRuns < 0 || (maxRuns > 0 && used >= maxRuns)) return { ok: false, used };
    g.runs[k] = { runs: [...l.runs, { id: runId, at: this.iso() }].slice(-100000) };
    this.saveGrants(g);
    return { ok: true, used: used + 1 };
  }
  disable(jobId, seq, reason) { const g = this.grants(); g.disabled[jobId] = { seq, reason, at: this.iso() }; return this.saveGrants(g); }
  disabledSeq(jobId) { const d = this.grants().disabled[jobId]; return d ? d.seq : 0; }
}

/**
 * Single-instance lock with a heartbeat. A directory (mkdir is atomic) holding owner.json {token, pid, beat}. A lock whose
 * beat is older than staleMs belongs to a host that died (crash, reboot) and is taken over by atomic rename.
 */
export function acquireLock(dir, { now = () => new Date(), staleMs = 120000 } = {}) {
  const lock = path.join(dir, 'host.lock');
  const token = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  const own = () => path.join(lock, 'owner.json');
  const writeOwner = () => writeAtomic(own(), JSON.stringify({ token, pid: process.pid, beat: now().toISOString() }));
  for (let i = 0; i < 2; i += 1) {
    try {
      fs.mkdirSync(lock);
      writeOwner();
      const mine = () => { try { return JSON.parse(fs.readFileSync(own(), 'utf8')).token === token; } catch { return false; } };
      return { beat: () => { if (mine()) writeOwner(); }, release: () => { if (mine()) fs.rmSync(lock, { recursive: true, force: true }); } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let beat = NaN;
      try { beat = Date.parse(JSON.parse(fs.readFileSync(own(), 'utf8')).beat); } catch { /* being written */ }
      if (Number.isNaN(beat)) { try { beat = fs.statSync(lock).mtimeMs; } catch { continue; } }
      if (now().getTime() - beat < staleMs) return null;
      const grave = `${lock}.stale-${token}`;
      try { fs.renameSync(lock, grave); fs.rmSync(grave, { recursive: true, force: true }); } catch { return null; }
    }
  }
  return null;
}
