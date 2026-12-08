// Dispatcher stage 3: ONE tick, for the 24 h shadow run. `node tools/dispatcher/tick.js [--roster <file>]`
// - Reads the board through the same read path as the stage 2 shadow (the worker's readOpenTasks, read-only poller key).
// - Writes only to its own ledger, %LOCALAPPDATA%\muse-dispatcher\dispatch.db (separate from the stage 2 ledger.db), plus
//   ticks.log (one JSON summary line per tick) and scorecard-<ET date>.json in that folder.
// - Dry run unless DISPATCHER_LIVE=1 AND a real sender is wired in. Stage 3 wires none, so the CLI is always a dry run.
// - The board key comes from CROSSWALK_POLLER_KEY, or from the file named by CROSSWALK_POLLER_KEY_FILE (outside the
//   repo). It is never logged: every logged string is scrubbed of it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Ledger } from './ledger.js';
import { dispatchTick, chooseExecutor, idleCostReport } from './dispatch.js';
import { scorecard } from './shadow.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
export const DEFAULT_ROSTER = path.join(HERE, 'roster.json');
const AGENTS = ['PC1', 'PC2', 'Muse'];
const CLASSES = ['claude', 'muse'];

/** Roster file -> [{ name, class, wakeable, lastSeenAt }], one per agent. Anything unexpected throws (fail closed). */
export function loadRoster(file, { workerHome } = {}) {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!doc || !Array.isArray(doc.agents) || !doc.agents.length) throw new Error('roster: no agents');
  const byAgent = new Map();
  for (const e of doc.agents) {
    if (!e || !AGENTS.includes(e.agent) || !CLASSES.includes(e.class) || (e.class === 'muse') !== (e.agent === 'Muse')) throw new Error('roster: bad agent entry');
    if (!(e.machine === null || e.machine === e.agent) || typeof e.label !== 'string' || e.label.length > 80) throw new Error('roster: bad machine or label');
    if (e.lastSeen !== undefined && e.lastSeen !== 'worker-state') throw new Error('roster: bad lastSeen');
    let seen = null;
    if (e.lastSeen === 'worker-state' && workerHome) {
      try { seen = fs.statSync(path.join(workerHome, 'state.json')).mtimeMs; } catch { seen = null; }
    }
    const cur = byAgent.get(e.agent) || { name: e.agent, class: e.class, wakeable: false, lastSeenAt: null, labels: [] };
    cur.wakeable = cur.wakeable || e.wakeable === true;
    if (seen !== null && (cur.lastSeenAt === null || seen > cur.lastSeenAt)) cur.lastSeenAt = seen;
    cur.labels.push(e.label);
    byAgent.set(e.agent, cur);
  }
  return [...byAgent.values()];
}

/**
 * The board key, or null. A key file must live outside the repo, so a key can never be committed next to the code.
 * Both paths are resolved through symlinks/junctions first (realpath), so a link outside the repo cannot point into it.
 * realpath and repo are injectable for tests.
 */
export function boardKey(env, { realpath = fs.realpathSync, repo = REPO } = {}) {
  if (env.CROSSWALK_POLLER_KEY) return String(env.CROSSWALK_POLLER_KEY).trim();
  if (!env.CROSSWALK_POLLER_KEY_FILE) return null;
  const file = realpath(path.resolve(env.CROSSWALK_POLLER_KEY_FILE)); // a missing file throws: CONFIG_ERROR, never skipped
  const rel = path.relative(realpath(path.resolve(repo)), file);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) throw new Error('CONFIG_ERROR: the key file must be outside the repo');
  return fs.readFileSync(file, 'utf8').trim() || null;
}

