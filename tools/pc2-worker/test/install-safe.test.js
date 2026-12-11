// install-safe.ps1 end to end in -TestMode, WITHOUT real tokens and without touching MuseOps-PC1/PC2Worker: a dummy task
// MuseOps-ZZTEST<random>Worker registered for the CURRENT user (Interactive logon, no password), a fake preflight and a fake
// installer. Every test unregisters only its own ZZTEST task. Windows PowerShell 5.1 + ScheduledTasks only.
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

function setup() {
  const d = mkdtempSync(join(tmpdir(), 'install-safe-'));
  const task = `MuseOps-ZZTEST${randomBytes(4).toString('hex')}Worker`;
  const log = join(d, 'owner-worker.log');
  const action = join(d, 'dummy-action.ps1');
  writeFileSync(action, `Add-Content -LiteralPath '${log}' -Value '{"event":"CHECK","outcome":"NO_HARNESS_TASKS"}'\r\n`);
  writeFileSync(join(d, 'register.ps1'), REGISTER);
  mkdirSync(join(d, 'seed')); writeFileSync(join(d, 'seed', 'repos.json'), '["a"]'); // the owner's seed project list
  writeFileSync(join(d, 'seed', 'repos-deny.json'), '["denied"]');
  // Fake preflight: records the call and its arguments; ZZ_PREFLIGHT=fail makes it fail.
  writeFileSync(join(d, 'fake-preflight.ps1'), `param($Machine, $Repos, $Deny)
Add-Content -LiteralPath (Join-Path $env:ZZ_DIR 'calls.txt') -Value "preflight $Machine $Repos $Deny"
if ($env:ZZ_PREFLIGHT -eq 'fail') { 'PREFLIGHT FAIL'; exit 1 }
'PREFLIGHT PASS'; exit 0
`);
  // Fake installer (stands in for worker-identity.ps1 -RestoreOld). Modes in ZZ_INSTALL.
  writeFileSync(join(d, 'fake-installer.ps1'), `param($Machine, [switch]$RestoreOld, [switch]$Remove, [switch]$NoDenyList)
$ErrorActionPreference = 'Stop'
. (Join-Path $env:ZZ_DIR 'register.ps1')
Add-Content -LiteralPath (Join-Path $env:ZZ_DIR 'calls.txt') -Value "installer $Machine RestoreOld=$RestoreOld"
if ($Remove) {
  # -Remove -RestoreOld (simulated): the worker install is removed and the owner's own task comes back from its backup.
  Add-Content -LiteralPath (Join-Path $env:ZZ_DIR 'calls.txt') -Value "remove $Machine RestoreOld=$RestoreOld"
  Register-Dummy $env:ZZ_TASK $env:ZZ_ACTION
  Remove-Item -LiteralPath (Join-Path $env:ZZ_DIR 'base') -Recurse -Force -ErrorAction SilentlyContinue
  exit 0
}
Add-Content -LiteralPath (Join-Path $env:ZZ_DIR 'calls.txt') -Value "installer-flags NoDenyList=$NoDenyList"
switch ($env:ZZ_INSTALL) {
  'fail-after-disable' { Disable-ScheduledTask -TaskName $env:ZZ_TASK | Out-Null; 'FAILED: isolation proof (simulated)'; exit 1 }
  'delete' { Unregister-ScheduledTask -TaskName $env:ZZ_TASK -Confirm:$false; 'FAILED (simulated, task removed)'; exit 1 }
  'worker-disabled' { Register-Dummy $env:ZZ_TASK $env:ZZ_ACTION $env:ZZ_MARK; Disable-ScheduledTask -TaskName $env:ZZ_TASK | Out-Null; exit 0 }
  'success' {
    Register-Dummy $env:ZZ_TASK $env:ZZ_ACTION $env:ZZ_MARK
    Start-ScheduledTask -TaskName $env:ZZ_TASK
    $end = (Get-Date).AddSeconds(60)
    while ((Get-ScheduledTaskInfo -TaskName $env:ZZ_TASK).LastTaskResult -ne 0 -and (Get-Date) -lt $end) { Start-Sleep -Milliseconds 500 }
    'DONE (simulated)'; exit 0
  }
  default { 'unknown mode'; exit 2 }
}
`);
  const reg = ps(`$ErrorActionPreference = 'Stop'; . '${join(d, 'register.ps1')}'; Register-Dummy '${task}' '${action}'`);
  assert.equal(reg.status, 0, `could not register the dummy task: ${reg.stdout}${reg.stderr}`);
  return { d, task, log, action };
}

