// Dispatcher stage 3: the routing engine. Pure functions: no I/O, no clock, no network, no model call.
// Given one open board task, the roster and what the ledger already knows, it decides ONE of:
//   ASSIGN(agent)  first routing; the tick that writes it is the dispatcher-ACK
//   ACK_PENDING    assigned, still inside the ACK window (or waiting out an escalation)
//   ACKED          the assignee has the task (live ledger lease, board claim, or its own IN PROGRESS / RECEIVED post)
//   RETRY          no agent-ACK in the window: notify the same agent again (bounded, exponential backoff)
//   ESCALATE       retries used up: tell the coordinator once
//   REASSIGN(agent) escalation grace passed and another eligible agent of the SAME class is available
//   LOCKED         the claim/collision guard holds the task's repo: blocked, not failed (no retries while locked)
//   SKIP(reason)   not the dispatcher's to route (isolated, owner, other agent, untrusted, not yet, ...)
import { WORKER_DEFAULTS, boardSkip } from '../pc2-worker/lib.js';
import { NAMES, matchName } from '../pc2-worker/names.js';
import { TASK_ID } from './ledger.js';

const MIN = 60 * 1000;
export const ROUTE_DEFAULTS = Object.freeze({
  ackWindowMs: 5 * MIN, // one or two dispatcher ticks (3-5 min)
  maxAttempts: 3, // notifications before escalating: deadlines at +5, +10, +20 min
  escalateGraceMs: 10 * MIN, // after escalating, wait this long before reassigning
  liveWindowMs: 15 * MIN, // an agent seen this recently counts as up
  lockRecheckMs: 10 * MIN, // a LOCKED task with no lease expiry is looked at again after this
  trustedBy: WORKER_DEFAULTS.trustedBy,
  trustedVia: WORKER_DEFAULTS.trustedVia,
});

// Employer / job-search isolation (owner rule): these tasks are never routed, whatever else they say. Fail closed: the
// list is deliberately broad ('oracle-hcm' also hides the owner's own oracle-hcm-tables; he routes those by hand).
export const ISOLATED = /sharepoint|formgen|wjg|oracle[\s_-]?hcm|hcm[\s_-]?communicate|safety[\s_-]?forms?|dossier|job[\s_-]?search|interview|claritev|mycheatsheet/i;
export const isIsolated = (t) => ISOLATED.test([t.title, t.details, t.blocked, t.note, t.for].filter((x) => typeof x === 'string').join('\n'));

const OWNER = /\b(owner|matt|mpmmorales)\b/i;
const MUSE = /\b(muse|lilslug)\b/i;
const ANY_CLAUDE = /\[any-claude\]/i;
const profile = (m) => ({ machine: m, harnessNames: NAMES.machines[m].names });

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

/** The assignee acknowledged: a ledger claim with a live lease, a board claim, or its own IN PROGRESS/RECEIVED post. */
export function agentAck(task, lease, rows, now) {
  if (lease && lease.state === 'HELD' && lease.expires_at > +now) return { agent: lease.machine, via: 'ledger' };
  const claimedBy = typeof task.claimed_by === 'string' ? task.claimed_by : null;
  if (claimedBy || /^(claimed|in[_ ]progress)$/i.test(String(task.status || ''))) return { agent: null, via: 'board-claim', claimedBy };
  if (rows && ['IN_PROGRESS_ELSEWHERE', 'AWAITING_REVIEW', 'CC_HAS_IT'].includes(boardSkip(task, rows, now))) return { agent: null, via: 'board-post' };
  return null;
}

/** An agent can take work: recently seen, or wakeable on demand (a scheduled worker, Muse's addressed-post wake). */
export const available = (agent, now, cfg) => !!agent && (agent.wakeable === true || (Number.isFinite(agent.lastSeenAt) && +now - agent.lastSeenAt <= cfg.liveWindowMs));

/**
 * route({ task, assignment, lease, roster, rows, now, cfg }) -> decision. roster: [{ name, lastSeenAt (ms), wakeable }].
 * assignment and lease are the ledger rows (or undefined).
 */
