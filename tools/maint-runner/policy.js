// Approval classes (owner, 2026-12-12; simplified in round 4, DESIGN-v2.md section 4):
//   ROUTINE     no owner signature per job. The job is EXACTLY an operation named in the owner-signed standing policy:
//               each step's bytes pinned by its own sha256, the interpreter fixed by the policy, the arguments matching the
//               policy's per-position schema, always the job account (never SYSTEM), no secrets. It needs an author
//               signature and a review from another identity on another host (identities come from the policy).
//   PRIVILEGED  everything else (any ad-hoc job, anything as SYSTEM): needs the owner's signature (verify-statement.ps1).
//               Pre-authorized admin maintenance is a PRIVILEGED standing statement: owner-signed once, pinning each step's
//               bytes, the exact args, an expiry and a run limit (DESIGN-v2.md section 4).
// There is no path list and no script-text scanning: what a ROUTINE job can do is exactly what the owner pinned.
import { parseJson } from './canon.js';

/** The protected Claude configuration. No operation and no ROUTINE argument may name it (it can only change PRIVILEGED). */
export const PROTECTED_CONFIG = /\.claude([\\/]|$)|settings(\.local)?\.json|permissions-approved|bypassPermissions|permissions-drift/i; // protected-config-pattern

export const HOST = /^[A-Za-z0-9][A-Za-z0-9-]{1,31}$/;
export const INTERPRETERS = Object.freeze(['node', 'powershell', 'python', 'bash']);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const time = (v) => (typeof v === 'string' && ISO.test(v) && Number.isFinite(Date.parse(v)) ? Date.parse(v) : NaN);
const windowOk = (a, b) => Number.isFinite(time(a)) && Number.isFinite(time(b)) && time(b) > time(a);
const exactKeys = (o, keys) => !!o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));
const int = (v, a, b) => Number.isSafeInteger(v) && v >= a && v <= b;
const HASH = /^[0-9a-f]{64}$/;
export const STEPS = Object.freeze(['preflight', 'entry', 'verify', 'rollback']);

// ---------- the standing policy (owner-signed once, namespace museops-policy) ----------
const POLICY_KEYS = ['kind', 'seq', 'pcs', 'not_before', 'expires', 'reviewers', 'reviewers_required', 'allowed_repos', 'max_runs', 'max_validity_days', 'operations'];
const OP_KEYS = ['interpreter', 'steps', 'args', 'max_timeout_min'];

