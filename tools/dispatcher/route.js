// Dispatcher stage 3: the routing engine. Pure functions: no I/O, no clock, no network, no model call.
// Given one open board task, the roster and what the ledger already knows, it decides ONE of:
//   ASSIGN(agent)   first routing; the tick that writes it is the dispatcher-ACK
//   ACK_PENDING     nothing to do now (waiting for the ACK, an escalation's grace, a parked task, or already ACKED)
//   ACKED           the assignee (or another ELIGIBLE agent) holds the task
//   CONFLICT        an agent that is NOT eligible holds it: never adopted, escalated once
//   RETRY           no agent-ACK in the window: notify the same agent again (bounded, exponential backoff)
//   ESCALATE        retries used up: tell the coordinator once
//   REASSIGN(agent) escalation grace passed and another eligible agent is available (at most maxMoves moves)
//   REQUEUE(agent)  the ACK went away (released, claim cleared) or the task reopened: route again, new generation
//   PARK            out of moves: stays with the coordinator, no more notices
//   LOCKED          the claim guard holds the task's repo: blocked, not failed (no retries while locked)
//   SKIP(reason)    not the dispatcher's to route (isolated, owner, other agent, untrusted, not yet, ...)
import { WORKER_DEFAULTS, boardSkip } from '../pc2-worker/lib.js';
import { NAMES, matchName } from '../pc2-worker/names.js';
import { isEmployerTask, taskText } from '../pc2-worker/isolation.js';
import { TASK_ID } from './ledger.js';

const MIN = 60 * 1000;
export const ROUTE_DEFAULTS = Object.freeze({
  ackWindowMs: 5 * MIN, // one or two dispatcher ticks (3-5 min)
  maxAttempts: 3, // notifications before escalating: deadlines at +5, +10, +20 min
  escalateGraceMs: 10 * MIN, // after escalating, wait this long before reassigning
  maxMoves: 2, // reassignments/requeues per task (reset on reopen); then it is parked with the coordinator
  liveWindowMs: 15 * MIN, // an agent seen this recently counts as up
  skewMs: 5 * MIN, // a last-seen or claimed-at time further in the future than this is not trusted
  reopenGraceMs: 60 * MIN, // a task reopened within this of closing keeps its move count (a flapping read is not a new task)
  boardAckHorizonMs: 120 * MIN, // a board claim older than this (with no live lease) no longer counts as an ACK
  lockRecheckMs: 10 * MIN, // a LOCKED task with no lease expiry is looked at again after this
  maxSendTries: 5, // delivery attempts per outbound action, then FAILED + escalate
  sendBackoffMs: 1 * MIN, // delivery retry backoff base (1, 2, 4, 8 min)
  sendLeaseMs: 2 * MIN, // how long one dispatcher holds an action while sending it
  keepHistoryMs: 14 * 24 * 60 * MIN, // ticks and tick costs kept this long
  trustedBy: WORKER_DEFAULTS.trustedBy,
  trustedVia: WORKER_DEFAULTS.trustedVia,
});

// Employer / job-search isolation: the worker's own shared list (isolation.js, every text field) plus a few names that
// only the dispatcher needs. Fail closed.
// Deliberately broad and unanchored (wjg anywhere, any Oracle HCM): never narrowed. It also hides the owner's own
// oracle-hcm-tables; he hands those over himself.
const EXTRA_ISOLATED = /claritev|mycheatsheet|dossier|job[\s_-]?search|interview|oracle[\s_-]?hcm|hcm[\s_-]?communicate|wjg/i;
export const isIsolated = (t) => { const text = taskText(t); return text === null || isEmployerTask(t) || EXTRA_ISOLATED.test(text); };

const OWNER = /\b(owner|matt|mpmmorales)\b/i;
const MUSE = /\b(muse|lilslug)\b/i;
const ANY_CLAUDE = /\[any-claude\]/i;
const CLOSED = /^(done|closed|cancel+ed)$/i;
const profile = (m) => ({ machine: m, harnessNames: NAMES.machines[m].names });
const toMs = (v) => (v instanceof Date ? +v : typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN);

/**
 * Who may own a task. { class, eligible: [agent names], pinned } or { skip: reason }.
 * A task named for PC1 stays with PC1 (and PC2 with PC2) unless it carries [ANY-CLAUDE]; then any Claude worker may take it.
 * Unassigned tasks are not routed unless they carry [ANY-CLAUDE]: an empty assignee is not an invitation.
 */
