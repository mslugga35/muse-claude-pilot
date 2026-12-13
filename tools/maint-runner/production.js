// Production wiring for host.js --cycle. Before anything runs, every trust root must be admin-owned and writable by nobody
// else (trust.js aclProblems): the policy, allowed_signers, the trust folder and every file of the installed app. If any
// check fails the host refuses to run at all (fail closed) and says why. Nothing here touches any user profile.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseJson } from './canon.js';
import { readAcl, aclProblems, jobAccessProblems, loadAllowedSigners, sshVerify, verifyOwnerStatement, icaclsApplier, defaultPowershell } from './trust.js';
import { scheduledTaskExecutor } from './executor.js';
import { fetchRepoFile, defaultInterpreters } from './host.js';
import { LOADER_ENV } from './approvals.js';
import { postCheckProblems, makePostCheck } from './postcheck.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const APP_FILES = Object.freeze(['host.js', 'production.js', 'approvals.js', 'policy.js', 'postcheck.js', 'trust.js', 'journal.js', 'outcomes.js', 'canon.js', 'executor.js', 'step-shim.js',
  'verify-statement.ps1', 'verify-statement-cli.ps1', 'steptask.ps1', 'secrets.ps1', path.join('..', 'pc2-worker', 'isolation.js')]);

/** Required policy fields and their shapes (strict: a typo never silently weakens anything). */
export function policyProblems(p) {
  const e = [];
  const keys = ['schema', 'machine', 'standing_policy', 'reviewers_required', 'allowed_repos', 'secrets', 'retry', 'max_attempts', 'interpreters', 'dirs', 'allowed_signers', 'job_user', 'job_sid', 'node', 'secret_store', 'employer_roots', 'post_check', 'statement_limits'];
  if (!p || typeof p !== 'object' || Array.isArray(p)) return ['policy is not an object'];
  for (const k of Object.keys(p)) if (!keys.includes(k)) e.push(`unknown key ${k}`);
  if (p.schema !== 'museops.runner-policy/2') e.push('schema');
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{1,31}$/.test(String(p.machine))) e.push('machine');
  if (!Number.isSafeInteger(p.reviewers_required) || p.reviewers_required < 1 || p.reviewers_required > 4) e.push('reviewers_required (1-4)');
  if (!Array.isArray(p.allowed_repos) || !p.allowed_repos.every((r) => /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(r))) e.push('allowed_repos');
  if (!p.secrets || typeof p.secrets !== 'object' || Object.keys(p.secrets).some((n) => !/^[A-Z][A-Z0-9_]{1,63}$/.test(n) || n.startsWith('MAINT_') || LOADER_ENV.test(n))) e.push('secrets');
  if (typeof p.node !== 'string' || !path.isAbsolute(p.node)) e.push('node (absolute path)');
  if (!p.interpreters || typeof p.interpreters !== 'object' || Object.entries(p.interpreters).some(([k, v]) => !['powershell', 'node', 'python', 'bash'].includes(k) || (v !== null && (typeof v !== 'string' || !path.isAbsolute(v))))) e.push('interpreters (absolute paths only)');
  for (const d of ['secure', 'runs', 'inbox', 'outbox']) if (!p.dirs || typeof p.dirs[d] !== 'string' || !path.isAbsolute(p.dirs[d])) e.push(`dirs.${d}`);
  if (typeof p.allowed_signers !== 'string' || !path.isAbsolute(p.allowed_signers)) e.push('allowed_signers');
  if (!/^[A-Za-z0-9._-]+\\museops-job-[a-z0-9][a-z0-9-]{0,19}$/.test(String(p.job_user))) e.push('job_user');
  if (!/^S-1-5-21-\d+-\d+-\d+-\d+$/.test(String(p.job_sid))) e.push('job_sid');
  if (!Array.isArray(p.employer_roots)) e.push('employer_roots');
  e.push(...postCheckProblems(p.post_check));
  if (p.statement_limits !== undefined) {
    const l = p.statement_limits;
    if (!l || typeof l !== 'object' || Object.keys(l).some((k) => !['max_validity_days', 'allow_unlimited_runs'].includes(k))
      || (l.max_validity_days !== undefined && !(Number.isSafeInteger(l.max_validity_days) && l.max_validity_days >= 1 && l.max_validity_days <= 732))
      || (l.allow_unlimited_runs !== undefined && typeof l.allow_unlimited_runs !== 'boolean')) e.push('statement_limits ({ max_validity_days 1-732, allow_unlimited_runs })');
  }
  if (p.standing_policy !== undefined && (typeof p.standing_policy !== 'string' || !path.isAbsolute(p.standing_policy))) e.push('standing_policy (absolute path; its signature is <path>.sig)');
  return e;
}

/** DPAPI LocalMachine store, admin-only folder, through secrets.ps1 (unchanged from v1). */
function dpapiSecrets(store) {
  return async (names) => {
    if (!names.length) return {};
    const r = spawnSync(defaultPowershell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(HERE, 'secrets.ps1'), '-Action', 'Get', '-Store', store, '-Names', names.join(',')], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    if (r.status !== 0) throw new Error('secret store: a named secret is missing or not readable');
    return parseJson(r.stdout);
  };
}