export function route({ task, assignment: a, lease, roster = [], rows = null, now, cfg: over = {} }) {
  const cfg = { ...ROUTE_DEFAULTS, ...over };
  const skip = (reason, extra = {}) => ({ type: 'SKIP', reason, ...extra });
  if (!task || typeof task.id !== 'string' || !TASK_ID.test(task.id)) return skip('BAD_ID');
  if (isIsolated(task)) return skip('ISOLATED');
  const cls = taskClass(task);
  if (cls.skip) return skip(cls.skip);
  if (String(task.status || 'open').toLowerCase() === 'done') return skip('CLOSED');
  if (!cfg.trustedBy.includes(String(task.by || '').trim().toLowerCase()) || !cfg.trustedVia.includes(String(task.via || '').trim().toLowerCase())) return skip('UNTRUSTED');
  const createdAt = Date.parse(task.created_at);
  const base = { createdAt: Number.isFinite(createdAt) ? createdAt : null };

  // Coexistence with the repo claim guard: LOCKED is blocked, not failed. Remember the fence; look again after the lease.
  const blocked = typeof task.blocked === 'string' ? task.blocked : '';
  const fence = typeof task.fence === 'string' || Number.isFinite(task.fence) ? String(task.fence).slice(0, 80) : (/\bfence[=:]\s*([\w.-]{1,80})/i.exec(blocked) || [])[1];
  if (/\bBLOCKED:LOCKED\b|^LOCKED\b/i.test(blocked) || fence) {
    const until = Date.parse(task.lock_expires_at);
    return { type: 'LOCKED', ...base, fence: fence || null, recheckAt: Number.isFinite(until) ? until : +now + cfg.lockRecheckMs };
  }
  if (blocked.trim()) return skip('BLOCKED'); // parked on its blocker (owner, credential, dependency): never retried on a timer
  const after = Date.parse(task.after);
  if (Number.isFinite(after) && after > +now) return skip('NOT_YET');

  // Never reassign a task someone holds. A lapsed lease is recover()'s job (verify-not-running first), not routing's.
  if (lease && lease.state === 'HELD' && !(lease.expires_at > +now)) return skip('LEASE_LAPSED');
  const ack = agentAck(task, lease, rows, now);
  if (ack) {
    const agent = ack.agent || (a && a.agent) || cls.pinned;
    if (!agent) return skip('ACK_AGENT_UNKNOWN');
    return a && a.state === 'ACKED' && a.agent === agent ? { type: 'ACK_PENDING', acked: true, agent } : { type: 'ACKED', ...base, agent, via: ack.via };
  }

  const byName = (n) => roster.find((r) => r.name === n);
  const pick = (exclude = []) => cls.eligible.filter((n) => !exclude.includes(n)).find((n) => available(byName(n), now, cfg));
  if (!a || !a.agent) {
    // Prefer an available eligible agent; else the pinned one, so the notification waits for it (retries then escalate).
    const agent = pick() || cls.pinned || cls.eligible[0];
    return { type: 'ASSIGN', ...base, agent, why: pick() ? 'available' : 'pinned, not seen recently' };
  }
  if (a.state === 'ACKED') return { type: 'ACK_PENDING', acked: true, agent: a.agent };
  if (a.state === 'LOCKED') return { type: 'ACK_PENDING', agent: a.agent, unlocked: true };
  if (!cls.eligible.includes(a.agent)) return { type: 'REASSIGN', agent: pick() || cls.pinned, why: 'assignee no longer eligible' };
  if (+now < a.next_retry_at) return { type: 'ACK_PENDING', agent: a.agent };
  if (a.state === 'ESCALATED') {
    const other = pick([a.agent]);
    return other ? { type: 'REASSIGN', agent: other } : { type: 'ACK_PENDING', agent: a.agent, escalated: true };
  }
  if (a.attempt < cfg.maxAttempts) return { type: 'RETRY', agent: a.agent, attempt: a.attempt + 1 };
  return { type: 'ESCALATE', agent: a.agent, to: cls.class === 'muse' ? 'OWNER_QUEUE' : 'Muse' };
}
