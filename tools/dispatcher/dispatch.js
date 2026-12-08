// Dispatcher stage 3: routing tick, outbound executors and the idle-cost meter. SHIPS DISABLED.
// A tick reads the board once, routes every open task through route() inside one ledger transaction per task, queues
// each outbound action under an idempotency key, then delivers the queued actions: each one is claimed atomically (one
// dispatcher only), re-checked against the board it just read (stale ones are cancelled), then handed to the executor.
// The default executor is a dry run: it records what it would send and sends nothing. The live executor sends only when
// DISPATCHER_LIVE=1 and no STOP or PAUSE file exists (checked before every single action), through an injected send().
// No model is called anywhere in this file; a tick is a few SQLite statements plus one board read.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { route, actionCheck, taskClass, ROUTE_DEFAULTS } from './route.js';
import { SEEN_TTL } from './message.js';

const HOUR = 60 * 60 * 1000;
export const ACTION_KINDS = Object.freeze(['notify', 'claim', 'update', 'escalate']);
const CHANGES = new Set(['ASSIGN', 'RETRY', 'ESCALATE', 'REASSIGN', 'REQUEUE', 'PARK', 'ACKED', 'CONFLICT']); // the rest are idle
const MODEL_HOST = /(^|\.)(anthropic\.com|claude\.ai|openai\.com)$/i;

// ---- meter: counts what a tick costs. Every fetch made while a tick runs is counted, model hosts separately. ----
const active = new Set();
let realFetch = null;
function hostOf(input) { try { return new URL(typeof input === 'string' ? input : input?.url ?? String(input)).hostname; } catch { return ''; } }
/** Count every fetch made while the meter is active. Returns restore(); calling it twice is harmless. */
export function instrumentFetch(meter) { return instrument(meter); }
function instrument(meter) {
  if (active.size === 0) {
    realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const model = MODEL_HOST.test(hostOf(input));
      for (const m of active) { m.netCalls += 1; if (model) m.modelCalls += 1; }
      const res = await realFetch(input, init);
      const len = Number(res?.headers?.get?.('content-length')) || 0;
      for (const m of active) m.bytesRead += len;
      return res;
    };
  }
  active.add(meter);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    active.delete(meter);
    if (active.size === 0 && realFetch) { globalThis.fetch = realFetch; realFetch = null; } // never put back a null fetch
  };
}
/** readTasks may also report bytes it read without fetch (net(bytes) adds one call). */
export function makeMeter() {
  return { netCalls: 0, bytesRead: 0, modelCalls: 0, net(bytes = 0) { this.netCalls += 1; this.bytesRead += Number(bytes) || 0; } };
}

const flagged = (dirs, name) => dirs.filter(Boolean).some((d) => fs.existsSync(path.join(d, name)));

/** Dry run (the default): each action is shown once (dry_at) and NOT closed, so a later live run still delivers it. */
export const dryRunExecutor = Object.freeze({ mode: 'dry-run', async execute() { return { dry: true, result: 'DRY_RUN' }; } });

/**
 * Live executor (stub for stage 3). send(action) does the real post/task update and must pass action.key to the board as
 * its idempotency_key, so a retried send can never create a second task or post. A send counts as delivered ONLY when it
 * returns true or { ok: true }; anything else is a failed try. Refused (not a try, stays queued) unless
 * env.DISPATCHER_LIVE === '1' and no STOP / PAUSE file is in the dispatcher home or the worker home.
 */
export function liveExecutor({ home, env = process.env, send, workerHome }) {
  if (typeof send !== 'function') throw new Error('live executor needs send()');
  // The worker's STOP/PAUSE files must be honored too, so live mode cannot start without knowing where they are.
  if (typeof workerHome !== 'string' || !workerHome.trim()) throw new Error('live executor needs workerHome');
  return {
    mode: 'live',
    async execute(action) {
      if (env.DISPATCHER_LIVE !== '1') return { ok: false, refused: true, result: 'NOT_LIVE' };
      if (flagged([home, workerHome], 'STOP')) return { ok: false, refused: true, result: 'STOP_FLAG' };
      if (flagged([home, workerHome], 'PAUSE')) return { ok: false, refused: true, result: 'PAUSED' };
      if (!ACTION_KINDS.includes(action.kind)) return { ok: false, result: 'BAD_KIND' };
      let r;
      try { r = await send(action); } catch { return { ok: false, result: 'FAILED' }; }
      const ok = r === true || (r !== null && typeof r === 'object' && r.ok === true);
      return { ok, result: ok ? 'SENT' : 'FAILED' };
    },
  };
}

/** Pick the executor from the environment. Without DISPATCHER_LIVE=1 it is always the dry run. */
export function chooseExecutor({ home, env = process.env, send, workerHome }) {
  return env.DISPATCHER_LIVE === '1' && typeof send === 'function' ? liveExecutor({ home, env, send, workerHome }) : dryRunExecutor;
}

const outcomeOf = (res) => (res?.refused ? 'REFUSED' : res?.dry ? 'DRY' : res?.ok === true ? 'SENT' : 'FAILED');

/**
 * One routing tick. readTasks(meter) -> { open, rows } (the worker's readOpenTasks shape). roster: [{ name, lastSeenAt, wakeable }].
 * workerHome: the worker's folder, whose STOP/PAUSE files count too.
 * Returns { outcome, decisions: [{ taskId, type, ... }], actions: [{ key, kind, agent, result }], cost }. Never skips writing its tick row.
 */
