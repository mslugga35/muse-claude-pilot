// Trust roots (DESIGN-v2.md section 3): the pinned allowed_signers file, signature checks through ssh-keygen -Y verify (the
// same mechanism as PC1's verify-statement.ps1, which this module calls for owner statements), and the ACL rules that keep
// the trust store, the policy and the employer folders out of reach of agents and jobs. No crypto is reimplemented here.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === 'win32';
const SYS = process.env.SystemRoot || 'C:\\Windows';

export const OWNER = 'museops-owner';
export const OWNER_NAMESPACES = Object.freeze(['museops-job', 'museops-release', 'museops-credential', 'museops-policy']);
export const REVIEW_NS = 'museops-review';
export const AUTHOR_NS = 'museops-author';
export const REVIEWER = /^reviewer-[a-z0-9][a-z0-9-]{0,39}$/;
export const SIG = /^-----BEGIN SSH SIGNATURE-----\r?\n[A-Za-z0-9+/=\r\n]{20,4000}-----END SSH SIGNATURE-----\r?\n?$/;

export const defaultKeygen = () => (IS_WIN ? path.join(SYS, 'System32', 'OpenSSH', 'ssh-keygen.exe') : 'ssh-keygen');
export const defaultPowershell = () => (IS_WIN ? path.join(SYS, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'pwsh');

// ---------- allowed_signers ----------
/** Parse an OpenSSH allowed_signers file into [{ principal, namespaces, type, key }]. Throws on anything unexpected. */
export function parseAllowedSigners(text) {
  const out = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(\S+)\s+namespaces="([a-z0-9,-]+)"\s+(ssh-ed25519)\s+([A-Za-z0-9+/]+={0,2})(\s+.*)?$/.exec(line);
    if (!m) throw new Error('allowed_signers: every key line must be "<principal> namespaces=\\"...\\" ssh-ed25519 <key>"');
    out.push({ principal: m[1], namespaces: m[2].split(','), type: m[3], key: m[4] });
  }
  return out;
}

/** Rules for the pinned file: one owner, reviewer-* principals only, namespaces per role, and one key = one principal. */
export function allowedSignersProblems(entries) {
  const p = [];
  const owners = entries.filter((e) => e.principal === OWNER);
  if (owners.length !== 1) p.push(`exactly one ${OWNER} key is required (found ${owners.length})`);
  const seenP = new Set(); const seenK = new Map();
  for (const e of entries) {
    if (e.principal !== OWNER && !REVIEWER.test(e.principal)) p.push(`unknown principal ${e.principal}`);
    if (seenP.has(e.principal)) p.push(`principal ${e.principal} listed twice`);
    seenP.add(e.principal);
    if (seenK.has(e.key)) p.push(`one key is listed for both ${seenK.get(e.key)} and ${e.principal}`);
    else seenK.set(e.key, e.principal);
    const allowed = e.principal === OWNER ? OWNER_NAMESPACES : [REVIEW_NS, AUTHOR_NS];
    if (!e.namespaces.length || e.namespaces.some((n) => !allowed.includes(n))) p.push(`${e.principal}: namespaces must be within ${allowed.join(',')}`);
  }
  return p;
}

export function loadAllowedSigners(file) {
  const entries = parseAllowedSigners(fs.readFileSync(file, 'utf8'));
  const problems = allowedSignersProblems(entries);
  if (problems.length) throw new Error(`allowed_signers refused: ${problems.join('; ')}`);
  return entries;
}

// ---------- signatures ----------
/**
 * ssh-keygen -Y verify of `data` (exact bytes, on stdin) by `principal` in `namespace`. Returns { ok } or
 * { ok:false, unavailable:true } when the verifier itself could not run (a retryable condition, never a pass).
 */