function cleanup({ d, task }) {
  assert.ok(/^MuseOps-ZZTEST[0-9a-f]{8}Worker$/.test(task), 'refusing to unregister anything but a ZZTEST task');
  ps(`Unregister-ScheduledTask -TaskName '${task}' -Confirm:$false -ErrorAction SilentlyContinue`);
  rmSync(d, { recursive: true, force: true });
}

function state(task) {
  const r = ps(`$t = Get-ScheduledTask -TaskName '${task}' -ErrorAction SilentlyContinue; if (-not $t) { 'MISSING' } else { "$($t.State)|$($t.Description)|$((Get-ScheduledTaskInfo -TaskName '${task}').LastTaskResult)" }`);
  return r.stdout.trim();
}

function runSafe(ctx, { preflight = 'pass', install = 'success', extra = [], rePin = false, wait = '1' } = {}) {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', installSafe, '-Machine', 'PC2', '-TestMode',
    '-TaskName', ctx.task, '-WorkerUser', 'zztest-nobody', '-BaseDir', join(ctx.d, 'base'), '-InstallerScript', join(ctx.d, 'fake-installer.ps1'),
    '-PreflightScript', join(ctx.d, 'fake-preflight.ps1'), '-OwnerLogFile', ctx.log, '-TestWorkerDescription', MARK,
    '-TaskBackupDir', join(ctx.d, 'task-backups'), '-SeedDir', join(ctx.d, 'seed'), '-WaitMinutes', wait, '-VerifyMinutes', '1', ...(rePin ? ['-ClaudeHome', join(ctx.d, 'home', '.claude'), '-BackupRoot', join(ctx.d, 'pbak')] : ['-NoRePin']), ...extra];
  const r = spawnSync('powershell.exe', args, { encoding: 'utf8', env: { ...process.env, ZZ_DIR: ctx.d, ZZ_TASK: ctx.task, ZZ_ACTION: ctx.action, ZZ_MARK: MARK, ZZ_PREFLIGHT: preflight, ZZ_INSTALL: install }, timeout: 300000 });
  const calls = existsSync(join(ctx.d, 'calls.txt')) ? readFileSync(join(ctx.d, 'calls.txt'), 'utf8') : '';
  return { code: r.status, out: `${r.stdout}${r.stderr}`, calls };
}

test('install-safe (1): preflight FAIL => nothing switched off, the dummy task stays Enabled, installer never runs', { skip }, () => {
  const ctx = setup();
  try {
    const r = runSafe(ctx, { preflight: 'fail' });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /RESULT: NOT INSTALLED \(preflight failed; nothing was changed\)/);
    assert.match(state(ctx.task), /^Ready\|owner task/);
    assert.match(r.calls, /preflight PC2/);
    assert.doesNotMatch(r.calls, /installer/);
    assert.ok(!existsSync(join(ctx.d, 'base')), 'nothing may be copied before the preflight passes');
  } finally { cleanup(ctx); }
});

test('install-safe (2): installer FAIL after disabling => automatic rollback re-enables the owner task, fresh CHECK, ROLLED BACK', { skip }, () => {
  const ctx = setup();
  try {
    const r = runSafe(ctx, { install: 'fail-after-disable' });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /re-enabled your own task/);
    assert.match(r.out, /your own worker logged a fresh CHECK/);
    assert.match(r.out, /RESULT: ROLLED BACK \(your own worker is running again/);
    assert.match(state(ctx.task), /^(Ready|Running)\|owner task/);
    assert.match(r.calls, /installer PC2 RestoreOld=True/);
    // (4) repeated run after a rollback: installs normally this time.
    const again = runSafe(ctx, { install: 'success' });
    assert.equal(again.code, 0, again.out);
    assert.match(again.out, /RESULT: INSTALLED/);
  } finally { cleanup(ctx); }
});

