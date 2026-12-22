// Runs project tests AS the limited test account (museops-<pc>t), never as the worker that holds keys. Started by the scheduled task
// MuseOps-<PC>Tests. Takes one job at a time from <base>\in, copies the project into this account's own folder, installs packages with
// their install scripts off, runs the project's "test" script and writes <base>\out\<task>.json. Project code runs under this same
// account, so a result is a report, not proof: the worker reads only fixed fields from it, and an independent review still decides.
// The output of a run stays in this account's own folder (run.log, until the next job): the worker cannot read it.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ID = /^[a-z0-9]{6}$/; const NONCE = /^[0-9a-f]{32}$/;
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
    PATH: [path.dirname(process.execPath), ...(process.platform === 'win32' ? [sys, root, path.join(sys, 'WindowsPowerShell', 'v1.0')] : ['/usr/bin', '/bin'])].join(path.delimiter), // Linux: CI only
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

const refused = (host, port) => new Promise((r) => { const s = net.connect({ host, port }); const end = (v) => { s.destroy(); r(v); }; s.setTimeout(5000, () => end(false)); s.on('connect', () => end(false)); s.on('error', (e) => end(e.code === 'EACCES')); });
/** True only when Windows itself refuses this account a service on this PC (a real one, opened here) and a home-network address. */
export async function networkClosed() {
  const s = net.createServer(); await new Promise((ok, no) => { s.once('error', no); s.listen(0, '127.0.0.1', ok); });
  try { return (await Promise.all([refused('127.0.0.1', s.address().port), refused('::1', s.address().port), refused('192.168.0.1', 80), refused('100.100.100.100', 80)])).every(Boolean); } finally { s.close(); }
}

const PS = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
/** Program and arguments, inside a job object on Windows (suite-job.ps1): nothing a project starts outlives its run. */
const inJob = ([exe, ...args]) => (process.platform === 'win32' ? [PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(HERE, 'suite-job.ps1'), exe, ...args]] : [exe, args]);

function run(npmCli, args, { cwd, env, log, seconds }) {
  return new Promise((resolve) => {
    const out = fs.openSync(log, 'a'); let timedOut = false; let ended = false;
    const child = spawn(...inJob([process.execPath, npmCli, ...args]), { cwd, env, stdio: ['ignore', out, out], windowsHide: true, shell: false });
    const t = setTimeout(() => { timedOut = true; try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { child.kill(); } }, seconds * 1000);
    const end = (code) => { if (ended) return; ended = true; clearTimeout(t); fs.closeSync(out); resolve({ code, timedOut }); };
    child.on('exit', (code) => end(code ?? 1)); child.on('error', () => end(1));
  });
}

export function nextJob(base) {
  for (const id of fs.readdirSync(path.join(base, 'in')).filter((n) => ID.test(n)).sort()) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(base, 'in', id, 'job.json'), 'utf8'));
      let seen = ''; try { seen = JSON.parse(fs.readFileSync(path.join(base, 'out', `${id}.json`), 'utf8')).nonce; } catch { /* none yet */ }
      if (j.taskId === id && NONCE.test(j.nonce) && seen !== j.nonce) return j;
    } catch { /* not ready */ }
  }
  return null;
}

/**
 * An empty place for the next job. A test that is stopped half-way can leave a file this account may no longer delete (PC1, 2026-12-19: the
 * OWNER RIGHTS test of this repo, cut off at the time limit; every later job then ended ERROR). Such a folder is moved aside, never retried
 * in place: moving needs rights on the folder only. What stays there is this account's own test data; nothing reads it again.
 */
