// Runs one approved script job: preflight -> run -> verify -> rollback on failure. Any language: each step names its
// interpreter. The child gets a minimal environment (never the broker's own), the job's named secrets and nothing else.
// Output is capped and redacted before it touches disk. Timeouts and missed job heartbeats kill the whole process tree.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { sha256 } from './canon.js';
import { employerReason } from './manifest.js';

const IS_WIN = process.platform === 'win32';
const EXT = { powershell: '.ps1', pwsh: '.ps1', bash: '.sh', python: '.py', node: '.cjs', cmd: '.cmd', exec: '.script' };
const OUT_CAP = 1024 * 1024;

export function defaultInterpreters() {
  const sys = process.env.SystemRoot || 'C:\\Windows';
  return IS_WIN
    ? { powershell: path.join(sys, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), pwsh: 'pwsh.exe', bash: path.join(sys, 'System32', 'wsl.exe'), python: 'python.exe', node: process.execPath, cmd: path.join(sys, 'System32', 'cmd.exe') }
    : { powershell: 'pwsh', pwsh: 'pwsh', bash: '/bin/bash', python: '/usr/bin/python3', node: process.execPath, cmd: null };
}
/** Windows path -> WSL path (C:\a\b -> /mnt/c/a/b). */
export const wslPath = (p) => p.replace(/^([A-Za-z]):[\\/]/, (_, d) => `/mnt/${d.toLowerCase()}/`).replace(/\\/g, '/');

/** argv for one step. Pure; exported for tests. */
export function commandFor(step, file, interp = defaultInterpreters()) {
  const args = step.args || [];
  const exe = step.interpreter_path || interp[step.interpreter];
  if (!exe) throw new Error(`no interpreter for ${step.interpreter} on this platform`);
  switch (step.interpreter) {
    case 'powershell': case 'pwsh': return [exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args]];
    case 'bash': return IS_WIN && /wsl(\.exe)?$/i.test(exe) ? [exe, ['-e', 'bash', wslPath(file), ...args]] : [exe, [file, ...args]];
    case 'python': return [exe, ['-X', 'utf8', file, ...args]];
    case 'cmd': return [exe, ['/d', '/c', file, ...args]];
    default: return [exe, [file, ...args]]; // node, exec
  }
}

function baseEnv() {
  const keep = IS_WIN
    ? ['SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'PATH', 'Path', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'COMPUTERNAME', 'USERNAME', 'USERDOMAIN', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'PSModulePath']
    : ['PATH', 'HOME', 'LANG', 'USER', 'LOGNAME', 'SHELL'];
  const env = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}

export function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (IS_WIN) spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } } }
}

/**
 * The one text form every script must have: strict UTF-8 (optional BOM), no NUL, no UTF-16 BOM. The employer scan and the
 * interpreter then see the same characters (a UTF-16 file would read differently to the scanner and to PowerShell).
 */
export function strictText(buf) {
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) throw new Error('UTF-16 script refused: scripts must be UTF-8');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(buf); // throws on malformed UTF-8
  if (text.includes('\u0000')) throw new Error('script contains NUL bytes: refused');
  return text.replace(/^\uFEFF/, '');
}

/** Fetch + pin every step's script into the work folder. Returns { files, texts } or throws with a reason. */
export async function materialize(manifest, workDir, fetchRepoFile) {
  const files = {}; const texts = [];
  fs.mkdirSync(path.join(workDir, 'steps'), { recursive: true });
  for (const [name, step] of Object.entries(manifest.steps)) {
    let buf;
    if (step.source.inline !== undefined) buf = Buffer.from(step.source.inline, 'utf8');
    else {
      buf = await fetchRepoFile(step.source.repo, step.source.commit, step.source.path);
      if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
      if (sha256(buf) !== step.source.sha256) throw new Error(`steps.${name}: ${step.source.path}@${step.source.commit.slice(0, 7)} does not match its pinned sha256`);
    }
    const ext = step.source.path ? (path.extname(step.source.path) || EXT[step.interpreter]) : EXT[step.interpreter];
    const f = path.join(workDir, 'steps', `${name}${ext}`);
    fs.writeFileSync(f, buf); // written from the same buffer that was hashed: no check/use gap
    let text;
    try { text = strictText(buf); } catch (e) { throw new Error(`steps.${name}: ${e.message}`); }
    files[name] = f; texts.push(text);
  }
  const emp = employerReason({}, texts);
  if (emp) throw new Error(emp);
  return { files, texts };
}