/**
 * The ROUTINE boundary is the OS (N2, DESIGN 4.5): the job account may neither read nor write the owner's profile (which
 * holds the Claude settings and the approval pin), the trust store, the policy, the standing policy or the journal, and
 * may not write the runner's code (it must read the step shim to run a step; that code is public). Fail closed.
 */
export function boundaryTargets(policy, policyFile) {
  const t = [
    { path: policy.post_check.profile, deny: 'rw', label: 'owner profile' },
    { path: path.dirname(policyFile), deny: 'rw', label: 'trust folder' },
    { path: policyFile, deny: 'rw', label: 'runner policy' },
    { path: policy.allowed_signers, deny: 'rw', label: 'allowed_signers' },
    { path: policy.dirs.secure, deny: 'rw', label: 'secure journal' },
    { path: HERE, deny: 'w', label: 'runner code folder' },
    ...APP_FILES.map((f) => ({ path: path.join(HERE, f), deny: 'w', label: f })),
  ];
  if (policy.standing_policy) t.push({ path: policy.standing_policy, deny: 'rw', label: 'standing policy' }, { path: `${policy.standing_policy}.sig`, deny: 'rw', label: 'standing policy signature' });
  return t;
}

export function productionDeps(policyFile) {
  let policy;
  try { policy = parseJson(fs.readFileSync(policyFile)); } catch (e) { return { ok: false, reason: `policy unreadable: ${e.message}` }; }
  const pp = policyProblems(policy);
  if (pp.length) return { ok: false, reason: `policy: ${pp.join(', ')}` };
  const problems = [];
  const check = (f, label) => problems.push(...aclProblems(readAcl(f), label));
  check(policyFile, 'policy.json');
  check(path.dirname(policyFile), 'trust folder');
  check(policy.allowed_signers, 'allowed_signers');
  for (const f of APP_FILES) check(path.join(HERE, f), f);
  // Every executable the host or a step launches, and the folder it lives in, must be admin-controlled too.
  const interp = { ...defaultInterpreters(), ...(policy.interpreters || {}), node: policy.node };
  for (const [k, exe] of Object.entries(interp)) {
    if (!exe) continue;
    if (!fs.existsSync(exe)) { if (k === 'node' || k === 'powershell') problems.push(`${k}: ${exe} not found`); continue; }
    check(exe, `${k} executable`); check(path.dirname(exe), `${k} folder`);
  }
  check(policy.dirs.secure, 'secure folder');
  if (problems.length) return { ok: false, reason: problems.join('; ') };
  const checkerProblems = [policy.post_check.drift_script, path.dirname(policy.post_check.drift_script)].flatMap((f) => aclProblems(readAcl(f), 'drift checker'));
  try { loadAllowedSigners(policy.allowed_signers); } catch (e) { return { ok: false, reason: e.message }; }
  // The standing policy (optional: without it every job needs the owner) is a trust root too.
  let standing = null;
  if (policy.standing_policy) {
    for (const f of [policy.standing_policy, `${policy.standing_policy}.sig`]) problems.push(...aclProblems(readAcl(f), path.basename(f)));
    if (problems.length) return { ok: false, reason: problems.join('; ') };
    standing = { bytes: fs.readFileSync(policy.standing_policy), signature: fs.readFileSync(`${policy.standing_policy}.sig`, 'utf8') };
  }
  return {
    ok: true,
    deps: {
      policy, dirs: policy.dirs, allowedSigners: policy.allowed_signers, jobSid: policy.job_sid, standing,
      verify: { ssh: sshVerify, owner: verifyOwnerStatement },
      executor: scheduledTaskExecutor({ node: policy.node, jobUser: policy.job_user, jobSid: policy.job_sid }),
      fetchRepo: (r, c, f) => fetchRepoFile(r, c, f), secrets: dpapiSecrets(policy.secret_store), applyAcl: icaclsApplier(),
      interp: { ...defaultInterpreters(), ...(policy.interpreters || {}), node: policy.node },
      // An unsafe or missing checker never stops recovery: it fails every post-check, which holds NEW jobs (quarantine).
      // re-proven at every host start; a failure holds NEW jobs (quarantine), never recovery
      boundaryProblems: jobAccessProblems(boundaryTargets(policy, policyFile), policy.job_sid),
      postCheck: checkerProblems.length ? () => ({ ok: false, reason: checkerProblems.join('; ') }) : makePostCheck(policy.post_check, { node: policy.node }),
    },
  };
}

// CLI (setup step 8): node production.js --check-boundary <policy.json>   exit 0 = the job account is outside the boundary.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]) && process.argv[2] === '--check-boundary') {
  let policy;
  try { policy = parseJson(fs.readFileSync(process.argv[3])); } catch (e) { console.log(`UNPROVEN: policy unreadable (${e.message})`); process.exit(3); }
  const p = policyProblems(policy).length ? ['policy invalid'] : jobAccessProblems(boundaryTargets(policy, process.argv[3]), policy.job_sid);
  console.log(p.length ? `UNPROVEN: ${p.join('; ')}` : 'ok: the job account cannot read or write the protected locations');
  process.exitCode = p.length ? 3 : 0;
}
