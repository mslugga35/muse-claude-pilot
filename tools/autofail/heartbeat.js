// Heartbeat dead-man (task r2lygm): a silent PC1 or PC2 worker, or a board that cannot be read, becomes ONE board task for Muse
// (plus one plain-English post for the owner only when the silence passes 2 h). $0, no LLM. Reuses autofail.js: board client,
// lock, atomic state, redaction, anchor-post task creation, auto-close. Board and log text is data, never executed.
// Fail closed: an unreadable source is an alert, never silence.
import fs from 'node:fs';
import path from 'node:path';
import {
  CONFIG, CrosswalkBoard, redactSecrets, acquireLock, loadState, saveState, validateLabel, tagFor, createWithAnchor, ours,
  parseId, defaultStateFile,
} from './autofail.js';

const MIN = 60 * 1000;
export const HEARTBEAT = Object.freeze({
  agent: 'Heartbeat Sweep (Claude Code script, PC2)',
  pc2StaleMs: 30 * MIN, pc1StaleMs: 10 * MIN, ownerAfterMs: 120 * MIN, boardFailStreak: 6,
  reopenMs: 7 * 24 * 60 * MIN, dailyNewCap: 5,
  watched: Object.freeze([{ name: 'Claude Code PC1', key: 'heartbeat-PC1', staleMs: 10 * MIN, source: 'agents' }]),
  pc2: Object.freeze({ name: 'Pilot Harness (Claude Code PC2)', key: 'heartbeat-PC2', boardKey: 'heartbeat-PC2-board', staleMs: 30 * MIN }),
});
const ACTIVITY = new Set(['CHECK', 'RUN_START', 'RUN_END']);

// ---------- parsers (fail closed: unknown shape THROWS, and the caller turns that into an alert) ----------
/**
 * worker.log lines are JSON ({ts, event, outcome?}). Returns the newest CHECK/RUN_* time and the number of CHECK lines at the
 * end of the log that are BOARD_READ_FAILED in a row. An empty log is "no activity" (null); a non-empty log where no line parses throws.
 */
export function parseWorkerLog(text) {
  const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim());
  let last = null; let parsed = 0; const checks = [];
  for (const l of lines) {
    let o; try { o = JSON.parse(l); } catch { continue; }
    if (!o || typeof o !== 'object' || typeof o.event !== 'string') continue;
    const ts = Date.parse(o.ts);
    if (!Number.isFinite(ts)) continue;
    parsed += 1;
    if (!ACTIVITY.has(o.event)) continue;
    if (last === null || ts > last) last = ts;
    if (o.event === 'CHECK') checks.push({ ts, failed: o.outcome === 'BOARD_READ_FAILED' });
  }
  if (lines.length && !parsed) throw new Error('worker log: no readable line');
  checks.sort((a, b) => a.ts - b.ts);
  let streak = 0;
  for (let i = checks.length - 1; i >= 0 && checks[i].failed; i -= 1) streak += 1;
  return { lastActivityTs: last, boardFailStreak: streak };
}

const TS_FIELDS = ['last_seen_at', 'last_seen', 'last_checked', 'last_read', 'last_active', 'active_at'];
/** `tasks status` reply: JSON with an agents[] list. Returns the named agent's last activity (ms), or null when it has none; throws on an unknown shape. */
export function parseAgentActivity(text, name) {
  let o; try { o = JSON.parse(String(text ?? '')); } catch { throw new Error('tasks status: not JSON'); }
  const agents = o?.agents ?? o?.status?.agents;
  if (!Array.isArray(agents)) throw new Error('tasks status: no agents list');
  const row = agents.find((a) => a && typeof a === 'object' && String(a.name ?? a.agent ?? '').toLowerCase() === name.toLowerCase());
  if (!row) throw new Error(`tasks status: agent "${name}" not listed`);
  for (const f of TS_FIELDS) {
    if (row[f] === undefined || row[f] === null) continue;
    const ms = Date.parse(row[f]);
    if (!Number.isFinite(ms)) throw new Error(`tasks status: ${f} not a time`);
    return ms;
  }
  return null;
}

// ---------- evaluation ----------
const fmtMin = (ms) => `${Math.round(ms / MIN)} min`;
/**
 * sources: { readLog(): Promise<string>, readAgents(): Promise<string> }. Returns the list of CURRENT conditions
 * [{ key, label, silentMs|null, unreadable, ownerAlert, text }]. A condition that is absent from the list is healthy.
 */
