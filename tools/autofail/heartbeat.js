// Worker heartbeat dead-man (task r2lygm): a silent PC1 or PC2 worker becomes ONE board task for Muse, plus one owner post
// when the silence passes 2 h. $0, no LLM, no writes outside the state file and the board. Board and log text are data, never executed.
// Reuses autofail.js (board client, anchor-post task pattern, lock, atomic state, redaction). Fail closed: an unreadable
// log or an unknown board reply is an ALERT ("unreadable"), never silence.
import fs from 'node:fs';
import path from 'node:path';
import {
  CONFIG, CrosswalkBoard, parseId, redactSecrets, acquireLock, loadState, saveState, defaultStateFile, validateLabel,
} from './autofail.js';

const MIN = 60 * 1000; const H = 60 * MIN; const DAY = 24 * H;
export const HEARTBEAT = Object.freeze({
  agent: 'Heartbeat Monitor (Claude Code script, PC2)',
  pc2: Object.freeze({ name: 'Pilot Harness (Claude Code PC2)', staleMin: 30 }), // worker runs every 10 min: 3x
  boardMinStaleMin: 10, intervalFactor: 3, // other agents: 3x the "checks about every N min" note, never below 10 min
  ownerAfterMs: 2 * H, boardFailRun: 6, logTailBytes: 256 * 1024, maxFutureMs: 10 * MIN,
  maxNewPerRun: 3, dailyNewCap: CONFIG.dailyNewCap, taskFor: 'Muse', pruneMs: 7 * DAY,
});
export const BOARD_KEY = 'board-unreachable';
const BOARD_NAME = 'Crosswalk board (reads from the PC2 worker)';

// ---------- fail-closed parsers ----------
/**
 * worker.log is JSON lines {ts,event,...}. Activity = the newest CHECK or RUN_* line. Returns
 * { lastMs, boardFailRun } where boardFailRun = trailing CHECK lines with outcome BOARD_READ_FAILED.
 * THROWS when there is no usable activity line, or the newest one is in the future (clock or file untrustworthy).
 */
export function parseWorkerLog(text, now = new Date()) {
  const checks = []; let lastMs = null;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    let o; try { o = JSON.parse(line); } catch { continue; } // a cut first line or a torn write is skipped, not trusted
    if (!o || typeof o.event !== 'string' || !(o.event === 'CHECK' || o.event.startsWith('RUN_'))) continue;
    const t = Date.parse(o.ts); if (!Number.isFinite(t)) continue;
    if (lastMs === null || t > lastMs) lastMs = t;
    if (o.event === 'CHECK') checks.push({ t, failed: o.outcome === 'BOARD_READ_FAILED' });
  }
  if (lastMs === null) throw new Error('worker log: no CHECK or RUN_ line with a valid time');
  if (lastMs > +now + HEARTBEAT.maxFutureMs) throw new Error('worker log: newest line is in the future');
  checks.sort((a, b) => b.t - a.t);
  let run = 0; for (const c of checks) { if (!c.failed) break; run += 1; }
  return { lastMs, boardFailRun: run };
}

/** `tasks status` -> [{ agent, everyMin }] for agents that check on their own "about every N min". Unknown shape THROWS. */
export function parseAgents(text) {
  let o; try { o = JSON.parse(String(text ?? '')); } catch { throw new Error('tasks status: not JSON'); }
  if (!o || typeof o !== 'object' || !Array.isArray(o.agents)) throw new Error('tasks status: no agents list');
  const out = [];
  for (const [i, a] of o.agents.entries()) {
    if (!a || typeof a.agent !== 'string' || typeof a.on_its_own !== 'boolean' || typeof a.note !== 'string') throw new Error(`tasks status: agent row ${i} malformed`);
    const m = /\bevery (\d{1,4}) min\b/i.exec(a.note);
    if (a.on_its_own && m) out.push({ agent: a.agent, everyMin: +m[1] });
  }
  return out;
}

/** `tasks list` page -> { seen: {name: lastSeenMs}, next }. seen = newest assignee_seen over the agent's tasks. Unknown shape THROWS. */
export function parseSeen(text) {
  let o; try { o = JSON.parse(String(text ?? '')); } catch { throw new Error('tasks list: not JSON'); }
  if (!o || typeof o !== 'object' || !Array.isArray(o.open)) throw new Error('tasks list: no open list');
  const seen = {};
  for (const t of o.open) {
    if (!t || typeof t.for !== 'string' || typeof t.assignee_seen !== 'string') continue; // unassigned or never seen: no evidence
    const ms = Date.parse(t.assignee_seen); if (!Number.isFinite(ms)) continue;
    if (!(t.for in seen) || ms > seen[t.for]) seen[t.for] = ms;
  }
  return { seen, next: o.next_cursor == null ? null : String(o.next_cursor) };
}