export function sshVerify({ keygen = defaultKeygen(), allowedSigners, principal, namespace, data, signature, scratch }) {
  if (typeof signature !== 'string' || !SIG.test(signature)) return { ok: false, reason: 'not an SSH signature' };
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(principal) || !/^museops-[a-z]+$/.test(namespace)) return { ok: false, reason: 'bad principal or namespace' };
  fs.mkdirSync(scratch, { recursive: true });
  const sigFile = path.join(scratch, `${principal}.${namespace}.${process.pid}.${Date.now()}.sig`);
  fs.writeFileSync(sigFile, signature);
  try {
    const r = spawnSync(keygen, ['-Y', 'verify', '-f', allowedSigners, '-I', principal, '-n', namespace, '-s', sigFile], { input: data, timeout: 30000, windowsHide: true, cwd: scratch });
    if (r.error) return { ok: false, unavailable: true, reason: `ssh-keygen: ${r.error.code || r.error.message}` };
    return r.status === 0 ? { ok: true } : { ok: false, reason: `signature by ${principal} (${namespace}) does not verify` };
  } finally { fs.rmSync(sigFile, { force: true }); }
}

/**
 * The owner statement through PC1's verify-statement.ps1 (via verify-statement-cli.ps1). Returns { ok, reason } or
 * { ok:false, unavailable:true, reason } when PowerShell could not run it.
 */
export function verifyOwnerStatement({ powershell = defaultPowershell(), statementPath, signaturePath, allowedSigners, machine, state, now, scratch }) {
  const stateFile = path.join(scratch, 'verifier-state.json');
  fs.writeFileSync(stateFile, JSON.stringify(state));
  const nowIso = new Date(now).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const r = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(HERE, 'verify-statement-cli.ps1'),
    '-StatementPath', statementPath, '-SignaturePath', signaturePath, '-AllowedSigners', allowedSigners, '-Machine', machine, '-StateFile', stateFile, '-NowUtc', nowIso],
  { encoding: 'utf8', timeout: 90000, windowsHide: true });
  if (r.error) return { ok: false, unavailable: true, reason: `verifier unavailable (${r.error.code || 'spawn failed'})` };
  const line = String(r.stdout || '').trim().split(/\r?\n/).reverse().find((l) => l.startsWith('{'));
  let o = null;
  try { o = line ? JSON.parse(line) : null; } catch { o = null; }
  if (!o) return { ok: false, unavailable: true, reason: `verifier unavailable (no answer, exit ${r.status})` };
  if (r.status === 4) return { ok: false, unavailable: true, reason: o.reason };
  return { ok: o.ok === true && r.status === 0, reason: String(o.reason || '') };
}

// ---------- ACLs ----------
export const SID = Object.freeze({ ADMINS: 'S-1-5-32-544', SYSTEM: 'S-1-5-18', TRUSTED_INSTALLER: 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464' });
const TRUSTED = new Set([SID.ADMINS, SID.SYSTEM, SID.TRUSTED_INSTALLER]);
// FileSystemRights bits that let a holder change a file or its ACL: WriteData, AppendData, WriteEA, DeleteChild,
// WriteAttributes, Delete, WRITE_DAC, WRITE_OWNER, GENERIC_ALL, GENERIC_WRITE.
const WRITE_MASK = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000;

/**
 * acl = { owner: sid, rules: [{ sid, type: 'Allow'|'Deny', rights: int }] } (as readAcl returns it).
 * A trust file is safe when its owner is Administrators/SYSTEM/TrustedInstaller and no other SID is allowed any write right.
 */
export function aclProblems(acl, label = 'file') {
  if (!acl || typeof acl !== 'object' || !Array.isArray(acl.rules)) return [`${label}: ACL unreadable`];
  const p = [];
  if (!TRUSTED.has(acl.owner)) p.push(`${label}: owned by ${acl.owner}, not Administrators/SYSTEM`);
  for (const r of acl.rules) {
    if (r.type === 'Allow' && (Number(r.rights) & WRITE_MASK) && !TRUSTED.has(r.sid)) p.push(`${label}: ${r.sid} can write it`);
  }
  return p;
}

/** The job account must have an explicit, inherited DENY that covers reading on every employer root. */
export function employerDenyProblems(acl, jobSid, label = 'folder') {
  if (!acl || !Array.isArray(acl.rules)) return [`${label}: ACL unreadable`];
  const deny = acl.rules.find((r) => r.type === 'Deny' && r.sid === jobSid && (Number(r.rights) & 0x1) && /ContainerInherit/.test(String(r.inherit || '')) && /ObjectInherit/.test(String(r.inherit || '')));
  return deny ? [] : [`${label}: no inherited DENY for the job account ${jobSid}`];
}

/** Read an ACL with Get-Acl (read-only). */
export function readAcl(file, powershell = defaultPowershell()) {
  const ps = '$ErrorActionPreference="Stop"; $a = Get-Acl -LiteralPath $env:MAINT_ACL_PATH; $sid=[Security.Principal.SecurityIdentifier];'
    + ' @{ owner = $a.GetOwner($sid).Value; rules = @($a.GetAccessRules($true, $true, $sid) | ForEach-Object { @{ sid = $_.IdentityReference.Value; type = [string]$_.AccessControlType; rights = [int64]$_.FileSystemRights; inherit = [string]$_.InheritanceFlags } }) } | ConvertTo-Json -Depth 4 -Compress';
  const r = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 60000, windowsHide: true, env: { ...process.env, MAINT_ACL_PATH: file } });
  if (r.status !== 0) return null;
  try { const o = JSON.parse(r.stdout); return { owner: o.owner, rules: Array.isArray(o.rules) ? o.rules : o.rules ? [o.rules] : [] }; } catch { return null; }
}