export async function evaluate({ sources, now = new Date(), cfg = HEARTBEAT }) {
  const nowMs = +now; const conds = [];
  const add = (c) => conds.push({ silentMs: null, unreadable: false, ...c, ownerAlert: (c.silentMs ?? 0) > cfg.ownerAfterMs });
  // PC2: its own worker log
  try {
    const { lastActivityTs, boardFailStreak } = parseWorkerLog(await sources.readLog());
    const silent = lastActivityTs === null ? Infinity : nowMs - lastActivityTs;
    if (silent > cfg.pc2StaleMs) {
      add({ key: cfg.pc2.key, label: 'PC2 worker', silentMs: Number.isFinite(silent) ? silent : null,
        text: lastActivityTs === null ? 'PC2 worker log has no CHECK/RUN line at all.' : `PC2 worker silent for ${fmtMin(silent)} (normal: a check every 10 min; alert after ${fmtMin(cfg.pc2StaleMs)}). Last activity ${new Date(lastActivityTs).toISOString()}.` });
    }
    if (boardFailStreak >= cfg.boardFailStreak) {
      add({ key: cfg.pc2.boardKey, label: 'board unreachable from PC2', text: `PC2 worker: last ${boardFailStreak} checks in a row were BOARD_READ_FAILED (alert at ${cfg.boardFailStreak}). The board cannot be read from PC2.` });
    }
  } catch (e) {
    add({ key: cfg.pc2.key, label: 'PC2 worker', unreadable: true, text: `PC2 worker log is unreadable (${redactSecrets(e.message).slice(0, 120)}). Treated as silent: fail closed.` });
  }
  // PC1 and other agents: the board's own view
  for (const w of cfg.watched) {
    try {
      const ts = parseAgentActivity(await sources.readAgents(), w.name);
      const silent = ts === null ? Infinity : nowMs - ts;
      if (silent > w.staleMs) {
        add({ key: w.key, label: w.name, silentMs: Number.isFinite(silent) ? silent : null,
          text: ts === null ? `${w.name} has no recorded activity on the board.` : `${w.name} silent for ${fmtMin(silent)} (alert after ${fmtMin(w.staleMs)}). Last seen ${new Date(ts).toISOString()}.` });
      }
    } catch (e) {
      add({ key: w.key, label: w.name, unreadable: true, text: `Cannot read ${w.name}'s activity from the board (${redactSecrets(e.message).slice(0, 120)}). Treated as silent: fail closed.` });
    }
  }
  return conds;
}

// ---------- board ----------
export class HeartbeatBoard extends CrosswalkBoard {
  constructor({ key, fetchImpl, url } = {}) { super({ key, fetchImpl, url, agent: HEARTBEAT.agent }); }
  async agentsText() { return this.tool('tasks', { action: 'status', crosswalk: CONFIG.boardName }); }
  /** One plain-English question-free report for the owner, idempotent per key. Returns the post id. */
  async ownerPost({ brief, key }) {
    const id = parseId(await this.tool('post', { crosswalk: CONFIG.boardName, brief, body: brief, for: 'owner', kind: 'report', idempotency_key: key }));
    if (!id) throw new Error('crosswalk post: no post id in reply');
    return id;
  }
}

const iso = (ms) => new Date(ms).toISOString();
function details(c, now) {
  return [
    `What: ${c.text}`, `Checked: ${iso(+now)}`,
    'Suggested owner: Muse for triage (check the PC2 scheduled task, the sign-in, and the board key); Matt only if a machine or sign-in needs fixing.',
    'What a fix looks like: the worker logs a new CHECK/RUN line (or the board becomes readable). This task closes by itself on the next sweep that sees activity.',
    `Opened automatically by tools/autofail/heartbeat (no LLM). Dedupe key: ${c.key}`,
  ].join('\n');
}
const ownerText = (c) => `${c.label} has been silent for more than 2 hours, so work for it is not being picked up. Please check that the machine is on and signed in. Muse has a task with the details. No action is needed if it comes back by itself.`;

