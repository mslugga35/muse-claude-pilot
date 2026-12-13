// install-safe.ps1 end to end in -TestMode, WITHOUT real tokens and without touching MuseOps-PC1/PC2Worker. Two dummy tasks for the
// CURRENT user (Interactive logon, no password): the OWNER task MuseOps-ZZTEST<hex>Worker (its description carries a random nonce,
// so a re-registration would be visible) and the isolated worker task MuseOps-ZZTEST<hex>Worker-Isolated (made by the fake
// installer). A fake preflight and a fake installer. Every test unregisters only its own ZZTEST tasks.
// A real Password-logon owner task cannot be created here without a password; that it is never re-registered is shown by the
// nonce (the owner task object is never replaced) and by a static check that install-safe.ps1 has no Register/Unregister at all.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const installSafe = join(here, '..', 'install-safe.ps1');
const winps = process.platform === 'win32' ? spawnSync('powershell.exe', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' }) : { status: 1 };
const skip = winps.status === 0 && winps.stdout.trim() === '5' ? false : 'needs Windows + Windows PowerShell 5.1 + ScheduledTasks';
const MARK = 'ZZTEST worker principal (simulated)';

function ps(script, env = {}) {
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { env: { ...process.env, ...env }, encoding: 'utf8' });
}
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');

// The dummy task's action and the shared registration helper (used by the test and by the fake installer).
const REGISTER = `
function Register-Dummy([string]$Name, [string]$Action, [string]$Description = 'owner task (dummy)') {
  $a = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe') -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File \`"$Action\`""
  $p = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $Name -Action $a -Principal $p -Settings (New-ScheduledTaskSettingsSet -Hidden -MultipleInstances IgnoreNew) -Description $Description -Force | Out-Null
}`;

function setup({ owner = true } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'install-safe-'));
  const hex = randomBytes(4).toString('hex');
  const ownerTask = `MuseOps-ZZTEST${hex}Worker`;
  const task = `${ownerTask}-Isolated`;
  const nonce = `owner task (dummy) ${randomBytes(6).toString('hex')}`;
  const log = join(d, 'owner-worker.log');
  const action = join(d, 'dummy-action.ps1');
  writeFileSync(action, `Add-Content -LiteralPath '${log}' -Value '{"event":"CHECK","outcome":"NO_HARNESS_TASKS"}'\r\n`);
  writeFileSync(join(d, 'register.ps1'), REGISTER);
  mkdirSync(join(d, 'seed')); writeFileSync(join(d, 'seed', 'repos.json'), '["a"]'); // the owner's seed project list
  writeFileSync(join(d, 'seed', 'repos-deny.json'), '["denied"]');
  // Fake preflight: records the call and its arguments; ZZ_PREFLIGHT=fail makes it fail.
  writeFileSync(join(d, 'fake-preflight.ps1'), `param($Machine, $Repos, $Deny, [switch]$KeysFromStdin, [string]$KeyNames = 'crosswalk,claude,github')
. (Join-Path $env:ZZ_DIR 'expected.ps1')
Add-Content -LiteralPath (Join-Path $env:ZZ_DIR 'calls.txt') -Value "preflight $Machine $Repos $Deny"
$names = @("$KeyNames" -split ',' | Where-Object { $_ -and $_ -ne 'none' })
$got = if ($KeysFromStdin) { @($names | ForEach-Object { [Console]::In.ReadLine() }) } else { @() }
Add-Content -LiteralPath (Join-Path $env:ZZ_DIR 'calls.txt') -Value "preflight-keys names=$($names -join ',') stdin=$KeysFromStdin match=$(($got -join ',') -eq (Get-Expected $names))"
if ($env:ZZ_PREFLIGHT -eq 'fail') { 'PREFLIGHT FAIL'; exit 1 }
'PREFLIGHT PASS'; exit 0
`);
  // Fake installer (stands in for worker-identity.ps1 -RestoreOld). Modes in ZZ_INSTALL.
  // The NEW worker's actions: a long real job (logs RUN_START with a timestamp, then works for 2 minutes) and a hung one (logs
  // nothing). Both run far longer than -VerifyMinutes.
  const wlog = join(d, 'worker.log');
  writeFileSync(join(d, 'worker-long-job.ps1'), `Add-Content -LiteralPath '${wlog}' -Value ('{"ts":"' + (Get-Date).ToUniversalTime().ToString('o') + '","event":"RUN_START","task":"zz"}')\r\nStart-Sleep -Seconds 120\r\n`);
  writeFileSync(join(d, 'worker-hung.ps1'), 'Start-Sleep -Seconds 120\r\n');
  writeFileSync(join(d, 'worker-silent-ok.ps1'), 'exit 0\r\n');
  writeFileSync(join(d, 'worker-ok.ps1'), `Add-Content -LiteralPath '${wlog}' -Value ('{"ts":"' + (Get-Date).ToUniversalTime().ToString('o') + '","event":"CHECK","outcome":"NO_HARNESS_TASKS"}')\r\n`);
  // The fake keys for exactly the named keys (canonical order), as the wrapper must hand them over.
  writeFileSync(join(d, 'expected.ps1'), `function Get-Expected([string[]]$Names) { $all = 'crosswalk', 'claude', 'github'; $zk = $env:ZZ_KEYS.Split(','); (@(for ($i = 0; $i -lt 3; $i++) { if ($Names -contains $all[$i]) { $zk[$i] } }) -join ',') }
`);
  writeFileSync(join(d, 'fake-installer.ps1'), `param($Machine, [switch]$RestoreOld, [switch]$Remove, [switch]$NoDenyList, [switch]$KeysFromStdin, [string]$ResultFile,
  [switch]$KeyStatus, [switch]$Resume, [string]$KeyNames, [switch]$ReplaceKeys)
$ErrorActionPreference = 'Stop'
. (Join-Path $env:ZZ_DIR 'register.ps1')
. (Join-Path $env:ZZ_DIR 'expected.ps1')
# Stands in for worker-identity.ps1 -KeyStatus (read-only): keystate.txt, written by the modes below, else nothing stored.
if ($KeyStatus) {
  Add-Content -LiteralPath (Join-Path $env:ZZ_DIR 'calls.txt') -Value 'keystatus'
  $f = Join-Path $env:ZZ_DIR 'keystate.txt'
  if (Test-Path $f) { Get-Content $f } else { 'KEYSTATE=fresh'; 'KEPT='; 'NEEDED=crosswalk,claude,github' }
  exit 0
}
Add-Content -LiteralPath (Join-Path $env:ZZ_DIR 'calls.txt') -Value "installer $Machine RestoreOld=$RestoreOld Remove=$Remove"
Add-Content -LiteralPath (Join-Path $env:ZZ_DIR 'calls.txt') -Value "installer-mode Resume=$Resume KeyNames=$KeyNames ReplaceKeys=$ReplaceKeys"
if ($Remove) {
  # Stands in for worker-identity.ps1 -Remove: only the ISOLATED worker task goes (never the owner's task).
  if ($env:ZZ_REMOVE -eq 'fail') { 'NOT fully removed (simulated)'; exit 1 }
  Stop-ScheduledTask -TaskName $env:ZZ_TASK -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $env:ZZ_TASK -Confirm:$false -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath (Join-Path $env:ZZ_DIR 'base') -Recurse -Force -ErrorAction SilentlyContinue # like the real -Remove
  'Fully removed (simulated).'; exit 0
}
Add-Content -LiteralPath (Join-Path $env:ZZ_DIR 'calls.txt') -Value "installer-flags NoDenyList=$NoDenyList"
$names = if ($Resume) { @("$KeyNames" -split ',' | Where-Object { $_ -and $_ -ne 'none' }) } else { @('crosswalk', 'claude', 'github') }
$got = if ($KeysFromStdin) { @($names | ForEach-Object { [Console]::In.ReadLine() }) } else { @() }
Add-Content -LiteralPath (Join-Path $env:ZZ_DIR 'calls.txt') -Value "installer-keys count=$($got.Count) stdin=$KeysFromStdin match=$(($got -join ',') -eq (Get-Expected $names)) resultfile=$([bool]$ResultFile)"
# Like worker-identity.ps1: the owner's task is DISABLED (never removed) before anything else.
if (Get-ScheduledTask -TaskName $env:ZZ_OWNER -ErrorAction SilentlyContinue) { Disable-ScheduledTask -TaskName $env:ZZ_OWNER | Out-Null }
function Register-Worker([string]$Action) { Register-Dummy $env:ZZ_TASK $Action $env:ZZ_MARK; Start-ScheduledTask -TaskName $env:ZZ_TASK }
# Like the real installer after a failure: the worker task (it holds the password) stays registered but DISABLED; the keys
# that were stored are reported by -KeyStatus.
function Keep-Worker([string]$Kept, [string]$Needed, [string]$Why) {
  Register-Dummy $env:ZZ_TASK $env:ZZ_ACTION $env:ZZ_MARK; Disable-ScheduledTask -TaskName $env:ZZ_TASK | Out-Null
  Set-Content -LiteralPath (Join-Path $env:ZZ_DIR 'keystate.txt') -Value @('KEYSTATE=resumable', "KEPT=$Kept", "NEEDED=$Needed")
  if ($ResultFile) { [IO.File]::WriteAllText($ResultFile, $Why) }; "FAILED: $Why"; exit 1
}
switch ($env:ZZ_INSTALL) {
  'success-long-job' { Register-Worker (Join-Path $env:ZZ_DIR 'worker-long-job.ps1'); 'DONE (simulated; a real job started)'; exit 0 }
  'worker-hung' { Register-Worker (Join-Path $env:ZZ_DIR 'worker-hung.ps1'); 'DONE (simulated; the worker hangs)'; exit 0 }
  'worker-silent-ok' { Register-Worker (Join-Path $env:ZZ_DIR 'worker-silent-ok.ps1'); 'DONE (simulated; ends 0, logs nothing)'; exit 0 }
  'keys-stored-fail' { Keep-Worker 'crosswalk,claude,github' '' 'isolation proof (simulated, after the keys were stored)' }
  'scope-fail' { Keep-Worker 'crosswalk,claude' 'github' 'the GitHub token reaches more than allowed: token can read excluded repo: mslugga35/denied (simulated). The GitHub token was SIGNED OUT and DELETED from the worker (least privilege)' }
  'fail-after-disable' { if ($ResultFile) { [IO.File]::WriteAllText($ResultFile, 'isolation proof (simulated)') }; 'FAILED: isolation proof (simulated)'; exit 1 }
  'owner-deleted' { Unregister-ScheduledTask -TaskName $env:ZZ_OWNER -Confirm:$false; 'FAILED (simulated; something else removed the owner task)'; exit 1 }
  'worker-disabled' { Register-Dummy $env:ZZ_TASK $env:ZZ_ACTION $env:ZZ_MARK; Disable-ScheduledTask -TaskName $env:ZZ_TASK | Out-Null; exit 0 }
  'success' {
    # A healthy worker: logs a board CHECK (with its timestamp) to ITS OWN log and ends with 0.
    Register-Dummy $env:ZZ_TASK (Join-Path $env:ZZ_DIR 'worker-ok.ps1') $env:ZZ_MARK
    Start-ScheduledTask -TaskName $env:ZZ_TASK
    $end = (Get-Date).AddSeconds(60)
    while ((Get-ScheduledTaskInfo -TaskName $env:ZZ_TASK).LastTaskResult -ne 0 -and (Get-Date) -lt $end) { Start-Sleep -Milliseconds 500 }
    'DONE (simulated)'; exit 0
  }
  'hang' { 'hanging (simulated)'; Start-Sleep -Seconds 600; exit 0 }
  default { 'unknown mode'; exit 2 }
}
`);
  if (owner) {
    const reg = ps(`$ErrorActionPreference = 'Stop'; . '${join(d, 'register.ps1')}'; Register-Dummy '${ownerTask}' '${action}' '${nonce}'`);
    assert.equal(reg.status, 0, `could not register the dummy owner task: ${reg.stdout}${reg.stderr}`);
  }
  return { d, task, ownerTask, nonce, log, action };
}