// ---------- the ROUTINE boundary: the OS (N2) ----------
/**
 * Every SID in a job-account token that an ACE could name: the account itself plus the well-known groups a standard user
 * running as an S4U batch task carries. An ACE for any of them counts as the job's.
 */
export const JOB_TOKEN_SIDS = Object.freeze(['S-1-1-0', 'S-1-5-32-545', 'S-1-5-11', 'S-1-5-3', 'S-1-5-4', 'S-1-2-0', 'S-1-2-1', 'S-1-5-15', 'S-1-5-113', 'S-1-5-32-546']);
const READ_BITS = 0x1 | 0x8 | 0x20 | 0x10000000 | 0x80000000 | 0x20000000; // ReadData/List, ReadEA, Execute/Traverse, GENERIC_ALL/READ/EXECUTE
/**
 * Effective-access proof for the job account, fail closed: for each { path, deny: 'rw' | 'w' } the job may not hold the
 * named rights through any Allow ACE (its own SID or a token group) that a Deny ACE does not fully cancel. An unreadable ACL
 * is a problem. readAcl is injected (tests use a fake reader).
 */
export function jobAccessProblems(targets, jobSid, readAclFn = readAcl) {
  const mine = new Set([jobSid, ...JOB_TOKEN_SIDS]);
  const p = [];
  for (const { path: f, deny, label = path.basename(f) } of targets) {
    const acl = readAclFn(f);
    if (!acl || !Array.isArray(acl.rules)) { p.push(`${label}: ACL unreadable (fail closed)`); continue; }
    let allow = 0n; let denied = 0n;
    for (const r of acl.rules) {
      if (!mine.has(r.sid)) continue;
      const bits = BigInt(Math.trunc(Number(r.rights) || 0)) & 0xFFFFFFFFn;
      if (r.type === 'Deny') denied |= bits; else if (r.type === 'Allow') allow |= bits;
    }
    const eff = allow & ~denied;
    if (mine.has(acl.owner)) p.push(`${label}: owned by a job-account SID (implicit WRITE_DAC)`);
    if (deny.includes('w') && (eff & BigInt(WRITE_MASK)) !== 0n) p.push(`${label}: the job account can WRITE it`);
    if (deny.includes('r') && (eff & BigInt(READ_BITS)) !== 0n) p.push(`${label}: the job account can READ it`);
  }
  return p;
}

