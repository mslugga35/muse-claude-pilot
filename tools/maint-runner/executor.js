// Step executors (DESIGN-v2.md section 6). The host never trusts a job to report its own result: it asks the executor what
// happened to the exact launch it recorded BEFORE launching (a deterministic handle), so after a crash or reboot it can
// reconcile instead of guessing. Interface:
//   handleFor(run, phase, n) -> handle (persisted by the host before launch)
//   launch(handle, specFile, run) -> handle (may add fields, e.g. pid)
//   inspect(handle) -> { state: 'running' } | { state: 'exited', code } | { state: 'lost' }
//   kill(handle, run)      end the step's process tree now (timeout)                         -> { ok, reason }
//   cleanup(handle, run)   after every step: remove the launch, end every leftover process of
//                          the job account, and CONFIRM it (the host advances only on ok)  -> { ok, reason }
//
// scheduledTaskExecutor = PRODUCTION (Windows): one one-shot task per step, principal checked by exact SID; the result is
//   Task Scheduler's LastTaskResult for that task, written by the Task Scheduler service.
// processExecutor = TESTS / DEV ONLY: a detached child of the host as the same user; the shim writes the exit code to an
//   evidence file. It shares the host's account, so it is NOT a security boundary.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultPowershell } from './trust.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === 'win32';
export const SHIM = path.join(HERE, 'step-shim.js');

export function killTree(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  if (IS_WIN) spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
  else { try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } }
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
async function confirmDead(pid) {
  for (let i = 0; i < 20; i += 1) { if (!pid || !alive(pid)) return { ok: true }; await new Promise((r) => { setTimeout(r, 100); }); }
  return { ok: false, reason: `process ${pid} survived the kill` };
}

export function processExecutor({ node = process.execPath, evidenceDir }) {
  return {
    kind: 'process',
    handleFor(run, phase, n) { return { kind: 'process', name: `${run.run_id}-${phase}-${n}`, evidence: path.join(evidenceDir, `${run.run_id}-${phase}-${n}.exit`) }; },
    async launch(handle, specFile) {
      fs.mkdirSync(path.dirname(handle.evidence), { recursive: true });
      const child = spawn(node, [SHIM, specFile, handle.evidence], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      return { ...handle, pid: child.pid };
    },
    async inspect(handle) {
      try { const c = Number.parseInt(fs.readFileSync(handle.evidence, 'utf8'), 10); if (Number.isInteger(c)) return { state: 'exited', code: c }; } catch { /* not finished */ }
      if (handle.pid && alive(handle.pid)) return { state: 'running' };
      // the shim may have just written its evidence and exited
      try { const c = Number.parseInt(fs.readFileSync(handle.evidence, 'utf8'), 10); if (Number.isInteger(c)) return { state: 'exited', code: c }; } catch { /* lost */ }
      return { state: 'lost' };
    },
    async kill(handle) { killTree(handle.pid); return confirmDead(handle.pid); },
    async cleanup(handle) { if (handle.pid && alive(handle.pid)) killTree(handle.pid); return confirmDead(handle.pid); },
  };
}

/** Production executor: steptask.ps1 drives Task Scheduler. Every argument is built here from validated values. */
export function scheduledTaskExecutor({ powershell = defaultPowershell(), node, jobUser, jobSid, stepTask = path.join(HERE, 'steptask.ps1') }) {
  if (!/^S-1-5-21-\d+-\d+-\d+-\d+$/.test(String(jobSid))) throw new Error('job account SID invalid');
  const call = (args) => {
    const r = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', stepTask, ...args], { encoding: 'utf8', timeout: 180000, windowsHide: true });
    const line = String(r.stdout || '').trim().split(/\r?\n/).reverse().find((l) => l.startsWith('{'));
    try { return line ? JSON.parse(line) : { ok: false, reason: `steptask exit ${r.status}` }; } catch { return { ok: false, reason: 'steptask: bad output' }; }
  };
  const common = (h) => ['-TaskName', h.name, '-RunAs', h.run_as, '-JobSid', jobSid];
  return {
    kind: 'task',
    handleFor(run, phase, n) { return { kind: 'task', name: `MuseOps-Step-${run.run_id}-${phase}-${n}`, run_as: run.run_as, started_at: new Date().toISOString() }; },
    async launch(handle, specFile, run) {
      const r = call(['-Action', 'Launch', ...common(handle), '-JobUser', jobUser, '-Node', node, '-Shim', SHIM, '-Spec', specFile, '-TimeoutMin', String(run.statement.timeout_min)]);
      if (!r.ok) throw new Error(`launch refused: ${r.reason}`);
      return handle;
    },
    async inspect(handle) {
      const r = call(['-Action', 'Inspect', ...common(handle), '-StartedAt', handle.started_at]);
      if (r.state === 'exited' && Number.isSafeInteger(r.code)) return { state: 'exited', code: r.code };
      if (r.state === 'lost') return { state: 'lost' };
      // running, queued, or Task Scheduler unavailable: never guess an outcome; ask again (the run deadline still applies)
      return { state: 'running' };
    },
    async kill(handle) { const r = call(['-Action', 'Kill', ...common(handle)]); return { ok: r.ok === true, reason: r.reason }; },
    async cleanup(handle) { const r = call(['-Action', 'Remove', ...common(handle)]); return { ok: r.ok === true, reason: r.reason }; },
  };
}