const ET = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const etParts = (ms) => Object.fromEntries(ET.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
/** ET wall-clock offset from UTC at instant ms (e.g. -5 h in winter, -4 h in summer). */
const etOffset = (ms) => { const p = etParts(ms); return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - (ms - (ms % 1000 + 1000) % 1000); };
/**
 * Start of the current America/New_York day, in ms (the scorecard's cycle is 00:00-24:00 ET). DST-correct: the offset is
 * looked up AT midnight (a second lookup), not taken from the current time, so a day that changes clocks (23 or 25 hours
 * long) still starts at its real local midnight. US changes happen at 02:00, so midnight itself is never ambiguous.
 */
export function etDayStart(now) {
  const p = etParts(+now);
  const wallMidnight = Date.UTC(+p.year, +p.month - 1, +p.day);
  let from = wallMidnight - etOffset(wallMidnight);
  from = wallMidnight - etOffset(from); // second pass: the offset in force at that midnight
  return { date: `${p.year}-${p.month}-${p.day}`, from };
}

/** Today's scorecard so far (REQUIREMENTS section 7). Fields the dispatcher cannot measure yet are listed, not faked. */
export function dailyScorecard(ledger, now) {
  const { date, from } = etDayStart(now);
  const to = +now + 1;
  const s = scorecard({ ledger, workerRuns: [], from: new Date(from), to: new Date(to) });
  return {
    date, from: new Date(from).toISOString(), to: new Date(+now).toISOString(),
    ticks: s.ticks, longestTickGapMinutes: Math.round(s.longestGapMinutes * 10) / 10, outcomes: s.outcomes,
    events: ledger.auditCounts(from, to), idleCost: idleCostReport(ledger, new Date(from), new Date(to)),
    notMeasured: ['completions', 'reviewsQueued', 'approvalPrompts', 'duplicateExecutions', 'lostTasks', 'idleMinutesByReason', 'parkedByBlocker', 'recoveries', 'usage', 'stopFlagEvents', 'unauthorizedProductionChanges'],
  };
}

/**
 * One tick. Everything is injectable for tests: env, argv, now, readTasks (default: the worker's readOpenTasks), send (default:
 * none, so never live), log. Returns the summary it logged.
 */
export async function main({ env = process.env, argv = process.argv.slice(2), now = new Date(), readTasks = null, send = null, log = (s) => console.log(s) } = {}) {
  let key = null;
  const scrub = (s, max = Infinity) => { let out = String(s); if (key) out = out.split(key).join('***'); return out.slice(0, max); };
  const emit = (o, home) => {
    const line = scrub(JSON.stringify(o));
    log(line);
    if (home) { try { fs.appendFileSync(path.join(home, 'ticks.log'), `${line}\n`); } catch { /* the stdout line is enough */ } }
    return o;
  };
  if (!env.LOCALAPPDATA) return emit({ at: new Date(+now).toISOString(), outcome: 'CONFIG_ERROR', reason: 'LOCALAPPDATA is not set' });
  const home = path.join(env.LOCALAPPDATA, 'muse-dispatcher');
  const workerHome = path.join(env.LOCALAPPDATA, 'muse-ops-worker');
  fs.mkdirSync(home, { recursive: true });
  try { key = boardKey(env); } catch (e) { return emit({ at: new Date(+now).toISOString(), outcome: 'CONFIG_ERROR', reason: scrub(e.message, 200) }, home); }
  const at = argv.indexOf('--roster');
  let roster;
  try { roster = loadRoster(at >= 0 ? argv[at + 1] : DEFAULT_ROSTER, { workerHome }); } catch (e) {
    return emit({ at: new Date(+now).toISOString(), outcome: 'CONFIG_ERROR', reason: scrub(e.message, 200) }, home);
  }
  const read = readTasks || (async () => {
    if (!key) throw new Error('NO_KEY');
    const { readOpenTasks } = await import('../pc2-worker/worker.js'); // the stage 2 shadow's read path, read-only key
    return readOpenTasks({ key });
  });
  const executor = chooseExecutor({ home, env, send, workerHome });
  const mode = executor.mode === 'live' ? 'live' : env.DISPATCHER_LIVE === '1' ? 'dry-run (live requested; no sender in stage 3)' : 'dry-run';
  const ledger = new Ledger(path.join(home, 'dispatch.db'));
  try {
    const r = await dispatchTick({ ledger, home, workerHome, readTasks: read, roster, now, executor });
    const decisions = {};
    for (const d of r.decisions) decisions[d.type] = (decisions[d.type] || 0) + 1;
    const results = {};
    for (const a of r.actions) results[a.result] = (results[a.result] || 0) + 1;
    try { fs.writeFileSync(path.join(home, `scorecard-${etDayStart(now).date}.json`), `${scrub(JSON.stringify(dailyScorecard(ledger, now), null, 2))}\n`); } catch { /* next tick rewrites it */ }
    return emit({ at: new Date(+now).toISOString(), outcome: r.outcome, mode, ms: Math.round(r.cost.wallMs), decisions, actions: results, netCalls: r.cost.netCalls, modelCalls: r.cost.modelCalls }, home);
  } finally {
    ledger.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((s) => { process.exitCode = s.outcome === 'CONFIG_ERROR' || s.outcome === 'ERROR' ? 1 : 0; })
    .catch((e) => { console.log(JSON.stringify({ outcome: 'CRASH', error: String(e?.name || 'Error') })); process.exitCode = 1; });
}
