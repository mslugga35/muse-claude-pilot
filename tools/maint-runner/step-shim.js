// Runs ONE step of a job as the step's principal (the job account or SYSTEM), started by the executor:
//   node step-shim.js <spec.json> [evidence-file]
// spec (written by the host into the run's admin-written steps\ folder): { argv, cwd, env, secret_file, log_file, err_file,
// timeout_ms }.
// It reads the step's secrets file once and deletes it, puts the values in the child's environment only, runs argv, and
// writes stdout to log_file and stderr to err_file, each with every secret value replaced and its own 1 MB cap. It exits with the child's exit
// code (124 when its time limit ended it). Under Task Scheduler that exit code is recorded by the Task Scheduler service and is the host's evidence (and the
// host only accepts success after a fresh verify launch). A log that cannot be opened never stops the step: its output is
// dropped instead. The optional evidence-file argument exists only for the test/dev process executor (not a boundary).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { parseJson } from './canon.js';
import { LOADER_ENV } from './approvals.js';
import { killTree } from './executor.js';

const CAP = 1024 * 1024;
const [specFile, evidence] = process.argv.slice(2);
const fds = [];
const done = (code) => {
  for (const fd of fds) { try { fs.closeSync(fd); } catch { /* gone */ } }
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
  // C28: one decoder, one pending buffer, one log file PER STREAM. Redaction works on positions: every occurrence of every
  // value in the pending text is masked; text is emitted only up to a cut that keeps any possibly-incomplete secret (the
  // last longest-1 characters) pending, and the cut never splits a masked range. A masked run becomes one [SECRET].
  const keep = values.length ? Math.max(...values.map((v) => v.length)) - 1 : 0;
  const stream = (file) => {
    let fd = null; let written = 0; let pend = '';
    // No file = the host decided this step keeps no output.
    if (file) { try { fd = fs.openSync(file, 'a'); fds.push(fd); } catch { fd = null; } }
    const dec = new StringDecoder('utf8');
    const write = (t) => { if (fd === null || written >= CAP || !t) return; const b = Buffer.from(t, 'utf8').subarray(0, CAP - written); try { fs.writeSync(fd, b); written += b.length; } catch { /* drop */ } };
    const take = (final) => {
      const mask = new Uint8Array(pend.length);
      const ranges = [];
      for (const v of values) for (let i = pend.indexOf(v); i >= 0; i = pend.indexOf(v, i + 1)) { mask.fill(1, i, i + v.length); ranges.push([i, i + v.length]); }
      let cut = final ? pend.length : Math.max(0, pend.length - keep);
      for (let moved = true; moved;) { moved = false; for (const [a, b] of ranges) if (a < cut && cut < b) { cut = a; moved = true; } }
      let out = ''; let inSecret = false;
      for (let i = 0; i < cut; i += 1) {
        if (mask[i]) { if (!inSecret) out += '[SECRET]'; inSecret = true; } else { out += pend[i]; inSecret = false; }
      }
      pend = pend.slice(cut);
      write(out);
    };
    return { data: (chunk) => { pend += dec.write(chunk); take(false); }, flush: () => { pend += dec.end(); take(true); } };
  };
  const o = stream(spec.log_file); const e = stream(spec.err_file);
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
