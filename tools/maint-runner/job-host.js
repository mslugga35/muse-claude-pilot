// Runs one approved script job as the dedicated job identity (museops-job-<pc>), started by the JEA function
// Start-ApprovedJob through a one-shot scheduled task. The job identity cannot read the broker's key store, the broker's
// state, the inbox or any other job's secrets. Everything it needs is in <runDir>, prepared by the endpoint:
//   spec.json     manifest, hash, step files, interpreters, attempt, recover  (admin-written, job identity read-only)
//   steps\        the approved script bytes, hash-verified at staging          (admin-written, job identity read-only)
//   secrets.json  the job's named secrets; read once and deleted here          (job identity only)
//   work\         logs, temp, status.json (heartbeat + job-reported details)   (job identity modify, broker read)
// TRUST: work\status.json is written by the job identity, so it is only a liveness signal and a description. The result
// that counts is this process's EXIT CODE, which Task Scheduler records (LastTaskResult) and the endpoint reads in
// Stop-ApprovedJob: 0 succeeded, 10 failed, 11 rolled-back, 12 rollback-failed. Retry and recovery decisions come from the
// admin-written spec (attempt, recover), never from the job-writable status.
//   node job-host.js <runDir>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJson } from './canon.js';
import { redactWith } from './journal.js';
import { runScriptJob, rollbackOnly } from './runner.js';

export const EXIT = Object.freeze({ succeeded: 0, failed: 10, 'rolled-back': 11, 'rollback-failed': 12 });
/** The host itself broke (not a job verdict): the endpoint keeps the run pending recovery instead of recording a result. */
export const HOST_ERROR_EXIT = 20;

function writeStatus(work, s) {
  const f = path.join(work, 'status.json');
  fs.writeFileSync(`${f}.tmp`, JSON.stringify({ ...s, heartbeat_at: new Date().toISOString() }));
  fs.renameSync(`${f}.tmp`, f);
}

export async function hostRun(runDir, { tickMs } = {}) {
  const spec = parseJson(fs.readFileSync(path.join(runDir, 'spec.json')));
  const { manifest, hash, files, interp } = spec;
  const attempt = Number.isSafeInteger(spec.attempt) && spec.attempt > 0 ? spec.attempt : 1;
  const work = path.join(runDir, 'work');
  fs.mkdirSync(work, { recursive: true });
  let secrets = {};
  const sf = path.join(runDir, 'secrets.json');
  if (fs.existsSync(sf)) { secrets = JSON.parse(fs.readFileSync(sf, 'utf8')); fs.rmSync(sf, { force: true }); }
  const redact = redactWith(secrets);
  const base = { hash, id: manifest.id, attempt, pid: process.pid };
  if (spec.recover === true) {
    // The endpoint saw the previous start of this hash never finish (crash, reboot, stopped): roll back first.
    writeStatus(work, { ...base, state: 'running', reason: 'recovering an interrupted run: rollback first' });
    const rb = await rollbackOnly({ manifest, hash, workDir: work, files, secrets, redact, interp, tickMs, onTick: () => writeStatus(work, { ...base, state: 'running', reason: 'recovery rollback' }) });
    const retry = rb.state === 'rolled-back' && manifest.retry_on_interrupt === true && attempt <= (manifest.max_attempts || 2);
    if (!retry) { const s = { ...base, state: rb.state, reason: rb.reason, finished_at: new Date().toISOString() }; writeStatus(work, s); return s; }
  }
  writeStatus(work, { ...base, state: 'running', started_at: new Date().toISOString() });
  const res = await runScriptJob({ manifest, hash, workDir: work, files, secrets, redact, interp, attempt, tickMs, onTick: () => writeStatus(work, { ...base, state: 'running' }) });
  const done = { ...base, state: res.state, reason: redact(res.reason), steps: res.steps, finished_at: new Date().toISOString() };
  writeStatus(work, done);
  return done;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  hostRun(process.argv[2]).then((r) => { process.exitCode = EXIT[r.state] ?? EXIT.failed; }, (e) => { console.error(`job-host: ${String(e.message).slice(0, 200)}`); process.exitCode = HOST_ERROR_EXIT; });
}
