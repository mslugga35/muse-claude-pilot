// Dispatcher ledger: who holds which task, kept in SQLite so it survives restarts.
// One row per task. A claim raises the task's fence; every later write must quote that fence, so a worker that lost its
// claim can never finish or renew it. Every claim, release and refusal commits together with its audit line.
// Stage 3 adds: assignments (which agent a task was routed to, its retries and ACK times), an outbox of outbound actions
// keyed by idempotency key, and a per-tick cost meter. The audit table is append-only (SQLite triggers refuse edits).
// The database handle is private: callers get narrow methods only.
import { DatabaseSync } from 'node:sqlite';

const MIN = 60 * 1000;
export const LEDGER_DEFAULTS = Object.freeze({ leaseMinutes: 10, taskTimeoutMinutes: 55, maxLosses: 3, machines: ['PC1', 'PC2'], agents: ['PC1', 'PC2', 'Muse'] });
export const TASK_ID = /^\w{2,20}$/;
const KEY = /^[\w:.-]{3,120}$/;
const ESCALATE_TO = 'OWNER_QUEUE'; // the owner's daily report, never an interrupt

function checkId(taskId) { if (typeof taskId !== 'string' || !TASK_ID.test(taskId)) throw new Error('bad task id'); return taskId; }

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS leases (task_id TEXT PRIMARY KEY, state TEXT NOT NULL, machine TEXT, fence INTEGER NOT NULL,
    started_at INTEGER, expires_at INTEGER, losses INTEGER NOT NULL DEFAULT 0, beats INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS seen (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS ticks (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, outcome TEXT NOT NULL, task_id TEXT);
  CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, event TEXT NOT NULL, task_id TEXT,
    machine TEXT, fence INTEGER, detail TEXT);
  CREATE TABLE IF NOT EXISTS assignments (task_id TEXT PRIMARY KEY, agent TEXT, state TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1,
    moves INTEGER NOT NULL DEFAULT 0, attempt INTEGER NOT NULL DEFAULT 0, board_sig TEXT, first_seen_at INTEGER NOT NULL, assigned_at INTEGER,
    notified_at INTEGER, next_retry_at INTEGER, escalated_at INTEGER, reassigned_from TEXT, dispatch_ack_at INTEGER, agent_ack_at INTEGER,
    fence_token TEXT, recheck_at INTEGER, closed_at INTEGER);
  CREATE TABLE IF NOT EXISTS outbox (key TEXT PRIMARY KEY, task_id TEXT NOT NULL, kind TEXT NOT NULL, agent TEXT, payload TEXT,
    created_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'QUEUED', tries INTEGER NOT NULL DEFAULT 0, next_try_at INTEGER,
    claimed_until INTEGER, claimer TEXT, dry_at INTEGER, sent_at INTEGER, result TEXT);
  CREATE TABLE IF NOT EXISTS tick_cost (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, wall_ms REAL NOT NULL, cpu_us INTEGER NOT NULL,
    bytes_read INTEGER NOT NULL, net_calls INTEGER NOT NULL, model_calls INTEGER NOT NULL, actions INTEGER NOT NULL);
  CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;`;

const UPGRADE_COLUMNS = [
  ['leases', 'beats', 'INTEGER NOT NULL DEFAULT 0'], ['audit', 'detail', 'TEXT'],
  ['assignments', 'moves', 'INTEGER NOT NULL DEFAULT 0'], ['assignments', 'board_sig', 'TEXT'], ['assignments', 'closed_at', 'INTEGER'],
  ['outbox', 'state', "TEXT NOT NULL DEFAULT 'QUEUED'"], ['outbox', 'next_try_at', 'INTEGER'], ['outbox', 'claimed_until', 'INTEGER'],
  ['outbox', 'claimer', 'TEXT'], ['outbox', 'dry_at', 'INTEGER'],
];

export class Ledger {
  #db;

  constructor(file, cfg = {}) {
    this.cfg = { ...LEDGER_DEFAULTS, ...cfg };
    this.#db = new DatabaseSync(file);
    this.#db.exec('PRAGMA busy_timeout = 5000;');
    // Schema and upgrade in one write transaction, so processes opening the same file at once take turns.
    this.#tx(() => {
      this.#db.exec(SCHEMA);
      // Older files (stage 2, and stage 3 before review round 1 at a5ae8c5): add every missing column in place.
      for (const [table, col, type] of UPGRADE_COLUMNS) this.#addColumn(table, col, type);
      // a5ae8c5-era outbox rows: a dry run used to set sent_at (result DRY_RUN); those were never sent, so they go back to
      // QUEUED with dry_at. Real sends become SENT. Both statements are idempotent.
      this.#db.exec(`UPDATE outbox SET dry_at = sent_at, sent_at = NULL, state = 'QUEUED' WHERE sent_at IS NOT NULL AND result = 'DRY_RUN';
        UPDATE outbox SET state = 'SENT' WHERE sent_at IS NOT NULL AND state = 'QUEUED';`);
    });
  }

  #addColumn(table, col, type) {
    if (this.#db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) return;
    try { this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`); } catch (e) { if (!/duplicate column/i.test(e.message)) throw e; }
  }

  close() { this.#db.close(); }

  #tx(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.#db.exec('COMMIT'); return r; } catch (e) { this.#db.exec('ROLLBACK'); throw e; }
  }

  #audit(at, event, taskId, machine = null, fence = null, detail = null) {
    this.#db.prepare('INSERT INTO audit (at, event, task_id, machine, fence, detail) VALUES (?, ?, ?, ?, ?, ?)')
      .run(at, event, taskId, machine, fence, detail == null ? null : JSON.stringify(detail));
  }

  #machine(m) { if (typeof m !== 'string' || !this.cfg.machines.includes(m)) throw new Error('bad machine'); return m; }

  get(taskId) { return this.#db.prepare('SELECT * FROM leases WHERE task_id = ?').get(checkId(taskId)); }
  events(taskId) { return this.#db.prepare('SELECT event FROM audit WHERE task_id = ? ORDER BY id').all(checkId(taskId)).map((r) => r.event); }
  /** Audit events by type in [from, to): the daily scorecard's dispatch, retry, escalation and delivery counts. */
  auditCounts(from, to) {
    return Object.fromEntries(this.#db.prepare('SELECT event, COUNT(*) AS n FROM audit WHERE at >= ? AND at < ? GROUP BY event ORDER BY event')
      .all(+from, +to).map((r) => [r.event, r.n]));
  }
  auditTrail(taskId) {
    return this.#db.prepare('SELECT at, event, machine, fence, detail FROM audit WHERE task_id = ? ORDER BY id').all(checkId(taskId))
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
      this.#db.prepare(`INSERT INTO leases (task_id, state, machine, fence, started_at, expires_at, beats) VALUES (?, 'HELD', ?, ?, ?, ?, 0)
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
    return this.#db.prepare("UPDATE leases SET expires_at = MAX(expires_at, ?), beats = beats + 1 WHERE task_id = ? AND fence = ? AND state = 'HELD'")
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
    this.#db.prepare('UPDATE leases SET state = ?, losses = ?, expires_at = NULL WHERE task_id = ?').run(state, losses, row.task_id);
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
    for (const row of this.#db.prepare("SELECT * FROM leases WHERE state = 'HELD' AND expires_at <= ?").all(at)) {
      let seen;
      try { seen = probe(row); } catch { seen = 'unknown'; }
      if (seen && typeof seen.then === 'function') seen = 'unknown';
      const result = this.#tx(() => {
        const cur = this.get(row.task_id);
        // Renewed meanwhile: a heartbeat bumps beats even when it could not move expires_at.
        if (cur.state !== 'HELD' || cur.fence !== row.fence || cur.expires_at !== row.expires_at || cur.beats !== row.beats) return 'CHANGED';
        if (seen === 'stopped') { this.#release(cur, cur.losses + 1, at, 'WORKER_LOST'); return 'RECOVERED'; }
        if (seen !== 'running') return 'UNKNOWN_KEPT';
        this.#db.prepare('UPDATE leases SET expires_at = ? WHERE task_id = ?').run(at + this.cfg.leaseMinutes * MIN, row.task_id);
        this.#audit(at, 'PROBE_RUNNING', row.task_id, row.machine, row.fence);
        return 'STILL_RUNNING';
      });
      out.push({ taskId: row.task_id, result });
    }
    return out;
  }

  /** Held tasks past the time limit, heartbeating or not. Reported only: the claim stays until the worker is proven stopped. */
  overdue(now) {
    return this.#db.prepare("SELECT task_id FROM leases WHERE state = 'HELD' AND started_at < ? ORDER BY task_id")
      .all(+now - this.cfg.taskTimeoutMinutes * MIN).map((r) => r.task_id);
  }

  /** The cause was cleared: allow a task that hit the retry limit to run again. */
  revive(taskId, now) {
    checkId(taskId);
    return this.#tx(() => {
      const ok = this.#db.prepare("UPDATE leases SET state = 'FREE', losses = 0 WHERE task_id = ? AND state = 'DEAD'").run(taskId).changes === 1;
      if (ok) this.#audit(+now, 'REVIVED', taskId);
      return ok;
    });
  }

  /**
   * True the first time a key is seen, false ever after (also after a restart), until pruneSeen() drops it.
   * At-most-once: the key is stored BEFORE the message is acted on, so a crash right after this call loses that one
   * message (it is never handled twice). Nothing is lost for good: a mail only points at a board task, which stays open.
   */
  firstSeen(key, now) { return this.#db.prepare('INSERT OR IGNORE INTO seen (key, at) VALUES (?, ?)').run(String(key), +now).changes === 1; }

  /** Forget keys older than ttlMs. Safe when ttlMs >= the message MAX_AGE + SKEW: an older message is refused as EXPIRED anyway. */
  pruneSeen(now, ttlMs) { return this.#db.prepare('DELETE FROM seen WHERE at < ?').run(+now - ttlMs).changes; }

  /** Drop tick and tick-cost rows older than keepMs (the audit trail is kept). */
  pruneHistory(now, keepMs) {
    const before = +now - keepMs;
    return this.#db.prepare('DELETE FROM ticks WHERE at < ?').run(before).changes + this.#db.prepare('DELETE FROM tick_cost WHERE at < ?').run(before).changes;
  }

  recordTick(now, outcome, taskId = null) {
    if (taskId !== null) checkId(taskId);
    this.#db.prepare('INSERT INTO ticks (at, outcome, task_id) VALUES (?, ?, ?)').run(+now, String(outcome), taskId);
  }
  ticks(from, to) { return this.#db.prepare('SELECT at, outcome, task_id AS taskId FROM ticks WHERE at >= ? AND at < ? ORDER BY at, id').all(+from, +to); }

  // ---- Stage 3: routing state ----

  assignment(taskId) { return this.#db.prepare('SELECT * FROM assignments WHERE task_id = ?').get(checkId(taskId)); }

  #enqueue(taskId, kind, agent, payload, at, tag = `a${payload.attempt}`) {
    const key = `${kind}:${taskId}:g${payload.generation}:${agent}:${tag}`;
    if (!KEY.test(key)) throw new Error('bad outbox key');
    return this.#db.prepare('INSERT OR IGNORE INTO outbox (key, task_id, kind, agent, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(key, taskId, kind, agent, JSON.stringify(payload), at).changes === 1 ? key : null;
  }

  #agent(a) { if (!this.cfg.agents.includes(a)) throw new Error('bad agent'); return a; }
  #target(to) { return to === ESCALATE_TO ? to : this.#agent(to); }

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
      const a = this.assignment(taskId);
      const d = decide({ assignment: a, lease: this.get(taskId) });
      const queued = [];
      const q = (...args) => { const k = this.#enqueue(taskId, ...args, at); if (k) queued.push(k); };
      const qt = (kind, agent, payload, tag) => { const k = this.#enqueue(taskId, kind, agent, payload, at, tag); if (k) queued.push(k); };
      const set = (fields) => {
        const cols = Object.keys(fields);
        this.#db.prepare(`UPDATE assignments SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE task_id = ?`).run(...cols.map((c) => fields[c]), taskId);
      };
      const ackWindow = cfg.ackWindowMs;
      switch (d.type) {
        case 'ASSIGN': {
          const gen = a ? a.generation : 1;
          this.#db.prepare(`INSERT INTO assignments (task_id, agent, state, generation, attempt, board_sig, first_seen_at, assigned_at, notified_at,
            next_retry_at, dispatch_ack_at) VALUES (?, ?, 'PENDING', ?, 1, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (task_id) DO UPDATE SET agent = excluded.agent, state = 'PENDING', attempt = 1, board_sig = excluded.board_sig,
            assigned_at = excluded.assigned_at, notified_at = excluded.notified_at, next_retry_at = excluded.next_retry_at,
            dispatch_ack_at = excluded.dispatch_ack_at, agent_ack_at = NULL`)
            .run(taskId, this.#agent(d.agent), gen, d.sig ?? null, at, at, at, at + ackWindow, at);
          this.#audit(at, 'DISPATCH_ACK', taskId, d.agent, null, { agent: d.agent, why: d.why });
          q('notify', d.agent, { generation: gen, attempt: 1 });
          break;
        }
        case 'RETRY': {
          const attempt = a.attempt + 1;
          set({ attempt, notified_at: at, next_retry_at: at + ackWindow * 2 ** (attempt - 1) });
          this.#audit(at, 'RETRY', taskId, a.agent, null, { attempt });
          q('notify', a.agent, { generation: a.generation, attempt });
          break;
        }
        case 'ESCALATE':
          set({ state: 'ESCALATED', escalated_at: at, next_retry_at: at + cfg.escalateGraceMs });
          this.#audit(at, 'ESCALATED', taskId, a.agent, null, { attempts: a.attempt, to: d.to });
          q('escalate', this.#target(d.to), { generation: a.generation, attempt: a.attempt, from: a.agent });
          break;
        case 'PARK':
          set({ state: 'PARKED', next_retry_at: null });
          this.#audit(at, 'PARKED', taskId, a.agent, null, { moves: a.moves, to: d.to });
          if (a.state !== 'ESCALATED') qt('escalate', this.#target(d.to), { generation: a.generation, attempt: a.attempt, parked: true }, 'ap'); // escalated already: no second notice
          break;
        case 'REASSIGN':
        case 'REQUEUE': {
          const gen = a.generation + 1;
          set({ agent: this.#agent(d.agent), state: 'PENDING', generation: gen, moves: d.reset ? 0 : a.moves + 1, attempt: 1, assigned_at: at,
            notified_at: at, next_retry_at: at + ackWindow, escalated_at: null, agent_ack_at: null, board_sig: d.sig ?? a.board_sig,
            reassigned_from: d.agent !== a.agent ? a.agent : a.reassigned_from });
          this.#audit(at, d.type === 'REASSIGN' ? 'REASSIGNED' : 'REQUEUED', taskId, d.agent, null, { from: a.agent, reset: !!d.reset, why: d.why });
          if (d.agent !== a.agent) q('update', d.agent, { generation: gen, attempt: 1, from: a.agent });
          q('notify', d.agent, { generation: gen, attempt: 1 });
          break;
        }
        case 'ACKED':
          if (!a) {
            this.#db.prepare(`INSERT INTO assignments (task_id, agent, state, attempt, board_sig, first_seen_at, assigned_at, dispatch_ack_at, agent_ack_at)
              VALUES (?, ?, 'ACKED', 0, ?, ?, ?, ?, ?)`).run(taskId, this.#agent(d.agent), d.sig ?? null, at, at, at, at);
            this.#audit(at, 'DISPATCH_ACK', taskId, d.agent, null, { agent: d.agent, why: 'already claimed' });
          } else {
            set({ state: 'ACKED', agent: this.#agent(d.agent), agent_ack_at: a.agent_ack_at ?? at, recheck_at: null });
          }
          this.#audit(at, 'AGENT_ACK', taskId, d.agent, null, { via: d.via });
          break;
        case 'CONFLICT':
          if (!a) {
            this.#db.prepare("INSERT INTO assignments (task_id, agent, state, board_sig, first_seen_at) VALUES (?, NULL, 'CONFLICT', ?, ?)").run(taskId, d.sig ?? null, at);
          } else set({ state: 'CONFLICT', agent_ack_at: null });
          this.#audit(at, 'CONFLICT', taskId, d.holder, null, { holder: d.holder, via: d.via });
          qt('escalate', this.#target(d.to), { generation: a ? a.generation : 1, attempt: a ? a.attempt : 0, conflict: d.holder }, 'ac');
          break;
        case 'LOCKED':
          if (!a) {
            this.#db.prepare("INSERT INTO assignments (task_id, agent, state, board_sig, first_seen_at, fence_token, recheck_at) VALUES (?, NULL, 'LOCKED', ?, ?, ?, ?)")
              .run(taskId, d.sig ?? null, at, d.fence, d.recheckAt);
            this.#audit(at, 'LOCKED', taskId, null, null, { fence: d.fence });
          } else if (a.state !== 'LOCKED' || d.fence !== a.fence_token) {
            set({ state: 'LOCKED', fence_token: d.fence, recheck_at: d.recheckAt, agent_ack_at: null });
            this.#audit(at, 'LOCKED', taskId, a.agent, null, { fence: d.fence });
          } else if (a.recheck_at == null || at >= a.recheck_at) set({ recheck_at: d.recheckAt }); // looked at again: next look after the lease
          break;
        case 'ACK_PENDING':
          if (a && a.state === 'LOCKED') { // the lock cleared: back to waiting for the ACK, with a fresh window (no retry storm)
            set({ state: a.escalated_at ? 'ESCALATED' : 'PENDING', next_retry_at: at + ackWindow, recheck_at: null });
            this.#audit(at, 'UNLOCKED', taskId, a.agent);
          }
          break;
        default: break; // SKIP: nothing is written (isolated and owner tasks leave no trace here by design)
      }
      return { decision: d, queued };
    });
  }

  /** Assignments whose task is no longer open on the board become CLOSED (call only with a complete, untruncated read). */
  closeMissing(openIds, now) {
    const open = new Set(openIds);
    return this.#tx(() => {
      const rows = this.#db.prepare("SELECT task_id, agent FROM assignments WHERE state NOT IN ('CLOSED')").all().filter((r) => !open.has(r.task_id));
      for (const r of rows) {
        this.#db.prepare("UPDATE assignments SET state = 'CLOSED', next_retry_at = NULL, closed_at = ? WHERE task_id = ?").run(+now, r.task_id);
        this.#audit(+now, 'CLOSED', r.task_id, r.agent);
      }
      return rows.length;
    });
  }

  /**
   * Queued actions due now, in the order queued (a reassign's update goes before its notify). Rows another dispatcher holds
   * (claimed_until in the future) are left out; so are rows already shown in a dry run, unless includeDry (live mode).
   */
  pendingActions(now, { includeDry = true } = {}) {
    return this.#db.prepare(`SELECT key, task_id AS taskId, kind, agent, payload, tries FROM outbox WHERE state = 'QUEUED'
      AND (next_try_at IS NULL OR next_try_at <= ?) AND (claimed_until IS NULL OR claimed_until <= ?) AND (? OR dry_at IS NULL) ORDER BY rowid`)
      .all(+now, +now, includeDry ? 1 : 0).map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
  }

  /**
   * Take one action for sending. True for exactly one dispatcher, and only once its backoff (next_try_at) has passed.
   * The hold lapses after leaseMs if that dispatcher crashes; the next sender then repeats the send under the SAME key, so
   * "exactly once" on the board relies on the board refusing a second post/task with the same idempotency_key.
   */
  claimAction(key, claimer, now, leaseMs) {
    return this.#tx(() => this.#db.prepare(`UPDATE outbox SET claimed_until = ?, claimer = ? WHERE key = ? AND state = 'QUEUED'
      AND (claimed_until IS NULL OR claimed_until <= ?) AND (next_try_at IS NULL OR next_try_at <= ?)`).run(+now + leaseMs, String(claimer), key, +now, +now).changes === 1);
  }

  /**
   * Record what happened to a claimed action. outcome: SENT | DRY | REFUSED (not live / stop / pause: not a try) |
   * CANCELLED (stale, see actionCheck) | FAILED (a try; after cfg.maxSendTries it is FAILED for good and escalated once).
   */
  settleAction(key, claimer, outcome, now, { result = outcome, cfg, escalateTo = 'Muse' } = {}) {
    const at = +now;
    return this.#tx(() => {
      const row = this.#db.prepare("SELECT * FROM outbox WHERE key = ? AND state = 'QUEUED' AND claimer = ?").get(key, String(claimer));
      if (!row) return null;
      const set = (sql, ...v) => this.#db.prepare(`UPDATE outbox SET ${sql}, claimed_until = NULL, result = ? WHERE key = ?`).run(...v, String(result).slice(0, 200), key);
      const detail = { key, result: String(result).slice(0, 80) };
      if (outcome === 'SENT') { set("state = 'SENT', sent_at = ?, tries = tries + 1", at); this.#audit(at, 'ACTION_SENT', row.task_id, row.agent, null, detail); return 'SENT'; }
      if (outcome === 'DRY') { set('dry_at = ?', at); this.#audit(at, 'ACTION_DRY_RUN', row.task_id, row.agent, null, detail); return 'DRY'; }
      if (outcome === 'REFUSED') { set('tries = tries'); return 'REFUSED'; }
      if (outcome === 'CANCELLED') { set("state = 'CANCELLED'"); this.#audit(at, 'ACTION_CANCELLED', row.task_id, row.agent, null, detail); return 'CANCELLED'; }
      const tries = row.tries + 1;
      if (tries < cfg.maxSendTries) {
        set('tries = ?, next_try_at = ?', tries, at + cfg.sendBackoffMs * 2 ** (tries - 1));
        this.#audit(at, 'SEND_RETRY', row.task_id, row.agent, null, { ...detail, tries });
        return 'RETRY';
      }
      set("state = 'FAILED', tries = ?", tries);
      this.#audit(at, 'SEND_FAILED', row.task_id, row.agent, null, { ...detail, tries });
      if (row.kind !== 'escalate') { // tell the coordinator once; an escalation that cannot be sent stays in the audit trail
        const p = JSON.parse(row.payload);
        this.#enqueue(row.task_id, 'escalate', this.#target(escalateTo), { generation: p.generation, attempt: p.attempt, failed: key }, at, 'af');
      }
      return 'FAILED';
    });
  }

  outbox() { return this.#db.prepare('SELECT key, kind, agent, state, tries, sent_at AS sentAt, dry_at AS dryAt, result FROM outbox ORDER BY rowid').all(); }

  /** Time-to-ACK per task, in ms (null while not reached). */
  ackMetrics(taskId) {
    const a = this.assignment(taskId);
    if (!a) return null;
    const diff = (x, y) => (x == null || y == null ? null : x - y);
    const created = Date.parse(String(a.board_sig || '').split('|')[0]);
    return { agent: a.agent, state: a.state, attempt: a.attempt, generation: a.generation,
      dispatchAckMs: diff(a.dispatch_ack_at, a.first_seen_at), sinceCreatedMs: Number.isFinite(created) ? diff(a.dispatch_ack_at, created) : null,
      agentAckMs: diff(a.agent_ack_at, a.assigned_at) };
  }

  recordCost(now, c) {
    this.#db.prepare('INSERT INTO tick_cost (at, wall_ms, cpu_us, bytes_read, net_calls, model_calls, actions) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(+now, c.wallMs, c.cpuUs, c.bytesRead, c.netCalls, c.modelCalls, c.actions);
  }
  costs(from, to) { return this.#db.prepare('SELECT * FROM tick_cost WHERE at >= ? AND at < ? ORDER BY at, id').all(+from, +to); }
}
