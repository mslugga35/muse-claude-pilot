// Durable job state (spec/job-status.schema.json), the append-only audit log, and the single-instance lock.
// Every write of a status file is temp + rename (atomic), so a crash or power cut never leaves half a status.
import fs from 'node:fs';
import path from 'node:path';

export const TERMINAL = ['succeeded', 'failed', 'rolled-back', 'rollback-failed', 'refused'];

/**
 * Token shapes, as in wake-poller/lib.js redact(), except that 40/64-hex commit and manifest hashes stay readable (they are
 * the evidence). Any other run of 32+ token characters is treated as a secret.
 */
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
  return (text) => {
    let s = String(text);
    for (const v of vals) s = s.split(v).join('[SECRET]');
    return redactBase(s);
  };
}

export class Journal {
  constructor(dataDir, { now = () => new Date() } = {}) {
    this.dir = dataDir; this.now = now;
    this.jobsDir = path.join(dataDir, 'jobs');
    this.logFile = path.join(dataDir, 'logs', 'audit.jsonl');
    fs.mkdirSync(this.jobsDir, { recursive: true });
    fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
  }
  /** Append-only audit line. Redaction is applied to the whole serialized line. */
  audit(event, fields = {}, redact = redactWith({})) {
    const line = redact(JSON.stringify({ ts: this.now().toISOString(), event, ...fields }));
    fs.appendFileSync(this.logFile, `${line}\n`);
  }
  jobDir(hash) { return path.join(this.jobsDir, hash); }
  read(hash) {
    try { return JSON.parse(fs.readFileSync(path.join(this.jobDir(hash), 'status.json'), 'utf8')); } catch { return null; }
  }
  write(hash, status) {
    const d = this.jobDir(hash);
    fs.mkdirSync(d, { recursive: true });
    const f = path.join(d, 'status.json');
    const next = { schema: 'museops.status/1', ...status, updated_at: this.now().toISOString() };
    fs.writeFileSync(`${f}.tmp`, JSON.stringify(next, null, 2));
    fs.renameSync(`${f}.tmp`, f);
    return next;
  }
  update(hash, patch) { return this.write(hash, { ...(this.read(hash) || {}), ...patch }); }
  all() {
    let names = [];
    try { names = fs.readdirSync(this.jobsDir); } catch { /* none */ }
    return names.filter((n) => /^[0-9a-f]{64}$/.test(n)).map((n) => this.read(n)).filter(Boolean);
  }
}

/**
 * Single-instance lock with a heartbeat. A directory (mkdir is atomic) holding owner.json {token, pid, beat}. A healthy
 * long job keeps beating; a lock whose beat is older than staleMs belongs to a broker that died (crash, reboot) and is
 * taken over by atomic rename. Returns { release, beat } or null when another live broker holds it.
 */
export function acquireLock(dir, { now = () => new Date(), staleMs = 120000 } = {}) {
  const lock = path.join(dir, 'broker.lock');
  const token = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  const own = () => path.join(lock, 'owner.json');
  const writeOwner = () => {
    fs.writeFileSync(`${own()}.tmp`, JSON.stringify({ token, pid: process.pid, beat: now().toISOString() }));
    fs.renameSync(`${own()}.tmp`, own());
  };
  for (let i = 0; i < 2; i += 1) {
    try {
      fs.mkdirSync(lock);
      writeOwner();
      const mine = () => { try { return JSON.parse(fs.readFileSync(own(), 'utf8')).token === token; } catch { return false; } };
      return {
        beat: () => { if (mine()) writeOwner(); },
        release: () => { if (mine()) fs.rmSync(lock, { recursive: true, force: true }); },
      };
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
