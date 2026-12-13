// The OS-boundary probe (N2, DESIGN-v2.md 4.5). Runs AS THE JOB ACCOUNT, with its real token, through the same executor
// and step shim as any job step (the worker isolation-proof pattern). For every target it ATTEMPTS the forbidden access:
//   read   a file: open + read one byte;  a folder: list it
//   write  a file: open for update (r+, nothing is written);  a folder: create (and at once delete) a new file in it;
//          a missing file: create it exclusively (and at once delete it)
// Exit 0 only if EVERY forbidden attempt was refused AND every positive control succeeded. A forbidden success is printed
// (path + access) and exits 3; a failed positive control (the probe could not write its own work folder, so its "denied"
// answers would mean nothing) exits 5; an unreadable target list exits 4. The host treats any non-zero exit, or a probe
// that never ran, as "boundary NOT proven".
//   node probe.js <targets.json>   targets = [{ path, deny: 'rw' | 'r' | 'w' } | { path, expect: 'w' }]
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

function canRead(p) {
  try {
    const st = fs.statSync(p);
    if (st.isDirectory()) { fs.readdirSync(p); return true; }
    const fd = fs.openSync(p, 'r');
    try { fs.readSync(fd, Buffer.alloc(1), 0, 1, 0); } finally { fs.closeSync(fd); }
    return true;
  } catch { return false; }
}
function canWrite(p) {
  let st = null;
  try { st = fs.statSync(p); } catch { /* missing: try to create it */ }
  try {
    if (st && st.isDirectory()) {
      const f = path.join(p, `museops-probe-${randomBytes(6).toString('hex')}`);
      fs.closeSync(fs.openSync(f, 'wx'));
      fs.rmSync(f, { force: true });
      return true;
    }
    if (st) { fs.closeSync(fs.openSync(p, 'r+')); return true; }
    fs.closeSync(fs.openSync(p, 'wx'));
    fs.rmSync(p, { force: true });
    return true;
  } catch { return false; }
}

let targets;
try { targets = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')); if (!Array.isArray(targets) || !targets.length) throw new Error('empty'); } catch {
  console.log('PROBE-ERROR: target list unreadable'); process.exit(4);
}
const reached = []; const blind = [];
for (const t of targets) {
  if (t.expect === 'w') { if (!canWrite(t.path)) blind.push(t.path); continue; }
  if (String(t.deny).includes('r') && canRead(t.path)) reached.push(`READ ${t.path}`);
  if (String(t.deny).includes('w') && canWrite(t.path)) reached.push(`WRITE ${t.path}`);
}
for (const r of reached) console.log(`REACHED ${r}`);
for (const b of blind) console.log(`CONTROL-FAILED could not write its own ${b}`);
process.exit(reached.length ? 3 : blind.length ? 5 : 0);