export function clearWork(work, rm = fs.rmSync) {
  try { rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { fs.renameSync(work, `${work}.stale-${Date.now()}`); }
}

async function testProject({ src, work, npmCli, installSeconds, testSeconds, busy, closed }) {
  const dir = path.join(work, 'project'); const log = path.join(work, 'run.log'); const env = cleanEnv(work);
  clearWork(work);
  for (const d of ['tmp', 'npm', 'appdata']) fs.mkdirSync(path.join(work, d), { recursive: true });
  copyPlain(src, dir);
  const p = plan(dir);
  if (!p) return { status: 'NO_TESTS' };
  if (!p.install) return { status: 'NO_LOCKFILE' };
  if (!await closed()) return { status: 'NETWORK_OPEN' };
  if (await busy()) return { status: 'PORTS_IN_USE' };
  if (p.install.length) {
    const i = await run(npmCli, p.install, { cwd: dir, env, log, seconds: installSeconds });
    if (i.timedOut || i.code !== 0) return { status: 'INSTALL_FAILED', exitCode: i.code };
  }
  const t = await run(npmCli, ['test'], { cwd: dir, env: { ...env, NODE_OPTIONS: `--require "${path.join(HERE, 'suite-ports.cjs').replace(/\\/g, '/')}"` }, log, seconds: testSeconds });
  return t.timedOut ? { status: 'TIMED_OUT' } : { status: t.code === 0 ? 'PASSED' : 'FAILED', exitCode: t.code };
}

/**
 * Answers every waiting job with ERROR and the reason, without running any project code. For a run that must not start jobs (the
 * cleanup could not end what an earlier job left), so the worker learns it at once instead of waiting out its time limit.
 */
export function failWaiting(base, reason) {
  const done = [];
  if (!fs.existsSync(path.join(base, 'in'))) return done;
  for (let job = nextJob(base); job; job = nextJob(base)) {
    const out = path.join(base, 'out', job.taskId);
    const result = { taskId: job.taskId, nonce: job.nonce, exitCode: null, status: 'ERROR', reason: String(reason).slice(0, 200), seconds: 0 };
    fs.writeFileSync(`${out}.json.tmp`, JSON.stringify(result)); fs.renameSync(`${out}.json.tmp`, `${out}.json`);
    done.push(job.taskId);
  }
  return done;
}

/** Runs the next waiting job. Returns its result, or null when nothing waits. settle() ends what the project left running; false = could not. */
export async function runJob({ base, work, npmCli, installSeconds = 420, testSeconds = 600, busy = portsInUse, closed = networkClosed, settle = () => endLeftovers() }) {
  const job = nextJob(base); if (!job) return null;
  const started = Date.now(); const out = path.join(base, 'out', job.taskId);
  let r; try { r = await testProject({ src: path.join(base, 'in', job.taskId, 'src'), work, npmCli, installSeconds, testSeconds, busy, closed }); } catch (e) { r = { status: 'ERROR', reason: `TEST_STEP ${String(e?.code || e?.name || 'UNKNOWN').replace(/\W/g, '').slice(0, 30)} ${String(e?.syscall || '').replace(/\W/g, '').slice(0, 20)}`.trim() }; }
  const settled = settle(); if (!leftoversOk(settled)) r = { status: 'ERROR', reason: leftoversReason(settled) }; // before the result is written, so nothing is left that could change it
  const result = { taskId: job.taskId, nonce: job.nonce, exitCode: null, ...r, seconds: Math.round((Date.now() - started) / 1000) };
  fs.writeFileSync(`${out}.json.tmp`, JSON.stringify(result)); fs.renameSync(`${out}.json.tmp`, `${out}.json`);
  return result;
}

/**
 * Windows' OneDrive updater registers tasks for EVERY profile (P0-1218 D1, PC1 2026-12-18). A standard account cannot remove them,
 * so they made every cleanup fail and every job wait 25 min. DELETE FIRST (security review 2026-12-18, MEDIUM-1): the cleanup tries to
 * remove EVERY task of the account, these included, so a look-alike that a job registered itself (its own, so deletable) is removed.
 * A task is spared only when it SURVIVES that deletion AND sits in the top folder, its name ends in this account's own SID ($me), and
 * every action is one of the two OneDrive programs Windows registers, inside the OneDrive install folder, which this account cannot
 * write to. `\z`, not `$`: .NET `$` also matches before a final newline.
 */
export const OS_ONEDRIVE_PS = '$od=(Join-Path $env:ProgramFiles "Microsoft OneDrive").ToLower() + "\\";'
  + 'function OsOneDrive($t) { $t.TaskPath -eq "\\" -and $t.TaskName -match ("^OneDrive (Reporting|Startup|Standalone Update) Task-" + [regex]::Escape($me) + "\\z")'
  + ' -and @($t.Actions).Count -gt 0 -and -not @($t.Actions | Where-Object { $x=([string]$_.Execute).ToLower();'
  + ' -not $x.StartsWith($od) -or $x.Contains("..") -or ($x.Substring($od.Length) -notmatch "^(\\d+(\\.\\d+)+\\\\)?onedrive(standaloneupdater|launcher)\\.exe\\z") }).Count };';

/**
 * Ends every process and removes every scheduled task a job of this account left behind, except this run. Returns true when nothing is left,
 * otherwise { ok: false, reason } with a reason that says which case it was: 'LEFTOVERS (timeout after 120 s)', 'LEFTOVERS: node.exe(1234), task X'
 * or 'LEFTOVERS (cleanup could not run)'. Callers test it with leftoversOk() and report leftoversReason(), so a plain true/false from a stub still works.
 * Only its own task (exact name, top folder) and the cleaner's own console are spared: a job can imitate a looser match.
 * `run` is injectable for tests only.
 */
export const LEFTOVERS_TIMEOUT_MS = 120000;
export function endLeftovers(task = `MuseOps-${path.basename(path.dirname(HERE)).replace(/-tests$/, '')}Tests`, run = execFileSync) {
  const ps = leftoversScript(task); if (!ps) return { ok: false, reason: 'LEFTOVERS (cleanup could not run)' };
  try { run(PS, ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: LEFTOVERS_TIMEOUT_MS, windowsHide: true }); return true; } catch (e) {
    if (e && (e.code === 'ETIMEDOUT' || e.killed)) return { ok: false, reason: `LEFTOVERS (timeout after ${LEFTOVERS_TIMEOUT_MS / 1000} s)` };
    if (e && e.status === 1) return { ok: false, reason: leftNames(e.stdout) };
    return { ok: false, reason: `LEFTOVERS (cleanup could not run${e && (e.status != null || e.code) ? `: ${String(e.status ?? e.code).replace(/[^\w.-]/g, '').slice(0, 20)}` : ''})` };
  }
}
/** True when a cleanup answer means nothing is left: true, or any truthy answer that is not { ok: false }. */
export const leftoversOk = (r) => !!r && r.ok !== false;
/** The failure reason of a cleanup answer: its own, or the plain 'LEFTOVERS' from a stub that just returned false. */
export const leftoversReason = (r) => (r && typeof r.reason === 'string' ? r.reason : 'LEFTOVERS');
/** 'LEFTOVERS: node.exe(1234), task X' from the script's `LEFT: ...` line. Names only (process names, PIDs, task names), cleaned and cut: a job chose them. */
function leftNames(out) {
  const line = String(out || '').split(/\r?\n/).find((l) => l.startsWith('LEFT: '));
  const items = line ? line.slice(6).split(', ').map((x) => x.replace(/[^\w.() -]/g, '').slice(0, 30).trim()).filter(Boolean) : [];
  if (!items.length) return 'LEFTOVERS (names not reported)';
  const shown = items.slice(0, 6).join(', ');
  return `LEFTOVERS: ${shown}${items.length > 6 ? `, +${items.length - 6} more` : ''}`.slice(0, 190);
}