// ---------- per-run folder plans (applied with icacls by the host; tests check the plan) ----------
const A = `*${SID.ADMINS}:(OI)(CI)F`; const S = `*${SID.SYSTEM}:(OI)(CI)F`;
/**
 * The ACLs for one run. steps/ = admin write + job read; work/ and secret/ = the job may add and change CHILDREN but may not
 * delete, rename or relink the folder itself (so later steps always find their working folder and log). The runs root grants
 * the job nothing, so no run can reach another. For run_as system the job account gets nothing at all.
 */
const JOB_FOLDER = '(RD,RA,REA,X,RC,S,WD,AD)'; // list, traverse, read attributes, add file, add subfolder: no DELETE, no WRITE_DAC
export function runAclPlan({ runDir, runAs, jobSid }) {
  const job = runAs === 'job';
  return [
    { path: runDir, grants: [A, S, ...(job ? [`*${jobSid}:(RX)`] : [])] },
    { path: path.join(runDir, 'steps'), grants: [A, S, ...(job ? [`*${jobSid}:(OI)(CI)RX`] : [])] },
    { path: path.join(runDir, 'work'), grants: [A, S, ...(job ? [`*${jobSid}:${JOB_FOLDER}`, `*${jobSid}:(OI)(CI)(IO)M`] : [])] },
    { path: path.join(runDir, 'secret'), grants: [A, S, ...(job ? [`*${jobSid}:${JOB_FOLDER}`, `*${jobSid}:(OI)(CI)(IO)M`] : [])] },
  ];
}
/**
 * After a run (the host has already deleted work/ and secret/, so nothing the job created or owns is left), every job ACE on
 * what remains is removed. No /T: nothing below is followed.
 */
export function runRevokePlan({ runDir, jobSid }) { return [{ path: runDir, remove: jobSid }, { path: path.join(runDir, 'steps'), remove: jobSid }]; }

/** icacls argv for one plan entry. */
export function icaclsArgs(entry) {
  if (entry.remove) return [entry.path, '/remove:g', `*${entry.remove}`, '/Q'];
  return [entry.path, '/inheritance:r', '/grant:r', ...entry.grants, '/Q'];
}
export function icaclsApplier() {
  return (plan) => {
    for (const e of plan) {
      const r = spawnSync(path.join(SYS, 'System32', 'icacls.exe'), icaclsArgs(e), { encoding: 'utf8', windowsHide: true, timeout: 60000 });
      if (r.status !== 0) throw new Error(`icacls failed on ${path.basename(e.path)} (exit ${r.status})`);
    }
  };
}

/**
 * A signing identity's PRIVATE key file: owned by that identity's account and readable by NOBODY else (N5): not
 * Administrators, not SYSTEM, not another account. (The runner signs nothing, so it needs no key.) Fail closed.
 */
export function keyFileProblems(acl, ownerSid, label = 'signing key') {
  if (!acl || !Array.isArray(acl.rules)) return [`${label}: ACL unreadable`];
  const p = [];
  if (acl.owner !== ownerSid) p.push(`${label}: owned by ${acl.owner}, not by its identity ${ownerSid}`);
  for (const r of acl.rules) if (r.type === 'Allow' && r.sid !== ownerSid) p.push(`${label}: ${r.sid} can access it`);
  if (!acl.rules.some((r) => r.type === 'Allow' && r.sid === ownerSid)) p.push(`${label}: its identity has no access`);
  return p;
}

// CLI: node trust.js --check-key <private key file> [--owner-sid <SID>]   (default: the current account). Exit 0 = safe.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]) && process.argv[2] === '--check-key') {
  const a = process.argv.slice(2); const get = (n) => a[a.indexOf(n) + 1];
  const me = spawnSync(defaultPowershell(), ['-NoProfile', '-Command', '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'], { encoding: 'utf8' }).stdout.trim();
  const p = keyFileProblems(readAcl(get('--check-key')), a.includes('--owner-sid') ? get('--owner-sid') : me);
  console.log(p.length ? `UNSAFE: ${p.join('; ')}` : 'ok: owner-only');
  process.exitCode = p.length ? 3 : 0;
}