function cleanup({ d, task, ownerTask }) {
  for (const t of [task, ownerTask]) {
    assert.ok(/^MuseOps-ZZTEST[0-9a-f]{8}Worker(-Isolated)?$/.test(t), 'refusing to unregister anything but a ZZTEST task');
    ps(`Stop-ScheduledTask -TaskName '${t}' -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName '${t}' -Confirm:$false -ErrorAction SilentlyContinue`);
  }
  rmSync(d, { recursive: true, force: true });
}
// The owner task is the SAME task object as at setup (never re-registered): its nonce description is unchanged.
const ownerIs = (ctx, re) => { const st = state(ctx.ownerTask); assert.match(st, re, st); assert.ok(st.includes(ctx.nonce), `owner task replaced: ${st}`); };

function state(task) {
  const r = ps(`$t = Get-ScheduledTask -TaskName '${task}' -ErrorAction SilentlyContinue; if (-not $t) { 'MISSING' } else { "$($t.State)|$($t.Description)|$((Get-ScheduledTaskInfo -TaskName '${task}').LastTaskResult)" }`);
  return r.stdout.trim();
}

// Fake keys (not secrets). install-safe.ps1 reads them once (TestMode env) and hands them to both children on stdin.
// The GitHub-shaped fake is assembled at runtime so secret scanners do not flag a test literal.
const TEST_KEYS = ['zzfake-crosswalk-key-000000000000', 'zzfake-claude-token-00000000000', 'github' + '_pat_zzfake0000000000000000000'].join(',');
function runSafe(ctx, { preflight = 'pass', install = 'success', extra = [], rePin = false, wait = '2', verify = '1', remove = 'ok' } = {}) {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', installSafe, '-Machine', 'PC2', '-TestMode',
    '-TaskName', ctx.task, '-OwnerTaskName', ctx.ownerTask, '-WorkerUser', 'zztest-nobody', '-BaseDir', join(ctx.d, 'base'), '-InstallerScript', join(ctx.d, 'fake-installer.ps1'),
    '-PreflightScript', join(ctx.d, 'fake-preflight.ps1'), '-OwnerLogFile', ctx.log, '-TestWorkerDescription', MARK, '-WorkerLogFile', join(ctx.d, 'worker.log'),
    '-TaskBackupDir', join(ctx.d, 'task-backups'), '-SeedDir', join(ctx.d, 'seed'), '-WaitMinutes', wait, '-VerifyMinutes', verify, ...(rePin ? ['-ClaudeHome', join(ctx.d, 'home', '.claude'), '-BackupRoot', join(ctx.d, 'pbak')] : ['-NoRePin']), ...extra];
  const r = spawnSync('powershell.exe', args, { encoding: 'utf8', env: { ...process.env, ZZ_DIR: ctx.d, ZZ_TASK: ctx.task, ZZ_OWNER: ctx.ownerTask, ZZ_ACTION: ctx.action, ZZ_MARK: MARK, ZZ_PREFLIGHT: preflight, ZZ_INSTALL: install, ZZ_REMOVE: remove, ZZ_KEYS: TEST_KEYS, MUSEOPS_INSTALL_TEST_KEYS: TEST_KEYS }, timeout: 300000 });
  const calls = existsSync(join(ctx.d, 'calls.txt')) ? readFileSync(join(ctx.d, 'calls.txt'), 'utf8') : '';
  return { code: r.status, out: `${r.stdout}${r.stderr}`, calls };
}

test('install-safe (1): preflight FAIL => nothing switched off, the owner task stays Enabled, installer never runs', { skip }, () => {
  const ctx = setup();
  try {
    const r = runSafe(ctx, { preflight: 'fail' });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /RESULT: NOT INSTALLED \(preflight failed; nothing was changed\)/);
    ownerIs(ctx, /^Ready\|/);
    assert.equal(state(ctx.task), 'MISSING');
    assert.match(r.calls, /preflight PC2/);
    assert.doesNotMatch(r.calls, /installer/);
    assert.ok(!existsSync(join(ctx.d, 'base')), 'nothing may be copied before the preflight passes');
  } finally { cleanup(ctx); }
});

