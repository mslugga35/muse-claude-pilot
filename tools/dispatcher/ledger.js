// Dispatcher ledger: who holds which task, kept in SQLite so it survives restarts.
// One row per task. A claim raises the task's fence; every later write must quote that fence, so a worker that lost its
// claim can never finish or renew it. Every claim, release and refusal commits together with its audit line.
import { DatabaseSync } from 'node:sqlite';

const MIN = 60 * 1000;
export const LEDGER_DEFAULTS = Object.freeze({ leaseMinutes: 10, taskTimeoutMinutes: 55, maxLosses: 3 });
const TASK_ID = /^\w{2,20}$/;

export class Ledger {
  constructor(file, cfg = {}) {
    this.cfg = { ...LEDGER_DEFAULTS, ...cfg };
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS leases (task_id TEXT PRIMARY KEY, state TEXT NOT NULL, machine TEXT, fence INTEGER NOT NULL,
        started_at INTEGER, expires_at INTEGER, losses INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS seen (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ticks (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, outcome TEXT NOT NULL, task_id TEXT);
      CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, event TEXT NOT NULL, task_id TEXT,
        machine TEXT, fence INTEGER);`);
  }

  close() { this.db.close(); }

  #tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  #audit(at, event, taskId, machine = null, fence = null) {
    this.db.prepare('INSERT INTO audit (at, event, task_id, machine, fence) VALUES (?, ?, ?, ?, ?)').run(at, event, taskId, machine, fence);
  }

  get(taskId) { return this.db.prepare('SELECT * FROM leases WHERE task_id = ?').get(taskId); }
  events(taskId) { return this.db.prepare('SELECT event FROM audit WHERE task_id = ? ORDER BY id').all(taskId).map((r) => r.event); }

  /** Atomic claim. Returns { fence } for the one winner, null for everyone else. A lapsed lease is NOT free: see recover(). */
  claim(taskId, machine, now) {
    if (!TASK_ID.test(taskId)) throw new Error('bad task id');
    const at = +now;
    return this.#tx(() => {
      const row = this.get(taskId);
      if (row && row.state !== 'FREE') return null;
      const fence = (row ? row.fence : 0) + 1;
      this.db.prepare(`INSERT INTO leases (task_id, state, machine, fence, started_at, expires_at) VALUES (?, 'HELD', ?, ?, ?, ?)
        ON CONFLICT (task_id) DO UPDATE SET state = 'HELD', machine = excluded.machine, fence = excluded.fence,
        started_at = excluded.started_at, expires_at = excluded.expires_at`).run(taskId, machine, fence, at, at + this.cfg.leaseMinutes * MIN);
      this.#audit(at, 'CLAIMED', taskId, machine, fence);
      return { fence };
    });
  }

  /** Renew a held lease. False for a stale fence. A late heartbeat still counts while nobody else has taken the task. */
  heartbeat(taskId, fence, now) {
    return this.db.prepare("UPDATE leases SET expires_at = ? WHERE task_id = ? AND fence = ? AND state = 'HELD'")
      .run(+now + this.cfg.leaseMinutes * MIN, taskId, fence).changes === 1;
  }

  /** End a claim. False (and audited) for a stale fence, so a replaced worker's result never counts. */
  finish(taskId, fence, ok, now) {
    return this.#tx(() => {
      const row = this.get(taskId);
      if (!row || row.state !== 'HELD' || row.fence !== fence) { this.#audit(+now, 'STALE_WRITE_REFUSED', taskId, null, fence); return false; }
      this.#release(row, ok ? 0 : row.losses + 1, +now, ok ? 'FINISHED' : 'FAILED');
      return true;
    });
  }

  #release(row, losses, at, event) {
    const state = losses >= this.cfg.maxLosses ? 'DEAD' : 'FREE';
    this.db.prepare('UPDATE leases SET state = ?, losses = ?, expires_at = NULL WHERE task_id = ?').run(state, losses, row.task_id);
    this.#audit(at, event, row.task_id, row.machine, row.fence);
    if (state === 'DEAD') this.#audit(at, 'RETRY_LIMIT', row.task_id, row.machine, row.fence);
  }

  /**
   * Handle lapsed leases. probe(row) says 'running', 'stopped' or anything else (unknown). Only a proven 'stopped' frees the
   * task: an unknown worker keeps it, so a slow or unreachable PC never causes a second copy of the same work.
   */
  recover(now, probe) {
    const at = +now;
    const out = [];
    for (const row of this.db.prepare("SELECT * FROM leases WHERE state = 'HELD' AND expires_at <= ?").all(at)) {
      let seen;
      try { seen = probe(row); } catch { seen = 'unknown'; }
      const result = this.#tx(() => {
        const cur = this.get(row.task_id);
        if (cur.state !== 'HELD' || cur.fence !== row.fence || cur.expires_at !== row.expires_at) return 'CHANGED'; // renewed meanwhile
        if (seen === 'stopped') { this.#release(cur, cur.losses + 1, at, 'WORKER_LOST'); return 'RECOVERED'; }
        if (seen !== 'running') return 'UNKNOWN_KEPT';
        this.db.prepare('UPDATE leases SET expires_at = ? WHERE task_id = ?').run(at + this.cfg.leaseMinutes * MIN, row.task_id);
        return 'STILL_RUNNING';
      });
      out.push({ taskId: row.task_id, result });
    }
    return out;
  }

  /** Held tasks past the time limit, heartbeating or not. Reported only: the claim stays until the worker is proven stopped. */
  overdue(now) {
    return this.db.prepare("SELECT task_id FROM leases WHERE state = 'HELD' AND started_at < ? ORDER BY task_id")
      .all(+now - this.cfg.taskTimeoutMinutes * MIN).map((r) => r.task_id);
  }

  /** The cause was cleared: allow a task that hit the retry limit to run again. */
  revive(taskId, now) {
    return this.#tx(() => {
      const ok = this.db.prepare("UPDATE leases SET state = 'FREE', losses = 0 WHERE task_id = ? AND state = 'DEAD'").run(taskId).changes === 1;
      if (ok) this.#audit(+now, 'REVIVED', taskId);
      return ok;
    });
  }

  /** True the first time a key is seen, false ever after (also after a restart). */
  firstSeen(key, now) { return this.db.prepare('INSERT OR IGNORE INTO seen (key, at) VALUES (?, ?)').run(key, +now).changes === 1; }

  recordTick(now, outcome, taskId = null) { this.db.prepare('INSERT INTO ticks (at, outcome, task_id) VALUES (?, ?, ?)').run(+now, outcome, taskId); }
  ticks(from, to) { return this.db.prepare('SELECT at, outcome, task_id AS taskId FROM ticks WHERE at >= ? AND at < ? ORDER BY at, id').all(+from, +to); }
}
