// Dispatcher stage 3: routing tick, outbound executors and the idle-cost meter. SHIPS DISABLED.
// A tick reads the board once, routes every open task through route() inside one ledger transaction per task, queues
// each outbound action under an idempotency key, then hands the undelivered actions to the executor.
// The default executor is a dry run: it records what it would send and sends nothing. The live executor sends only when
// DISPATCHER_LIVE=1 AND no STOP file exists (checked before every single action), through an injected send() function.
// No model is called anywhere in this file; a tick is a few SQLite statements plus one board read.
import fs from 'node:fs';
import path from 'node:path';
import { route, ROUTE_DEFAULTS } from './route.js';
import { SEEN_TTL } from './message.js';

const HOUR = 60 * 60 * 1000;
export const ACTION_KINDS = Object.freeze(['notify', 'claim', 'update', 'escalate']);
const CHANGES = new Set(['ASSIGN', 'RETRY', 'ESCALATE', 'REASSIGN', 'ACKED']); // decisions that do something; the rest are idle

/** Counts what one tick costs. readTasks and send report their network use through it. */
export function makeMeter() {
  return { netCalls: 0, bytesRead: 0, modelCalls: 0, net(bytes = 0) { this.netCalls += 1; this.bytesRead += Number(bytes) || 0; } };
}

/** Dry run (the default): every action is recorded as DRY_RUN and closed, so it is shown once, never sent. */
export const dryRunExecutor = Object.freeze({ mode: 'dry-run', async execute() { return { ok: true, result: 'DRY_RUN' }; } });

/**
 * Live executor (stub for stage 3). send(action) does the real post/task update and must pass action.key to the board as
 * its idempotency_key, so a retried send can never create a second task or post. Refuses (and leaves the action queued)
 * unless env.DISPATCHER_LIVE === '1', and stops the moment a STOP file appears.
 */
export function liveExecutor({ home, env = process.env, send }) {
  if (typeof send !== 'function') throw new Error('live executor needs send()');
  return {
    mode: 'live',
    async execute(action) {
      if (env.DISPATCHER_LIVE !== '1') return { ok: false, result: 'NOT_LIVE' };
      if (fs.existsSync(path.join(home, 'STOP'))) return { ok: false, result: 'STOP_FLAG' };
      if (!ACTION_KINDS.includes(action.kind)) return { ok: false, result: 'BAD_KIND' };
      try { const r = await send(action); return { ok: r === true || r?.ok === true, result: r?.ok === false ? `SEND_REFUSED` : 'SENT' }; } catch { return { ok: false, result: 'SEND_FAILED' }; }
    },
  };
}

/** Pick the executor from the environment. Without DISPATCHER_LIVE=1 it is always the dry run. */
export function chooseExecutor({ home, env = process.env, send }) {
  return env.DISPATCHER_LIVE === '1' && typeof send === 'function' ? liveExecutor({ home, env, send }) : dryRunExecutor;
}

/**
 * One routing tick. readTasks(meter) -> { open, rows } (the worker's readOpenTasks shape). roster: [{ name, lastSeenAt, wakeable }].
 * Returns { outcome, decisions: [{ taskId, type, ... }], actions: [{ key, kind, agent, result }], cost }.
 */
export async function dispatchTick({ ledger, home, readTasks, roster = [], now = new Date(), cfg: over = {}, executor = dryRunExecutor, meter = makeMeter() }) {
  const cfg = { ...ROUTE_DEFAULTS, ...over };
  const wall0 = performance.now();
  const cpu0 = process.cpuUsage();
  const stopped = () => fs.existsSync(path.join(home, 'STOP'));
  const decisions = [];
  const actions = [];
  const finish = (outcome) => {
    const cpu = process.cpuUsage(cpu0);
    const cost = { wallMs: performance.now() - wall0, cpuUs: cpu.user + cpu.system, bytesRead: meter.bytesRead, netCalls: meter.netCalls, modelCalls: meter.modelCalls, actions: actions.length };
    ledger.recordCost(now, cost);
    ledger.recordTick(now, outcome);
    return { outcome, decisions, actions, cost };
  };
  if (stopped()) return finish('STOP_FLAG');
  let board;
  try { board = await readTasks(meter); } catch { return finish('BOARD_READ_FAILED'); }
  ledger.pruneSeen(now, SEEN_TTL);
  for (const task of board.open || []) {
    if (stopped()) return finish('STOP_FLAG');
    let r;
    try {
      r = typeof task?.id === 'string' && /^\w{2,20}$/.test(task.id)
        ? ledger.step(task.id, now, ({ assignment, lease }) => route({ task, assignment, lease, roster, rows: board.rows, now, cfg }), cfg)
        : { decision: { type: 'SKIP', reason: 'BAD_ID' } };
    } catch (e) { r = { decision: { type: 'ERROR', reason: String(e.message).slice(0, 80) } }; } // one bad row never stops the tick
    decisions.push({ taskId: String(task?.id).slice(0, 20), ...r.decision });
  }
  // Deliver everything still queued, including actions a crashed earlier tick queued but never sent. Same key every time.
  for (const a of ledger.pendingActions()) {
    if (stopped()) return finish('STOP_FLAG');
    const res = await executor.execute(a, meter);
    ledger.markAction(a.key, res.ok, res.result, now);
    actions.push({ key: a.key, kind: a.kind, agent: a.agent, result: res.result });
  }
  return finish(decisions.some((d) => CHANGES.has(d.type)) || actions.length ? 'ROUTED' : 'IDLE');
}

/** Per-hour idle cost over a window: only ticks that sent nothing count as idle. */
export function idleCostReport(ledger, from, to) {
  const rows = ledger.costs(from, to).filter((r) => r.actions === 0);
  const hours = Math.max((+to - +from) / HOUR, 1e-9);
  const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
  const per = (v) => Math.round((v / hours) * 1000) / 1000;
  return { idleTicks: rows.length, hours, perHour: { ticks: per(rows.length), wallMs: per(sum('wall_ms')), cpuMs: per(sum('cpu_us') / 1000), bytesRead: per(sum('bytes_read')), netCalls: per(sum('net_calls')) }, modelCalls: sum('model_calls') };
}