test('install-safe (2): installer FAIL after disabling the owner task => rollback only RE-ENABLES it (same task object), fresh CHECK, ROLLED BACK; re-run installs', { skip }, () => {
  const ctx = setup();
  try {
    const r = runSafe(ctx, { install: 'fail-after-disable' });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /re-enabled your own task .+ \(its stored logon was never touched\)/);
    assert.match(r.out, /your own worker logged a fresh CHECK/);
    assert.match(r.out, /RESULT: ROLLED BACK \(your own worker is running again\)/);
    ownerIs(ctx, /^(Ready|Running)\|/);
    assert.match(r.calls, /installer PC2 RestoreOld=True/);
    // 2026-12-12: the child's own failure reason is shown with the rollback (it was lost before).
    assert.match(r.out, /the installer failed \(exit 1\): isolation proof \(simulated\)/);
    // (4) repeated run after a rollback: installs normally this time; the owner task stays registered, DISABLED.
    const again = runSafe(ctx, { install: 'success' });
    assert.equal(again.code, 0, again.out);
    assert.match(again.out, /RESULT: INSTALLED/);
    ownerIs(ctx, /^Disabled\|/);
  } finally { cleanup(ctx); }
});

test('install-safe: an installer that HANGS after disabling the owner task is stopped at -InstallerMinutes, then rolled back (owner re-enabled, fresh CHECK)', { skip }, () => {
  const ctx = setup();
  try {
    const t0 = Date.now();
    const r = runSafe(ctx, { install: 'hang', extra: ['-InstallerMinutes', '0.2'] });
    assert.equal(r.code, 1, r.out);
    assert.ok(Date.now() - t0 < 240000, 'the wrapper must not wait for the hung child');
    assert.match(r.out, /the installer failed \(exit -1\): it did not finish within 0\.2 min and was stopped/);
    assert.match(r.out, /RESULT: ROLLED BACK \(your own worker is running again\)/);
    ownerIs(ctx, /^(Ready|Running)\|/);
  } finally { cleanup(ctx); }
});

test('install-safe (3)+(4): SUCCESS => INSTALLED (own -Isolated task; owner task kept DISABLED, not deleted); a second run is ALREADY INSTALLED', { skip }, () => {
  const ctx = setup();
  try {
    const staged = join(ctx.d, 'staged'); mkdirSync(staged);
    writeFileSync(join(staged, 'repos.json'), '["a","b"]'); writeFileSync(join(staged, 'repos-deny.json'), '["secret"]');
    const extra = ['-StagedRepos', join(staged, 'repos.json'), '-ExpectRepoHash', sha(join(staged, 'repos.json')),
      '-StagedDeny', join(staged, 'repos-deny.json'), '-ExpectDenyHash', sha(join(staged, 'repos-deny.json'))];
    const r = runSafe(ctx, { extra });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /RESULT: INSTALLED/);
    // Keys asked ONCE: both children got exactly the same 3 keys on stdin; none of them on a command line, in calls or output.
    assert.match(r.calls, /preflight-keys names=crosswalk,claude,github stdin=True match=True/);
    assert.match(r.calls, /installer-keys count=3 stdin=True match=True resultfile=True/);
    for (const k of TEST_KEYS.split(',')) { assert.ok(!r.out.includes(k), 'a key was printed'); assert.ok(!r.calls.replace(/^preflight-keys.*$|^installer-keys.*$/gm, '').includes(k), 'a key was passed as an argument'); }
    assert.doesNotMatch(r.out, /asks for the 3 keys again/);
    assert.equal(readFileSync(join(ctx.d, 'base', 'repos-deny.json'), 'utf8'), '["secret"]');
    assert.match(r.calls, /preflight PC2 \S+\\install-stage-[0-9a-f]{32}\\repos\.json \S+\\install-stage-[0-9a-f]{32}\\repos-deny\.json/, 'the preflight checks the checked SNAPSHOT of the staged lists');
    assert.ok(!readFileSync(join(ctx.d, 'calls.txt'), 'utf8').includes(staged), 'never the staged originals');
    assert.deepEqual(readdirSync(ctx.d).filter((f) => f.startsWith('install-stage-')), [], 'the snapshot folder is removed');
    assert.match(state(ctx.task), new RegExp(`^(Ready|Running)\\|${MARK.replace(/[()]/g, '\\$&')}\\|0$`));
    ownerIs(ctx, /^Disabled\|/);
    const again = runSafe(ctx, { extra, install: 'fail-after-disable' });
    assert.equal(again.code, 0, again.out);
    assert.match(again.out, /RESULT: ALREADY INSTALLED/);
    assert.equal((again.calls.match(/^installer PC2/gm) || []).length, 1, 'the installer must not run again');
    ownerIs(ctx, /^Disabled\|/);
  } finally { cleanup(ctx); }
});

test('install-safe: an owner task that is ENABLED next to a healthy isolated worker is never counted healthy (two workers)', { skip }, () => {
  const ctx = setup();
  try {
    // A fake installer that "forgets" to disable the owner task.
    const f = join(ctx.d, 'fake-installer.ps1');
    writeFileSync(f, readFileSync(f, 'utf8').replace("Disable-ScheduledTask -TaskName $env:ZZ_OWNER | Out-Null", "'(owner left enabled)'"));
    const r = runSafe(ctx, { install: 'success', verify: '0.2' });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /your own task .+ is still enabled \(two workers would work the board\)/);
    assert.match(r.out, /RESULT: ROLLED BACK \(new worker switched off, its keys kept; your own task re-enabled and running\)/);
    assert.match(state(ctx.task), /^Disabled\|/, 'switched off, never removed');
    ownerIs(ctx, /^(Ready|Running)\|/);
  } finally { cleanup(ctx); }
});

test('install-safe: a hash mismatch stops before anything (no preflight, no install)', { skip }, () => {
  const ctx = setup();
  try {
    writeFileSync(join(ctx.d, 'repos.json'), '["a"]');
    const r = runSafe(ctx, { extra: ['-StagedRepos', join(ctx.d, 'repos.json'), '-ExpectRepoHash', '0'.repeat(64)] });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /hash mismatch/);
    assert.match(r.out, /RESULT: NOT INSTALLED \(nothing was changed\)/);
    assert.equal(r.calls, '');
    ownerIs(ctx, /^Ready\|/);
  } finally { cleanup(ctx); }
});

test('install-safe: the new worker task does not verify (disabled) => switched OFF, never -Remove (it holds the password), owner RE-ENABLED, fresh CHECK, ROLLED BACK', { skip }, () => {
  const ctx = setup();
  try {
    const r = runSafe(ctx, { install: 'worker-disabled' });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /is disabled/);
    assert.match(r.out, /switched OFF \(task and user disabled\), NOT removed, so its stored keys stay usable/);
    assert.doesNotMatch(r.calls, /Remove=True/, 'the rollback never runs -Remove');
    assert.match(r.out, /re-enabled your own task/);
    assert.match(r.out, /RESULT: ROLLED BACK \(new worker switched off, its keys kept; your own task re-enabled and running\)/);
    assert.match(state(ctx.task), /^Disabled\|/);
    ownerIs(ctx, /^(Ready|Running)\|/);
    assert.match(r.out, /Left in place on purpose/);
  } finally { cleanup(ctx); }
});

// HIGH-1 (PC1 review, owner 12-11): worker health is separate from how long its first job takes.
test('install-safe: the new worker is RUNNING a real job longer than -VerifyMinutes => INSTALLED (healthy), not rolled back', { skip }, () => {
  const ctx = setup();
  try {
    const t0 = Date.now();
    const r = runSafe(ctx, { install: 'success-long-job', verify: '0.25' }); // the job runs 120 s; verify allows 15 s
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /healthy: it is running a job it started after the install/);
    assert.match(r.out, /RESULT: INSTALLED/);
    assert.doesNotMatch(r.out, /Roll back/);
    assert.ok(Date.now() - t0 < 100000, 'verify must not wait for the job to finish');
    assert.match(state(ctx.task), new RegExp(`^Running\\|${MARK.replace(/[()]/g, '\\$&')}\\|267009$`), 'the job is still running, untouched');
    assert.doesNotMatch(r.calls, /Remove=True/);
    ownerIs(ctx, /^Disabled\|/);
    // MEDIUM-3: a re-run while that job is still running is ALREADY INSTALLED and does not touch it.
    const again = runSafe(ctx, { install: 'fail-after-disable' });
    assert.equal(again.code, 0, again.out);
    assert.match(again.out, /RESULT: ALREADY INSTALLED/);
    assert.equal((again.calls.match(/installer PC2/g) || []).length, 1, 'the installer must not run again');
    assert.match(state(ctx.task), /^Running\|/);
  } finally { cleanup(ctx); }
});

