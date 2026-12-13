// Runs the OS-boundary probe (probe.ps1) as the job account and turns its result into problems (DESIGN-v2.md 4.5).
// Fail closed: a probe that is refused, lost, times out or exits non-zero means "boundary NOT proven".
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAclPlan, runRevokePlan, defaultPowershell } from './trust.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROBE = path.join(HERE, 'probe.ps1');
/** argv that runs the probe (Windows PowerShell 5.1, native per-right access checks). */
export const probeArgv = (powershell, targetsFile) => [powershell, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PROBE, targetsFile];
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/**
 * List a folder tree as the host (SYSTEM) sees it: every folder and file, bounded. Returns problems (U2): a folder that
 * cannot be listed is NOT skipped silently, it fails the proof; only an absent ROOT is fine (the probe then checks that
 * nothing can be created there). Links/junctions are probed themselves but not followed (their target is not this tree).
 */
function walk(root, out, cap) {
  const stack = [root]; const problems = [];
  while (stack.length) {
    const d = stack.pop();
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) {
      if (d === root && e.code === 'ENOENT') continue;
      if (e.code === 'ENOTDIR' && d === root) continue; // a file root: probed by name
      problems.push(`${d}: cannot be listed (${e.code}); its contents cannot be proven (fail closed)`); continue;
    }
    for (const e of ents) {
      if (out.length >= cap) return [...problems, `${root}: more than ${cap} entries; too large to prove (fail closed)`];
      const f = path.join(d, e.name);
      out.push(f);
      if (e.isDirectory() && !e.isSymbolicLink()) stack.push(f);
    }
  }
  return problems;
}

/**
 * B4: what the job account must NOT reach, expanded by the host into explicit paths (a planted Allow on a deep file is
 * probed by name, because the job cannot list a folder it is denied), plus the two controls:
 *   noWrite      paths (file or folder itself)       noWriteTrees  folders, every entry below them too
 *   noRead       paths                               noReadTrees   folders, every entry below them too
 *   noAccess     paths (neither read nor write)      canary        an admin-only file that MUST be refused (negative control)
 *   work         the probe's own folder that it MUST be able to write (positive control)
 * Returns { targets, problems }: a tree too large to list within `cap` entries is a problem (fail closed).
 */
export function probeTargets({ noWrite = [], noWriteTrees = [], noRead = [], noReadTrees = [], noAccess = [], canary = null, work = null, cap = 100000 }) {
  const t = []; const problems = [];
  const add = (p, deny) => t.push({ path: p, deny });
  for (const p of noAccess) add(p, 'rw');
  for (const p of noWrite) add(p, 'w');
  for (const p of noRead) add(p, 'r');
  for (const [roots, deny] of [[noWriteTrees, 'w'], [noReadTrees, 'r']]) {
    for (const r of roots) {
      add(r, deny);
      const below = [];
      problems.push(...walk(r, below, cap));
      for (const f of below) add(f, deny);
    }
  }
  if (canary) add(canary, 'rw');
  if (work) t.push({ path: work, expect: 'w' });
  return { targets: t, problems };
}

/**
 * Launch the probe as the job account through the executor, wait for its exit evidence, clean up. Returns problems ([] =
 * proven). deps: { executor, powershell, runsDir, jobSid, applyAcl, spec: probeTargets arguments, canaryDir, timeoutMs, pollMs }.
 * The positive control is the probe's own work folder; the negative control is a fresh canary file in canaryDir
 * (admin-only), created here and removed afterwards.
 */
export async function probeBoundary({ executor, node, powershell = defaultPowershell(), runsDir, jobSid, applyAcl, spec = {}, canaryDir = null, timeoutMs = 300000, pollMs = 500, now = () => new Date() }) {
  const id = `boundary-probe-${now().getTime()}`;
  const runDir = path.join(runsDir, id);
  const run = { run_id: id, run_as: 'job', run_dir: runDir };
  let handle = null; let canary = null;
  try {
    for (const sub of ['steps', 'work', 'secret']) fs.mkdirSync(path.join(runDir, sub), { recursive: true }); // every folder the ACL plan names (U1)
    applyAcl(runAclPlan({ runDir, runAs: 'job', jobSid }));
    const work = path.join(runDir, 'work');
    if (canaryDir) { canary = path.join(canaryDir, `${id}.canary`); fs.writeFileSync(canary, 'admin-only canary'); }
    const { targets, problems } = probeTargets({ ...spec, canary, work });
    if (problems.length) return problems;
    const targetsFile = path.join(runDir, 'steps', 'targets.json');
    fs.writeFileSync(targetsFile, JSON.stringify(targets));
    const specFile = path.join(runDir, 'steps', 'probe.spec.json');
    const sys = process.env.SystemRoot;
    fs.writeFileSync(specFile, JSON.stringify({ argv: probeArgv(powershell, targetsFile), cwd: work, env: { ...(sys ? { SystemRoot: sys, PATH: path.join(sys, 'System32') } : {}), TEMP: work, TMP: work }, secret_file: null, log_file: path.join(work, 'probe.out.log'), err_file: null, timeout_ms: timeoutMs }));
    handle = { ...executor.handleFor(run, 'probe', 1), timeout_min: Math.max(1, Math.ceil(timeoutMs / 60000)) };
    handle = await executor.launch(handle, specFile, run);
    const until = Date.now() + timeoutMs + 30000;
    let ev = { state: 'running' };
    while (ev.state === 'running' && Date.now() < until) { await sleep(pollMs); ev = await executor.inspect(handle); }
    if (ev.state !== 'exited') return [`boundary probe did not complete (${ev.state}): not proven`];
    if (ev.code === 0) return [];
    let out = '';
    try { out = fs.readFileSync(path.join(work, 'probe.out.log'), 'utf8').slice(0, 2000); } catch { /* none */ }
    const lines = out.split(/\r?\n/);
    const reached = lines.filter((l) => l.startsWith('REACHED ')).map((l) => `the job account can ${l.slice(8).trim()}`);
    const unknown = lines.filter((l) => l.startsWith('UNKNOWN ')).map((l) => `unknown access result (fail closed): ${l.slice(8).trim()}`);
    if (ev.code === 5) return ['boundary probe positive control failed (it could not add a file to its own work folder): not proven'];
    const p = [...reached, ...unknown].slice(0, 50);
    return p.length ? p : [`boundary probe exited ${ev.code}: not proven`];
  } catch (e) {
    return [`boundary probe could not run (${String(e.message).slice(0, 120)}): not proven`];
  } finally {
    try { if (handle) await executor.cleanup(handle, run); } catch { /* the problems above already fail closed */ }
    try { applyAcl(runRevokePlan({ runDir, jobSid })); } catch { /* idem */ }
    fs.rmSync(runDir, { recursive: true, force: true });
    if (canary) fs.rmSync(canary, { force: true });
  }
}