// ---------- pure decision ----------
/**
 * inputs: { now, pc2: {lastMs,boardFailRun} | {error}, agents: [{agent,everyMin}] | null, seen: {name:ms} | null, boardError? }
 * Returns findings [{ key, name, state: 'ok'|'stale'|'unreadable'|'unverifiable', lastMs, thresholdMin, reason }].
 * 'unverifiable' (no evidence for an agent on the board, e.g. it holds no tasks) never alerts and never closes a task.
 */
export function evaluate({ now, pc2, agents, seen, boardError }) {
  const nowMs = +now; const out = [];
  const nm = HEARTBEAT.pc2.name; const thr = HEARTBEAT.pc2.staleMin;
  if (!pc2 || pc2.error) out.push({ key: `heartbeat-${nm}`, name: nm, state: 'unreadable', lastMs: null, thresholdMin: thr, reason: redactSecrets(pc2?.error ?? 'worker log not read').slice(0, 200) });
  else {
    const silent = nowMs - pc2.lastMs;
    out.push({ key: `heartbeat-${nm}`, name: nm, state: silent > thr * MIN ? 'stale' : 'ok', lastMs: pc2.lastMs, thresholdMin: thr, reason: `no worker activity for ${Math.round(silent / MIN)} min` });
    out.push({ key: BOARD_KEY, name: BOARD_NAME, state: pc2.boardFailRun >= HEARTBEAT.boardFailRun ? 'stale' : 'ok', lastMs: null, thresholdMin: null,
      reason: `${pc2.boardFailRun} board reads failed in a row (alert at ${HEARTBEAT.boardFailRun})` });
  }
  if (boardError || !agents || !seen) {
    // Board unreadable here: the PC2 log (above) still decides the PC2 finding; nothing about other agents can be claimed either way.
    if (boardError) out.push({ key: 'heartbeat-board-status', name: 'Agent status read', state: 'unreadable', lastMs: null, thresholdMin: null, reason: redactSecrets(boardError).slice(0, 200) });
    return out;
  }
  out.push({ key: 'heartbeat-board-status', name: 'Agent status read', state: 'ok', lastMs: null, thresholdMin: null, reason: 'agent status read fine' }); // closes the unreadable task
  for (const a of agents) {
    if (a.agent === nm) continue; // the PC2 log is the authority for PC2
    const limit = Math.max(HEARTBEAT.intervalFactor * a.everyMin, HEARTBEAT.boardMinStaleMin);
    const last = seen[a.agent];
    if (last === undefined) { out.push({ key: `heartbeat-${a.agent}`, name: a.agent, state: 'unverifiable', lastMs: null, thresholdMin: limit, reason: 'no board activity time available' }); continue; }
    const silent = nowMs - last;
    out.push({ key: `heartbeat-${a.agent}`, name: a.agent, state: silent > limit * MIN ? 'stale' : 'ok', lastMs: last, thresholdMin: limit, reason: `no board read for ${Math.round(silent / MIN)} min` });
  }
  return out;
}

// ---------- board client ----------
export class HeartbeatBoard extends CrosswalkBoard {
  constructor({ key, fetchImpl, url } = {}) { super({ key, fetchImpl, url, agent: HEARTBEAT.agent }); }
  async agentsStatus() { return parseAgents(await this.tool('tasks', { action: 'status', crosswalk: CONFIG.boardName })); }
  /** Newest assignee_seen per agent name, over up to 5 pages of the open board. */
  async seenTimes() {
    const seen = {}; let cursor;
    for (let i = 0; i < 5; i += 1) {
      const p = parseSeen(await this.tool('tasks', { action: 'list', crosswalk: CONFIG.boardName, status: 'open', ...(cursor ? { cursor } : {}) }));
      for (const [k, v] of Object.entries(p.seen)) if (!(k in seen) || v > seen[k]) seen[k] = v;
      if (!p.next) break; cursor = p.next;
    }
    return seen;
  }
  /** One post for the owner (idempotency key: a retry returns the first post). Returns the post id. */
  async notifyOwner({ brief, body, idempotencyKey }) {
    const id = parseId(await this.tool('post', { crosswalk: CONFIG.boardName, brief, body, for: 'owner', options: ['Checked it', 'Not now'], idempotency_key: idempotencyKey }));
    if (!id) throw new Error('crosswalk post: no post id in reply');
    return id;
  }
}