/** One step. Resolves { exit, timedOut, hung, ms, log }. */
export function runStep({ name, step, file, env, workDir, timeoutSec, heartbeatSec, redact, interp, onTick, tickMs = 2000 }) {
  return new Promise((resolve) => {
    const logFile = path.join(workDir, 'logs', `${name}.log`);
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const hbFile = env.MAINT_HEARTBEAT_FILE;
    if (hbFile) fs.writeFileSync(hbFile, new Date().toISOString());
    const started = performance.now(); // monotonic: wall-clock jumps never stretch or shrink a timeout
    const wallStart = Date.now();
    let out = ''; let truncated = false; let timedOut = false; let hung = false; let done = false;
    const add = (d) => { if (out.length < OUT_CAP) out += d.toString('utf8'); else truncated = true; };
    let child;
    try {
      const [exe, args] = commandFor(step, file, interp);
      child = spawn(exe, args, { cwd: step.cwd || workDir, env, windowsHide: true, detached: !IS_WIN, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      fs.writeFileSync(logFile, redact(`spawn failed: ${e.message}\n`));
      resolve({ exit: -1, timedOut: false, hung: false, ms: 0, log: logFile, error: 'spawn failed' }); return;
    }
    child.stdout.on('data', add); child.stderr.on('data', add);
    const timer = setInterval(() => {
      if (done) return;
      try { onTick?.(); } catch { /* status write trouble must not kill the job */ }
      if (performance.now() - started > timeoutSec * 1000) { timedOut = true; killTree(child); return; }
      if (heartbeatSec && hbFile) {
        let last = wallStart;
        try { last = fs.statSync(hbFile).mtimeMs; } catch { /* job removed it: treated as missed */ }
        const age = Date.now() - last;
        if (age > heartbeatSec * 1000 || age < -5000) { hung = true; killTree(child); } // a future timestamp is not a beat
      }
    }, tickMs);
    const finish = (code) => {
      if (done) return; done = true; clearInterval(timer);
      const header = `step=${name} exit=${code} timed_out=${timedOut} hung=${hung} ms=${Math.round(performance.now() - started)}${truncated ? ' output_truncated=1' : ''}\n`;
      fs.writeFileSync(logFile, redact(header + out));
      resolve({ exit: code, timedOut, hung, ms: Math.round(performance.now() - started), log: logFile });
    };
    child.on('error', () => finish(-1));
    child.on('close', (code) => finish(code ?? -1));
  });
}

/**
 * The whole job. Returns { state: succeeded|failed|rolled-back|rollback-failed, reason, steps }.
 * preflight failing changes nothing, so it never runs the rollback.
 */
export async function runScriptJob({ manifest, hash, workDir, files, secrets = {}, redact, interp, onTick, tickMs, attempt = 1 }) {
  const env = {
    ...baseEnv(), ...secrets,
    MAINT_JOB_ID: manifest.id, MAINT_JOB_HASH: hash, MAINT_ATTEMPT: String(attempt), MAINT_WORK_DIR: workDir,
    TEMP: path.join(workDir, 'tmp'), TMP: path.join(workDir, 'tmp'),
  };
  fs.mkdirSync(env.TEMP, { recursive: true });
  if (manifest.heartbeat_sec) env.MAINT_HEARTBEAT_FILE = path.join(workDir, 'heartbeat');
  if (IS_WIN) env.WSLENV = [...Object.keys(secrets), 'MAINT_JOB_ID', 'MAINT_JOB_HASH', 'MAINT_ATTEMPT', 'MAINT_WORK_DIR/p', ...(env.MAINT_HEARTBEAT_FILE ? ['MAINT_HEARTBEAT_FILE/p'] : [])].join(':');
  const total = manifest.timeout_sec || 3600;
  const steps = [];
  const exec = async (name) => {
    const step = manifest.steps[name];
    const r = await runStep({ name, step, file: files[name], env: { ...env, MAINT_STEP: name }, workDir, timeoutSec: step.timeout_sec || total, heartbeatSec: name === 'run' ? manifest.heartbeat_sec : undefined, redact, interp, onTick, tickMs });
    steps.push({ name, exit: r.exit, timed_out: r.timedOut, hung: r.hung, ms: r.ms });
    return r.exit === 0 && !r.timedOut && !r.hung;
  };
  const why = () => { const s = steps[steps.length - 1]; return s.hung ? 'missed heartbeat (hung), killed' : s.timed_out ? 'timeout, killed' : `exit ${s.exit}`; };
  if (manifest.steps.preflight && !(await exec('preflight'))) return { state: 'failed', reason: `preflight failed (${why()}); nothing changed`, steps };
  let failure = null;
  if (!(await exec('run'))) failure = `run failed (${why()})`;
  else if (manifest.steps.verify && !(await exec('verify'))) failure = `verify failed (${why()})`;
  if (!failure) return { state: 'succeeded', reason: 'ok', steps };
  if (!manifest.steps.rollback) return { state: 'failed', reason: `${failure}; no rollback step`, steps };
  return (await exec('rollback'))
    ? { state: 'rolled-back', reason: `${failure}; rolled back`, steps }
    : { state: 'rollback-failed', reason: `${failure}; ROLLBACK FAILED (${why()})`, steps };
}

/** Rollback only, after an interrupted run (crash, reboot). */
export async function rollbackOnly({ manifest, hash, workDir, files, secrets, redact, interp, onTick, tickMs }) {
  if (!manifest.steps.rollback) return { state: 'failed', reason: 'interrupted; no rollback step' };
  const r = await runStep({ name: 'rollback', step: manifest.steps.rollback, file: files.rollback, env: { ...baseEnv(), ...secrets, MAINT_JOB_ID: manifest.id, MAINT_JOB_HASH: hash, MAINT_STEP: 'rollback', MAINT_WORK_DIR: workDir }, workDir, timeoutSec: manifest.steps.rollback.timeout_sec || manifest.timeout_sec || 3600, redact, interp, onTick, tickMs });
  return r.exit === 0 && !r.timedOut ? { state: 'rolled-back', reason: 'interrupted; rolled back' } : { state: 'rollback-failed', reason: 'interrupted; ROLLBACK FAILED' };
}
