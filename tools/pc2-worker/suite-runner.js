// Runs project tests AS the limited test account (museops-<pc>t), never as the worker that holds keys. Started by the scheduled task
// MuseOps-<PC>Tests. Takes one job at a time from <base>\in, copies the project into this account's own folder, installs packages with
// their install scripts off, runs the project's "test" script and writes <base>\out\<task>.json. Project code runs under this same
// account, so a result is a report, not proof: the worker reads only fixed fields from it, and an independent review still decides.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ID = /^[a-z0-9]{6}$/; const NONCE = /^[0-9a-f]{32}$/;
const MAX_LOG = 200 * 1024;
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** What to run for a project folder, or null when it has no test script. install: npm arguments, [] = nothing to install, null = no lock file. */
export function plan(dir) {
  let pkg; try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { return null; }
  const script = String(pkg?.scripts?.test || '');
  if (!script || /no test specified/i.test(script)) return null;
  const deps = ['dependencies', 'devDependencies', 'optionalDependencies'].some((k) => Object.keys(pkg[k] || {}).length);
  return { install: !deps ? [] : fs.existsSync(path.join(dir, 'package-lock.json')) ? ['ci', '--ignore-scripts', '--no-audit', '--no-fund'] : null };
}

/** The only environment a project sees: nothing inherited except the Windows folder, and temp, home and npm folders of its own. */
export function cleanEnv(work, env = process.env) {
  const root = env.SystemRoot || 'C:\\Windows'; const sys = path.join(root, 'System32'); const tmp = path.join(work, 'tmp'); const app = path.join(work, 'appdata');
  return { SystemRoot: root, windir: root, SystemDrive: 'C:', ComSpec: path.join(sys, 'cmd.exe'), PATHEXT: '.COM;.EXE;.BAT;.CMD',
    PATH: [path.dirname(process.execPath), sys, root, path.join(sys, 'WindowsPowerShell', 'v1.0')].join(path.delimiter),
    TEMP: tmp, TMP: tmp, USERPROFILE: work, HOME: work, APPDATA: app, LOCALAPPDATA: app, CI: '1', NO_COLOR: '1',
    npm_config_cache: path.join(work, 'npm'), npm_config_update_notifier: 'false' };
}

/** Copies plain files and folders only: a link is skipped, never followed. */
export function copyPlain(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    if (e.isDirectory()) copyPlain(path.join(from, e.name), path.join(to, e.name)); else if (e.isFile()) fs.copyFileSync(path.join(from, e.name), path.join(to, e.name));
  }
}

const answers = (host, port) => new Promise((r) => { const s = net.connect({ host, port }); const end = (v) => { s.destroy(); r(v); }; s.setTimeout(5000, () => end(false)); s.on('connect', () => end(true)); s.on('error', () => end(false)); });
/** True when some program already listens on the ports reserved for tests. */
export async function portsInUse(first = 8900, count = 100) {
  const all = []; for (let p = first; p < first + count; p += 1) all.push(answers('127.0.0.1', p), answers('::1', p));
  return (await Promise.all(all)).some(Boolean);
}

function run(npmCli, args, { cwd, env, log, seconds }) {
  return new Promise((resolve) => {
    const out = fs.openSync(log, 'a'); let timedOut = false; let ended = false;
    const child = spawn(process.execPath, [npmCli, ...args], { cwd, env, stdio: ['ignore', out, out], windowsHide: true, shell: false });
    const t = setTimeout(() => { timedOut = true; try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { child.kill(); } }, seconds * 1000);
    const end = (code) => { if (ended) return; ended = true; clearTimeout(t); fs.closeSync(out); resolve({ code, timedOut }); };
    child.on('exit', (code) => end(code ?? 1)); child.on('error', () => end(1));
  });
}

function nextJob(base) {
  for (const id of fs.readdirSync(path.join(base, 'in')).filter((n) => ID.test(n)).sort()) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(base, 'in', id, 'job.json'), 'utf8'));
      let seen = ''; try { seen = JSON.parse(fs.readFileSync(path.join(base, 'out', `${id}.json`), 'utf8')).nonce; } catch { /* none yet */ }
      if (j.taskId === id && NONCE.test(j.nonce) && seen !== j.nonce) return j;
    } catch { /* not ready */ }
  }
  return null;
}

async function testProject({ src, work, npmCli, installSeconds, testSeconds, busy }) {
  const dir = path.join(work, 'project'); const log = path.join(work, 'run.log'); const env = cleanEnv(work);
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  for (const d of ['tmp', 'npm', 'appdata']) fs.mkdirSync(path.join(work, d), { recursive: true });
  copyPlain(src, dir);
  const p = plan(dir);
  if (!p) return { status: 'NO_TESTS' };
  if (!p.install) return { status: 'NO_LOCKFILE' };
  if (await busy()) return { status: 'PORTS_IN_USE' };
  if (p.install.length) {
    const i = await run(npmCli, p.install, { cwd: dir, env, log, seconds: installSeconds });
    if (i.timedOut || i.code !== 0) return { status: 'INSTALL_FAILED', exitCode: i.code };
  }
  const t = await run(npmCli, ['test'], { cwd: dir, env: { ...env, NODE_OPTIONS: `--require "${path.join(HERE, 'suite-ports.cjs').replace(/\\/g, '/')}"` }, log, seconds: testSeconds });
  return t.timedOut ? { status: 'TIMED_OUT' } : { status: t.code === 0 ? 'PASSED' : 'FAILED', exitCode: t.code };
}

/** Runs the next waiting job. Returns its result, or null when nothing waits. */
export async function runJob({ base, work, npmCli, installSeconds = 420, testSeconds = 600, busy = portsInUse }) {
  const job = nextJob(base); if (!job) return null;
  const started = Date.now(); const out = path.join(base, 'out', job.taskId);
  let r; try { r = await testProject({ src: path.join(base, 'in', job.taskId, 'src'), work, npmCli, installSeconds, testSeconds, busy }); } catch { r = { status: 'ERROR' }; }
  const result = { taskId: job.taskId, nonce: job.nonce, exitCode: null, ...r, seconds: Math.round((Date.now() - started) / 1000) };
  try { const b = fs.readFileSync(path.join(work, 'run.log')); fs.writeFileSync(`${out}.log`, b.subarray(Math.max(0, b.length - MAX_LOG))); } catch { /* no output */ }
  fs.writeFileSync(`${out}.json.tmp`, JSON.stringify(result)); fs.renameSync(`${out}.json.tmp`, `${out}.json`);
  return result;
}

/** Ends every process an earlier job of this account left behind, except this one and its parents. */
function endLeftovers() {
  const ps = '$all=@(Get-CimInstance Win32_Process); $keep=@{}; $p=$PID; while ($p -and -not $keep[[int]$p]) { $keep[[int]$p]=1; $n=$all | Where-Object { $_.ProcessId -eq $p } | Select-Object -First 1; $p=if ($n) { $n.ParentProcessId } else { 0 } };'
    + '$me=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; foreach ($x in $all) { if (-not $keep[[int]$x.ProcessId] -and (Invoke-CimMethod -InputObject $x -MethodName GetOwnerSid -ErrorAction SilentlyContinue).Sid -eq $me) { Stop-Process -Id $x.ProcessId -Force -ErrorAction SilentlyContinue } }';
  try { execFileSync(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore', timeout: 90000, windowsHide: true }); } catch { /* best effort */ }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const work = path.join(process.env.LOCALAPPDATA, 'museops-tests');
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  endLeftovers();
  for (let n = 0; n < 3 && await runJob({ base: path.dirname(HERE), work, npmCli }); n += 1) endLeftovers();
}