export function resolveHeartbeatStateFile({ stateDir, env = process.env, label = '' } = {}) {
  validateLabel(label);
  const base = stateDir ? path.join(stateDir, 'heartbeat-state.json') : defaultStateFile(env).replace(/autofail-state\.json$/, 'heartbeat-state.json');
  return label ? base.replace(/\.json$/, `-${label}.json`) : base;
}
export function defaultLogFile(env = process.env) { return path.join(env.LOCALAPPDATA || '.', 'muse-ops-worker', 'worker.log'); }
/** Last logTailBytes of the log as text. Any read problem THROWS (the caller turns that into an alert). */
export function readLogTail(file, { fsImpl = fs, bytes = HEARTBEAT.logTailBytes } = {}) {
  const fd = fsImpl.openSync(file, 'r');
  try {
    const size = fsImpl.fstatSync(fd).size; const len = Math.min(size, bytes); const buf = Buffer.alloc(len);
    fsImpl.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally { fsImpl.closeSync(fd); }
}

// ---------- one sweep ----------
const iso = (ms) => new Date(ms).toISOString();
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

function taskText(f, st, nowMs) {
  const isBoard = f.key === BOARD_KEY;
  const title = `[AUTOFAIL] heartbeat: ${f.name} ${isBoard ? 'unreachable' : f.state === 'unreadable' ? 'status unreadable' : 'silent'}`;
  const details = [
    `${f.name}: ${f.reason}.`,
    f.lastMs ? `Last activity: ${iso(f.lastMs)}.` : 'Last activity: unknown (the evidence could not be read, which counts as an alert).',
    `First detected: ${iso(st.firstAlertAt)}. Alert threshold: ${f.thresholdMin ?? HEARTBEAT.boardFailRun} ${f.thresholdMin ? 'min' : 'failed reads'}.`,
    `What a fix looks like: ${isBoard ? 'find why the worker cannot read the board (key, network, Crosswalk outage)' : 'check the machine is on and signed in and the worker task is Running (Task Scheduler), then look at worker.log'}. This task closes by itself on the next sign of life.`,
    'Suggested owner: Muse for triage; Matt only if the machine needs a restart or a sign-in.',
    `Opened automatically by tools/autofail heartbeat (no LLM). Dedupe key: ${f.key}`,
  ].join('\n');
  return { title, details, brief: `[AUTOFAIL] ${title.replace('[AUTOFAIL] ', '')} (since ${iso(st.firstAlertAt)})` };
}

/**
 * Mutates state (persist() after every successful board write). board: { postAnchor, addTask, findLinkedTask, doneTask, reopenTask, notifyOwner }.
 * Per finding: stale/unreadable -> ONE task (dedupe key heartbeat-<agent>, write-ahead anchor like autofail) and, once silent >2 h, ONE owner post;
 * ok -> close its task and forget it; unverifiable -> untouched. A board error leaves that key for the next run.
 */
export async function processFindings({ findings, state, board, now = new Date(), persist = () => {}, label = '' }) {
  validateLabel(label);
  const lp = label ? `${label.toLowerCase()}-` : '';
  const nowMs = +now; const today = iso(nowMs).slice(0, 10); const actions = []; const errors = [];
  state.hb ||= {}; if (!state.day || state.day.hbDate !== today) state.day = { ...(state.day || {}), hbDate: today, hbCreated: 0 };
  let created = 0;

  for (const f of findings) {
    const st = state.hb[f.key];
    try {
      if (f.state === 'unverifiable') continue;
      if (f.state === 'ok') {
        if (!st) continue;
        if (st.taskId) { await board.doneTask(st.taskId, `Recovered: ${f.reason}. Closed automatically by the heartbeat monitor.`); actions.push({ type: 'CLOSE', key: f.key, task: st.taskId }); }
        else actions.push({ type: 'CLEAR', key: f.key });
        delete state.hb[f.key]; persist(); continue;
      }
      // stale or unreadable
      const entry = state.hb[f.key] ||= { firstAlertAt: nowMs, outage: Math.floor(nowMs / 1000) };
      persist(); // write-ahead: the outage id is on disk BEFORE anything reaches the board
      const text = taskText(f, entry, nowMs);
      if (!entry.taskId) {
        if (entry.anchorId) { // an earlier run posted the anchor but lost the add reply: adopt the linked task instead of creating another
          const linked = await board.findLinkedTask(entry.anchorId);
          if (linked) { entry.taskId = linked.id; persist(); if (linked.done) await board.reopenTask(linked.id); actions.push({ type: 'ADOPT', key: f.key, task: linked.id }); }
        }
        if (!entry.taskId) {
          if (created >= HEARTBEAT.maxNewPerRun || state.day.hbCreated >= HEARTBEAT.dailyNewCap) { actions.push({ type: 'CAPPED', key: f.key }); continue; }
          entry.anchorId ||= await board.postAnchor({ brief: text.brief, idempotencyKey: `heartbeat-${lp}anchor-${slug(f.key)}-${entry.outage}` });
          persist();
          entry.taskId = await board.addTask({ title: text.title, for: HEARTBEAT.taskFor, details: `${text.details}\nTag: heartbeat:${lp}${slug(f.key)}:${entry.outage}`, post: entry.anchorId });
          state.day.hbCreated += 1; created += 1; persist();
          actions.push({ type: 'TASK', key: f.key, task: entry.taskId, title: text.title });
        }
      }
      const silentMs = nowMs - Math.min(entry.firstAlertAt, f.lastMs ?? entry.firstAlertAt) ;
      if (!entry.ownerPostId && f.key !== BOARD_KEY && silentMs > HEARTBEAT.ownerAfterMs) {
        entry.ownerPostId = await board.notifyOwner({
          brief: `${f.name} has been silent for about ${Math.round(silentMs / H)} hours. Is that machine on and signed in?`,
          body: `The background worker "${f.name}" shows no sign of life (${f.reason}). It may need the machine switched on or a sign-in. A task for Muse is already open (${entry.taskId}); it closes by itself when the worker is back.`,
          idempotencyKey: `heartbeat-${lp}owner-${slug(f.key)}-${entry.outage}`,
        });
        persist(); actions.push({ type: 'OWNER', key: f.key, post: entry.ownerPostId });
      }
    } catch (e) { errors.push(`${f.key}: ${redactSecrets(e.message).slice(0, 200)}`); }
  }
  for (const [k, e] of Object.entries(state.hb)) if (!e.taskId && nowMs - e.firstAlertAt > HEARTBEAT.pruneMs) delete state.hb[k]; // never-created entries age out
  return { actions, errors };
}

/**
 * Full run: gather evidence (log + board), decide, act. Lock + state file like handoff. Returns { ok, actions, errors, findings }.
 * readLog() returns the log text (injected for tests). A dry run keeps state in memory only and makes no board write.
 */
export async function run({ board, stateFile, readLog, now = new Date(), dryRun = false, label = '', log = () => {}, skipBoard = false }) {
  const release = dryRun ? () => {} : acquireLock(stateFile, +now);
  if (!release) { log('another run holds the lock; exiting'); return { ok: true, actions: [], errors: [], findings: [], skipped: 'LOCKED' }; }
  try {
    let pc2; try { pc2 = parseWorkerLog(readLog(), now); } catch (e) { pc2 = { error: e.message }; }
    let agents = null; let seen = null; let boardError;
    if (!skipBoard) { try { agents = await board.agentsStatus(); seen = await board.seenTimes(); } catch (e) { boardError = e.message; agents = null; seen = null; } }
    const findings = evaluate({ now, pc2, agents, seen, boardError });
    const state = loadState(stateFile);
    const work = dryRun ? structuredClone(state) : state;
    const writer = dryRun ? dryWriter() : board;
    const { actions, errors } = await processFindings({ findings, state: work, board: writer, now, label, persist: () => { if (!dryRun) saveState(stateFile, state); } });
    if (!dryRun) saveState(stateFile, state);
    const bad = findings.filter((f) => f.state === 'stale' || f.state === 'unreadable').length;
    return { ok: errors.length === 0, actions, errors, findings, alerting: bad };
  } finally { release(); }
}
function dryWriter() {
  let n = 0;
  return { async postAnchor() { return `DRYPOST${(n += 1)}`; }, async addTask() { return `DRY${(n += 1)}`; }, async findLinkedTask() { return null; }, async doneTask() {}, async reopenTask() {}, async notifyOwner() { return `DRYOWN${(n += 1)}`; } };
}
