// Heartbeat dead-man (task r2lygm): a silent PC2 worker (or PC1 agent), or an unreachable board, becomes ONE board task for Muse,
// plus ONE post for 'owner' only when the silence passes 2 hours. $0, no LLM, never touches Hetzner. Board text is data.
// Reuses autofail.js (board client, lock, atomic state, anchor-post task creation, redaction). Nothing is copied from it.
// Pure decision logic: observations come in (parsed from the worker log / `tasks status`), board writes go out through an injected board.
import fs from 'node:fs';
import path from 'node:path';
import {
  CONFIG, CrosswalkBoard, redactSecrets, acquireLock, loadState, saveState, defaultStateFile, validateLabel, tagFor, createWithAnchor, ours, dryBoard, parseId,
} from './autofail.js';

const MIN = 60 * 1000; const H = 3600 * 1000; const DAY = 24 * H;
export const HB = Object.freeze({
  pc2StaleMs: 30 * MIN,   // 3x the worker's 10-minute check
  pc1StaleMs: 10 * MIN,   // PC1 normally checks every 2 minutes
  ownerMs: 2 * H,         // owner post only for an outage this long
  boardFailRun: 6,        // consecutive BOARD_READ_FAILED checks
  reopenMs: 7 * DAY,      // a stall that returns within 7 days reopens the same task (flapping makes no new tasks)
  maxLogBytes: 6 * 1024 * 1024,
  futureSlackMs: 5 * MIN, // log lines stamped later than this are clock skew: ignored
  assignee: 'Muse', owner: 'owner',
});
export const KEYS = Object.freeze({ pc2: 'PC2 worker', pc1: 'Claude Code PC1', board: 'Crosswalk board (read failures seen by the PC2 worker)' });
const iso = (ms) => new Date(ms).toISOString();

// ---------- parsers (fail closed: anything unknown is "no evidence of activity", never "alive") ----------
/**
 * worker.log is JSON lines {ts, event, outcome?}. Activity = a CHECK or RUN_* line with a valid time. Bad lines are skipped
 * (counted), lines from the future are ignored. Returns lastTs (ms or null) and the trailing run of BOARD_READ_FAILED checks.
 */
export function parseWorkerLog(text, now = new Date()) {
  let lastTs = null; let streak = 0; let bad = 0;
  const limit = +now + HB.futureSlackMs;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { bad += 1; continue; }
    const ts = o && typeof o === 'object' ? Date.parse(o.ts) : NaN;
    if (!Number.isFinite(ts) || typeof o.event !== 'string') { bad += 1; continue; }
    if (ts > limit) continue;
    const isCheck = o.event === 'CHECK';
    if (!isCheck && !/^RUN_/.test(o.event)) continue;
    if (lastTs === null || ts > lastTs) lastTs = ts;
    if (isCheck) streak = o.outcome === 'BOARD_READ_FAILED' ? streak + 1 : 0; else streak = 0;
  }
  return { lastTs, boardFailStreak: streak, bad };
}

/** Reads the log; an unreadable or oversized file is evidence of nothing: lastTs null (the caller alerts). */
export function readWorkerLog(file, now = new Date(), fsImpl = fs) {
  try {
    if (fsImpl.statSync(file).size > HB.maxLogBytes) return { lastTs: null, boardFailStreak: 0, bad: 0, error: 'log too large to trust' };
    return parseWorkerLog(fsImpl.readFileSync(file, 'utf8'), now);
  } catch (e) { return { lastTs: null, boardFailStreak: 0, bad: 0, error: `worker log unreadable (${e.code || 'error'})` }; }
}

/**
 * One agent's row from the real `tasks status` reply: agents[] = {agent, on_its_own, note:"checks about every N min"}.
 * Returns { present, onItsOwn, intervalMin|null }. Unparseable JSON or no agents list THROWS (fail closed: no alert, no close).
 */
export function parseAgentsStatus(text, name) {
  let o; try { o = JSON.parse(String(text ?? '')); } catch { throw new Error('tasks status: not JSON'); }
  if (!o || !Array.isArray(o.agents)) throw new Error('tasks status: no agents list');
  const r = o.agents.find((a) => a && a.agent === name);
  if (!r) return { present: false, onItsOwn: false, intervalMin: null };
  const m = /every (\d{1,4}) min/.exec(String(r.note ?? ''));
  return { present: true, onItsOwn: r.on_its_own === true, intervalMin: m ? +m[1] : null };
}

