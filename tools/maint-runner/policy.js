// Approval classes (owner correction 2026-12-12, DESIGN-v2.md section 4):
//   ROUTINE     no owner signature per job. Needs an author signature and an independent review signature from a pinned key
//               of a DIFFERENT identity on a DIFFERENT host (the policy maps every reviewer key to its identity and host; any
//               number of identities), and the job must fall ENTIRELY inside the STANDING POLICY the owner signed once
//               (operation kind, repos, touched paths, max runtime, no secrets). An operation the policy pins by script hash
//               (and fixed argument vectors) may run as SYSTEM: needing admin rights alone does not make a job PRIVILEGED.
//   PRIVILEGED  everything else: needs the owner's signature (verify-statement.ps1). Includes infrastructure, identity,
//               scheduled tasks, ACLs, security configuration, credentials, destructive operations, run_as system, and any
//               change to the policy itself.
// The class is decided HERE, mechanically, from the signed policy and the job's own bytes; never from what a request says.
import path from 'node:path';
import { parseJson } from './canon.js';

/**
 * What can never be ROUTINE, whatever the policy says. Matched against every string of the statement and every step
 * script's text. A match means the job needs the owner's signature (PRIVILEGED).
 */
export const PRIVILEGED_PATTERNS = Object.freeze([
  [/\.claude([\\/]|$)|settings(\.local)?\.json|permissions-approved|bypassPermissions|permissions-drift/i, 'security configuration'], // protected-config-pattern
  [/\bicacls\b|\bcacls\b|Set-Acl|takeown|SetAccessControl|AddAccessRule/i, 'ACL change'],
  [/ScheduledTask|schtasks|\bsc(\.exe)?\s+(create|config|delete)|New-Service|Set-Service/i, 'scheduled task or service'],
  [/LocalUser|LocalGroup|\bnet(\.exe)?\s+(user|localgroup)\b|runas\b/i, 'identity'],
  [/cmdkey|SecureString|ProtectedData|secrets\.ps1|[\\/]\.secrets[\\/]|credential|password|api[_-]?key|token/i, 'credential'],
  [/Remove-Item|\brm\s+-|\brmdir\b|\bdel\s|rmSync|rmdirSync|unlinkSync|rimraf|Uninstall|msiexec|shutil\.rmtree|os\.remove/i, 'destructive (delete or uninstall)'],
  [/Set-ExecutionPolicy|\breg(\.exe)?\s+(add|delete)|ItemProperty\s+-Path\s+['"]?HK|Start-Process[^\n]*-Verb\s+RunAs/i, 'system configuration or elevation'],
  [/standing-policy|allowed_signers|MuseOps[\\/]Runner/i, 'runner policy or trust store'],
]);

/** Classes that are ALWAYS privileged, whatever the policy says: security configuration, credentials, the runner's own trust. */
export const ALWAYS_PRIVILEGED = Object.freeze(['security configuration', 'credential', 'runner policy or trust store']);
/**
 * What an operation of the standing policy lifts: a hash-pinned operation (reviewed, owner-listed bytes) may do admin work
 * (ACLs, services, tasks, system configuration) and named-path cleanup; an unpinned one may delete only if allow_delete.
 */
export function opAllows(op) {
  if (!op) return [];
  if (op.script_hashes) return PRIVILEGED_PATTERNS.map(([, why]) => why).filter((w) => !ALWAYS_PRIVILEGED.includes(w));
  return op.allow_delete ? ['destructive (delete or uninstall)'] : [];
}
export function privilegedReason(texts, allowed = []) {
  for (const t of texts) for (const [re, why] of PRIVILEGED_PATTERNS) if (!allowed.includes(why) && re.test(String(t))) return why;
  return null;
}
/** The step scripts of a routine job against its operation (the statement was already checked by routineCheck). */
export function routineScriptReason(st, sp, texts) {
  const op = Object.hasOwn(sp?.operations || {}, String(st.operation)) ? sp.operations[st.operation] : null;
  return privilegedReason(texts, opAllows(op));
}

const HOST = /^[A-Za-z0-9][A-Za-z0-9-]{1,31}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const exactKeys = (o, keys) => !!o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));
const int = (v, a, b) => Number.isSafeInteger(v) && v >= a && v <= b;
const REL = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const relOk = (p) => typeof p === 'string' && p.length <= 260 && REL.test(p) && p.split('/').every((s) => s !== '.' && s !== '..' && !s.endsWith('.'));
const EXT = ['.ps1', '.py', '.js', '.mjs', '.cjs', '.sh'];
/** Absolute Windows path, normalized, lowercase, no trailing separator; null if not acceptable. */
export function normPath(p) {
  if (typeof p !== 'string' || p.length > 260 || !/^[A-Za-z]:\\/.test(p) || /[\x00-\x1f"*?<>|]/.test(p) || p.split(/[\\/]/).includes('..')) return null;
  return path.win32.normalize(p).replace(/[\\]+$/, '').toLowerCase();
}
const inside = (child, root) => child === root || child.startsWith(`${root}\\`);

// ---------- the standing policy (owner-signed once, namespace museops-policy) ----------
const OP_KEYS = ['paths', 'max_timeout_min', 'run_as', 'script_hashes', 'allowed_args', 'allow_delete'];
const POLICY_KEYS = ['kind', 'seq', 'pcs', 'not_before', 'expires', 'reviewers', 'reviewers_required', 'allowed_repos', 'max_runs', 'max_validity_days', 'operations'];
/** Shape of the standing policy. Returns [] when valid. */
export function standingPolicyProblems(p) {
  if (!exactKeys(p, POLICY_KEYS)) return [`standing policy must have exactly ${POLICY_KEYS.join(', ')}`];
  const e = [];
  if (p.kind !== 'standing-policy') e.push('kind');
  if (!int(p.seq, 1, 2147483647)) e.push('seq');
  if (!Array.isArray(p.pcs) || !p.pcs.length || p.pcs.some((x) => !HOST.test(String(x)))) e.push('pcs (host names)');
  if (!ISO.test(String(p.not_before)) || !ISO.test(String(p.expires)) || Date.parse(p.expires) <= Date.parse(p.not_before)) e.push('not_before/expires');
  const rv = p.reviewers;
  if (!rv || typeof rv !== 'object' || Array.isArray(rv) || !Object.keys(rv).length || Object.entries(rv).some(([k, m]) => !/^reviewer-[a-z0-9][a-z0-9-]{0,39}$/.test(k) || !exactKeys(m, ['identity', 'host']) || !HOST.test(String(m.identity)) || !HOST.test(String(m.host)))) e.push('reviewers (reviewer-* -> { identity, host })');
  if (!int(p.reviewers_required, 1, 4)) e.push('reviewers_required');
  if (!Array.isArray(p.allowed_repos) || p.allowed_repos.some((r) => !/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(r))) e.push('allowed_repos');
  if (!int(p.max_runs, 1, 100000)) e.push('max_runs');
  if (!int(p.max_validity_days, 1, 366)) e.push('max_validity_days');
  const ops = p.operations;
  if (!ops || typeof ops !== 'object' || Array.isArray(ops) || !Object.keys(ops).length) e.push('operations');
  else {
    for (const [k, o] of Object.entries(ops)) {
      const keys = Object.keys(o || {});
      if (!/^[a-z][a-z0-9-]{2,40}$/.test(k) || !o || typeof o !== 'object' || !['paths', 'max_timeout_min'].every((x) => keys.includes(x)) || keys.some((x) => !OP_KEYS.includes(x))) { e.push(`operations.${k}`); continue; }
      if (!int(o.max_timeout_min, 1, 240)) e.push(`operations.${k}.max_timeout_min`);
      if (!Array.isArray(o.paths) || !o.paths.length || o.paths.some((x) => !normPath(x))) e.push(`operations.${k}.paths (absolute)`);
      else if (privilegedReason(o.paths)) e.push(`operations.${k}.paths name a privileged location (${privilegedReason(o.paths)})`);
      const runAs = o.run_as ?? 'job';
      if (!['job', 'system'].includes(runAs)) e.push(`operations.${k}.run_as`);
      if (o.script_hashes !== undefined && (!Array.isArray(o.script_hashes) || !o.script_hashes.length || o.script_hashes.some((h) => !/^[0-9a-f]{64}$/.test(String(h))))) e.push(`operations.${k}.script_hashes`);
      if (runAs === 'system' && o.script_hashes === undefined) e.push(`operations.${k}: run_as system needs script_hashes (an admin operation must be pinned to reviewed bytes)`);
      if (o.allowed_args !== undefined && (!Array.isArray(o.allowed_args) || o.allowed_args.some((v) => !Array.isArray(v) || v.some((a) => typeof a !== 'string' || a.length > 1024)))) e.push(`operations.${k}.allowed_args`);
      if (o.allow_delete !== undefined && typeof o.allow_delete !== 'boolean') e.push(`operations.${k}.allow_delete`);
    }
  }
  return e;
}

/**
 * Load and verify the standing policy: owner signature (namespace museops-policy), shape, window, this PC.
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
  if (t < Date.parse(p.not_before) || t >= Date.parse(p.expires)) return { ok: false, reason: 'standing policy is outside its signed window' };
  if (!p.pcs.includes(machine)) return { ok: false, reason: `standing policy is not for ${machine}` };
  return { ok: true, policy: p };
}

// ---------- a ROUTINE job statement ----------
export const ROUTINE_KEYS = ['kind', 'id', 'seq', 'pcs', 'repo', 'commit', 'entry', 'args', 'preflight', 'verify', 'rollback', 'files', 'timeout_min', 'max_runs', 'not_before', 'expires', 'run_as', 'secrets', 'operation', 'touches'];

/**
 * Is this statement entirely inside the standing policy? Returns { ok:true } or { ok:false, privileged:true, reason } (needs the
 * owner) or { ok:false, reason } (malformed). Mechanical: shape, window, PC, repo, operation kind, every touched path,
 * runtime, run_as job, no secrets, no privileged pattern anywhere in the statement.
 */
export function routineCheck(st, sp, { machine, now }) {
  if (!exactKeys(st, ROUTINE_KEYS) || st.kind !== 'job') return { ok: false, reason: `a routine statement has exactly ${ROUTINE_KEYS.join(', ')}` };
  if (typeof st.id !== 'string' || !/^[a-z][a-z0-9-]{2,63}$/.test(st.id) || !int(st.seq, 1, 2147483647)) return { ok: false, reason: 'id/seq' };
  if (!/^[0-9a-f]{40}$/.test(String(st.commit))) return { ok: false, reason: 'commit must be a full 40-hex sha' };
  if (!st.files || typeof st.files !== 'object' || Array.isArray(st.files) || !Object.keys(st.files).length || Object.keys(st.files).length > 200) return { ok: false, reason: 'files' };
  const lower = new Set();
  for (const [k, v] of Object.entries(st.files)) {
    if (!relOk(k) || !/^[0-9a-f]{64}$/.test(String(v)) || lower.has(k.toLowerCase())) return { ok: false, reason: `files entry ${k}` };
    lower.add(k.toLowerCase());
  }
  for (const n of ['entry', 'preflight', 'verify', 'rollback']) {
    const v = st[n];
    if (n !== 'entry' && v === null) continue;
    if (!relOk(v) || !lower.has(v.toLowerCase()) || !EXT.includes(path.extname(v).toLowerCase())) return { ok: false, reason: `${n} must be a hashed script with a supported interpreter` };
  }
  if (st.verify === null) return { ok: false, reason: 'a verify script is required' };
  if (!Array.isArray(st.args) || st.args.length > 32 || st.args.some((a) => typeof a !== 'string' || a.length > 1024 || /[\x00-\x1f]/.test(a))) return { ok: false, reason: 'args' };
  if (!int(st.timeout_min, 1, 240) || !int(st.max_runs, 1, 100000)) return { ok: false, reason: 'timeout_min/max_runs' };
  if (!ISO.test(String(st.not_before)) || !ISO.test(String(st.expires)) || Date.parse(st.expires) <= Date.parse(st.not_before)) return { ok: false, reason: 'not_before/expires' };
  if (!Array.isArray(st.pcs) || !st.pcs.length || st.pcs.some((x) => !HOST.test(String(x)))) return { ok: false, reason: 'pcs' };
  if (!Array.isArray(st.touches) || !st.touches.length || st.touches.length > 32) return { ok: false, reason: 'touches must list the absolute paths the job changes' };
  if (!Array.isArray(st.secrets)) return { ok: false, reason: 'secrets' };
  // ---- everything below is "inside the policy or PRIVILEGED" ----
  const priv = (reason) => ({ ok: false, privileged: true, reason: `PRIVILEGED: ${reason}; needs the owner's signature` });
  const strings = [st.id, st.repo, st.entry, st.preflight, st.verify, st.rollback, st.operation, ...st.args, ...st.touches, ...Object.keys(st.files)].filter((x) => typeof x === 'string');
  const op = Object.hasOwn(sp.operations, String(st.operation)) ? sp.operations[st.operation] : null;
  if (!op) return priv(`operation ${st.operation} is outside the standing policy`);
  const pr = privilegedReason(strings, opAllows(op));
  if (pr) return priv(pr);
  if (st.run_as !== (op.run_as ?? 'job')) return priv(`run_as ${st.run_as} is not what operation ${st.operation} allows`);
  if (st.secrets.length) return priv('credentials and secrets');
  if (!st.pcs.includes(machine)) return { ok: false, reason: `not for ${machine}` };
  if (!sp.allowed_repos.includes(st.repo)) return priv(`repo ${st.repo} is outside the standing policy`);
  const argSets = op.allowed_args ?? [[]];
  if (!argSets.some((v) => v.length === st.args.length && v.every((a, i) => a === st.args[i]))) return priv(`args are not one of the vectors operation ${st.operation} allows`);
  if (op.script_hashes) {
    for (const n of ['entry', 'preflight', 'verify', 'rollback']) {
      if (st[n] === null) continue;
      const h = st.files[Object.keys(st.files).find((k) => k.toLowerCase() === st[n].toLowerCase())];
      if (!op.script_hashes.includes(h)) return priv(`${n} script is not one the policy pins for operation ${st.operation}`);
    }
  }
  if (st.timeout_min > op.max_timeout_min) return priv(`timeout ${st.timeout_min} min exceeds the policy's ${op.max_timeout_min}`);
  if (st.max_runs > sp.max_runs) return priv(`max_runs ${st.max_runs} exceeds the policy's ${sp.max_runs}`);
  if (Date.parse(st.expires) - Date.parse(st.not_before) > sp.max_validity_days * 86400000) return priv('validity window longer than the policy allows');
  const roots = op.paths.map(normPath);
  for (const t of st.touches) {
    const n = normPath(t);
    if (!n) return { ok: false, reason: `touches entry ${t} is not an absolute path` };
    if (!roots.some((r) => inside(n, r))) return priv(`${t} is outside the paths of operation ${st.operation}`);
  }
  const tm = new Date(now).getTime();
  if (tm < Date.parse(st.not_before)) return { ok: false, notYet: true, reason: 'not yet valid' };
  if (tm >= Date.parse(st.expires)) return { ok: false, expired: true, reason: 'expired' };
  return { ok: true };
}
