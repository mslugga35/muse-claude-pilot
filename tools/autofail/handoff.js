// Handoff sweep: every actionable handoff to Muse on crosswalk museclaudepilot is detected, acknowledged, deadline-tracked,
// escalated, and its answer is pointed back to the originating session. $0, no LLM. Board text is data, never executed.
// Reuses autofail.js (board client, lock, atomic state, redaction); nothing is copied from it.
// Attack surface is kept small on purpose: no thread parsing, no file writes outside the state file, no reply text forwarded.
import path from 'node:path';
import {
  CONFIG, CrosswalkBoard, parseId, redactSecrets, acquireLock, loadState, saveState, defaultStateFile, validateLabel,
} from './autofail.js';

const MIN = 60 * 1000; const DAY = 24 * 3600 * 1000;
export const HANDOFF = Object.freeze({
  agent: 'Handoff Sweep (Claude Code script, PC2)',
  workerLabel: 'Pilot Harness (Claude Code PC2)',
  maxWrites: 10, maxRows: 50, maxOpens: 15, reopenMs: 30 * MIN, backlogMs: DAY, pruneMs: 7 * DAY, textMax: 200,
  deadlinesMin: { P0: 30, P1: 60, P2: 120 },
});
const SKIP_PREFIX = /^\s*\[(?:ESCALATED|RECEIVED|ANSWERED|HANDOFF-POINTER|HANDOFF-ESCALATION)\b/;
const MUSE_NAME = /muse/i;
const validId = (x) => /^[a-z0-9]{4,12}$/.test(String(x ?? ''));

// ---------- text hygiene: every untrusted field passes through these before it reaches a post ----------
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
/** Control characters (CR, LF, TAB and the rest of C0/C1) become spaces. */
export const strip = (s) => String(s ?? '').replace(CONTROL, ' ');
/** Strip, redact, collapse whitespace, then cut (redact BEFORE cutting so a secret is never half-shown). */
export const clean = (s, n = HANDOFF.textMax) => redactSecrets(strip(s)).replace(/\s+/g, ' ').trim().slice(0, n);

// ---------- classification ----------
// P0 only when the brief STARTS with P0, [P0] or URGENT (a word inside the text, like "download", never counts).
export function classify(brief) {
  const b = String(brief ?? '');
  const tier = /^\s*(?:\[P0\]|P0\b|URGENT\b)/i.test(b) ? 'P0'
    : /BLOCKED|\?|decision|Concur or object|APPROVE or CHANGES/i.test(b) ? 'P1' : 'P2';
  return { tier, minutes: HANDOFF.deadlinesMin[tier] };
}
export function hhmmET(ms) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
  return `${p.find((x) => x.type === 'hour').value}:${p.find((x) => x.type === 'minute').value}`;
}

// ---------- fail-closed parsers ----------
const nameOf = (x) => (typeof x === 'string' ? x : Array.isArray(x) && typeof x[0] === 'string' ? x[0] : null); // read_by items are [name, isoTime] pairs
/** Rows of the `read` action `missed` ({kind:"unread_for", rows:[...]}). Any unknown shape THROWS: the caller then makes no writes. */
export function parseMissed(text) {
  let o; try { o = JSON.parse(String(text ?? '')); } catch { throw new Error('missed reply: not JSON'); }
  if (!o || typeof o !== 'object' || Array.isArray(o) || !Array.isArray(o.rows)) throw new Error('missed reply: no rows list');
  return o.rows.map((r, i) => {
    if (!r || typeof r !== 'object') throw new Error(`missed reply: row ${i} not an object`);
    if (!validId(r.id) || typeof r.via !== 'string' || !strip(r.via).trim() || r.via.length > 200 || typeof r.brief !== 'string'
      || typeof r.crosswalk !== 'string' || !/^[\w-]{1,40}$/.test(r.crosswalk)) throw new Error(`missed reply: row ${i} malformed`);
    if (typeof r.when !== 'string' || (r.age_days !== undefined && !Number.isFinite(r.age_days))) throw new Error(`missed reply: row ${i} has no usable time`);
    if (r.fyi !== undefined && typeof r.fyi !== 'boolean') throw new Error(`missed reply: row ${i} fyi malformed`);
    if (r.read_by !== undefined && !Array.isArray(r.read_by)) throw new Error(`missed reply: row ${i} read_by malformed`);
    const readBy = (r.read_by ?? []).map(nameOf);
    if (readBy.some((n) => n === null)) throw new Error(`missed reply: row ${i} read_by malformed`);
    return { id: r.id, via: strip(r.via).trim(), brief: strip(r.brief), crosswalk: r.crosswalk, fyi: r.fyi === true, readBy, when: strip(r.when), ageDays: r.age_days ?? null };
  });
}