/** An argument schema entry: an anchored pattern, short, and never able to express the protected configuration by name. */
function argSchemaProblems(k, args) {
  if (!Array.isArray(args) || args.length > 16) return [`operations.${k}.args must be a list (max 16) of { pattern }`];
  const e = [];
  args.forEach((a, i) => {
    if (!exactKeys(a, ['pattern']) || typeof a.pattern !== 'string' || a.pattern.length > 200) { e.push(`operations.${k}.args[${i}]`); return; }
    try { new RegExp(`^(?:${a.pattern})$`); } catch { e.push(`operations.${k}.args[${i}] is not a valid pattern`); return; }
    if (PROTECTED_CONFIG.test(a.pattern) || PROTECTED_CONFIG.test(a.pattern.replace(/\\(.)/g, '$1')) || a.pattern.includes('~') || /[.][*+]|\\S[*+]|\[\^/.test(a.pattern)) e.push(`operations.${k}.args[${i}] must be a narrow pattern (no .*, \\S*, [^...]) and may not name the protected configuration`);
  });
  return e;
}

/** Shape of the standing policy. Returns [] when valid. */
export function standingPolicyProblems(p) {
  if (!exactKeys(p, POLICY_KEYS)) return [`standing policy must have exactly ${POLICY_KEYS.join(', ')}`];
  const e = [];
  if (p.kind !== 'standing-policy') e.push('kind');
  if (!int(p.seq, 1, 2147483647)) e.push('seq');
  if (!Array.isArray(p.pcs) || !p.pcs.length || p.pcs.some((x) => !HOST.test(String(x)))) e.push('pcs (host names)');
  if (!windowOk(p.not_before, p.expires)) e.push('not_before/expires');
  const rv = p.reviewers;
  if (!rv || typeof rv !== 'object' || Array.isArray(rv) || !Object.keys(rv).length || Object.entries(rv).some(([k, m]) => !/^reviewer-[a-z0-9][a-z0-9-]{0,39}$/.test(k) || !exactKeys(m, ['identity', 'host']) || !HOST.test(String(m.identity)) || !HOST.test(String(m.host)))) e.push('reviewers (reviewer-* -> { identity, host })');
  if (!int(p.reviewers_required, 1, 4)) e.push('reviewers_required');
  if (!Array.isArray(p.allowed_repos) || p.allowed_repos.some((r) => !/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(r))) e.push('allowed_repos');
  if (!int(p.max_runs, 1, 100000)) e.push('max_runs');
  if (!int(p.max_validity_days, 1, 366)) e.push('max_validity_days');
  const ops = p.operations;
  if (!ops || typeof ops !== 'object' || Array.isArray(ops) || !Object.keys(ops).length) { e.push('operations'); return e; }
  for (const [k, o] of Object.entries(ops)) {
    if (!/^[a-z][a-z0-9-]{2,40}$/.test(k) || PROTECTED_CONFIG.test(k) || !exactKeys(o, OP_KEYS)) { e.push(`operations.${k} must have exactly ${OP_KEYS.join(', ')}`); continue; }
    if (!INTERPRETERS.includes(o.interpreter)) e.push(`operations.${k}.interpreter`);
    if (!int(o.max_timeout_min, 1, 240)) e.push(`operations.${k}.max_timeout_min`);
    const s = o.steps;
    if (!exactKeys(s, STEPS) || !HASH.test(String(s.entry)) || !HASH.test(String(s.verify)) || [s.preflight, s.rollback].some((h) => h !== null && !HASH.test(String(h)))) e.push(`operations.${k}.steps = { preflight|null, entry, verify, rollback|null } sha256 each`);
    e.push(...argSchemaProblems(k, o.args));
  }
  return e;
}

/**
 * Load and verify the standing policy: owner signature (namespace museops-policy), shape, window, this host.
 * Returns { ok, policy } or { ok:false, reason, unavailable? }.
 */
export function loadStandingPolicy({ bytes, signature, ssh, allowedSigners, scratch, machine, now }) {
  if (!bytes || !signature) return { ok: false, reason: 'no standing policy installed: every job needs the owner signature' };
  const v = ssh({ allowedSigners, principal: 'museops-owner', namespace: 'museops-policy', data: bytes, signature, scratch });
  if (v.unavailable) return { ok: false, unavailable: true, reason: v.reason };
  if (!v.ok) return { ok: false, reason: 'standing policy signature does not verify (museops-owner, museops-policy)' };
  let p;
  try { p = parseJson(bytes); } catch { return { ok: false, reason: 'standing policy is not strict JSON' }; }
  const e = standingPolicyProblems(p);
  if (e.length) return { ok: false, reason: `standing policy: ${e.join('; ')}` };
  const t = new Date(now).getTime();
  if (!(t >= time(p.not_before) && t < time(p.expires))) return { ok: false, reason: 'standing policy is outside its signed window' };
  if (!p.pcs.includes(machine)) return { ok: false, reason: `standing policy is not for ${machine}` };
  return { ok: true, policy: p };
}

// ---------- a ROUTINE job statement ----------
export const ROUTINE_KEYS = ['kind', 'id', 'seq', 'pcs', 'repo', 'commit', 'entry', 'args', 'preflight', 'verify', 'rollback', 'files', 'timeout_min', 'max_runs', 'period_days', 'not_before', 'expires', 'run_as', 'secrets', 'operation'];
const REL = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const relOk = (p) => typeof p === 'string' && p.length <= 260 && REL.test(p) && p.split('/').every((s) => s !== '.' && s !== '..' && !s.endsWith('.'));

/**
 * Is this statement exactly a policy operation? Returns { ok:true, op } or { ok:false, privileged:true, reason } (an ad-hoc
 * job: needs the owner) or { ok:false, reason } (malformed) / notYet / expired.
 */
export function routineCheck(st, sp, { machine, now }) {
  if (!exactKeys(st, ROUTINE_KEYS) || st.kind !== 'job') return { ok: false, reason: `a routine statement has exactly ${ROUTINE_KEYS.join(', ')}` };
  if (typeof st.id !== 'string' || !/^[a-z][a-z0-9-]{2,63}$/.test(st.id) || !int(st.seq, 1, 2147483647)) return { ok: false, reason: 'id/seq' };
  if (!/^[0-9a-f]{40}$/.test(String(st.commit))) return { ok: false, reason: 'commit must be a full 40-hex sha' };
  if (!st.files || typeof st.files !== 'object' || Array.isArray(st.files) || !Object.keys(st.files).length || Object.keys(st.files).length > 8) return { ok: false, reason: 'files' };
  for (const [k, v] of Object.entries(st.files)) if (!relOk(k) || !HASH.test(String(v))) return { ok: false, reason: `files entry ${k}` };
  if (!int(st.timeout_min, 1, 240) || !int(st.max_runs, 1, 100000) || !int(st.period_days, 0, 366)) return { ok: false, reason: 'timeout_min/max_runs/period_days' };
  if (!windowOk(st.not_before, st.expires)) return { ok: false, reason: 'not_before/expires' };
  if (!Array.isArray(st.pcs) || !st.pcs.length || st.pcs.some((x) => !HOST.test(String(x)))) return { ok: false, reason: 'pcs' };
  if (!Array.isArray(st.args) || st.args.some((a) => typeof a !== 'string' || a.length > 1024 || /[\x00-\x1f]/.test(a)) || !Array.isArray(st.secrets)) return { ok: false, reason: 'args/secrets' };
  const priv = (reason) => ({ ok: false, privileged: true, reason: `PRIVILEGED: ${reason}; needs the owner's signature` });
  const op = Object.hasOwn(sp.operations, String(st.operation)) ? sp.operations[st.operation] : null;
  if (!op) return priv(`operation ${st.operation} is not named in the standing policy`);
  // Each step: exactly the bytes the policy pins for that step (a hash may not move to another step).
  for (const n of STEPS) {
    const want = op.steps[n];
    if (want === null) { if (st[n] !== null) return priv(`operation ${st.operation} has no ${n} step`); continue; }
    if (!relOk(st[n])) return priv(`${n} is missing`);
    const key = Object.keys(st.files).find((k) => k.toLowerCase() === st[n].toLowerCase());
    if (!key || st.files[key] !== want) return priv(`${n} is not the script the policy pins for ${n} of ${st.operation}`);
  }
  // An argument must match its schema AND may never name the protected configuration (nor use an 8.3 short name, ~).
  if (st.args.length !== op.args.length || st.args.some((a, i) => !new RegExp(`^(?:${op.args[i].pattern})$`).test(a) || PROTECTED_CONFIG.test(a) || a.includes('~'))) return priv(`args do not match the schema of ${st.operation}`);
  if (st.run_as !== 'job') return priv('SYSTEM is always PRIVILEGED (a routine job runs as the job account)');
  if (st.secrets.length) return priv('credentials and secrets');
  if (!sp.allowed_repos.includes(st.repo)) return priv(`repo ${st.repo} is outside the standing policy`);
  if (st.timeout_min > op.max_timeout_min) return priv(`timeout ${st.timeout_min} min exceeds the policy's ${op.max_timeout_min}`);
  if (st.max_runs > sp.max_runs) return priv(`max_runs ${st.max_runs} exceeds the policy's ${sp.max_runs}`);
  if (time(st.expires) - time(st.not_before) > sp.max_validity_days * 86400000) return priv('validity window longer than the policy allows');
  if (!st.pcs.includes(machine)) return { ok: false, reason: `not for ${machine}` };
  const tm = new Date(now).getTime();
  if (tm < time(st.not_before)) return { ok: false, notYet: true, reason: 'not yet valid' };
  if (tm >= time(st.expires)) return { ok: false, expired: true, reason: 'expired' };
  return { ok: true, op };
}