export function taskClass(task) {
  const any = ANY_CLAUDE.test(`${task.title || ''}\n${task.details || ''}`);
  const f = task.for;
  if (f == null || (typeof f === 'string' && !f.trim())) return any ? { class: 'claude', eligible: ['PC1', 'PC2'], pinned: null } : { skip: 'UNASSIGNED' };
  if (typeof f !== 'string') return { skip: 'BAD_ASSIGNEE' };
  if (OWNER.test(f)) return { skip: 'OWNER_TASK' };
  if (MUSE.test(f)) return { class: 'muse', eligible: ['Muse'], pinned: 'Muse' };
  for (const m of ['PC1', 'PC2']) {
    const k = matchName(f, profile(m));
    if (k === 'other') return { skip: 'OTHER_AGENT' }; // an interactive session, Codex, a relay: not a dispatcher target
    if (k) return { class: 'claude', eligible: any ? [m, m === 'PC1' ? 'PC2' : 'PC1'] : [m], pinned: m };
  }
  return { skip: 'UNKNOWN_ASSIGNEE' };
}

/** The agent a board name belongs to (PC1, PC2 or Muse), or null. A PC session counts as its machine. */
export function agentOfName(name) {
  if (typeof name !== 'string' || !name.trim()) return null;
  if (MUSE.test(name)) return 'Muse';
  for (const m of ['PC1', 'PC2']) if (matchName(name, profile(m))) return m;
  return null;
}

/** Locked by the repo claim guard: the structured marker BLOCKED:LOCKED plus a non-empty fence token, nothing looser. */
export function lockOf(task, now, cfg = ROUTE_DEFAULTS) {
  const note = typeof task.blocked === 'string' ? task.blocked : '';
  if (!/\bBLOCKED:LOCKED\b/.test(note)) return null;
  const fence = (/\bfence=([\w.-]{1,80})/.exec(note) || [])[1] || (typeof task.fence === 'string' && /^[\w.-]{1,80}$/.test(task.fence) ? task.fence : null);
  if (!fence) return null;
  const until = toMs(task.lock_expires_at);
  return { fence, recheckAt: Number.isFinite(until) ? until : +now + cfg.lockRecheckMs };
}

/**
 * Who holds the task now: { agent, via } or null. A live ledger lease; a FRESH board claim naming its claimer; or the PC2
 * harness's own IN PROGRESS / RECEIVED / awaiting-review post. agent null = a holder we cannot map to an agent.
 */
export function agentAck(task, lease, rows, now, cfg = ROUTE_DEFAULTS) {
  if (lease && lease.state === 'HELD' && lease.expires_at > +now) return { agent: lease.machine, via: 'ledger' };
  if (typeof task.claimed_by === 'string' && task.claimed_by.trim()) {
    // Fail closed: a claim whose age we cannot read (missing, unparseable, or further in the future than the skew) is
    // held, never ACKed and never re-notified.
    const t = toMs(task.claimed_at);
    const age = +now - t;
    if (!Number.isFinite(t) || age < -cfg.skewMs) return { unknownAge: true };
    if (age <= cfg.boardAckHorizonMs) return { agent: agentOfName(task.claimed_by), via: 'board-claim' };
  }
  if (rows && ['IN_PROGRESS_ELSEWHERE', 'AWAITING_REVIEW'].includes(boardSkip(task, rows, now))) return { agent: 'PC2', via: 'board-post' };
  return null;
}

/** An agent can take work: wakeable on demand, or seen within the live window (and not implausibly in the future). */
export function available(agent, now, cfg = ROUTE_DEFAULTS) {
  if (!agent) return false;
  if (agent.wakeable === true) return true;
  const seen = toMs(agent.lastSeenAt);
  const age = +now - seen;
  return Number.isFinite(seen) && age <= cfg.liveWindowMs && age >= -cfg.skewMs;
}

/** SKIP reason for a task that is not routable at all, else null. Shared by route() and the pre-send check. */
function notRoutable(task, cfg) {
  if (!task || typeof task.id !== 'string' || !TASK_ID.test(task.id)) return 'BAD_ID';
  if (isIsolated(task)) return 'ISOLATED';
  const cls = taskClass(task);
  if (cls.skip) return cls.skip;
  if (CLOSED.test(String(task.status || 'open'))) return 'CLOSED';
  if (!cfg.trustedBy.includes(String(task.by || '').trim().toLowerCase()) || !cfg.trustedVia.includes(String(task.via || '').trim().toLowerCase())) return 'UNTRUSTED';
  return null;
}
const boardSig = (task) => `${task.created_at || ''}|${task.reopened_at || ''}`.slice(0, 80);

/**
 * route({ task, assignment, lease, roster, rows, now, cfg }) -> decision. roster: [{ name, lastSeenAt (ms, Date or ISO), wakeable }].
 * assignment and lease are the ledger rows (or undefined).
 */
