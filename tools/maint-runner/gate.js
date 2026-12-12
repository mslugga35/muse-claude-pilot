// The approval gate (spec/PROTOCOL.md section 4). A job runs only when ALL of these hold, else it is refused (fail closed):
//   schema valid, addressed to this machine, not expired, no employer resource, approval record names this exact hash, and
//   the approvals it points to are verified one by one against their source and are enough for the job's effective class.
// The approval record is only a list of pointers; anyone may write it. Each pointer is checked at its source:
//   board-task      an agent's review task on the board, closed by a trusted approver label, note "APPROVE <sha256>"
//   verdict-file    a Codex council verdict JSON in the verdict folder, pinned by its own sha256, task_id "manifest:<sha256>"
//   owner-tap       the owner's one-tap task: for 'owner', closed from crosswalk.to/me with the option "Approve <hash[0:32]>"
//   owner-signature ed25519 over "museops.approval/1\n<sha256>\n" by a key pinned in the policy
// Independence: every agent approval must come from a different identity, and none from the manifest's author.
import crypto from 'node:crypto';
import { isHash, manifestHash, ownerOption, signedStatement, sha256, parseJson } from './canon.js';
import { manifestErrors, employerReason, effectiveClass } from './manifest.js';

const DAY = 86400000;
const TASK_ID = /^[a-z0-9]{6}$/;
const lc = (s) => String(s || '').trim().toLowerCase();

function approverFor(policy, via) {
  for (const a of policy.approvers || []) {
    if (typeof a.via === 'string' && typeof via === 'string' && new RegExp(a.via).test(via) && typeof a.identity === 'string') return a.identity;
  }
  return null;
}
function fresh(policy, at, now) {
  const t = Date.parse(at || '');
  const maxAge = (policy.max_approval_age_days ?? 14) * DAY;
  return Number.isFinite(t) && t <= now.getTime() + 5 * 60000 && now.getTime() - t <= maxAge;
}

/** One approval pointer -> { kind: 'agent'|'owner', identity, via } or { error }. */
export async function verifyApproval(a, { hash, policy, now, getTask, readVerdictFile }) {
  if (!a || typeof a !== 'object') return { error: 'approval entry is not an object' };
  if (a.type === 'board-task' || a.type === 'owner-tap') {
    if (typeof a.task !== 'string' || !TASK_ID.test(a.task)) return { error: `${a.type}: bad task id` };
    let t;
    try { t = await getTask(a.task); } catch { return { error: `${a.type} ${a.task}: board read failed` }; }
    if (!t || t.id !== a.task) return { error: `${a.type} ${a.task}: not found` };
    if (t.crosswalk !== policy.crosswalk) return { error: `${a.type} ${a.task}: wrong board` };
    if (t.status !== 'done' || t.failed) return { error: `${a.type} ${a.task}: not closed as done` };
    if (!fresh(policy, t.done_at, now)) return { error: `${a.type} ${a.task}: closed too long ago or in the future` };
    const note = String(t.done_note ?? '').trim();
    if (a.type === 'owner-tap') {
      if (lc(t.for) !== 'owner') return { error: `owner-tap ${a.task}: not an owner task` };
      if (!(policy.owner?.via || []).includes(t.done_via)) return { error: `owner-tap ${a.task}: not closed by the owner's tap (${t.done_via})` };
      if (note !== ownerOption(hash)) return { error: `owner-tap ${a.task}: the tapped option is not "${ownerOption(hash)}"` };
      if (!String(t.details || '').includes(hash)) return { error: `owner-tap ${a.task}: the task does not show the full manifest hash` };
      return { kind: 'owner', identity: 'owner', via: t.done_via };
    }
    if (lc(t.for) === 'owner') return { error: `board-task ${a.task}: an owner task is not an agent review` };
    const firstLine = note.split(/\r?\n/)[0].trim();
    if (!new RegExp(`^APPROVE ${hash}(\\s|$)`).test(firstLine)) return { error: `board-task ${a.task}: note does not start with "APPROVE <manifest sha256>"` };
    if (t.verdict !== undefined && t.verdict !== 'approved') return { error: `board-task ${a.task}: verdict ${t.verdict}` };
    const identity = approverFor(policy, t.done_via);
    if (!identity) return { error: `board-task ${a.task}: closed by an untrusted label (${t.done_via})` };
    return { kind: 'agent', identity, via: t.done_via };
  }
  if (a.type === 'verdict-file') {
    if (!isHash(a.sha256) || typeof a.path !== 'string' || !/^[A-Za-z0-9._-]{1,120}\.json$/.test(a.path)) return { error: 'verdict-file: needs a plain file name and its sha256' };
    let raw;
    try { raw = await readVerdictFile(a.path); } catch { return { error: `verdict-file ${a.path}: not readable` }; }
    if (sha256(raw) !== a.sha256) return { error: `verdict-file ${a.path}: content hash differs from the record` };
    let v;
    try { v = parseJson(raw); } catch { return { error: `verdict-file ${a.path}: not JSON` }; }
    const who = (policy.approvers || []).find((p) => p.verdict_agent && p.verdict_agent === v.agent);
    if (!who) return { error: `verdict-file ${a.path}: agent ${v.agent} is not a trusted verdict agent` };
    if (v.task_id !== `manifest:${hash}`) return { error: `verdict-file ${a.path}: reviewed a different manifest` };
    if (String(v.position).trim().toUpperCase() !== 'APPROVE') return { error: `verdict-file ${a.path}: position is ${v.position}, not APPROVE` };
    return { kind: 'agent', identity: who.identity, via: `verdict:${v.agent}` };
  }
  if (a.type === 'owner-signature') {
    const pem = typeof a.key_id === 'string' && Object.hasOwn(policy.owner?.keys || {}, a.key_id) ? policy.owner.keys[a.key_id] : null;
    if (!pem) return { error: `owner-signature: key ${a.key_id} is not pinned` };
    let ok = false;
    try { ok = crypto.verify(null, signedStatement(hash), crypto.createPublicKey(pem), Buffer.from(String(a.signature), 'base64')); } catch { ok = false; }
    return ok ? { kind: 'owner', identity: 'owner', via: `signature:${a.key_id}` } : { error: 'owner-signature: does not verify' };
  }
  return { error: `unknown approval type ${a.type}` };
}

