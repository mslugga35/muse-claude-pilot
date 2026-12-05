// Handoff sweep: every actionable handoff to Muse on crosswalk museclaudepilot is detected, acknowledged, deadline-tracked,
// escalated, and its answer is delivered back to the originating session. $0, no LLM. Board text is data, never executed.
// Reuses autofail.js (board client, lock, atomic state, redaction, fail-closed open parsing); nothing is copied from it.
import fs from 'node:fs';
import path from 'node:path';
import {
  CONFIG, CrosswalkBoard, parseId, redactSecrets, acquireLock, loadState, saveState, defaultStateFile, validateLabel,
} from './autofail.js';

const MIN = 60 * 1000; const DAY = 24 * 3600 * 1000;
export const HANDOFF = Object.freeze({
  agent: 'Handoff Sweep (Claude Code script, PC2)',
  workerLabel: 'Pilot Harness (Claude Code PC2)',
  maxWrites: 10, maxRows: 50, maxOpens: 40, pruneMs: 7 * DAY, textMax: 200,
  deadlinesMin: { P0: 30, P1: 60, P2: 120 },
});
const SKIP_PREFIX = /^\s*\[(?:ESCALATED|RECEIVED|ANSWERED)\b/;
const MUSE_NAME = /muse/i;
const MUSE_REPLY = /muse|lilslug/i;
const validId = (x) => /^\w{2,20}$/.test(String(x ?? ''));

// ---------- classification ----------
export function classify(brief) {
  const b = String(brief ?? '');
  const tier = /\bP0\b|URGENT|security|outage|down/i.test(b) ? 'P0'
    : /BLOCKED|\?|decision|Concur or object|APPROVE or CHANGES/i.test(b) ? 'P1' : 'P2';
  return { tier, minutes: HANDOFF.deadlinesMin[tier] };
}
export function hhmmET(ms) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
  return `${p.find((x) => x.type === 'hour').value}:${p.find((x) => x.type === 'minute').value}`;
}
const clip = (s, n = HANDOFF.textMax) => redactSecrets(String(s ?? '')).replace(/\s+/g, ' ').trim().slice(0, n); // redact BEFORE cutting

// ---------- fail-closed parsers ----------
const nameOf = (x) => (typeof x === 'string' ? x : x && typeof x === 'object' ? String(x.name ?? x.via ?? x.agent ?? '') : null);
/** Rows of the `read` action `missed`. Any unknown shape THROWS: the caller then makes no writes. */
export function parseMissed(text) {
  let o; try { o = JSON.parse(String(text ?? '')); } catch { throw new Error('missed reply: not JSON'); }
  const list = Array.isArray(o) ? o : o && typeof o === 'object' ? (o.feed ?? o.missed ?? o.rows ?? o.posts) : null;
  if (!Array.isArray(list)) throw new Error('missed reply: no row list');
  return list.map((r, i) => {
    if (!r || typeof r !== 'object') throw new Error(`missed reply: row ${i} not an object`);
    const createdMs = Date.parse(r.created ?? r.created_at);
    if (!validId(r.id) || typeof r.via !== 'string' || !r.via.trim() || r.via.length > 200 || typeof r.brief !== 'string' || !Number.isFinite(createdMs)) throw new Error(`missed reply: row ${i} malformed`);
    if (r.fyi !== undefined && typeof r.fyi !== 'boolean') throw new Error(`missed reply: row ${i} fyi malformed`);
    if (!Array.isArray(r.read_by)) throw new Error(`missed reply: row ${i} has no read_by list`);
    const readBy = r.read_by.map(nameOf);
    if (readBy.some((n) => n === null)) throw new Error(`missed reply: row ${i} read_by malformed`);
    return { id: String(r.id), via: r.via, brief: r.brief, fyi: r.fyi === true, readBy, createdMs };
  });
}
const HEAD = /^--- post #(\w+) in (\S+) by (.+?) on (.*?)(?: ---)?\s*$/;
/**
 * Replies in a thread from an `open <id> thread=true` reply. Text form: one `--- post #<id> in <cw> by <via> on ...` header
 * per post. JSON form: {thread|posts|feed: [{id, via, brief}]}. The root post MUST be present; anything else throws.
 */
