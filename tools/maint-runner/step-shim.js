// Runs ONE step of a job as the step's principal (the job account or SYSTEM), started by the executor:
//   node step-shim.js <spec.json> [evidence-file]
// spec (written by the host into the run's admin-written steps\ folder): { argv, cwd, env, secret_file, log_file }.
// It reads the step's secrets file once and deletes it, puts the values in the child's environment only, runs argv with
// output appended to log_file, and exits with the child's exit code. Under Task Scheduler that exit code is recorded by the
// Task Scheduler service and is the host's evidence; this process writes no evidence of its own. The optional
// evidence-file argument exists only for the test/dev process executor (not a trust boundary, see executor.js).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseJson } from './canon.js';

const [specFile, evidence] = process.argv.slice(2);
const done = (code) => {
  if (evidence) {
    const tmp = `${evidence}.${process.pid}.tmp`;
    try { fs.mkdirSync(path.dirname(evidence), { recursive: true }); fs.writeFileSync(tmp, String(code)); fs.renameSync(tmp, evidence); } catch { /* best effort */ }
  }
  process.exit(code);
};
try {
  const spec = parseJson(fs.readFileSync(specFile));
  const env = { ...spec.env };
  if (spec.secret_file && fs.existsSync(spec.secret_file)) {
    const vals = parseJson(fs.readFileSync(spec.secret_file));
    fs.rmSync(spec.secret_file, { force: true });
    for (const [k, v] of Object.entries(vals)) if (/^[A-Z][A-Z0-9_]{1,63}$/.test(k) && !k.startsWith('MAINT_')) env[k] = String(v);
  }
  const log = fs.openSync(spec.log_file, 'a');
  const child = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, env, stdio: ['ignore', log, log], windowsHide: true });
  child.on('error', () => done(127));
  child.on('exit', (code) => done(Number.isInteger(code) ? code : 1));
} catch {
  done(126);
}