/** Do the verified approvals satisfy the class? Pure. */
export function sufficient(verified, { author, cls, policy }) {
  const need = Object.hasOwn(policy.required || {}, cls) ? policy.required[cls] : null;
  if (!need || typeof need !== 'object') return { ok: false, reason: `no approval rule for class ${cls} (fail closed)` };
  // Floors in code: a weakened or malformed policy can raise the bar, never lower it below 2 agents (+ the owner off routine).
  const n = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
  const needAgents = Math.max(2, n(need.agents));
  const needOwner = cls === 'routine' ? n(need.owner) : Math.max(1, n(need.owner));
  const agents = [...new Set(verified.filter((v) => v.kind === 'agent').map((v) => v.identity))];
  if (agents.some((id) => lc(id) === lc(author))) return { ok: false, reason: `the author (${author}) cannot approve its own job` };
  const owner = verified.filter((v) => v.kind === 'owner');
  const proof = policy.owner?.proof || 'tap';
  const tap = owner.some((v) => !v.via.startsWith('signature:'));
  const sig = owner.some((v) => v.via.startsWith('signature:'));
  const ownerOk = proof === 'tap' ? (tap || sig) : proof === 'signature' ? sig : proof === 'both' ? tap && sig : false;
  if (agents.length < needAgents) return { ok: false, reason: `needs ${needAgents} independent agent approvals, has ${agents.length}` };
  if (needOwner > 0 && !ownerOk) return { ok: false, reason: `class ${cls} needs the owner's approval (${proof})` };
  return { ok: true, agents, owner: owner.length > 0 };
}

/**
 * The whole decision for one job. Returns { ok, state, reason, hash, cls, agents }.
 * state: 'ready' | 'pending-approval' (may pass later) | 'refused' (never will: bad schema, employer, expired, other machine).
 */
export async function checkJob({ manifest, record, policy, now = new Date(), getTask, readVerdictFile, scriptTexts = [] }) {
  const errs = manifestErrors(manifest);
  if (errs.length) return { ok: false, state: 'refused', reason: `invalid manifest: ${errs.join('; ')}` };
  const hash = manifestHash(manifest);
  const base = { hash, id: manifest.id };
  if (!manifest.machines.includes(policy.machine)) return { ...base, ok: false, state: 'other-machine', reason: `for ${manifest.machines.join(',')}` };
  if (Date.parse(manifest.expires) <= now.getTime()) return { ...base, ok: false, state: 'refused', reason: 'manifest expired' };
  const emp = employerReason(manifest, scriptTexts);
  if (emp) return { ...base, ok: false, state: 'refused', reason: emp };
  for (const s of Object.values(manifest.steps || {})) {
    if (s.source.repo && !(policy.allowed_repos || []).includes(s.source.repo)) return { ...base, ok: false, state: 'refused', reason: `repo ${s.source.repo} is not in the policy's allowed_repos` };
  }
  const opRepo = manifest.kind === 'operation' ? (manifest.operation.params.repo || manifest.operation.params.script?.repo) : null;
  if (opRepo && !(policy.allowed_repos || []).includes(opRepo)) return { ...base, ok: false, state: 'refused', reason: `repo ${opRepo} is not in the policy's allowed_repos` };
  for (const s of manifest.secrets || []) if (/^MAINT_/.test(s) || !Object.hasOwn(policy.secrets || {}, s)) return { ...base, ok: false, state: 'refused', reason: `secret ${s} is not declared in the policy` };
  const cls = effectiveClass(manifest, policy);
  if (!record) return { ...base, cls, ok: false, state: 'pending-approval', reason: 'no approval record' };
  if (record.schema !== 'museops.approval/1' || record.manifest_sha256 !== hash || !Array.isArray(record.approvals)) {
    return { ...base, cls, ok: false, state: 'pending-approval', reason: 'approval record does not name this exact manifest hash' };
  }
  const verified = []; const problems = [];
  for (const a of record.approvals.slice(0, 10)) {
    const v = await verifyApproval(a, { hash, policy, now, getTask, readVerdictFile });
    if (v.error) problems.push(v.error); else verified.push(v);
  }
  const s = sufficient(verified, { author: manifest.author, cls, policy });
  if (!s.ok) return { ...base, cls, ok: false, state: 'pending-approval', reason: [s.reason, ...problems].join('; ') };
  return { ...base, cls, ok: true, state: 'ready', agents: s.agents, owner: s.owner, ignored: problems };
}
