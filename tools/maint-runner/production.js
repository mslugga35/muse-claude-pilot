// Production wiring for host.js --cycle. Before anything runs, every trust root must be admin-owned and writable by nobody
// else (trust.js aclProblems): the policy, allowed_signers, the trust folder and every file of the installed app. If any
// check fails the host refuses to run at all (fail closed) and says why. Nothing here touches any user profile.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseJson } from './canon.js';
import { readAcl, aclProblems, employerDenyProblems, loadAllowedSigners, sshVerify, verifyOwnerStatement, icaclsApplier, defaultPowershell } from './trust.js';
import { scheduledTaskExecutor } from './executor.js';
import { fetchRepoFile, defaultInterpreters } from './host.js';
import { LOADER_ENV } from './approvals.js';
import { postCheckProblems, makePostCheck } from './postcheck.js';
import { probeBoundary } from './boundary.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const APP_FILES = Object.freeze(['host.js', 'production.js', 'approvals.js', 'policy.js', 'postcheck.js', 'boundary.js', 'probe.js', 'trust.js', 'journal.js', 'outcomes.js', 'canon.js', 'executor.js', 'step-shim.js',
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
 * The OS boundary for this install (DESIGN 4.5), proven by the real-token probe AS THE JOB ACCOUNT (B4) plus the
 * employer DENY ACEs (B3). Returns async () => problems ([] = proven). Run at setup and at every host start.
 */
function boundaryProbeFor(policy, policyFile, executor) {
  const pc = policy.post_check;
  const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
  const interp = Object.values({ ...defaultInterpreters(), ...(policy.interpreters || {}), node: policy.node }).filter((x) => typeof x === 'string' && path.isAbsolute(x));
  const stepPath = String(process.env.PATH || process.env.Path || '').split(';').filter((x) => x && path.isAbsolute(x));
  const spec = {
    // CANNOT READ OR WRITE: the owner profile root, the runner policy and its signatures
    noAccess: [pc.profile, policyFile, policy.allowed_signers, ...(policy.standing_policy ? [policy.standing_policy, `${policy.standing_policy}.sig`] : [])],
    // CANNOT WRITE: the owner settings, hooks and pin (protected_files; folders are walked), the trust store, the runner
    // code, the interpreters and their folders, every folder on the step PATH
    noWrite: [...pc.settings_files, ...pc.protected_files.filter((f) => !isDir(f)), ...interp, ...interp.map((x) => path.dirname(x)), ...stepPath],
    noWriteTrees: [path.dirname(policyFile), path.resolve(HERE, '..', '..'), ...pc.protected_files.filter(isDir)],
    // CANNOT READ: the secure folder, the owner's secrets folder, every employer root (all walked: deep files by name)
    noReadTrees: [policy.dirs.secure, path.join(pc.profile, '.secrets'), ...policy.employer_roots],
  };
  return () => boundaryCheck({
    employerRoots: policy.employer_roots, jobSid: policy.job_sid,
    probe: () => probeBoundary({ executor, node: policy.node, runsDir: policy.dirs.runs, jobSid: policy.job_sid, applyAcl: icaclsApplier(), spec, canaryDir: policy.dirs.secure }),
  });
}

/** B3 + B4: every employer root must carry the inherited DENY for the job account, and the real-token probe must pass. */
export async function boundaryCheck({ employerRoots, jobSid, probe, readAclFn = readAcl }) {
  const employer = employerRoots.flatMap((r) => employerDenyProblems(readAclFn(r), jobSid, `employer root ${r}`));
  let p;
  try { p = await probe(); } catch (e) { p = [`boundary probe crashed (${String(e.message).slice(0, 80)})`]; }
  return [...employer, ...(Array.isArray(p) ? p : ['boundary probe gave no result'])];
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
  const executor = scheduledTaskExecutor({ node: policy.node, jobUser: policy.job_user, jobSid: policy.job_sid });
  return {
    ok: true,
    deps: {
      policy, dirs: policy.dirs, allowedSigners: policy.allowed_signers, jobSid: policy.job_sid, standing,
      verify: { ssh: sshVerify, owner: verifyOwnerStatement },
      executor,
      fetchRepo: (r, c, f) => fetchRepoFile(r, c, f), secrets: dpapiSecrets(policy.secret_store), applyAcl: icaclsApplier(),
      interp: { ...defaultInterpreters(), ...(policy.interpreters || {}), node: policy.node },
      // An unsafe or missing checker never stops recovery: it fails every post-check, which holds NEW jobs (quarantine).
      // the real-token probe, re-run at every host start before a NEW job; a failure holds new jobs, never recovery
      boundaryProbe: boundaryProbeFor(policy, policyFile, executor),
      postCheck: checkerProblems.length ? () => ({ ok: false, reason: checkerProblems.join('; ') }) : makePostCheck(policy.post_check, { node: policy.node }),
    },
  };
}

// CLI (setup step 8): node production.js --check-boundary <policy.json>   runs the real-token probe; exit 0 = proven.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]) && process.argv[2] === '--check-boundary') {
  let policy;
  try { policy = parseJson(fs.readFileSync(process.argv[3])); } catch (e) { console.log(`UNPROVEN: policy unreadable (${e.message})`); process.exit(3); }
  const run = policyProblems(policy).length ? Promise.resolve(['policy invalid'])
    : boundaryProbeFor(policy, process.argv[3], scheduledTaskExecutor({ node: policy.node, jobUser: policy.job_user, jobSid: policy.job_sid }))();
  run.then((p) => {
    console.log(p.length ? `UNPROVEN: ${p.join('; ')}` : 'ok: the job account (real token) could not read or write any protected location');
    process.exitCode = p.length ? 3 : 0;
  });
}