test('install-safe: a worker log line from BEFORE the install does not count as health', { skip }, () => {
  const ctx = setup();
  try {
    writeFileSync(join(ctx.d, 'worker.log'), '{"ts":"2026-01-01T00:00:00.000Z","event":"RUN_START"}\n{"ts":"2026-01-01T00:00:01.000Z","event":"CHECK","outcome":"NO_HARNESS_TASKS"}\n');
    const r = runSafe(ctx, { install: 'worker-hung', verify: '0.2' });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /is running but its log shows no CHECK or RUN_START since the install/);
    assert.match(r.out, /RESULT: ROLLED BACK/);
  } finally { cleanup(ctx); }
});

// HIGH-2 (PC1 review, owner 12-11): a failed install restores and restarts the previous worker by itself.
test('install-safe: the new worker is running but HUNG (no log) => automatic removal, owner task re-enabled and started, fresh CHECK, ROLLED BACK', { skip }, () => {
  const ctx = setup();
  try {
    const r = runSafe(ctx, { install: 'worker-hung', verify: '0.2' });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /FAILED: task .+ is running but its log shows no CHECK or RUN_START since the install/);
    assert.match(r.calls, /installer PC2 RestoreOld=True Remove=False/);
    assert.doesNotMatch(r.calls, /Remove=True/, 'no automatic -Remove');
    assert.match(state(ctx.task), /^Disabled\|/);
    assert.match(r.out, /RESULT: ROLLED BACK \(new worker switched off, its keys kept; your own task re-enabled and running\)/);
    assert.doesNotMatch(r.out, /ROLLBACK INCOMPLETE/);
    ownerIs(ctx, /^(Ready|Running)\|/);
    assert.ok(readFileSync(ctx.log, 'utf8').includes('"event":"CHECK"'), 'the restored owner worker actually ran');
  } finally { cleanup(ctx); }
});

test('install-safe: the rollback never runs -Remove, even when -Remove would fail (static + run)', { skip }, () => {
  const src = readFileSync(installSafe, 'utf8');
  assert.doesNotMatch(src, /'-Remove'/, 'install-safe never starts worker-identity.ps1 -Remove');
  const ctx = setup();
  try {
    const r = runSafe(ctx, { install: 'worker-hung', verify: '0.2', remove: 'fail' });
    assert.equal(r.code, 1, r.out);
    assert.doesNotMatch(r.calls, /Remove=True/);
    assert.match(r.out, /fake-installer\.ps1|worker-identity\.ps1" -Machine PC2 -Remove/, 'the exact removal command is shown');
    assert.match(r.out, /RESULT: ROLLED BACK/);
    assert.match(state(ctx.task), /^Disabled\|/);
  } finally { cleanup(ctx); }
});

test('install-safe: if something ELSE removes the owner task, it is reported, never re-registered (that would need the password)', { skip }, () => {
  const ctx = setup();
  try {
    const r = runSafe(ctx, { install: 'owner-deleted' });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /existed at the start and is gone now\. It was NOT removed by this script/);
    assert.match(r.out, /RESULT: ROLLBACK INCOMPLETE/);
    assert.equal(state(ctx.ownerTask), 'MISSING', 'never re-registered');
  } finally { cleanup(ctx); }
});

// Review finding (Security Engineer, 12-11) 1: a failed re-install over an already isolated worker never hands its jobs to the owner account.
test('install-safe: the worker was ALREADY installed (owner task disabled) and a re-install fails => NOT removed, owner stays disabled, INCOMPLETE', { skip }, () => {
  const ctx = setup();
  try {
    const reg = ps(`$ErrorActionPreference = 'Stop'; . '${join(ctx.d, 'register.ps1')}'; Register-Dummy '${ctx.task}' '${ctx.action}' '${MARK}'; Disable-ScheduledTask -TaskName '${ctx.ownerTask}' | Out-Null`); // worker, never ran
    assert.equal(reg.status, 0, reg.stderr);
    const r = runSafe(ctx, { install: 'worker-hung', verify: '0.2' });
    assert.equal(r.code, 1, r.out);
    assert.doesNotMatch(r.calls, /Remove=True/, 'no automatic -Remove');
    assert.match(r.out, /already installed before this run and the re-install did not verify; it is now DISABLED/);
    assert.match(r.out, /RESULT: ROLLBACK INCOMPLETE/);
    assert.match(state(ctx.task), new RegExp(`^Disabled\\|${MARK.replace(/[()]/g, '\\$&')}\\|`), 'still the worker task');
    ownerIs(ctx, /^Disabled\|/);
  } finally { cleanup(ctx); }
});

// Review finding 2: no owner task before this run => nothing is registered.
test('install-safe: NO owner task before the run => worker removed, nothing registered, ROLLED BACK (none before, none now)', { skip }, () => {
  const ctx = setup({ owner: false });
  try {
    const r = runSafe(ctx, { install: 'worker-hung', verify: '0.2' });
    assert.equal(r.code, 1, r.out);
    assert.doesNotMatch(r.calls, /Remove=True/);
    assert.match(r.out, /RESULT: ROLLED BACK \(no owner task existed before; none exists now\)/);
    assert.match(state(ctx.task), /^Disabled\|/);
    assert.equal(state(ctx.ownerTask), 'MISSING');
  } finally { cleanup(ctx); }
});

// Review finding 3: a run that ends 0 without any CHECK/RUN_START in the worker log is not healthy.
test('install-safe: the new worker ends 0 but logs nothing => not healthy, automatic rollback, ROLLED BACK', { skip }, () => {
  const ctx = setup();
  try {
    const r = runSafe(ctx, { install: 'worker-silent-ok', verify: '0.5' });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /(ended with 0|is running) but its log shows no CHECK or RUN_START since the install/);
    assert.match(r.out, /RESULT: ROLLED BACK \(new worker switched off, its keys kept; your own task re-enabled and running\)/);
    ownerIs(ctx, /^(Ready|Running)\|/);
  } finally { cleanup(ctx); }
});