export async function dispatchTick({ ledger, home, readTasks, roster = [], now = new Date(), cfg: over = {}, executor = dryRunExecutor, meter = makeMeter(), workerHome = null }) {
  const cfg = { ...ROUTE_DEFAULTS, ...over };
  const wall0 = performance.now();
  const cpu0 = process.cpuUsage();
  const dirs = [home, workerHome];
  const decisions = [];
  const actions = [];
  let errors = 0;
  const restore = instrument(meter);
  const finish = (outcome) => {
    restore();
    const out = errors && outcome !== 'STOP_FLAG' && outcome !== 'PAUSED' ? 'ERROR' : outcome;
    const cpu = process.cpuUsage(cpu0);
    const cost = { wallMs: performance.now() - wall0, cpuUs: cpu.user + cpu.system, bytesRead: meter.bytesRead, netCalls: meter.netCalls, modelCalls: meter.modelCalls, actions: actions.length };
    try { ledger.recordCost(now, cost); } catch { /* the tick row below still records the tick */ }
    try { ledger.recordTick(now, out); } catch { /* nothing more we can do */ }
    return { outcome: out, decisions, actions, cost };
  };
  try {
    if (flagged(dirs, 'STOP')) return finish('STOP_FLAG');
    if (flagged(dirs, 'PAUSE')) return finish('PAUSED');
    let board;
    try { board = await readTasks(meter); } catch { return finish('BOARD_READ_FAILED'); }
    if (!Array.isArray(board?.open)) return finish('BOARD_READ_FAILED'); // malformed: decide nothing from it
    const open = board.open;
    // Complete = not truncated and not empty: an empty list is far more likely a bad read than every task closing at
    // once, so it is treated like a partial read (nothing is closed, no queued action is cancelled).
    const complete = !open.truncated && open.length > 0;
    try { ledger.pruneSeen(now, SEEN_TTL); ledger.pruneHistory(now, cfg.keepHistoryMs); } catch { errors += 1; }
    for (const task of open) {
      if (flagged(dirs, 'STOP')) return finish('STOP_FLAG');
      let r;
      try {
        r = typeof task?.id === 'string' && /^\w{2,20}$/.test(task.id)
          ? ledger.step(task.id, now, ({ assignment, lease }) => route({ task, assignment, lease, roster, rows: board.rows, now, cfg }), cfg)
          : { decision: { type: 'SKIP', reason: 'BAD_ID' } };
      } catch (e) { errors += 1; r = { decision: { type: 'ERROR', reason: String(e.message).slice(0, 80) } }; } // one bad row never stops the tick
      decisions.push({ taskId: String(task?.id).slice(0, 20), ...r.decision });
    }
    // A task that left the open list is CLOSED, so a later reopen is routed again. Only from a complete, non-empty read:
    // an empty list while assignments exist is far more likely a bad read than every task closing at once.
    if (complete) { try { ledger.closeMissing(open.map((t) => String(t?.id)), now); } catch { errors += 1; } }
    const snapshot = new Map(open.filter((t) => typeof t?.id === 'string').map((t) => [t.id, t]));
    const claimer = randomUUID();
    // Deliver what is due, including actions a crashed earlier tick queued but never sent. Same key every time.
    for (const a of ledger.pendingActions(now, { includeDry: executor.mode !== 'dry-run' })) {
      if (flagged(dirs, 'STOP')) return finish('STOP_FLAG');
      // A partial read says nothing about a task it does not list: leave its action queued for a complete read.
      if (!complete && !snapshot.has(a.taskId)) continue;
      if (!ledger.claimAction(a.key, claimer, now, cfg.sendLeaseMs)) continue; // another dispatcher has it, or backing off
      const task = snapshot.get(a.taskId);
      const stale = actionCheck({ action: a, task, assignment: ledger.assignment(a.taskId), now, cfg });
      let outcome;
      let result;
      if (stale) { outcome = 'CANCELLED'; result = 'CANCELLED'; } else {
        let res;
        try { res = await executor.execute(a, meter); } catch { res = { ok: false, result: 'FAILED' }; }
        outcome = outcomeOf(res);
        result = outcome === 'FAILED' ? 'FAILED' : String(res.result || outcome);
      }
      const cls = task && taskClass(task);
      ledger.settleAction(a.key, claimer, outcome, now, { result: stale ? `CANCELLED:${stale}` : result, cfg, escalateTo: cls?.class === 'muse' ? 'OWNER_QUEUE' : 'Muse' });
      actions.push({ key: a.key, kind: a.kind, agent: a.agent, result });
    }
    return finish(decisions.some((d) => CHANGES.has(d.type)) || actions.some((x) => ['SENT', 'DRY_RUN', 'FAILED'].includes(x.result)) ? 'ROUTED' : 'IDLE');
  } catch {
    errors += 1;
    return finish('ERROR');
  }
}

/** Per-hour idle cost over a window: only ticks that sent nothing count as idle. */
export function idleCostReport(ledger, from, to) {
  const rows = ledger.costs(from, to).filter((r) => r.actions === 0);
  const hours = Math.max((+to - +from) / HOUR, 1e-9);
  const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
  const per = (v) => Math.round((v / hours) * 1000) / 1000;
  return { idleTicks: rows.length, hours, perHour: { ticks: per(rows.length), wallMs: per(sum('wall_ms')), cpuMs: per(sum('cpu_us') / 1000), bytesRead: per(sum('bytes_read')), netCalls: per(sum('net_calls')) }, modelCalls: sum('model_calls') };
}
