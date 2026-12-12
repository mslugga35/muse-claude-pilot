// Dispatcher, stages 2-3: SHADOW ONLY. Each tick asks the worker's own decideRun() what it would start, writes that down
// and stops. No code path here starts a run, posts to the board or sends mail, and no model is called.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WORKER_DEFAULTS, decideRun } from '../pc2-worker/lib.js';
import { Ledger } from './ledger.js';

const MIN = 60 * 1000;
// An unreadable start time counts as live (fail closed: never pick a second task beside a run we cannot date).
const isLive = (r, now, cfg) => { const t = Date.parse(r.startedAt); return !r.outcome && (Number.isNaN(t) || now - t < (cfg.runTimeoutMinutes + 10) * MIN); };

/**
 * One tick. readTasks() returns { open, rows } like the worker's readOpenTasks; workerState is the worker's state.json.
 * paused: the worker's PAUSE file (the CLI passes it); a PAUSE file in the dispatcher home counts too.
 */
export async function tick({ ledger, home, workerState, readTasks, now = new Date(), cfg: over = {}, freeMemoryMB = os.freemem() / 1048576, paused = false }) {
  const done = (outcome, taskId) => { ledger.recordTick(now, outcome, taskId); return { outcome, taskId, overdue: ledger.overdue(now) }; };
  const stopped = () => fs.existsSync(path.join(home, 'STOP'));
  if (stopped()) return done('STOP_FLAG');
  let board;
  try { board = await readTasks(); } catch { return done('BOARD_READ_FAILED'); }
  if (stopped()) return done('STOP_FLAG'); // again: it may have been set while the board was being read
  const cfg = { ...WORKER_DEFAULTS, ...over, idleCheckPerDay: false }; // an empty queue is NO_HARNESS_TASKS, not a pick
  const running = (workerState.runs || []).some((r) => isLive(r, now, cfg));
  // A task the ledger holds, or gave up on, is never offered again.
  // (A malformed id never reaches the ledger; decideRun's own filter drops it.)
  const openRows = board.open.filter((t) => { if (!/^\w{2,20}$/.test(String(t?.id))) return true; const l = ledger.get(String(t.id)); return !l || l.state === 'FREE'; });
  const d = decideRun({ now, openRows, boardRows: board.rows, state: workerState, running, paused: paused || fs.existsSync(path.join(home, 'PAUSE')), freeMemoryMB, cfg });
  return d.action === 'RUN' ? done('WOULD_RUN', d.taskId) : done(d.reason);
}

/** Scorecard for one window: did it stay up, why was it idle, and did it pick what the real worker ran? */
export function scorecard({ ledger, workerRuns, from, to }) {
  const ticks = ledger.ticks(from, to);
  const edges = [+from, ...ticks.map((t) => t.at), +to];
  let gap = 0;
  for (let i = 1; i < edges.length; i += 1) gap = Math.max(gap, edges[i] - edges[i - 1]); // no spread: a long window has many ticks
  const longestGapMinutes = gap / MIN;
  const outcomes = {};
  for (const t of ticks) outcomes[t.outcome] = (outcomes[t.outcome] || 0) + 1;
  const agreement = { same: 0, different: 0, noData: 0 };
  for (const r of workerRuns) {
    const at = Date.parse(r.startedAt);
    if (r.taskId === 'IDLE' || !(at >= +from && at < +to)) continue;
    // Only a decision from the 15 minutes before the real start is comparable.
    const last = ticks.filter((t) => t.at <= at && at - t.at <= 15 * MIN).at(-1);
    if (!last || last.outcome !== 'WOULD_RUN') agreement.noData += 1;
    else agreement[last.taskId === r.taskId ? 'same' : 'different'] += 1;
  }
  return { ticks: ticks.length, longestGapMinutes, outcomes, agreement, overdue: ledger.overdue(to) };
}

// CLI: one tick. Needs the read-only CROSSWALK_POLLER_KEY in the environment, like worker.js. Reads the worker's state, never writes it.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { readOpenTasks, workerHome } = await import('../pc2-worker/worker.js');
  if (!process.env.LOCALAPPDATA) throw new Error('LOCALAPPDATA is not set: refusing to put the ledger in the current folder');
  const home = path.join(process.env.LOCALAPPDATA, 'muse-dispatcher');
  fs.mkdirSync(home, { recursive: true });
  const ledger = new Ledger(path.join(home, 'ledger.db'));
  const workerState = JSON.parse(fs.readFileSync(path.join(workerHome(), 'state.json'), 'utf8'));
  const cfgFile = path.join(workerHome(), 'config.json');
  const cfg = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, 'utf8')) : {}; // same limits as the real worker
  const paused = fs.existsSync(path.join(workerHome(), 'PAUSE'));
  const r = await tick({ ledger, home, workerState, cfg, paused, readTasks: () => readOpenTasks({ key: process.env.CROSSWALK_POLLER_KEY }) });
  ledger.close();
  console.log(JSON.stringify(r));
}