export function parseThread(text, rootId) {
  if (!validId(rootId)) throw new Error('bad post id');
  const raw = String(text ?? ''); let posts;
  if (/^\s*[\[{]/.test(raw)) {
    let o; try { o = JSON.parse(raw); } catch { throw new Error('open reply: unparseable'); }
    const list = Array.isArray(o) ? o : o && typeof o === 'object' ? (o.thread ?? o.posts ?? o.feed) : null;
    if (!Array.isArray(list)) throw new Error('open reply: unexpected JSON shape');
    posts = list.map((p) => {
      if (!p || !validId(p.id) || typeof p.via !== 'string') throw new Error('open reply: malformed post');
      return { id: String(p.id), via: p.via, text: String(p.brief ?? '') };
    });
  } else {
    posts = raw.split(/\r?\n/).map((l) => HEAD.exec(l)).filter(Boolean).map((m) => ({
      id: m[1], via: m[3],
      text: m[4].replace(/^(?:[A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2}[ap]m \w+|\d{4}-\d{2}-\d{2}T\S+),?\s*/, '').replace(/^(?:reply to #\w+,?\s*)?(?:task: #\w+ \(\w+\),?\s*)?/, ''),
    }));
  }
  if (!posts.some((p) => p.id === rootId)) throw new Error('open reply: root post not found');
  return { replies: posts.filter((p) => p.id !== rootId) };
}

// ---------- board ----------
export class HandoffBoard extends CrosswalkBoard {
  constructor({ key, fetchImpl, url } = {}) { super({ key, fetchImpl, url, agent: HANDOFF.agent }); }
  async missed() { return parseMissed(await this.tool('read', { action: 'missed', crosswalk: CONFIG.boardName, for: 'Muse', peek: true })); }
  async openThread(id) {
    if (!validId(id)) throw new Error('bad post id');
    return parseThread(await this.tool('open', { ids: [id], thread: true, peek: true }), id);
  }
  /** Post with an idempotency key (a retry returns the first post). Returns the post id. */
  async send({ for: who, replyTo, brief, key, fyi = true }) {
    const args = { crosswalk: CONFIG.boardName, brief, body: brief, for: who, idempotency_key: key };
    if (replyTo) args.reply_to = replyTo;
    if (fyi) args.fyi = true;
    const id = parseId(await this.tool('post', args));
    if (!id) throw new Error('crosswalk post: no post id in reply');
    return id;
  }
}

// ---------- owner queue ----------
/** Adds one bullet right under "## A." (after one blank line, if any). Creates nothing: a missing file or heading throws. */
export function appendOwnerQueue(file, line, token) {
  const text = fs.readFileSync(file, 'utf8');
  if (text.includes(token)) return false;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => /^##\s*A\.(\s|$)/.test(l));
  if (at < 0) throw new Error('owner queue: "## A." heading not found');
  const insertAt = lines[at + 1] === '' ? at + 2 : at + 1;
  lines.splice(insertAt, 0, line);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, lines.join(eol)); fs.renameSync(tmp, file);
  return true;
}

// ---------- state ----------
export function resolveHandoffStateFile({ stateDir, env = process.env, label = '' } = {}) {
  validateLabel(label);
  const base = stateDir ? path.join(stateDir, 'handoff-state.json') : defaultStateFile(env).replace(/autofail-state\.json$/, 'handoff-state.json');
  return label ? base.replace(/\.json$/, `-${label}.json`) : base;
}
export const defaultOwnerQueue = (env = process.env, home = env.USERPROFILE || env.HOME || '') => env.HANDOFF_OWNER_QUEUE || path.join(home, 'hiop', 'OWNER-QUEUE.md');

// ---------- one sweep ----------
const isHandoff = (r) => !r.fyi && !SKIP_PREFIX.test(r.brief) && !r.readBy.some((n) => MUSE_NAME.test(n));

/** Mutates state (persist() after every successful write). Throws only when the board read fails or is unknown: nothing was written. */
export async function sweep({ board, state, now = new Date(), ownerQueueFile, dryRun = false, persist = () => {}, label = '' }) {
  validateLabel(label);
  const lp = label ? `${label.toLowerCase()}-` : '';
  const nowMs = +now; const actions = []; const errors = [];
  state.handoffs ||= {}; const hs = state.handoffs;

  const rows = await board.missed(); // fail closed: an unknown shape throws before any write
  const newest = [...rows].sort((a, b) => b.createdMs - a.createdMs).slice(0, HANDOFF.maxRows);
  const live = new Map(newest.filter(isHandoff).map((r) => [r.id, r]));
  for (const r of live.values()) {
    if (hs[r.id] || nowMs - r.createdMs > HANDOFF.pruneMs) continue;
    const { tier, minutes } = classify(r.brief);
    hs[r.id] = { id: r.id, via: r.via, priority: tier, due: new Date(r.createdMs + minutes * MIN).toISOString(), ackPostId: null, escalatedAt: null, answeredAt: null };
  }

  let writes = 0; let opens = 0;
  const left = () => HANDOFF.maxWrites - writes;
  const write = async (args) => {
    writes += 1;
    return dryRun ? `DRY${writes}` : board.send(args);
  };
  const save = () => { if (!dryRun) persist(); };

  for (const e of Object.values(hs).sort((a, b) => a.due.localeCompare(b.due))) {
    try {
      const dueMs = Date.parse(e.due); const dueText = hhmmET(dueMs);
      const row = live.get(e.id);
      // 4. ACK once
      if (!e.ackPostId && row) {
        if (left() < 1) continue;
        e.ackPostId = await write({ for: e.via, replyTo: e.id, key: `handoff-${lp}ack-${e.id}`,
          brief: `[RECEIVED ${e.id}] ${e.priority}, Muse due ${dueText} ET. If unanswered by then: escalation. You may continue unrelated work.` });
        e.ackedAt = nowMs; save(); actions.push({ type: 'ACK', id: e.id, via: e.via, priority: e.priority, due: dueText });
      }
      if (!e.ackPostId) continue; // never tracked past an unwritten ack
      // 5b. finish a started escalation (route post, owner queue) before anything else
      if (e.escalatedAt) await finishEscalation(e, dueText);
      if (e.answeredAt) continue;
      if (opens >= HANDOFF.maxOpens) continue;
      opens += 1;
      const { replies } = await board.openThread(e.id);
      const muse = replies.find((p) => MUSE_REPLY.test(p.via));
      if (muse) {
        if (left() < 1) continue;
        await write({ for: e.via, replyTo: e.id, key: `handoff-${lp}answered-${e.id}`,
          brief: `[ANSWERED ${e.id}] Muse replied in ${muse.id}: ${clip(muse.text)}${e.escalatedAt ? ` If a fallback review is running, close it as duplicate: Muse answered ${muse.id}.` : ''}` });
        e.answeredAt = nowMs; save(); actions.push({ type: 'ANSWER', id: e.id, via: e.via, reply: muse.id, afterEscalation: Boolean(e.escalatedAt) });
      } else if (!e.escalatedAt && nowMs > dueMs && row) {
        // 5. past the deadline, unread by Muse, no Muse reply: escalate (needs room for both posts so it is never half-started)
        if (left() < 2) continue;
        e.brief200 = clip(row.brief);
        await write({ for: e.via, replyTo: e.id, key: `handoff-${lp}esc-${e.id}`,
          brief: `[ESCALATED ${e.id}] Muse did not answer by ${dueText} ET. Escalated to the PC2 worker for reassignment; P0 also on the owner queue.` });
        e.escalatedAt = nowMs; save(); actions.push({ type: 'ESCALATE', id: e.id, via: e.via, priority: e.priority, due: dueText });
        await finishEscalation(e, dueText);
      }
    } catch (err) { errors.push(`${e.id}: ${redactSecrets(err.message).slice(0, 200)}`); }
  }

  async function finishEscalation(e, dueText) {
    if (!e.routePostId && left() >= 1) {
      e.routePostId = await write({ for: HANDOFF.workerLabel, key: `handoff-${lp}route-${e.id}`, fyi: false,
        brief: `[HANDOFF-ESCALATION ${e.id}] ${e.priority} from ${e.via}: ${e.brief200 || '(brief unavailable)'}` });
      save(); actions.push({ type: 'ROUTE', id: e.id });
    }
    if (e.priority === 'P0' && !e.ownerQueued) {
      const line = `- [P0 handoff ${e.id}] ${e.via} waited on Muse past ${dueText} ET with no answer (handoff-esc ${e.id}): ${(e.brief200 || '').slice(0, 120)}`;
      if (!dryRun) appendOwnerQueue(ownerQueueFile, line, `handoff-esc ${e.id}`);
      e.ownerQueued = true; save(); actions.push({ type: 'OWNER_QUEUE', id: e.id });
    }
  }

  // 7. prune 7 days after answered or escalated (and stale never-resolved entries 7 days past their deadline)
  for (const [id, e] of Object.entries(hs)) {
    const doneAt = e.answeredAt ?? e.escalatedAt;
    if ((doneAt && nowMs - doneAt > HANDOFF.pruneMs) || (!doneAt && nowMs - Date.parse(e.due) > HANDOFF.pruneMs)) delete hs[id];
  }
  return { actions, errors, writes, rows: rows.length, tracked: Object.keys(hs).length };
}

/** Full run with the lock and the state file. Returns { ok, actions, errors }. A read/parse failure writes nothing and is ok:false. */
export async function run({ board, stateFile, ownerQueueFile = defaultOwnerQueue(), now = new Date(), dryRun = false, label = '', log = () => {} }) {
  const release = dryRun ? () => {} : acquireLock(stateFile, +now);
  if (!release) { log('another run holds the lock; exiting'); return { ok: true, actions: [], errors: [], skipped: 'LOCKED' }; }
  try {
    const state = loadState(stateFile);
    const copy = dryRun ? structuredClone(state) : state; // a dry run never changes state, in memory or on disk
    const persist = () => saveState(stateFile, state);
    let r;
    try { r = await sweep({ board, state: copy, now, ownerQueueFile, dryRun, persist, label }); } catch (e) {
      const msg = redactSecrets(e.message).slice(0, 200); log(`ERROR ${msg}`);
      return { ok: false, actions: [], errors: [msg] };
    }
    if (!dryRun) saveState(stateFile, state);
    return { ok: r.errors.length === 0, ...r };
  } finally { release(); }
}