test('installer key prompts: no second prompt in the wrapper path; typed-ahead keys are cleared before every hidden prompt (static)', () => {
  const dir = dirname(installSafe);
  const w = readFileSync(join(dir, 'worker-identity.ps1'), 'utf8');
  const p = readFileSync(join(dir, 'preflight.ps1'), 'utf8');
  const s = readFileSync(installSafe, 'utf8');
  for (const [name, src] of [['worker-identity', w], ['preflight', p], ['install-safe', s]]) {
    const lines = src.split(/\r?\n/);
    lines.forEach((l, i) => { if (/Read-Host -AsSecureString/.test(l)) assert.match(lines[i - 1], /Clear-TypeAhead|FlushInputBuffer/, `${name}:${i + 1} prompts without clearing typed-ahead keys`); });
  }
  assert.match(s, /Invoke-WithKeys \$installer .*'-KeysFromStdin'/);
  assert.match(s, /Invoke-WithKeys \$preflight .*'-KeysFromStdin'/);
  assert.doesNotMatch(s, /& \$ps [^\n]*-File \$(installer|preflight)/, 'a child that inherits the console would prompt again');
  assert.match(s, /RedirectStandardInput = \$true/);
  // Keys never bound to a cmdlet parameter (module logging would record them); the stdin keys are read before anything runs.
  for (const [name, src] of [['worker-identity', w], ['preflight', p], ['install-safe', s]]) assert.doesNotMatch(src, /ConvertTo-SecureString\s+\S+\s+-AsPlainText/, `${name} uses ConvertTo-SecureString -AsPlainText`);
  assert.ok(w.indexOf('[Console]::In.ReadLine()') < w.indexOf('& git '), 'worker-identity reads the stdin keys before any git call');
  assert.ok(p.indexOf('[Console]::In.ReadLine()') < p.indexOf('try {'), 'preflight reads the stdin keys first');
  assert.match(w, /function Save-FailureReason[^\n]*Hide-Secrets/);
  assert.doesNotMatch(w, /Write-Host "FAILED: \$failure"/, 'console FAILED lines must mask keys');
  assert.match(s, /WaitForExit\(\[int\]/, 'child waits are bounded');
  assert.doesNotMatch(s, /RedirectStandardOutput = \$true[^\n]*\n[^\n]*Invoke-WithKeys/);
});

test('install-safe.ps1 never registers or unregisters any task; worker-identity.ps1 never registers/unregisters the owner task (static)', () => {
  const s = readFileSync(installSafe, 'utf8');
  assert.doesNotMatch(s, /\bRegister-ScheduledTask\s+-/, 'install-safe must not (re-)register a task');
  assert.doesNotMatch(s, /\bUnregister-ScheduledTask\b/, 'install-safe must not unregister a task');
  const w = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8');
  for (const l of w.split(/\r?\n/)) {
    if (/^\s*#/.test(l)) continue;
    if (/Register-ScheduledTask\b|Unregister-ScheduledTask\b/.test(l)) assert.doesNotMatch(l, /-TaskName \$ownerTask\b/, `worker-identity touches the owner task: ${l.trim()}`);
  }
  assert.match(w, /\$task = "MuseOps-\$\{Machine\}Worker-Isolated"/);
  assert.match(w, /\$ownerTask = "MuseOps-\$\{Machine\}Worker"/);
  assert.match(w, /Enable-ScheduledTask -TaskName \$ownerTask/);
});

test('install-safe: outside -TestMode every staged file needs its expected SHA-256 (refused before anything else)', { skip }, () => {
  const d = mkdtempSync(join(tmpdir(), 'install-safe-'));
  try {
    writeFileSync(join(d, 'repos.json'), '["a"]');
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', installSafe, '-Machine', 'PC2', '-NoRePin', '-StagedRepos', join(d, 'repos.json')], { encoding: 'utf8' });
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /Expected SHA-256 required outside -TestMode: -ExpectRepoHash \(for -StagedRepos\)/);
    assert.match(r.stdout, /RESULT: NOT INSTALLED \(nothing was changed\)/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('install-safe: re-pin after INSTALLED writes UTF-8 without BOM; an ERROR from the drift check restores the old files', { skip }, () => {
  const ctx = setup();
  try {
    const home = join(ctx.d, 'home', '.claude');
    mkdirSync(join(home, 'machine', 'tools'), { recursive: true }); mkdirSync(join(home, 'rules'), { recursive: true });
    writeFileSync(join(home, 'machine', 'tools', 'permissions-drift.mjs'), 'old drift');
    writeFileSync(join(home, 'permissions-approved.json'), '{"old":true}');
    const staged = join(ctx.d, 'staged'); mkdirSync(staged);
    // Fake drift tool: --print-pin prints a pin; the check prints ERROR when ZZ_DRIFT_ERROR is set. USERPROFILE must point at the test home.
    writeFileSync(join(staged, 'permissions-drift.mjs'), `
const home = process.env.USERPROFILE;
if (!home || !home.includes('install-safe-')) { console.log('ERROR wrong USERPROFILE ' + home); process.exit(2); }
if (!/install-stage-[0-9a-f]{32}/.test(process.argv[1])) { console.log('ERROR drift tool not run from the admin-only stage copy: ' + process.argv[1]); process.exit(2); }
if (process.argv.includes('--print-pin')) { console.log(JSON.stringify({ fingerprint: 'abcdef0123456789', approvedBy: 'Matt' }, null, 2)); process.exit(0); }
if (process.env.ZZ_DRIFT_ERROR) { console.log('ERROR simulated drift'); process.exit(2); }
console.log('OK    no permission drift'); process.exit(0);
`);
    writeFileSync(join(staged, 'permissions-canonical.md'), '# canonical (test)\n');
    const extra = ['-StagedDrift', join(staged, 'permissions-drift.mjs'), '-ExpectDriftHash', sha(join(staged, 'permissions-drift.mjs')),
      '-StagedCanonical', join(staged, 'permissions-canonical.md'), '-ExpectCanonicalHash', sha(join(staged, 'permissions-canonical.md')), '-ExpectFingerprint', 'abcdef0123456789'];
    let r = runSafe(ctx, { extra, rePin: true });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /RESULT: INSTALLED \+ RE-PIN OK/);
    const pin = readFileSync(join(home, 'permissions-approved.json'));
    assert.notEqual(pin[0], 0xef, 'no UTF-8 BOM'); assert.notEqual(pin[0], 0xff, 'not UTF-16');
    assert.equal(JSON.parse(pin.toString('utf8')).fingerprint, 'abcdef0123456789');
    assert.equal(readFileSync(join(home, 'rules', 'permissions-canonical.md'), 'utf8'), '# canonical (test)\n');
    // Second run (ALREADY INSTALLED) with a drift ERROR: the files from before THIS run are put back.
    const before = readFileSync(join(home, 'permissions-approved.json'), 'utf8');
    writeFileSync(join(home, 'permissions-approved.json'), '{"marker":1}');
    const r2 = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', installSafe, '-Machine', 'PC2', '-TestMode',
      '-TaskName', ctx.task, '-OwnerTaskName', ctx.ownerTask, '-WorkerUser', 'zztest-nobody', '-BaseDir', join(ctx.d, 'base'), '-InstallerScript', join(ctx.d, 'fake-installer.ps1'),
      '-PreflightScript', join(ctx.d, 'fake-preflight.ps1'), '-OwnerLogFile', ctx.log, '-TestWorkerDescription', MARK, '-TaskBackupDir', join(ctx.d, 'task-backups'),
      '-SeedDir', join(ctx.d, 'seed'), '-ClaudeHome', home, '-BackupRoot', join(ctx.d, 'pbak'), ...extra], { encoding: 'utf8', env: { ...process.env, ZZ_DIR: ctx.d, ZZ_DRIFT_ERROR: '1' } });
    const out2 = `${r2.stdout}${r2.stderr}`;
    assert.equal(r2.status, 1, out2);
    assert.match(out2, /RESULT: ALREADY INSTALLED, but RE-PIN FAILED \(previous permission files restored\)/);
    assert.equal(readFileSync(join(home, 'permissions-approved.json'), 'utf8'), '{"marker":1}');
    assert.ok(before.includes('abcdef0123456789'));
  } finally { cleanup(ctx); }
});

test('install-safe: test-only parameters need -TestMode, and -TestMode refuses a real task name', { skip }, () => {
  let r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', installSafe, '-Machine', 'PC2', '-TaskName', 'MuseOps-ZZTESTxWorker', '-NoRePin'], { encoding: 'utf8' });
  assert.equal(r.status, 1); assert.match(r.stdout, /for tests only/);
  r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', installSafe, '-Machine', 'PC2', '-TestMode', '-TaskName', 'MuseOps-PC2Worker', '-NoRePin',
    '-BaseDir', join(tmpdir(), 'x'), '-OwnerLogFile', join(tmpdir(), 'x.log'), '-TaskBackupDir', join(tmpdir(), 'y')], { encoding: 'utf8' });
  assert.equal(r.status, 1); assert.match(r.stdout, /TestMode refused: -TaskName must start with MuseOps-ZZTEST/);
  r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', installSafe, '-Machine', 'PC2', '-TestMode', '-TaskName', 'MuseOps-ZZTESTxWorker', '-NoRePin',
    '-BaseDir', 'C:\\ProgramData\\MuseOps\\PC2', '-OwnerLogFile', join(tmpdir(), 'x.log'), '-TaskBackupDir', join(tmpdir(), 'y')], { encoding: 'utf8' });
  assert.equal(r.status, 1); assert.match(r.stdout, /-BaseDir must be given and under/);
  // TestMode without fake preflight/installer scripts would reach the real worker-identity.ps1: refused.
  r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', installSafe, '-Machine', 'PC2', '-TestMode', '-TaskName', 'MuseOps-ZZTESTxWorker', '-NoRePin',
    '-BaseDir', join(tmpdir(), 'x'), '-OwnerLogFile', join(tmpdir(), 'x.log'), '-TaskBackupDir', join(tmpdir(), 'y'), '-SeedDir', join(tmpdir(), 's')], { encoding: 'utf8' });
  assert.equal(r.status, 1); assert.match(r.stdout, /-InstallerScript must be given and under/); assert.match(r.stdout, /-PreflightScript must be given and under/);
});