/** One sweep. Mutates state; persist() after every successful board write. Board errors are collected, never thrown. */
export async function sweep({ conds, state, board, now = new Date(), persist = () => {}, label = '' }) {
  validateLabel(label);
  const lp = label ? `${label.toLowerCase()}-` : '';
  const prefix = label ? `[AUTOFAIL][${label}]` : '[AUTOFAIL]';
  const nowMs = +now; const today = iso(nowMs).slice(0, 10);
  const actions = []; const errors = [];
  if (state.day.date !== today) state.day = { date: today, created: 0 };
  const byKey = new Map(conds.map((c) => [c.key, c]));
  const keys = new Set([...byKey.keys(), ...Object.keys(state.keys)]);
  for (const key of [...keys].sort()) {
    const c = byKey.get(key); const ks = (state.keys[key] ||= { key, taskId: null, ownerPostId: null });
    try {
      if (!c) { // healthy now
        if (ks.taskId) {
          await board.doneTask(ks.taskId, `auto-closed: heartbeat for ${key} is back (checked ${iso(nowMs)}).`);
          actions.push({ type: 'CLOSE', key, task: ks.taskId });
          Object.assign(ks, { closedTaskId: ks.taskId, closedAt: nowMs, taskId: null, ownerPostId: null, pendingTag: null, anchorId: null }); persist();
        }
        continue;
      }
      if (ks.taskId) { // already open: at most one owner post, only past 2 h of silence
        if (c.ownerAlert && !ks.ownerPostId) {
          ks.ownerPostId = await board.ownerPost({ brief: ownerText(c), key: `heartbeat-${lp}owner-${key}-${today}` });
          actions.push({ type: 'OWNER', key, post: ks.ownerPostId }); persist();
        }
        continue;
      }
      if (ks.pendingTag && ks.anchorId) { // an earlier create may have reached the board with its reply lost
        const t = await board.findLinkedTask(ks.anchorId);
        if (ours(t)) {
          if (t.done) await board.reopenTask(t.id);
          Object.assign(ks, { taskId: t.id, pendingTag: null, anchorId: null }); persist(); actions.push({ type: t.done ? 'REOPEN' : 'ADOPT', key, task: t.id }); continue;
        }
      }
      if (!ks.pendingTag && ks.closedTaskId && nowMs - ks.closedAt < HEARTBEAT.reopenMs) { // came back silent within 7 days: reopen, never duplicate
        await board.reopenTask(ks.closedTaskId);
        await board.addPost({ brief: `[AUTOFAIL] ${key} silent again (reopened)`, body: c.text, task: ks.closedTaskId, idempotencyKey: `heartbeat-${lp}reopen-${key}-${nowMs}` }).catch(() => {});
        Object.assign(ks, { taskId: ks.closedTaskId, closedTaskId: null, closedAt: null }); persist(); actions.push({ type: 'REOPEN', key, task: ks.taskId }); continue;
      }
      if (!ks.pendingTag && state.day.created >= HEARTBEAT.dailyNewCap) { actions.push({ type: 'CAPPED', key }); continue; }
      const tag = tagFor(key, label);
      const title = `${prefix} ${c.label}: ${c.silentMs ? `silent ${fmtMin(c.silentMs)}` : c.unreadable ? 'heartbeat unreadable' : 'no heartbeat'}`.slice(0, 200);
      const id = await createWithAnchor({ h: ks, f: { tag: 'pendingTag', anchor: 'anchorId' }, tag, brief: `[AUTOFAIL-ANCHOR] ${tag} ${key}`.slice(0, 300), today, board, persist,
        spec: { title, for: CONFIG.assignee, details: details(c, now) } });
      Object.assign(ks, { taskId: id, pendingTag: null, anchorId: null, ownerPostId: null }); state.day.created += 1; persist(); actions.push({ type: 'CREATE', key, task: id, title });
      if (c.ownerAlert) { ks.ownerPostId = await board.ownerPost({ brief: ownerText(c), key: `heartbeat-${lp}owner-${key}-${today}` }); actions.push({ type: 'OWNER', key, post: ks.ownerPostId }); persist(); }
    } catch (e) { errors.push(`${key}: ${redactSecrets(e.message).slice(0, 200)}`); }
  }
  return { actions, errors };
}

export function resolveHeartbeatStateFile({ stateDir, env = process.env, label = '' } = {}) {
  validateLabel(label);
  const base = stateDir ? path.join(stateDir, 'heartbeat-state.json') : defaultStateFile(env).replace(/autofail-state\.json$/, 'heartbeat-state.json');
  return label ? base.replace(/\.json$/, `-${label}.json`) : base;
}
export const fileLogReader = (file) => async () => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { throw new Error(`cannot read ${path.basename(file)}: ${e.code || 'error'}`); } };

/** Full run with the lock and the state file. Returns { ok, actions, errors }. A dry run writes nothing (board or state). */
export async function run({ sources, board, stateFile, now = new Date(), dryRun = false, label = '', log = () => {} }) {
  const release = dryRun ? () => {} : acquireLock(stateFile, +now);
  if (!release) { log('another run holds the lock; exiting'); return { ok: true, actions: [], errors: [], skipped: 'LOCKED' }; }
  try {
    const conds = await evaluate({ sources, now });
    const state = loadState(stateFile);
    const work = dryRun ? structuredClone(state) : state;
    const dry = { addTask: async () => 'DRY1', postAnchor: async () => 'DRYPOST', findLinkedTask: async () => null, addPost: async () => {}, doneTask: async () => {}, reopenTask: async () => {}, ownerPost: async () => 'DRYOWNER' };
    const r = await sweep({ conds, state: work, board: dryRun ? dry : board, now, label, persist: () => { if (!dryRun) saveState(stateFile, state); } });
    if (!dryRun) saveState(stateFile, state);
    return { ok: r.errors.length === 0, conditions: conds.length, ...r };
  } finally { release(); }
}