export function route({ task, assignment: a, lease, roster = [], rows = null, now, cfg: over = {} }) {
  const cfg = { ...ROUTE_DEFAULTS, ...over };
  const skip = (reason, extra = {}) => ({ type: 'SKIP', reason, ...extra });
  const why = notRoutable(task, cfg);
  if (why) return skip(why);
  const cls = taskClass(task);
  const base = { sig: boardSig(task) };
  const to = cls.class === 'muse' ? 'OWNER_QUEUE' : 'Muse'; // a silent Muse goes to the owner's daily report, never an interrupt

  if (lease && lease.state === 'DEAD') return skip('RETRY_LIMIT'); // stage 2 retry limit: revived by hand
  if (lease && lease.state === 'HELD' && !(lease.expires_at > +now)) return skip('LEASE_LAPSED'); // recover() verifies first
  // Never reassign a task someone holds. Only an eligible holder is adopted; anyone else is a conflict.
  const ack = agentAck(task, lease, rows, now, cfg);
  if (ack && ack.unknownAge) return skip('CLAIM_AGE_UNKNOWN');
  if (ack) {
    if (!ack.agent || !cls.eligible.includes(ack.agent)) return a && a.state === 'CONFLICT' ? { type: 'ACK_PENDING', conflict: true } : { type: 'CONFLICT', ...base, holder: ack.agent, via: ack.via, to };
    return a && a.state === 'ACKED' && a.agent === ack.agent ? { type: 'ACK_PENDING', acked: true, agent: ack.agent } : { type: 'ACKED', ...base, agent: ack.agent, via: ack.via };
  }

  const lock = lockOf(task, now, cfg);
  if (lock) return { type: 'LOCKED', ...base, ...lock };
  if (typeof task.blocked === 'string' && task.blocked.trim()) return skip('BLOCKED'); // parked on its blocker, never retried on a timer
  const after = toMs(task.after);
  if (Number.isFinite(after) && after > +now) return skip('NOT_YET');

  const byName = (n) => roster.find((r) => r.name === n);
  const pick = (exclude = []) => cls.eligible.filter((n) => !exclude.includes(n)).find((n) => available(byName(n), now, cfg));
  if (!a || !a.agent) {
    const agent = pick() || cls.pinned || cls.eligible[0]; // the pinned agent's notice waits for it (retries, then escalate)
    return { type: 'ASSIGN', ...base, agent, why: pick() ? 'available' : 'pinned, not seen recently' };
  }
  const same = cls.eligible.includes(a.agent) ? a.agent : (pick() || cls.pinned || cls.eligible[0]);
  const moved = a.moves >= cfg.maxMoves;
  if (a.board_sig && a.board_sig !== base.sig) return { type: 'REQUEUE', ...base, agent: same, reset: true }; // a new board task under the same id
  if (a.state === 'CLOSED') { // reopened: a fresh start only if it stayed closed a while, else it keeps its moves
    const fresh = !(Number.isFinite(a.closed_at) && +now - a.closed_at < cfg.reopenGraceMs);
    return !fresh && moved ? { type: 'PARK', to } : { type: 'REQUEUE', ...base, agent: same, reset: fresh };
  }
  if (a.state === 'PARKED') return { type: 'ACK_PENDING', parked: true, agent: a.agent };
  if (a.state === 'ACKED' || a.state === 'CONFLICT') return moved ? { type: 'PARK', to } : { type: 'REQUEUE', ...base, agent: same, reset: false };
  if (a.state === 'LOCKED') return { type: 'ACK_PENDING', agent: a.agent, unlocked: true };
  if (!cls.eligible.includes(a.agent)) return moved ? { type: 'PARK', to } : { type: 'REASSIGN', agent: same, why: 'assignee no longer eligible' };
  if (+now < a.next_retry_at) return { type: 'ACK_PENDING', agent: a.agent };
  if (a.state === 'ESCALATED') {
    const other = pick([a.agent]);
    return other && !moved ? { type: 'REASSIGN', agent: other } : { type: 'PARK', to };
  }
  if (a.attempt < cfg.maxAttempts) return { type: 'RETRY', agent: a.agent, attempt: a.attempt + 1 };
  return { type: 'ESCALATE', agent: a.agent, to };
}

/**
 * Pre-send check against the CURRENT board snapshot: null if the queued action may still go out, else why it is cancelled.
 * task = the task as the board shows it now (undefined if no longer open); a = its assignment row now.
 */
export function actionCheck({ action, task, assignment: a, now, cfg: over = {} }) {
  const cfg = { ...ROUTE_DEFAULTS, ...over };
  if (!task) return 'NOT_OPEN';
  const why = notRoutable(task, cfg);
  if (why) return why;
  if (lockOf(task, now, cfg)) return 'LOCKED';
  if (typeof task.blocked === 'string' && task.blocked.trim()) return 'BLOCKED';
  const p = action.payload || {};
  if (!a || a.generation !== p.generation) return 'SUPERSEDED';
  if (a.state === 'CLOSED') return 'NOT_OPEN';
  if (action.kind === 'notify') {
    if (a.state === 'ACKED') return 'ACKED';
    if (a.state !== 'PENDING' || a.agent !== action.agent || a.attempt !== p.attempt) return 'SUPERSEDED';
  }
  if (action.kind === 'update' && (a.agent !== action.agent || a.state === 'ACKED')) return 'SUPERSEDED';
  if (action.kind === 'escalate' && a.state === 'ACKED') return 'ACKED';
  return null;
}