test('install-safe: preflight checks the SAME lists the installer will use (seed copy when ProgramData has none)', { skip }, () => {
  const ctx = setup();
  try {
    writeFileSync(join(ctx.d, 'seed', 'repos-deny.json'), '["s"]');
    const r = runSafe(ctx, { preflight: 'fail' });
    assert.ok(r.out.includes(`using repos.json from ${join(ctx.d, 'seed', 'repos.json')}`), r.out);
    assert.ok(r.out.includes(`using repos-deny.json from ${join(ctx.d, 'seed', 'repos-deny.json')}`), r.out);
    assert.match(r.calls, /preflight PC2 \S+\\install-stage-[0-9a-f]{32}\\repos\.json \S+\\install-stage-[0-9a-f]{32}\\repos-deny\.json/, r.calls);
    // A ProgramData copy wins over the seed (the installer's own order).
    mkdirSync(join(ctx.d, 'base')); writeFileSync(join(ctx.d, 'base', 'repos.json'), '["live"]');
    const r2 = runSafe(ctx, { preflight: 'fail' });
    assert.ok(r2.out.includes(`using repos.json from ${join(ctx.d, 'base', 'repos.json')}`), r2.out);
  } finally { cleanup(ctx); }
});

test('install-safe: a failed install puts the previous project lists back', { skip }, () => {
  const ctx = setup();
  try {
    mkdirSync(join(ctx.d, 'base')); writeFileSync(join(ctx.d, 'base', 'repos.json'), '["old"]');
    const staged = join(ctx.d, 'staged'); mkdirSync(staged);
    writeFileSync(join(staged, 'repos.json'), '["new"]'); writeFileSync(join(staged, 'repos-deny.json'), '["secret"]');
    const r = runSafe(ctx, { install: 'fail-after-disable', extra: ['-StagedRepos', join(staged, 'repos.json'), '-ExpectRepoHash', sha(join(staged, 'repos.json')), '-StagedDeny', join(staged, 'repos-deny.json'), '-ExpectDenyHash', sha(join(staged, 'repos-deny.json'))] });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /RESULT: ROLLED BACK/);
    assert.equal(readFileSync(join(ctx.d, 'base', 'repos.json'), 'utf8'), '["old"]');
    assert.ok(!existsSync(join(ctx.d, 'base', 'repos-deny.json')), 'a list that did not exist before is removed again');
  } finally { cleanup(ctx); }
});

test('install-safe: owner task re-enabled but no fresh CHECK => ROLLBACK UNCONFIRMED, never ROLLED BACK', { skip }, () => {
  const ctx = setup();
  try {
    writeFileSync(ctx.action, 'exit 0\r\n'); // the owner's worker runs but logs nothing
    const r = runSafe(ctx, { install: 'fail-after-disable', wait: '0.2' });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /RESULT: ROLLBACK UNCONFIRMED/);
    assert.doesNotMatch(r.out, /RESULT: ROLLED BACK/);
    ownerIs(ctx, /^(Ready|Running)\|/);
  } finally { cleanup(ctx); }
});

test('install-safe: a failed re-pin backup changes nothing and deletes nothing', { skip }, () => {
  const ctx = setup();
  try {
    const home = join(ctx.d, 'home', '.claude');
    mkdirSync(join(home, 'machine', 'tools'), { recursive: true });
    mkdirSync(join(home, 'rules', 'permissions-canonical.md'), { recursive: true }); // a FOLDER where the file goes: backup must fail
    writeFileSync(join(home, 'machine', 'tools', 'permissions-drift.mjs'), 'old drift');
    writeFileSync(join(home, 'permissions-approved.json'), '{"old":true}');
    const staged = join(ctx.d, 'staged'); mkdirSync(staged);
    writeFileSync(join(staged, 'permissions-drift.mjs'), 'console.log("x")'); writeFileSync(join(staged, 'permissions-canonical.md'), '# c\n');
    const r = runSafe(ctx, { rePin: true, extra: ['-StagedDrift', join(staged, 'permissions-drift.mjs'), '-ExpectDriftHash', sha(join(staged, 'permissions-drift.mjs')), '-StagedCanonical', join(staged, 'permissions-canonical.md'), '-ExpectCanonicalHash', sha(join(staged, 'permissions-canonical.md')), '-ExpectFingerprint', 'abcdef0123456789'] });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /RESULT: INSTALLED, but RE-PIN NOT DONE \(backup failed; permission files unchanged\)/);
    assert.equal(readFileSync(join(home, 'machine', 'tools', 'permissions-drift.mjs'), 'utf8'), 'old drift');
    assert.equal(readFileSync(join(home, 'permissions-approved.json'), 'utf8'), '{"old":true}');
  } finally { cleanup(ctx); }
});