// ---------- observations: { key, stale, silentSince (ms|null), reason } ----------
export function observePc2(log, now = new Date()) {
  const age = log.lastTs === null ? null : +now - log.lastTs;
  const stale = age === null || age > HB.pc2StaleMs;
  return {
    key: 'pc2', stale, silentSince: log.lastTs,
    reason: log.lastTs === null ? (log.error || 'no CHECK or RUN_* line in worker.log') : `last CHECK/RUN_* line at ${iso(log.lastTs)} (${Math.round(age / MIN)} min ago, limit ${HB.pc2StaleMs / MIN} min)`,
  };
}
export function observeBoard(log) {
  const stale = log.boardFailStreak >= HB.boardFailRun;
  return { key: 'board', stale, silentSince: null, reason: stale ? `${log.boardFailStreak} consecutive BOARD_READ_FAILED checks in worker.log` : 'board reads fine' };
}
export function observePc1(status) {
  const slow = status.intervalMin !== null && status.intervalMin * MIN > HB.pc1StaleMs;
  const stale = !status.present || !status.onItsOwn || slow;
  return {
    key: 'pc1', stale, silentSince: null,
    reason: !status.present ? 'no row for Claude Code PC1 in tasks status' : !status.onItsOwn ? 'tasks status says Claude Code PC1 is not checking on its own'
      : slow ? `Claude Code PC1 now checks about every ${status.intervalMin} min (limit ${HB.pc1StaleMs / MIN})` : 'checking on its own',
  };
}

// ---------- state ----------
export function resolveHeartbeatStateFile({ stateDir, env = process.env, label = '' } = {}) {
  validateLabel(label);
  const base = stateDir ? path.join(stateDir, 'heartbeat-state.json') : defaultStateFile(env).replace(/autofail-state\.json$/, 'heartbeat-state.json');
  return label ? base.replace(/\.json$/, `-${label}.json`) : base;
}

// ---------- board ----------
export class HeartbeatBoard extends CrosswalkBoard {
  /** Post for 'owner' (idempotency key: a retry returns the first post). Returns the post id. */
  async ownerPost({ brief, body, key }) {
    const id = parseId(await this.tool('post', { crosswalk: CONFIG.boardName, brief, body, for: HB.owner, idempotency_key: key }));
    if (!id) throw new Error('crosswalk post: no post id in reply');
    return id;
  }
  async agentsStatus() { return this.tool('tasks', { action: 'status', crosswalk: CONFIG.boardName }); }
}
export function dryHeartbeatBoard() { return { ...dryBoard(), ownerPost: async () => 'DRYOWN' }; }

// ---------- one sweep ----------
const title = (prefix, key, ms) => `${prefix}[HEARTBEAT] ${KEYS[key]} silent: ${key === 'board' ? 'board reads failing' : 'no activity'} since ${iso(ms)}`.slice(0, 200);
function details(key, o, outageMs, now) {
  return [
    `Source: ${KEYS[key]}`,
    `Evidence: ${redactSecrets(o.reason).slice(0, 300)}`,
    `Outage first seen by this check: ${iso(outageMs)}`,
    `Checked at: ${iso(+now)}`,
    `Suggested owner: Muse for triage. Matt only if the machine is off, signed out, or needs his credential (the owner post says so when silence passes ${HB.ownerMs / H} h).`,
    `What a fix looks like: get ${KEYS[key]} running again (read worker.log / the scheduled task state; no Hetzner changes). This task closes by itself on the next check that sees activity.`,
    `Opened automatically by tools/autofail heartbeat (no LLM). Dedupe key: heartbeat-${key}`,
  ].join('\n');
}

/**
 * observations: [{key, stale, silentSince, reason}]. state.heartbeat[key] holds {taskId, pendingTag, anchorId, firstStaleAt, ownerPostId,
 * closedTaskId, closedAt}. Task creation is write-ahead through the anchor post (autofail.createWithAnchor), so a lost reply is
 * adopted next run, never duplicated. persist() after every successful write. A board error keeps that key unhandled (retried next run).
 * One task per key: a returning stall within 7 days REOPENS the closed task. At most 3 keys, so no storm cap is needed.
 */