/** The cleanup script for the test account's own task name (null for any other name). Exported so tests can PARSE it; never run it as yourself. */
export function leftoversScript(task) {
  if (!/^MuseOps-PC\d+(Tests|Exec)$/.test(task)) return null;
  return '$all=@(Get-CimInstance Win32_Process); $keep=@{}; $p=$PID; while ($p -and -not $keep[[int]$p]) { $keep[[int]$p]=1; $n=$all | Where-Object { $_.ProcessId -eq $p } | Select-Object -First 1; $p=if ($n) { $n.ParentProcessId } else { 0 } };'
    + '$me=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $u=$env:USERNAME;'
    // A standard account gets a full handle only to its own processes; asking Windows for each owner was slow and missed some.
    + 'function Left { $mine=@{}; foreach ($q in Get-Process) { try { if ($q.Handle) { $mine[[int]$q.Id]=1 } } catch { } }; @(Get-CimInstance Win32_Process | Where-Object { -not $keep[[int]$_.ProcessId] -and -not ($_.ParentProcessId -eq $PID -and $_.ExecutablePath -eq "$env:SystemRoot\\System32\\conhost.exe") -and $mine[[int]$_.ProcessId] }) };'
    + OS_ONEDRIVE_PS
    + 'function AllTasks { @(Get-ScheduledTask | Where-Object { $_.Principal.UserId -and (Split-Path $_.Principal.UserId -Leaf) -in $u,$me -and -not ($_.TaskPath -eq "\\" -and $_.TaskName -eq "' + task + '") }) };'
    // What is still there after the deletion attempts must be nothing, except a Windows OneDrive task the account could not remove.
    + 'function Tasks { @(AllTasks | Where-Object { -not (OsOneDrive $_) }) };'
    + 'if (Get-Command Get-BitsTransfer -ErrorAction SilentlyContinue) { Get-BitsTransfer -ErrorAction SilentlyContinue | Remove-BitsTransfer -ErrorAction SilentlyContinue };'
    + 'for ($i=0; $i -lt 4; $i++) { AllTasks | Unregister-ScheduledTask -Confirm:$false -ErrorAction SilentlyContinue; $l=Left; if (-not $l.Count) { break }; $l | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 500 };'
    + '$l=@(Left); $t=@(Tasks); if ($l.Count -or $t.Count) { Write-Output ("LEFT: " + ((@($l | ForEach-Object { "{0}({1})" -f $_.Name,$_.ProcessId }) + @($t | ForEach-Object { "task {0}" -f $_.TaskName })) -join ", ")); exit 1 }; exit 0';
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const work = path.join(process.env.LOCALAPPDATA, 'museops-tests');
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  // A failed cleanup used to end the run with no result, so the worker waited its full 25 minutes (P0-1218 D1). Now it says why.
  const settled = endLeftovers();
  if (leftoversOk(settled)) for (let n = 0; n < 3 && await runJob({ base: path.dirname(HERE), work, npmCli }); n += 1);
  else failWaiting(path.dirname(HERE), leftoversReason(settled));
}