test('install-safe (3)+(4): SUCCESS => INSTALLED with lists copied and hash-checked; a second run is ALREADY INSTALLED and changes nothing', { skip }, () => {
  const ctx = setup();
  try {
    const staged = join(ctx.d, 'staged'); mkdirSync(staged);
    writeFileSync(join(staged, 'repos.json'), '["a","b"]'); writeFileSync(join(staged, 'repos-deny.json'), '["secret"]');
    const extra = ['-StagedRepos', join(staged, 'repos.json'), '-ExpectRepoHash', sha(join(staged, 'repos.json')),
      '-StagedDeny', join(staged, 'repos-deny.json'), '-ExpectDenyHash', sha(join(staged, 'repos-deny.json'))];
    const r = runSafe(ctx, { extra });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /RESULT: INSTALLED/);
    assert.equal(readFileSync(join(ctx.d, 'base', 'repos-deny.json'), 'utf8'), '["secret"]');
    assert.match(r.calls, /preflight PC2 \S+\\install-stage-[0-9a-f]{32}\\repos\.json \S+\\install-stage-[0-9a-f]{32}\\repos-deny\.json/, 'the preflight checks the checked SNAPSHOT of the staged lists');
    assert.ok(!readFileSync(join(ctx.d, 'calls.txt'), 'utf8').includes(staged), 'never the staged originals');
    assert.deepEqual(readdirSync(ctx.d).filter((f) => f.startsWith('install-stage-')), [], 'the snapshot folder is removed');
    assert.match(state(ctx.task), new RegExp(`^(Ready|Running)\\|${MARK.replace(/[()]/g, '\\$&')}\\|0$`));
    const again = runSafe(ctx, { extra, install: 'fail-after-disable' });
    assert.equal(again.code, 0, again.out);
    assert.match(again.out, /RESULT: ALREADY INSTALLED/);
    assert.equal((again.calls.match(/^installer PC2/gm) || []).length, 1, 'the installer must not run again');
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
    assert.match(state(ctx.task), /^Ready\|owner task/);
  } finally { cleanup(ctx); }
});

test('install-safe: the new worker task does not verify => automatic -Remove -RestoreOld, owner task back with a fresh CHECK', { skip }, () => {
  const ctx = setup();
  try {
    const r = runSafe(ctx, { install: 'worker-disabled' });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /is disabled/);
    assert.match(r.calls, /remove PC2 RestoreOld=True/);
    assert.match(r.out, /RESULT: ROLLED BACK \(new worker removed; your own task restored and running\)/);
    assert.match(state(ctx.task), /^(Ready|Running)\|owner task/);
    assert.doesNotMatch(r.out, /Left in place/);
  } finally { cleanup(ctx); }
});

test('install-safe: task missing after a failed install and no backup => ROLLBACK INCOMPLETE with the exact command', { skip }, () => {
  const ctx = setup();
  try {
    mkdirSync(join(ctx.d, 'task-backups'));
    writeFileSync(join(ctx.d, 'task-backups', 'before-identity-20261211-000000.xml'), '<x/>');
    const r = runSafe(ctx, { install: 'delete' });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /is missing and was not restored/);
    assert.match(r.out, /Register-ScheduledTask -TaskName '.+' -Xml \(Get-Content -Raw '.+before-identity-20261211-000000\.xml'\)/);
    assert.match(r.out, /RESULT: ROLLBACK INCOMPLETE/);
  } finally { cleanup(ctx); }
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
      '-TaskName', ctx.task, '-WorkerUser', 'zztest-nobody', '-BaseDir', join(ctx.d, 'base'), '-InstallerScript', join(ctx.d, 'fake-installer.ps1'),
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
    assert.match(state(ctx.task), /^(Ready|Running)\|owner task/);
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
  const s = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8');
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
    writeFileSync(join(ctx.d, 'fake-preflight.ps1'), `param($Machine, $Repos, $Deny)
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
      writeFileSync(join(ctx2.d, 'fake-preflight.ps1'), `param($Machine, $Repos, $Deny, [switch]$NoDenyList)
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
    assert.match(r.out, /Left in place \(switched off, not running\): the disabled worker user zztest-nobody .*stored \(encrypted\) keys.*repos-deny\.verified.*-Remove/);
  } finally { cleanup(ctx); }
});

test('identity-child.ps1 / worker-identity.ps1: a missing deny list fails unless -NoDenyList (static)', () => {
  const c = readFileSync(join(here, '..', 'identity-child.ps1'), 'utf8');
  assert.match(c, /param\(\[switch\]\$NoDenyList\)/);
  assert.match(c, /else \{ throw 'no repos-deny\.json next to repos\.json/);
  const w = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8');
  assert.match(w, /\[switch\]\$NoDenyList\)/);
  assert.match(w, /else \{ throw "No repos-deny\.json/);
  assert.match(w, /As-Worker \(Join-Path \$base 'setup\\identity-child\.ps1'\) @\(if \(\$NoDenyList\) \{ '-NoDenyList' \}\)/);
});