test('worker-identity.ps1: -Update refuses a deny list that was not checked against the token (static)', () => {
  // CRLF-normalized: a Windows checkout with core.autocrlf=true has CRLF line ends (this check failed there, PC1 12-11).
  const s = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(s, /if \(\$Update\) \{\s*\$was = .*repos-deny|\$denyVerified/);
  assert.match(s, /if \(\$was -ne \$denyHash\) \{ throw 'repos-deny\.json changed since it was last checked/);
  assert.ok(s.indexOf("throw 'repos-deny.json changed") < s.indexOf('Stop-ExistingWorker\n} else {'), 'the check runs before the update switches anything off');
});

test('install-safe: unstaged lists are snapshotted and written back, so the installer reads the checked bytes; durable backup kept', { skip }, () => {
  const ctx = setup();
  try {
    mkdirSync(join(ctx.d, 'base')); writeFileSync(join(ctx.d, 'base', 'repos.json'), '["live"]');
    const r = runSafe(ctx, { install: 'success' });
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(join(ctx.d, 'base', 'repos.json'), 'utf8'), '["live"]');
    const bk = readdirSync(join(ctx.d, 'seed', 'list-backups'));
    assert.equal(bk.length, 1); assert.equal(readFileSync(join(ctx.d, 'seed', 'list-backups', bk[0], 'repos.json'), 'utf8'), '["live"]');
  } finally { cleanup(ctx); }
});

test('identity-child.ps1 reports the hash of the deny bytes it parsed; worker-identity records only that hash (static)', () => {
  const c = readFileSync(join(here, '..', 'identity-child.ps1'), 'utf8');
  assert.match(c, /\$db = \[IO\.File\]::ReadAllBytes\(\$denyFile\); \$denyHash = Get-BytesSha256 \$db; \$deny = @\(ConvertFrom-RepoListText/);
  assert.match(c, /DENYHASH=\$denyHash/);
  const w = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8');
  assert.match(w, /if \(\$checked -ne \$denyHash\) \{ throw 'repos-deny\.json changed while the worker was checking it/);
});

test('install-safe: a deny list that appears after the preflight stops the install before the installer runs', { skip }, () => {
  const ctx = setup();
  try {
    rmSync(join(ctx.d, 'seed', 'repos-deny.json')); // no deny list at the preflight (as with -NoDenyList)
    // The fake preflight creates the seed deny list while it runs (a list the preflight never saw).
    writeFileSync(join(ctx.d, 'fake-preflight.ps1'), `param($Machine, $Repos, $Deny, [switch]$KeysFromStdin)
Add-Content -LiteralPath (Join-Path $env:ZZ_DIR 'calls.txt') -Value "preflight $Machine"
Set-Content -LiteralPath (Join-Path $env:ZZ_DIR 'seed\\repos-deny.json') -Value '["late"]'
exit 0
`);
    const r = runSafe(ctx, { install: 'success' });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /appeared after the preflight/);
    assert.doesNotMatch(r.calls, /installer/);
    assert.match(r.out, /RESULT: ROLLED BACK/); // nothing was switched off; the owner task is started and checked
  } finally { cleanup(ctx); }
});

test('install-safe F2/F3: a staged file without its hash, or a re-pin without -ExpectFingerprint, stops before anything', { skip }, () => {
  const ctx = setup();
  try {
    writeFileSync(join(ctx.d, 'r.json'), '["a"]');
    let r = runSafe(ctx, { extra: ['-StagedRepos', join(ctx.d, 'r.json')] });
    assert.equal(r.code, 1, r.out); assert.match(r.out, /needs its expected SHA-256/); assert.match(r.out, /RESULT: NOT INSTALLED \(nothing was changed\)/);
    writeFileSync(join(ctx.d, 'd.mjs'), 'x'); writeFileSync(join(ctx.d, 'c.md'), 'y');
    r = runSafe(ctx, { rePin: true, extra: ['-StagedDrift', join(ctx.d, 'd.mjs'), '-ExpectDriftHash', sha(join(ctx.d, 'd.mjs')), '-StagedCanonical', join(ctx.d, 'c.md'), '-ExpectCanonicalHash', sha(join(ctx.d, 'c.md'))] });
    assert.equal(r.code, 1, r.out); assert.match(r.out, /-ExpectFingerprint .* is required/); assert.equal(r.calls, '');
  } finally { cleanup(ctx); }
});

test('install-safe F3: a different fingerprint stops the re-pin before the pin is written; previous files restored', { skip }, () => {
  const ctx = setup();
  try {
    const home = join(ctx.d, 'home', '.claude');
    mkdirSync(join(home, 'machine', 'tools'), { recursive: true });
    writeFileSync(join(home, 'permissions-approved.json'), '{"old":true}');
    const staged = join(ctx.d, 'staged'); mkdirSync(staged);
    writeFileSync(join(staged, 'permissions-drift.mjs'), "if (process.argv.includes('--print-pin')) { console.log(JSON.stringify({ fingerprint: '1111111111111111' })); } else { console.log('OK'); }");
    writeFileSync(join(staged, 'permissions-canonical.md'), '# c\n');
    const r = runSafe(ctx, { rePin: true, extra: ['-StagedDrift', join(staged, 'permissions-drift.mjs'), '-ExpectDriftHash', sha(join(staged, 'permissions-drift.mjs')),
      '-StagedCanonical', join(staged, 'permissions-canonical.md'), '-ExpectCanonicalHash', sha(join(staged, 'permissions-canonical.md')), '-ExpectFingerprint', '1d522d7ae3c9e6b7'] });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /fingerprint is 1111111111111111, not the approved 1d522d7ae3c9e6b7; the pin was NOT written/);
    assert.match(r.out, /RE-PIN FAILED \(previous permission files restored\)/);
    assert.equal(readFileSync(join(home, 'permissions-approved.json'), 'utf8'), '{"old":true}');
    assert.ok(!existsSync(join(home, 'machine', 'tools', 'permissions-drift.mjs')), 'a file that did not exist before is removed again');
  } finally { cleanup(ctx); }
});

test('install-safe F5: -NoDenyList reaches the preflight and the installer; default passes neither', { skip }, () => {
  const ctx = setup();
  try {
    let r = runSafe(ctx, { install: 'success' });
    assert.equal(r.code, 0, r.out); assert.match(r.calls, /installer-flags NoDenyList=False/);
    const ctx2 = setup();
    try {
      rmSync(join(ctx2.d, 'seed', 'repos-deny.json'));
      writeFileSync(join(ctx2.d, 'fake-preflight.ps1'), `param($Machine, $Repos, $Deny, [switch]$KeysFromStdin, [switch]$NoDenyList)
Add-Content -LiteralPath (Join-Path $env:ZZ_DIR 'calls.txt') -Value "preflight NoDenyList=$NoDenyList"
exit 0
`);
      r = runSafe(ctx2, { install: 'success', extra: ['-NoDenyList'] });
      assert.equal(r.code, 0, r.out);
      assert.match(r.calls, /preflight NoDenyList=True/); assert.match(r.calls, /installer-flags NoDenyList=True/);
    } finally { cleanup(ctx2); }
  } finally { cleanup(ctx); }
});

test('install-safe F9: a rollback without -Remove says what was left in place and how to remove it', { skip }, () => {
  const ctx = setup();
  try {
    const r = runSafe(ctx, { install: 'fail-after-disable' });
    assert.match(r.out, /Left in place on purpose \(switched off, not running\): the disabled worker user zztest-nobody .*stored \(encrypted\) keys.*holds the worker's password.*repos-deny\.verified.*-Remove/);
  } finally { cleanup(ctx); }
});

test('identity-child.ps1 / worker-identity.ps1: a missing deny list fails unless -NoDenyList (static)', () => {
  const c = readFileSync(join(here, '..', 'identity-child.ps1'), 'utf8');
  assert.match(c, /param\(\[switch\]\$NoDenyList, /);
  assert.match(c, /else \{ throw 'no repos-deny\.json next to repos\.json/);
  const w = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8');
  assert.match(w, /\[switch\]\$NoDenyList[,)]/);
  assert.match(w, /else \{ throw "No repos-deny\.json/);
  assert.match(w, /As-Worker \(Join-Path \$base 'setup\\identity-child\.ps1'\) @\(if \(\$NoDenyList\) \{ '-NoDenyList' \}\)/);
});

// Owner 12-12: a failed install must not burn stored keys or force new ones.
test('install-safe KEYS (a): failure AFTER the keys were stored => worker kept (disabled), kept keys reported; the re-run asks for NOTHING and resumes', { skip }, () => {
  const ctx = setup();
  try {
    const r = runSafe(ctx, { install: 'keys-stored-fail' });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /the installer failed \(exit 1\): isolation proof \(simulated, after the keys were stored\)/);
    assert.match(r.out, /Stored keys KEPT and still valid .*: crosswalk, claude, github\./);
    assert.match(r.out, /A re-run asks ONLY for: nothing \(no key is asked\)\./);
    assert.match(r.out, /RESULT: ROLLED BACK \(new worker switched off, its keys kept; your own task re-enabled and running\)/, r.out);
    assert.match(state(ctx.task), /^Disabled\|/, 'the worker task (it holds the password) is kept, switched off');
    assert.doesNotMatch(r.calls, /Remove=True/);
    ownerIs(ctx, /^(Ready|Running)\|/);
    // Re-run: no key prompt, no preflight, the installer resumes with no keys on stdin.
    rmSync(join(ctx.d, 'calls.txt'));
    const again = runSafe(ctx, { install: 'success' });
    assert.equal(again.code, 0, again.out);
    assert.match(again.out, /kept from an earlier run, NOT asked again: crosswalk, claude, github/);
    assert.match(again.out, /Keys \(asked ONCE: none needed/);
    assert.match(again.out, /preflight skipped: no new key to check/);
    assert.doesNotMatch(again.calls, /^preflight/m, 'no preflight without a new key');
    assert.match(again.calls, /installer-mode Resume=True KeyNames=none ReplaceKeys=False/);
    assert.match(again.calls, /installer-keys count=0 stdin=True match=True/);
    assert.match(again.out, /RESULT: INSTALLED/);
    ownerIs(ctx, /^Disabled\|/);
  } finally { cleanup(ctx); }
});

test('install-safe KEYS (b): an over-broad GitHub token is signed out => ONLY the GitHub token is asked again (preflight checks only it)', { skip }, () => {
  const ctx = setup();
  try {
    const r = runSafe(ctx, { install: 'scope-fail' });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /token can read excluded repo: mslugga35\/denied .*SIGNED OUT and DELETED from the worker \(least privilege\)/);
    assert.match(r.out, /Stored keys KEPT and still valid .*: crosswalk, claude\./);
    assert.match(r.out, /A re-run asks ONLY for: github\./);
    rmSync(join(ctx.d, 'calls.txt'));
    const again = runSafe(ctx, { install: 'success' });
    assert.equal(again.code, 0, again.out);
    assert.match(again.out, /Keys \(asked ONCE: github;/);
    assert.match(again.calls, /preflight-keys names=github stdin=True match=True/, 'the preflight gets exactly the GitHub key');
    assert.match(again.calls, /installer-mode Resume=True KeyNames=github ReplaceKeys=False/);
    assert.match(again.calls, /installer-keys count=1 stdin=True match=True/, 'the installer gets exactly the GitHub key');
    assert.match(again.out, /RESULT: INSTALLED/);
  } finally { cleanup(ctx); }
});

test('install-safe KEYS: -ReplaceKeys asks for all 3 and passes -ReplaceKeys, even when keys are kept', { skip }, () => {
  const ctx = setup();
  try {
    writeFileSync(join(ctx.d, 'keystate.txt'), 'KEYSTATE=resumable\nKEPT=crosswalk,claude,github\nNEEDED=\n');
    const r = runSafe(ctx, { install: 'success', extra: ['-ReplaceKeys'] });
    assert.equal(r.code, 0, r.out);
    assert.match(r.calls, /preflight-keys names=crosswalk,claude,github stdin=True match=True/);
    assert.match(r.calls, /installer-mode Resume=False KeyNames= ReplaceKeys=True/);
    assert.match(r.calls, /installer-keys count=3 stdin=True match=True/);
  } finally { cleanup(ctx); }
});

test('install-safe KEYS: stored keys whose password holder is gone (orphaned) => all 3 asked, full install; an unreadable key status changes nothing', { skip }, () => {
  const ctx = setup();
  try {
    writeFileSync(join(ctx.d, 'keystate.txt'), 'KEYSTATE=orphaned\nKEPT=\nNEEDED=crosswalk,claude,github\n');
    let r = runSafe(ctx, { install: 'success' });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /no task holds the worker's password any more/);
    assert.match(r.calls, /installer-mode Resume=False KeyNames= ReplaceKeys=False/);
    writeFileSync(join(ctx.d, 'keystate.txt'), 'garbage\n');
    ps(`Unregister-ScheduledTask -TaskName '${ctx.task}' -Confirm:$false -ErrorAction SilentlyContinue`);
    r = runSafe(ctx, { install: 'success' });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /the key status check failed/);
    assert.match(r.out, /RESULT: NOT INSTALLED \(nothing was changed\)/);
  } finally { cleanup(ctx); }
});

test('worker-identity.ps1 key lifecycle (static): task registered DISABLED before any key is stored; never unregistered on failure; no password reset on resume; -Remove still removes everything', () => {
  const w = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8').replace(/\r\n/g, '\n');
  const reg = w.indexOf('Register-ScheduledTask -TaskName $task');
  const child = w.indexOf("As-Worker (Join-Path $base 'setup\\identity-child.ps1')");
  assert.ok(reg > 0 && child > 0 && reg < child, 'the task (password holder) is registered before identity-child stores keys');
  assert.match(w, /\$def = New-WorkerTaskDefinition \$app -Disabled/);
  // Codex R1: a task query error aborts (never read as "no task" => orphaned => password reset); the holder is checked by SID
  // (not by name) and by its exact action; the key pipe checks the connecting process's account.
  assert.match(w, /throw "could not query task \$\{task\}: .*Nothing changed\."/);
  assert.match(w, /\$pSid -eq \$wu\.SID\.Value -and \$actionOk/);
  assert.match(w, /Send-KeyLines \$server .* 300000 \$sid \}/);
  const r = readFileSync(join(here, '..', 'install-safe.ps1'), 'utf8');
  assert.match(r, /if \(\$wu\.Enabled\) \{ Disable-LocalUser -SID \$wu\.SID \}/, 'the rollback disables the worker account even without a task');
  // The only Unregister is inside -Remove.
  const removeBlock = w.slice(w.indexOf('if ($Remove) {'), w.indexOf("Write-Host 'Fully removed.'"));
  assert.equal((w.match(/Unregister-ScheduledTask/g) || []).length, 1);
  assert.ok(removeBlock.includes('Unregister-ScheduledTask'), '-Remove deletes the task and its stored logon');
  assert.ok(removeBlock.includes('Remove-LocalUser'), '-Remove deletes the user');
  assert.ok(removeBlock.includes('Remove-CimInstance'), '-Remove deletes the profile (and the keys in it)');
  // Password reset only in the full-install branch (every key replaced), never under -Resume / -Update.
  const resets = w.split('\n').filter((l) => /Set-LocalUser -Name \$user -Password/.test(l));
  assert.equal(resets.length, 1);
  const before = w.slice(0, w.indexOf(resets[0]));
  assert.ok(before.lastIndexOf('} elseif (-not $Update) {') > before.lastIndexOf('if ($Resume) {'), 'the reset is in the non-resume, non-update branch');
  assert.match(w, /A kept worker exists: .*RESUMING: no password reset/);
  assert.match(w, /Show-KeyState \(Get-WorkerKeyState\)/);
  const c = readFileSync(join(here, '..', 'identity-child.ps1'), 'utf8');
  assert.match(c, /\$over = Select-OverBroadScope \$scope\.Problems/);
  assert.match(c, /if \(\$signOut\) \{\s*\$lo = Invoke-Gh @\('auth', 'logout'/);
  assert.match(c, /SIGNED OUT and DELETED from the worker \(least privilege/);
  assert.match(c, /The GitHub token is KEPT/);
});

test('run-worker.ps1 hand-over: with handover.json it runs identity-child -Resume -Only <keys> -Pipe <name> as this user, the keys come over the pipe, and only the result is written', { skip }, () => {
  const d = mkdtempSync(join(tmpdir(), 'handover-'));
  try {
    mkdirSync(join(d, 'app')); mkdirSync(join(d, 'setup')); mkdirSync(join(d, 'la'));
    writeFileSync(join(d, 'app', 'run-worker.ps1'), readFileSync(join(here, '..', 'run-worker.ps1')));
    writeFileSync(join(d, 'setup', 'proof-lib.ps1'), readFileSync(join(here, '..', 'proof-lib.ps1')));
    // Fake identity-child: reports what it was given (fake keys only) and the DENYHASH/PROFILE lines the installer parses.
    writeFileSync(join(d, 'setup', 'identity-child.ps1'), `param([switch]$NoDenyList, [switch]$Resume, [string]$Only, [string]$Pipe)
. (Join-Path $PSScriptRoot 'proof-lib.ps1')
$n = ConvertTo-KeyNameList $Only
$l = Receive-KeyLines $Pipe $n.Count 20000
# Only allowlisted lines may reach the result file: RESUME/GOT are dropped, a token-shaped error is masked.
"RESUME=$Resume ONLY=$($n -join ',') GOT=$($l -join '|') NODENY=$NoDenyList"; ('WARNING: got ' + $l.Count + ' key(s) for ' + ($n -join ',') + ', nodeny=' + $NoDenyList)
('DENYHASH=' + ('a' * 64)); "PROFILE=$env:USERPROFILE"
[Console]::Error.WriteLine('a warning line with ' + $l[0]); exit 0
`);
    const pipe = `museops-keys-test-${process.pid}-${Date.now()}`;
    writeFileSync(join(d, 'setup', 'handover.json'), JSON.stringify({ keys: ['github'], pipe, noDenyList: true }));
    const r = ps(`$ErrorActionPreference = 'Stop'; . '${join(here, '..', 'proof-lib.ps1')}'
$srv = New-KeyPipeServer '${pipe}' ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
$env:LOCALAPPDATA = '${join(d, 'la')}'
$p = Start-Process -FilePath powershell.exe -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', '"${join(d, 'app', 'run-worker.ps1')}"') -PassThru -WindowStyle Hidden
Send-KeyLines $srv @('zzfake-github-token') 60000 ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value); $srv.Dispose()
if (-not $p.WaitForExit(60000)) { $p.Kill(); throw 'run-worker did not finish' }
Get-Content -Raw '${join(d, 'la', 'muse-ops-worker', 'handover-result.txt')}'`);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /WARNING: got 1 key\(s\) for github, nodeny=True/);
    assert.match(r.stdout, /DENYHASH=a{64}/);
    assert.doesNotMatch(r.stdout, /RESUME=|GOT=/, 'raw child output is not saved');
    assert.match(r.stdout, /ERROR a warning line with zzfake-github-token/);
    assert.match(r.stdout, /EXIT=0\r?\nHANDOVER-END/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});
