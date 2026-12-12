// Runs ONE step of a job as the step's principal (the job account or SYSTEM), started by the executor:
//   node step-shim.js <spec.json> [evidence-file]
// spec (written by the host into the run's admin-written steps\ folder): { argv, cwd, env, secret_file, log_file }.
// It reads the step's secrets file once and deletes it, puts the values in the child's environment only, runs argv, and
// writes the child's output to log_file with every secret value replaced and a 1 MB cap. It exits with the child's exit
// code (124 when its time limit ended it). Under Task Scheduler that exit code is recorded by the Task Scheduler service and is the host's evidence (and the
// host only accepts success after a fresh verify launch). A log that cannot be opened never stops the step: its output is
// dropped instead. The optional evidence-file argument exists only for the test/dev process executor (not a boundary).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseJson } from './canon.js';
import { LOADER_ENV } from './approvals.js';
import { killTree } from './executor.js';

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
      if (/^[A-Z][A-Z0-9_]{1,63}$/.test(k) && !k.startsWith('MAINT_') && !LOADER_ENV.test(k)) { env[k] = String(v); if (String(v).length) values.push(String(v)); }
    }
  }
  values.sort((a, b) => b.length - a.length);
  const redact = (t) => { let s = t; for (const v of values) s = s.split(v).join('[SECRET]'); return s; };
  // No log_file = the host decided this step keeps no output (a secret too short to redact reliably).
  if (spec.log_file) { try { log = fs.openSync(spec.log_file, 'a'); } catch { log = null; } }
  let written = 0;
  const keep = values.length ? Math.max(...values.map((v) => v.length)) : 0;
  // One buffer PER STREAM: a secret split across two chunks of the same stream is still caught, and stdout and stderr
  // never mix inside one pending buffer.
  const stream = () => {
    let held = '';
    const write = (t) => { if (log === null || written >= CAP || !t) return; const x = t.slice(0, CAP - written); try { fs.writeSync(log, x); written += x.length; } catch { /* drop */ } };
    return {
      data: (chunk) => {
        held = redact(held + chunk.toString('utf8')); // redact the whole pending text, then hold back a tail that may start a secret
        const emit = held.slice(0, Math.max(0, held.length - keep)); held = held.slice(emit.length);
        write(emit);
      },
      flush: () => { write(redact(held)); held = ''; },
    };
  };
  const o = stream(); const e = stream();
  const flush = () => { o.flush(); e.flush(); };
  const child = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  child.stdout.on('data', o.data); child.stderr.on('data', e.data);
  // The step's own time limit (what was left of the run deadline at dispatch): the whole tree is killed, exit 124.
  let timedOut = false;
  const timer = Number.isSafeInteger(spec.timeout_ms) && spec.timeout_ms > 0 ? setTimeout(() => { timedOut = true; killTree(child.pid); }, spec.timeout_ms) : null;
  child.on('error', () => { if (timer) clearTimeout(timer); flush(); done(127); });
  child.on('close', (code) => { if (timer) clearTimeout(timer); flush(); done(timedOut ? 124 : (Number.isInteger(code) ? code : 1)); });
} catch {
  done(126);
}
