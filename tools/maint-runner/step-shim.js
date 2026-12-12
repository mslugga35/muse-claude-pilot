// Runs ONE step of a job as the step's principal (the job account or SYSTEM), started by the executor:
//   node step-shim.js <spec.json> [evidence-file]
// spec (written by the host into the run's admin-written steps\ folder): { argv, cwd, env, secret_file, log_file }.
// It reads the step's secrets file once and deletes it, puts the values in the child's environment only, runs argv, and
// writes the child's output to log_file with every secret value replaced and a 1 MB cap. It exits with the child's exit
// code. Under Task Scheduler that exit code is recorded by the Task Scheduler service and is the host's evidence (and the
// host only accepts success after a fresh verify launch). A log that cannot be opened never stops the step: its output is
// dropped instead. The optional evidence-file argument exists only for the test/dev process executor (not a boundary).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseJson } from './canon.js';
import { LOADER_ENV } from './approvals.js';

const CAP = 1024 * 1024;
const [specFile, evidence] = process.argv.slice(2);
let log = null;
const done = (code) => {
  if (log !== null) { try { fs.closeSync(log); } catch { /* gone */ } }
  if (evidence) {
    const tmp = `${evidence}.${process.pid}.tmp`;
    try { fs.mkdirSync(path.dirname(evidence), { recursive: true }); fs.writeFileSync(tmp, String(code)); fs.renameSync(tmp, evidence); } catch { /* best effort */ }
  }
  process.exit(code);
};
try {
  const spec = parseJson(fs.readFileSync(specFile));
  const env = { ...spec.env };
  const values = [];
  if (spec.secret_file && fs.existsSync(spec.secret_file)) {
    const vals = parseJson(fs.readFileSync(spec.secret_file));
    fs.rmSync(spec.secret_file, { force: true });
    for (const [k, v] of Object.entries(vals)) {
      if (/^[A-Z][A-Z0-9_]{1,63}$/.test(k) && !k.startsWith('MAINT_') && !LOADER_ENV.test(k)) { env[k] = String(v); if (String(v).length >= 4) values.push(String(v)); }
    }
  }
  values.sort((a, b) => b.length - a.length);
  const redact = (t) => { let s = t; for (const v of values) s = s.split(v).join('[SECRET]'); return s; };
  try { log = fs.openSync(spec.log_file, 'a'); } catch { log = null; }
  let written = 0; let held = '';
  const out = (chunk) => {
    if (log === null || written >= CAP) return;
    // redact the whole pending text first, then hold back a tail as long as the longest secret (it may be the start of one)
    held = redact(held + chunk.toString('utf8'));
    const keep = values.length ? Math.max(...values.map((v) => v.length)) : 0;
    const emit = held.slice(0, Math.max(0, held.length - keep)); held = held.slice(emit.length);
    const text = emit.slice(0, CAP - written);
    try { fs.writeSync(log, text); written += text.length; } catch { /* drop */ }
  };
  const flush = () => { if (log !== null && held && written < CAP) { try { fs.writeSync(log, redact(held).slice(0, CAP - written)); } catch { /* drop */ } } held = ''; };
  const child = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  child.stdout.on('data', out); child.stderr.on('data', out);
  child.on('error', () => { flush(); done(127); });
  child.on('close', (code) => { flush(); done(Number.isInteger(code) ? code : 1); });
} catch {
  done(126);
}
