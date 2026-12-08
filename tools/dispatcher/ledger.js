// Dispatcher ledger: who holds which task, kept in SQLite so it survives restarts.
// One row per task. A claim raises the task's fence; every later write must quote that fence, so a worker that lost its
// claim can never finish or renew it. Every claim, release and refusal commits together with its audit line.
// Stage 3 adds: assignments (which agent a task was routed to, its retries and ACK times), an outbox of outbound actions
// keyed by idempotency key, and a per-tick cost meter. The audit table is append-only (SQLite triggers refuse edits).
import { DatabaseSync } from 'node:sqlite';

const MIN = 60 * 1000;
export const LEDGER_DEFAULTS = Object.freeze({ leaseMinutes: 10, taskTimeoutMinutes: 55, maxLosses: 3, machines: ['PC1', 'PC2'], agents: ['PC1', 'PC2', 'Muse'] });
export const TASK_ID = /^\w{2,20}$/;
const KEY = /^[\w:.-]{3,120}$/;

function checkId(taskId) { if (typeof taskId !== 'string' || !TASK_ID.test(taskId)) throw new Error('bad task id'); return taskId; }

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
        machine TEXT, fence INTEGER);
      CREATE TABLE IF NOT EXISTS assignments (task_id TEXT PRIMARY KEY, agent TEXT, state TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1,
        attempt INTEGER NOT NULL DEFAULT 0, created_at INTEGER, first_seen_at INTEGER NOT NULL, assigned_at INTEGER, notified_at INTEGER,
        next_retry_at INTEGER, escalated_at INTEGER, reassigned_from TEXT, dispatch_ack_at INTEGER, agent_ack_at INTEGER,
        fence_token TEXT, recheck_at INTEGER);
      CREATE TABLE IF NOT EXISTS outbox (key TEXT PRIMARY KEY, task_id TEXT NOT NULL, kind TEXT NOT NULL, agent TEXT, payload TEXT,
        created_at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, sent_at INTEGER, result TEXT);
      CREATE TABLE IF NOT EXISTS tick_cost (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, wall_ms REAL NOT NULL, cpu_us INTEGER NOT NULL,
        bytes_read INTEGER NOT NULL, net_calls INTEGER NOT NULL, model_calls INTEGER NOT NULL, actions INTEGER NOT NULL);
      CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;`);
    // Stage 2 databases: add the new columns in place (no data is lost on upgrade).
    this.#addColumn('leases', 'beats', 'INTEGER NOT NULL DEFAULT 0');
    this.#addColumn('audit', 'detail', 'TEXT');
  }

  #addColumn(table, col, type) {
    if (!this.db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  }

  close() { this.db.close(); }

  #tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  #audit(at, event, taskId, machine = null, fence = null, detail = null) {
    this.db.prepare('INSERT INTO audit (at, event, task_id, machine, fence, detail) VALUES (?, ?, ?, ?, ?, ?)')
      .run(at, event, taskId, machine, fence, detail == null ? null : JSON.stringify(detail));
  }

  #machine(m) { if (typeof m !== 'string' || !this.cfg.machines.includes(m)) throw new Error('bad machine'); return m; }

  get(taskId) { return this.db.prepare('SELECT * FROM leases WHERE task_id = ?').get(checkId(taskId)); }
  events(taskId) { return this.db.prepare('SELECT event FROM audit WHERE task_id = ? ORDER BY id').all(checkId(taskId)).map((r) => r.event); }
  auditTrail(taskId) {
    return this.db.prepare('SELECT at, event, machine, fence, detail FROM audit WHERE task_id = ? ORDER BY id').all(checkId(taskId))
      .map((r) => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
  }

  /** Atomic claim. Returns { fence } for the one winner, null for everyone else. A lapsed lease is NOT free: see recover(). */
  claim(taskId, machine, now) {
    checkId(taskId);
    this.#machine(machine);
    const at = +now;
    return this.#tx(() => {
      const row = this.get(taskId);
      if (row && row.state !== 'FREE') return null;
      const fence = (row ? row.fence : 0) + 1;
      this.db.prepare(`INSERT INTO leases (task_id, state, machine, fence, started_at, expires_at, beats) VALUES (?, 'HELD', ?, ?, ?, ?, 0)
        ON CONFLICT (task_id) DO UPDATE SET state = 'HELD', machine = excluded.machine, fence = excluded.fence,
        started_at = excluded.started_at, expires_at = excluded.expires_at, beats = 0`).run(taskId, machine, fence, at, at + this.cfg.leaseMinutes * MIN);
      this.#audit(at, 'CLAIMED', taskId, machine, fence);
      return { fence };
    });
  }

  /**
   * Renew a held lease. False for a stale fence. A late heartbeat still counts while nobody else has taken the task.
   * Monotonic: an out-of-order (older) heartbeat never shortens the lease. Every beat bumps a counter recover() compares.
   */
  heartbeat(taskId, fence, now) {
    checkId(taskId);
    return this.db.prepare("UPDATE leases SET expires_at = MAX(expires_at, ?), beats = beats + 1 WHERE task_id = ? AND fence = ? AND state = 'HELD'")
      .run(+now + this.cfg.leaseMinutes * MIN, taskId, fence).changes === 1;
  }

  /** End a claim. False (and audited) for a stale fence, so a replaced worker's result never counts. */
  finish(taskId, fence, ok, now) {
    checkId(taskId);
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
   * probe MUST be synchronous: a returned Promise counts as 'unknown' (the task is kept), never as an answer.
   */
  recover(now, probe) {
    const at = +now;
    const out = [];
    for (const row of this.db.prepare("SELECT * FROM leases WHERE state = 'HELD' AND expires_at <= ?").all(at)) {
      let seen;
      try { seen = probe(row); } catch { seen = 'unknown'; }
      if (seen && typeof seen.then === 'function') seen = 'unknown';
      const result = this.#tx(() => {
        const cur = this.get(row.task_id);
        // Renewed meanwhile: a heartbeat bumps beats even when it could not move expires_at.
        if (cur.state !== 'HELD' || cur.fence !== row.fence || cur.expires_at !== row.expires_at || cur.beats !== row.beats) return 'CHANGED';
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
    checkId(taskId);
    return this.#tx(() => {
      const ok = this.db.prepare("UPDATE leases SET state = 'FREE', losses = 0 WHERE task_id = ? AND state = 'DEAD'").run(taskId).changes === 1;
      if (ok) this.#audit(+now, 'REVIVED', taskId);
      return ok;
    });
  }

  /**
   * True the first time a key is seen, false ever after (also after a restart), until pruneSeen() drops it.
   * At-most-once: the key is stored BEFORE the message is acted on, so a crash right after this call loses that one
   * message (it is never handled twice). Nothing is lost for good: a mail only points at a board task, which stays open.
   */
  firstSeen(key, now) { return this.db.prepare('INSERT OR IGNORE INTO seen (key, at) VALUES (?, ?)').run(key, +now).changes === 1; }

  /** Forget keys older than ttlMs. Safe when ttlMs >= the message MAX_AGE + SKEW: an older message is refused as EXPIRED anyway. */
  pruneSeen(now, ttlMs) { return this.db.prepare('DELETE FROM seen WHERE at < ?').run(+now - ttlMs).changes; }

  recordTick(now, outcome, taskId = null) {
    if (taskId !== null) checkId(taskId);
    this.db.prepare('INSERT INTO ticks (at, outcome, task_id) VALUES (?, ?, ?)').run(+now, outcome, taskId);
  }
  ticks(from, to) { return this.db.prepare('SELECT at, outcome, task_id AS taskId FROM ticks WHERE at >= ? AND at < ? ORDER BY at, id').all(+from, +to); }

  // ---- Stage 3: routing state ----

  assignment(taskId) { return this.db.prepare('SELECT * FROM assignments WHERE task_id = ?').get(checkId(taskId)); }

  /**
   * One routing step for one task, atomic. decide({ assignment, lease }) is the pure router; its decision is written here
   * together with the audit line and any outbound action. Two dispatchers ticking at once serialize on BEGIN IMMEDIATE,
   * so the second one sees the first one's assignment and never assigns the task again.
   * Returns { decision, queued: [outbox keys newly queued] }.
   */
  step(taskId, now, decide, cfg) {
    checkId(taskId);
    const at = +now;
    return this.#tx(() => {
      const assignment = this.assignment(taskId);
      const lease = this.get(taskId);
      const d = decide({ assignment, lease });
      const queued = [];
      const enqueue = (kind, agent, payload) => {
        const key = `${kind}:${taskId}:g${payload.generation}:${agent}:a${payload.attempt}`;
        if (!KEY.test(key)) throw new Error('bad outbox key');
        if (this.db.prepare('INSERT OR IGNORE INTO outbox (key, task_id, kind, agent, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(key, taskId, kind, agent, JSON.stringify(payload), at).changes === 1) queued.push(key);
      };
      const agentOk = (a) => { if (!this.cfg.agents.includes(a)) throw new Error('bad agent'); return a; };
      const escalateOk = (to) => (to === 'OWNER_QUEUE' ? to : agentOk(to)); // the owner queue is read in the daily report, never an interrupt
      const a = assignment;
      const ackWindow = cfg.ackWindowMs;
      switch (d.type) {
        case 'ASSIGN': {
          const gen = a ? a.generation : 1;
          this.db.prepare(`INSERT INTO assignments (task_id, agent, state, generation, attempt, created_at, first_seen_at, assigned_at, notified_at,
            next_retry_at, dispatch_ack_at) VALUES (?, ?, 'PENDING', ?, 1, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (task_id) DO UPDATE SET agent = excluded.agent, state = 'PENDING', attempt = 1, assigned_at = excluded.assigned_at,
            notified_at = excluded.notified_at, next_retry_at = excluded.next_retry_at, dispatch_ack_at = excluded.dispatch_ack_at`)
            .run(taskId, agentOk(d.agent), gen, d.createdAt ?? null, at, at, at, at + ackWindow, at);
          this.#audit(at, 'DISPATCH_ACK', taskId, d.agent, null, { agent: d.agent, why: d.why });
          enqueue('notify', d.agent, { generation: gen, attempt: 1 });
          break;
        }
        case 'RETRY': {
          const attempt = a.attempt + 1;
          this.db.prepare('UPDATE assignments SET attempt = ?, notified_at = ?, next_retry_at = ? WHERE task_id = ?')
            .run(attempt, at, at + ackWindow * 2 ** (attempt - 1), taskId);
          this.#audit(at, 'RETRY', taskId, a.agent, null, { attempt });
          enqueue('notify', a.agent, { generation: a.generation, attempt });
          break;
        }
        case 'ESCALATE':
          this.db.prepare("UPDATE assignments SET state = 'ESCALATED', escalated_at = ?, next_retry_at = ? WHERE task_id = ?")
            .run(at, at + cfg.escalateGraceMs, taskId);
          this.#audit(at, 'ESCALATED', taskId, a.agent, null, { attempts: a.attempt, to: d.to });
          enqueue('escalate', escalateOk(d.to), { generation: a.generation, attempt: a.attempt, from: a.agent });
          break;
        case 'REASSIGN': {
          const gen = a.generation + 1;
          this.db.prepare(`UPDATE assignments SET agent = ?, state = 'PENDING', generation = ?, attempt = 1, assigned_at = ?, notified_at = ?,
            next_retry_at = ?, escalated_at = NULL, reassigned_from = ? WHERE task_id = ?`)
            .run(agentOk(d.agent), gen, at, at, at + ackWindow, a.agent, taskId);
          this.#audit(at, 'REASSIGNED', taskId, d.agent, null, { from: a.agent });
          enqueue('update', d.agent, { generation: gen, attempt: 1, from: a.agent });
          enqueue('notify', d.agent, { generation: gen, attempt: 1 });
          break;
        }
        case 'ACKED':
          if (!a) {
            this.db.prepare(`INSERT INTO assignments (task_id, agent, state, attempt, created_at, first_seen_at, assigned_at, dispatch_ack_at, agent_ack_at)
              VALUES (?, ?, 'ACKED', 0, ?, ?, ?, ?, ?)`).run(taskId, agentOk(d.agent), d.createdAt ?? null, at, at, at, at);
            this.#audit(at, 'DISPATCH_ACK', taskId, d.agent, null, { agent: d.agent, why: 'already claimed' });
            this.#audit(at, 'AGENT_ACK', taskId, d.agent, null, { via: d.via });
          } else if (a.agent_ack_at == null || a.state !== 'ACKED') {
            this.db.prepare("UPDATE assignments SET state = 'ACKED', agent = ?, agent_ack_at = COALESCE(agent_ack_at, ?) WHERE task_id = ?")
              .run(agentOk(d.agent), at, taskId);
            this.#audit(at, 'AGENT_ACK', taskId, d.agent, null, { via: d.via });
          }
          break;
        case 'LOCKED':
          if (!a) {
            this.db.prepare("INSERT INTO assignments (task_id, agent, state, created_at, first_seen_at, fence_token, recheck_at) VALUES (?, NULL, 'LOCKED', ?, ?, ?, ?)")
              .run(taskId, d.createdAt ?? null, at, d.fence ?? null, d.recheckAt);
            this.#audit(at, 'LOCKED', taskId, null, null, { fence: d.fence ?? null });
          } else if (a.state !== 'LOCKED' || (d.fence ?? null) !== a.fence_token) {
            this.db.prepare("UPDATE assignments SET state = 'LOCKED', fence_token = ?, recheck_at = ? WHERE task_id = ?").run(d.fence ?? null, d.recheckAt, taskId);
            this.#audit(at, 'LOCKED', taskId, a.agent, null, { fence: d.fence ?? null });
          }
          break;
        case 'ACK_PENDING':
          if (a && a.state === 'LOCKED') { // the lock cleared: back to waiting for the ACK, with a fresh window (no retry storm)
            this.db.prepare("UPDATE assignments SET state = ?, next_retry_at = ?, recheck_at = NULL WHERE task_id = ?")
              .run(a.escalated_at ? 'ESCALATED' : 'PENDING', at + ackWindow, taskId);
            this.#audit(at, 'UNLOCKED', taskId, a.agent);
          }
          break;
        default: break; // SKIP: nothing is written (isolated and owner tasks leave no trace here by design)
      }
      return { decision: d, queued };
    });
  }

  /** Outbound actions not yet delivered, in the order queued (a reassign's update goes before its notify). They survive a crash and are retried under the same key. */
  pendingActions() {
    return this.db.prepare('SELECT key, task_id AS taskId, kind, agent, payload, tries FROM outbox WHERE sent_at IS NULL ORDER BY rowid').all()
      .map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
  }
  /** Record one delivery attempt. Only ok=true closes the action; a refused or failed one stays pending. */
  markAction(key, ok, result, now) {
    this.db.prepare(`UPDATE outbox SET tries = tries + 1, result = ?, sent_at = CASE WHEN ? THEN ? ELSE NULL END WHERE key = ? AND sent_at IS NULL`)
      .run(String(result).slice(0, 200), ok ? 1 : 0, +now, key);
  }
  outbox() { return this.db.prepare('SELECT key, kind, agent, tries, sent_at AS sentAt, result FROM outbox ORDER BY rowid').all(); }

  /** Time-to-ACK per task, in ms (null while not reached). */
  ackMetrics(taskId) {
    const a = this.assignment(taskId);
    if (!a) return null;
    const diff = (x, y) => (x == null || y == null ? null : x - y);
    return { agent: a.agent, state: a.state, attempt: a.attempt, generation: a.generation,
      dispatchAckMs: diff(a.dispatch_ack_at, a.first_seen_at), sinceCreatedMs: diff(a.dispatch_ack_at, a.created_at),
      agentAckMs: diff(a.agent_ack_at, a.assigned_at) };
  }

  recordCost(now, c) {
    this.db.prepare('INSERT INTO tick_cost (at, wall_ms, cpu_us, bytes_read, net_calls, model_calls, actions) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(+now, c.wallMs, c.cpuUs, c.bytesRead, c.netCalls, c.modelCalls, c.actions);
  }
  costs(from, to) { return this.db.prepare('SELECT * FROM tick_cost WHERE at >= ? AND at < ? ORDER BY at, id').all(+from, +to); }
}