// ET wall clock -> UTC ms (DST aware)
const ET = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
const etOffset = (ms) => { const p = Object.fromEntries(ET.formatToParts(new Date(ms)).map((x) => [x.type, +x.value])); return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(ms / 60000) * 60000; };
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** "Today, Fri, Dec 4, 5:42pm EST" / "Thu, Dec 3, 8:54pm EST" -> UTC ms, or null when it does not parse. */
export function parseWhen(when, now = new Date()) {
  const m = /(?:^|,\s*)([A-Z][a-z]{2}) (\d{1,2}), (\d{1,2}):(\d{2})\s*([ap]m)\b/i.exec(String(when ?? ''));
  const mon = m ? MONTHS.indexOf(m[1].toLowerCase()) : -1;
  if (!m || mon < 0) return null;
  const h = (+m[3] % 12) + (m[5].toLowerCase() === 'pm' ? 12 : 0);
  if (+m[3] < 1 || +m[3] > 12 || +m[4] > 59 || +m[2] < 1 || +m[2] > 31) return null;
  const year = +new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric' }).format(now);
  const wall = (y) => { const t = Date.UTC(y, mon, +m[2], h, +m[4]); const u1 = t - etOffset(t); return t - etOffset(u1); };
  let ms = wall(year);
  if (ms > +now + DAY) ms = wall(year - 1);
  return ms;
}

const FIRST = /^--- post #([a-z0-9]{4,12}) in \S+ by .* ---\s*$/;
/**
 * Answer status from `open <id>` (thread=false). Line 1 must be this post's header. The server's own line
 *   `handoff for Muse: ...; reply: <none|...>`
 * must be one of lines 2-5 and start with exactly `handoff for Muse:` (the first such line wins; body text is never read).
 * `reply: none` = unanswered; any other value = answered, with a reply post id when one is present.
 * A missing header, id mismatch, missing line or missing `reply:` THROWS (fail closed: no write).
 */
