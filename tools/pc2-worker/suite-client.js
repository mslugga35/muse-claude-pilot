// The worker's side of a test run: hands a copy of the edited project to the limited test account and reads back fixed fields only.
// Nothing here runs project code, and nothing a project writes (its log, its output) reaches the board or an AI run.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { SAFE, tool } from './dev-run.js';

export const STATUSES = ['PASSED', 'FAILED', 'TIMED_OUT', 'INSTALL_FAILED', 'NO_TESTS', 'NO_LOCKFILE', 'PORTS_IN_USE', 'ERROR'];
const testBase = (machine) => path.join(process.env.ProgramData || 'C:\\ProgramData', 'MuseOps', `${machine}-tests`);

/** Fixed fields of the result that belongs to this exact request, or null. */
export function readResult(file, { taskId, nonce }) {
  try {
    const st = fs.lstatSync(file); if (!st.isFile() || st.size > 4096) return null;
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (r.taskId !== taskId || r.nonce !== nonce || !STATUSES.includes(r.status)) return null;
    return { status: r.status, exitCode: Number.isInteger(r.exitCode) ? r.exitCode : null, seconds: Number.isInteger(r.seconds) ? r.seconds : null };
  } catch { return null; }
}

/** Returns { status, exitCode, seconds }. Never throws: a missing or broken test setup is a status, the saved change stays saved. */
export async function runTests({ clone, taskId, machine, base = testBase(machine), run = tool, waitSeconds = 1500, pollMs = 3000 }) {
  if (!/^[a-z0-9]{6}$/.test(taskId) || !/^PC[12]$/.test(machine)) return { status: 'ERROR' };
  if (!fs.existsSync(path.join(base, 'in'))) return { status: 'NOT_INSTALLED' };
  const job = path.join(base, 'in', taskId); const nonce = crypto.randomBytes(16).toString('hex');
  try {
    fs.rmSync(job, { recursive: true, force: true });
    for (const f of (await run('git', [...SAFE, '-C', clone.dir, 'ls-files', '-z'])).split('\0').filter(Boolean)) {
      const from = path.join(clone.dir, f); const to = path.join(job, 'src', f);
      if (!fs.existsSync(from) || !fs.lstatSync(from).isFile()) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to);
    }
    fs.writeFileSync(path.join(job, 'job.tmp'), JSON.stringify({ taskId, nonce })); // renamed last: the runner never sees half a job
    fs.renameSync(path.join(job, 'job.tmp'), path.join(job, 'job.json'));
    await run('schtasks', ['/Run', '/TN', `\\MuseOps-${machine}Tests`]);
    for (const end = Date.now() + waitSeconds * 1000; Date.now() < end;) {
      const r = readResult(path.join(base, 'out', `${taskId}.json`), { taskId, nonce }); if (r) return r;
      await new Promise((ok) => { setTimeout(ok, pollMs); });
    }
    return { status: 'TIMED_OUT' };
  } catch { return { status: 'ERROR' }; } finally { try { fs.rmSync(job, { recursive: true, force: true }); } catch { /* next run */ } }
}