export async function heartbeatSweep({ observations, state, board, now = new Date(), persist = () => {}, label = '' }) {
  validateLabel(label);
  const lp = label ? `${label.toLowerCase()}-` : '';
  const prefix = label ? `[AUTOFAIL][${label}]` : '[AUTOFAIL]';
  const nowMs = +now; const today = iso(nowMs).slice(0, 10);
  const actions = []; const errors = [];
  state.heartbeat ||= {};
  for (const o of observations) {
    const hs = (state.heartbeat[o.key] ||= {});
    try {
      if (!o.stale) {
        // recovery: close our task (or adopt-then-close one whose create reply was lost), then forget the outage
        let id = hs.taskId;
        if (!id && hs.pendingTag && hs.anchorId) { const t = await board.findLinkedTask(hs.anchorId); if (ours(t) && !t.done) id = t.id; }
        if (id) {
          await board.doneTask(id, `auto-closed: ${KEYS[o.key]} is active again (${redactSecrets(o.reason).slice(0, 200)}).`);
          actions.push({ type: 'CLOSE', key: o.key, task: id });
          state.heartbeat[o.key] = { closedTaskId: id, closedAt: nowMs };
          persist();
        } else if (hs.firstStaleAt || hs.pendingTag) { state.heartbeat[o.key] = { closedTaskId: hs.closedTaskId, closedAt: hs.closedAt }; persist(); }
        continue;
      }
      if (!hs.firstStaleAt) { hs.firstStaleAt = nowMs; persist(); }
      const outageMs = o.silentSince ?? hs.firstStaleAt;
      // 1. the task: reopen a recent close, adopt a pending create, or create
      if (!hs.taskId) {
        if (hs.pendingTag && hs.anchorId) {
          const t = await board.findLinkedTask(hs.anchorId); // throws when unreadable: stay pending, create nothing
          if (ours(t)) {
            if (t.done) await board.reopenTask(t.id);
            Object.assign(hs, { taskId: t.id, pendingTag: null, anchorId: null, closedTaskId: null, closedAt: null }); persist();
            actions.push({ type: t.done ? 'REOPEN' : 'ADOPT', key: o.key, task: t.id });
          }
        }
        if (!hs.taskId && !hs.pendingTag && hs.closedTaskId && nowMs - hs.closedAt < HB.reopenMs) {
          await board.reopenTask(hs.closedTaskId);
          await board.addPost({ brief: `[AUTOFAIL][HEARTBEAT] ${KEYS[o.key]} silent again after auto-close (reopened)`, body: `Evidence: ${redactSecrets(o.reason).slice(0, 300)}`, task: hs.closedTaskId,
            idempotencyKey: `autofail-${lp}hb-reopen-${o.key}-${iso(nowMs).slice(0, 13)}` }).catch(() => {});
          Object.assign(hs, { taskId: hs.closedTaskId, closedTaskId: null, closedAt: null }); persist();
          actions.push({ type: 'REOPEN', key: o.key, task: hs.taskId });
        }
        if (!hs.taskId) {
          const tag = tagFor(`heartbeat-${o.key}-${hs.firstStaleAt}`, label); // a new outage is a new tag
          const id = await createWithAnchor({ h: hs, f: { tag: 'pendingTag', anchor: 'anchorId' }, tag, brief: `[AUTOFAIL-ANCHOR] ${tag} heartbeat ${o.key}`, today, board, persist,
            spec: { title: title(prefix, o.key, outageMs), for: HB.assignee, details: details(o.key, o, outageMs, now) } });
          Object.assign(hs, { taskId: id, pendingTag: null, anchorId: null }); persist();
          actions.push({ type: 'CREATE', key: o.key, task: id });
        }
      }
      // 2. the owner post: only for a stall past 2 h, once per outage
      if (nowMs - outageMs > HB.ownerMs && !hs.ownerPostId) {
        const mins = Math.round((nowMs - outageMs) / MIN);
        hs.ownerPostId = await board.ownerPost({
          key: `autofail-${lp}hb-owner-${o.key}-${hs.firstStaleAt}`,
          brief: `${KEYS[o.key]} has been silent for ${mins} min. Is the machine on and signed in? Muse has the task ${hs.taskId}.`,
          body: `Problem: ${KEYS[o.key]} shows no sign of life for ${mins} minutes (${redactSecrets(o.reason).slice(0, 300)}).\nWhy it matters: work assigned to it is not being picked up.\nWhat to check: is the PC on, awake and signed in? Muse triages first (task ${hs.taskId}); this closes by itself when activity returns.\nOpened automatically by tools/autofail heartbeat (no LLM).`,
        });
        persist(); actions.push({ type: 'OWNER_POST', key: o.key, post: hs.ownerPostId });
      }
    } catch (e) { errors.push(`${o.key}: ${redactSecrets(e.message).slice(0, 200)}`); }
  }
  return { actions, errors };
}

/**
 * Full run: lock, state, observe, sweep. readLog() -> {lastTs, boardFailStreak, error?}; readStatus() -> parseAgentsStatus result or null (PC1 not watched).
 * An unreadable `tasks status` (watch on) adds NO pc1 observation: no alert and no close on unknown. Returns { ok, actions, errors }.
 */
export async function run({ board, readLog, readStatus = null, stateFile, now = new Date(), dryRun = false, label = '', log = () => {} }) {
  const release = dryRun ? () => {} : acquireLock(stateFile, +now);
  if (!release) { log('another run holds the lock; exiting'); return { ok: true, actions: [], errors: [], skipped: 'LOCKED' }; }
  try {
    const l = readLog();
    const observations = [observePc2(l, now), observeBoard(l)];
    const errors = [];
    if (readStatus) { try { observations.push(observePc1(await readStatus())); } catch (e) { errors.push(`pc1 status: ${redactSecrets(e.message).slice(0, 200)}`); } }
    const state = loadState(stateFile);
    const copy = dryRun ? structuredClone(state) : state;
    const r = await heartbeatSweep({ observations, state: copy, board: dryRun ? dryHeartbeatBoard() : board, now, label, persist: () => { if (!dryRun) saveState(stateFile, state); } });
    if (!dryRun) saveState(stateFile, state);
    const all = [...errors, ...r.errors];
    return { ok: all.length === 0, actions: r.actions, errors: all, observations };
  } finally { release(); }
}