export function parseOpen(text, id) {
  if (!validId(id)) throw new Error('bad post id');
  const lines = String(text ?? '').split(/\r?\n/);
  const h = FIRST.exec(lines[0] ?? '');
  if (!h || h[1] !== id) throw new Error('open reply: first line is not this post header');
  const line = lines.slice(1, 5).find((l) => l.startsWith('handoff for Muse:'));
  if (line === undefined) throw new Error('open reply: no handoff line');
  const m = /(?:^|;\s*)reply:\s*(.*?)\s*$/.exec(line);
  if (!m || !m[1]) throw new Error('open reply: handoff line has no reply field');
  if (/^none\b/i.test(m[1])) return { answered: false, replyId: null };
  return { answered: true, replyId: /#?\b([a-z0-9]{6})\b/.exec(m[1])?.[1] ?? null };
}

// ---------- board ----------
export class HandoffBoard extends CrosswalkBoard {
  constructor({ key, fetchImpl, url } = {}) { super({ key, fetchImpl, url, agent: HANDOFF.agent }); }
  async missed() { return parseMissed(await this.tool('read', { action: 'missed', crosswalk: CONFIG.boardName, for: 'Muse', peek: true })); }
  async openStatus(id) {
    if (!validId(id)) throw new Error('bad post id');
    return parseOpen(await this.tool('open', { ids: [id], peek: true }), id);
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

// ---------- state ----------
export function resolveHandoffStateFile({ stateDir, env = process.env, label = '' } = {}) {
  validateLabel(label);
  const base = stateDir ? path.join(stateDir, 'handoff-state.json') : defaultStateFile(env).replace(/autofail-state\.json$/, 'handoff-state.json');
  return label ? base.replace(/\.json$/, `-${label}.json`) : base;
}

// ---------- one sweep ----------
const isHandoff = (r) => !r.fyi && !SKIP_PREFIX.test(r.brief) && !r.readBy.some((n) => MUSE_NAME.test(n));
const TIER = { P0: 0, P1: 1, P2: 2 };

/**
 * Order of work (one run, at most maxWrites writes): 1. acks, newest handoff first; 2. pointers for other crosswalks;
 * 3. answers and escalations, by priority then due time. Mutates state (persist() after every successful write).
 * Throws only when the board read fails or is unknown: nothing was written.
 */
export async function sweep({ board, state, now = new Date(), dryRun = false, persist = () => {}, label = '' }) {
  validateLabel(label);
  const lp = label ? `${label.toLowerCase()}-` : '';
  const nowMs = +now; const actions = []; const errors = [];
  state.handoffs ||= {}; state.pointers ||= {}; const hs = state.handoffs;

  const rows = await board.missed(); // fail closed: an unknown shape throws before any write
  const newest = rows.slice(0, HANDOFF.maxRows).filter(isHandoff); // the board lists newest first
  const live = new Map(newest.filter((r) => r.crosswalk === CONFIG.boardName).map((r) => [r.id, r]));
  const foreign = newest.filter((r) => r.crosswalk !== CONFIG.boardName);
  for (const r of live.values()) {
    if (hs[r.id]) continue;
    // Deadline base: the earlier of first sight and the parsed post time. Old and unreadable = long overdue.
    const whenMs = parseWhen(r.when, now);
    if ((whenMs !== null && nowMs - whenMs > HANDOFF.pruneMs) || (r.ageDays !== null && r.ageDays > 7)) continue;
    const unreadableOld = whenMs === null && r.ageDays !== null && r.ageDays > 1;
    const baseMs = unreadableOld ? nowMs - 2 * DAY : Math.min(nowMs, whenMs ?? nowMs);
    const { tier, minutes } = classify(r.brief);
    const dueMs = baseMs + minutes * MIN;
    hs[r.id] = { id: r.id, via: r.via, priority: tier, firstSeenAt: nowMs, due: new Date(dueMs).toISOString(), backlog: nowMs - dueMs > HANDOFF.backlogMs,
      ackPostId: null, escalatedAt: null, answeredAt: null };
  }

  let writes = 0; let opens = 0;
  const left = () => HANDOFF.maxWrites - writes;
  const write = async (args) => { writes += 1; return dryRun ? `DRY${writes}` : board.send(args); };
  const save = () => { if (!dryRun) persist(); };
  const fail = (id, err) => errors.push(`${id}: ${redactSecrets(err.message).slice(0, 200)}`);

  // 1. acks, newest first
  for (const r of live.values()) {
    const e = hs[r.id];
    if (!e || e.ackPostId) continue;
    if (left() < 1) break;
    try {
      const note = e.backlog ? ' backlog: no escalation.' : ' If unanswered by then: escalation. You may continue unrelated work.';
      e.ackPostId = await write({ for: e.via, replyTo: e.id, key: `handoff-${lp}ack-${e.id}`,
        brief: `[RECEIVED ${e.id}] ${e.priority}, Muse due ${hhmmET(Date.parse(e.due))} ET.${note}` });
      save(); actions.push({ type: 'ACK', id: e.id, via: e.via, priority: e.priority, due: hhmmET(Date.parse(e.due)), backlog: e.backlog });
    } catch (err) { fail(e.id, err); }
  }

  // 2. other crosswalks: one pointer for Muse on museclaudepilot, once per post
  for (const r of foreign) {
    if (state.pointers[r.id]) continue;
    if (left() < 1) break;
    try {
      await write({ for: 'Muse', key: `handoff-${lp}pointer-${r.id}`, fyi: false,
        brief: `[HANDOFF-POINTER ${r.id}] Unanswered handoff on crosswalk ${r.crosswalk} from ${clean(r.via, 100)}: ${clean(r.brief)}` });
      state.pointers[r.id] = nowMs; save(); actions.push({ type: 'POINTER', id: r.id, via: r.via });
    } catch (err) { fail(r.id, err); }
  }

  const finishEscalation = async (e) => {
    if (e.routePostId || left() < 1) return;
    e.routePostId = await write({ for: HANDOFF.workerLabel, key: `handoff-${lp}route-${e.id}`, fyi: false,
      brief: `[HANDOFF-ESCALATION ${e.id}] ${e.priority} from ${clean(e.via, 100)}: ${e.brief200 || '(brief unavailable)'}` });
    save(); actions.push({ type: 'ROUTE', id: e.id });
  };

  // 3. answers and escalations: priority first, then earliest deadline
  // Fresh = past its deadline, not escalated, not backlog and never opened since the deadline: these go first (newest due first)
  // and skip the 30-minute reopen gate. Everything else (escalated, already opened after the deadline, backlog) is gated.
  const fresh = (e) => nowMs > Date.parse(e.due) && !e.escalatedAt && !e.backlog && !(e.openedAt && e.openedAt > Date.parse(e.due));
  const work = Object.values(hs).filter((e) => e.ackPostId).sort((a, b) => (fresh(b) - fresh(a))
    || (fresh(a) ? b.due.localeCompare(a.due) : TIER[a.priority] - TIER[b.priority] || a.due.localeCompare(b.due)));
  for (const e of work) {
    try {
      const dueMs = Date.parse(e.due); const pastDue = nowMs > dueMs;
      if (e.escalatedAt) await finishEscalation(e);
      if (e.answeredAt) continue;
      // open fresh past-due entries, and anything else only when it was not opened in the last 30 minutes
      if (!fresh(e) && e.openedAt && nowMs - e.openedAt < HANDOFF.reopenMs) continue;
      if (opens >= HANDOFF.maxOpens) continue;
      opens += 1; e.openedAt = nowMs;
      const st = await board.openStatus(e.id);
      if (st.answered) {
        if (left() < 1) continue;
        await write({ for: e.via, replyTo: e.id, key: `handoff-${lp}answered-${e.id}`,
          brief: `[ANSWERED ${e.id}] Muse replied (${st.replyId ?? 'see thread'}). Open the thread of ${e.id} for the answer.${e.escalatedAt ? ' If a fallback review is running, close it as duplicate.' : ''}` });
        e.answeredAt = nowMs; save(); actions.push({ type: 'ANSWER', id: e.id, via: e.via, reply: st.replyId, afterEscalation: Boolean(e.escalatedAt) });
      } else if (!e.escalatedAt && !e.backlog && pastDue && live.has(e.id)) {
        // escalate only unread, unanswered, non-backlog handoffs, and only with room for both posts (never half-started)
        if (left() < 2) continue;
        e.brief200 = clean(live.get(e.id).brief);
        await write({ for: e.via, replyTo: e.id, key: `handoff-${lp}esc-${e.id}`,
          brief: `[ESCALATED ${e.id}] Muse did not answer by ${hhmmET(dueMs)} ET. Escalated to the PC2 worker for reassignment.` });
        e.escalatedAt = nowMs; save(); actions.push({ type: 'ESCALATE', id: e.id, via: e.via, priority: e.priority, due: hhmmET(dueMs) });
        await finishEscalation(e);
      }
    } catch (err) { fail(e.id, err); }
  }

  for (const [id, at] of Object.entries(state.pointers)) if (nowMs - at > HANDOFF.pruneMs) delete state.pointers[id];
  // prune 7 days after answered or escalated (and never-resolved entries 7 days past their deadline)
  for (const [id, e] of Object.entries(hs)) {
    const doneAt = e.answeredAt ?? e.escalatedAt;
    if ((doneAt && nowMs - doneAt > HANDOFF.pruneMs) || (!doneAt && nowMs - Date.parse(e.due) > HANDOFF.pruneMs)) delete hs[id];
  }
  return { actions, errors, writes, rows: rows.length, tracked: Object.keys(hs).length };
}

/** Full run with the lock and the state file. Returns { ok, actions, errors }. A read/parse failure writes nothing and is ok:false. */
export async function run({ board, stateFile, now = new Date(), dryRun = false, label = '', log = () => {} }) {
  const release = dryRun ? () => {} : acquireLock(stateFile, +now);
  if (!release) { log('another run holds the lock; exiting'); return { ok: true, actions: [], errors: [], skipped: 'LOCKED' }; }
  try {
    const state = loadState(stateFile);
    const copy = dryRun ? structuredClone(state) : state; // a dry run never changes state, in memory or on disk
    const persist = () => saveState(stateFile, state);
    let r;
    try { r = await sweep({ board, state: copy, now, dryRun, persist, label }); } catch (e) {
      const msg = redactSecrets(e.message).slice(0, 200); log(`ERROR ${msg}`);
      return { ok: false, actions: [], errors: [msg] };
    }
    if (!dryRun) saveState(stateFile, state);
    return { ok: r.errors.length === 0, ...r };
  } finally { release(); }
}
