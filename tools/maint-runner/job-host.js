// Runs one approved script job as the dedicated job identity (museops-job-<pc>), started by the JEA function
// Start-ApprovedJob through a one-shot scheduled task. The job identity cannot read the broker's key store, the broker's
// state, the inbox or any other job's secrets. Everything it needs is in <runDir>, prepared by the endpoint:
//   spec.json     manifest, hash, step files, interpreters             (admin-written, job identity read-only)
//   steps\        the approved script bytes, hash-verified at staging   (admin-written, job identity read-only)
//   secrets.json  the job's named secrets; read once and deleted here   (job identity only)
//   work\         logs, temp, status.json (heartbeat + result)         (job identity modify, broker read)
// A run that finds a previous status still "running" was interrupted (crash, reboot): it rolls back first and runs again
// only when the manifest allows a retry and attempts remain.
//   node job-host.js <runDir>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJson } from './canon.js';
import { redactWith } from './journal.js';
import { runScriptJob, rollbackOnly } from './runner.js';

function writeStatus(work, s) {
  const f = path.join(work, 'status.json');
  fs.writeFileSync(`${f}.tmp`, JSON.stringify({ ...s, heartbeat_at: new Date().toISOString() }));
  fs.renameSync(`${f}.tmp`, f);
}

export async function hostRun(runDir, { tickMs } = {}) {
  const spec = parseJson(fs.readFileSync(path.join(runDir, 'spec.json')));
  const { manifest, hash, files, interp } = spec;
  const work = path.join(runDir, 'work');
  fs.mkdirSync(work, { recursive: true });
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(path.join(work, 'status.json'), 'utf8')); } catch { /* first run */ }
  if (prev && prev.hash !== hash) prev = null;
  let secrets = {};
  const sf = path.join(runDir, 'secrets.json');
  if (fs.existsSync(sf)) { secrets = JSON.parse(fs.readFileSync(sf, 'utf8')); fs.rmSync(sf, { force: true }); }
  const redact = redactWith(secrets);
  const attempt = (prev?.attempt || 0) + 1;
  const base = { hash, id: manifest.id, attempt, pid: process.pid };
  if (prev && TERMINAL_HOST.includes(prev.state)) return prev; // never replays a finished run
  if (prev?.state === 'running') {
    const rb = await rollbackOnly({ manifest, hash, workDir: work, files, secrets, redact, interp });
    const retry = manifest.retry_on_interrupt && attempt <= (manifest.max_attempts || 2);
    if (!retry) { const s = { ...base, state: rb.state, reason: rb.reason, finished_at: new Date().toISOString() }; writeStatus(work, s); return s; }
    writeStatus(work, { ...base, state: 'running', reason: `${rb.reason}; retrying` });
  }
  writeStatus(work, { ...base, state: 'running', started_at: new Date().toISOString() });
  const res = await runScriptJob({ manifest, hash, workDir: work, files, secrets, redact, interp, attempt, tickMs, onTick: () => writeStatus(work, { ...base, state: 'running' }) });
  const done = { ...base, state: res.state, reason: redact(res.reason), steps: res.steps, finished_at: new Date().toISOString() };
  writeStatus(work, done);
  return done;
}
export const TERMINAL_HOST = ['succeeded', 'failed', 'rolled-back', 'rollback-failed'];

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  hostRun(process.argv[2]).then(() => { process.exitCode = 0; }, (e) => { console.error(`job-host: ${String(e.message).slice(0, 200)}`); process.exitCode = 1; });
}
