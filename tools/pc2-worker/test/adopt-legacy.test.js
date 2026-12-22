// worker-identity.ps1 -Update adopting PC1's legacy worker task (2026-12-15): when to adopt, and the backup that makes a
// failed update put the old worker back. Runs the PowerShell functions for real; robocopy parts only on Windows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execConfig } from '../lib.js';

const here = dirname(fileURLToPath(import.meta.url));
const lib = join(here, '..', 'proof-lib.ps1');
const wi = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8').replace(/\r\n/g, '\n');
const shell = ['powershell', 'pwsh'].find((s) => spawnSync(s, ['-NoProfile', '-Command', 'exit 0']).status === 0);
const skip = shell ? false : 'no PowerShell on this runner';
const winOnly = process.platform === 'win32' ? skip : 'robocopy is Windows-only';

function run(body, env = {}) {
  const script = `$ErrorActionPreference = 'Stop'; . $env:PROOF_LIB; $script:fails = 0
function Check([string]$n, $ok) { if (-not $ok) { $script:fails++; Write-Output "FAIL $n" } }
${body}
exit $script:fails`;
  const r = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, PROOF_LIB: lib, ...env }, encoding: 'utf8' });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
}

test('adopt only on -Update, no -Isolated task, legacy task runs AS the worker, and the user exists', { skip }, () => {
  run(`
$u = 'museops-pc1'
Check 'adopt: all conditions' (Test-AdoptLegacyWorker -Update -IsolatedExists $false -LegacyPrincipal 'museops-pc1' -UserExists $true -User $u)
Check 'adopt: MACHINE\\user principal' (Test-AdoptLegacyWorker -Update -IsolatedExists $false -LegacyPrincipal 'BOX\\museops-pc1' -UserExists $true -User $u)
Check 'refused: legacy task runs as the OWNER' (-not (Test-AdoptLegacyWorker -Update -IsolatedExists $false -LegacyPrincipal 'BOX\\owner' -UserExists $true -User $u))
Check 'refused: suffix-only principal' (-not (Test-AdoptLegacyWorker -Update -IsolatedExists $false -LegacyPrincipal 'other-museops-pc1' -UserExists $true -User $u))
Check 'refused: no legacy task' (-not (Test-AdoptLegacyWorker -Update -IsolatedExists $false -LegacyPrincipal '' -UserExists $true -User $u))
Check 'refused: -Isolated exists' (-not (Test-AdoptLegacyWorker -Update -IsolatedExists $true -LegacyPrincipal 'museops-pc1' -UserExists $true -User $u))
Check 'refused: user missing' (-not (Test-AdoptLegacyWorker -Update -IsolatedExists $false -LegacyPrincipal 'museops-pc1' -UserExists $false -User $u))
Check 'refused: full install (no -Update)' (-not (Test-AdoptLegacyWorker -IsolatedExists $false -LegacyPrincipal 'museops-pc1' -UserExists $true -User $u))
`);
});

test('backup is checked file by file, restore puts every byte and every ACL back (root too); existing folder or worker-owned item refused', { skip: winOnly }, () => {
  const d = mkdtempSync(join(tmpdir(), 'adopt-'));
  try {
    run(`
$b = Join-Path $env:D 'base'; New-Item -ItemType Directory -Force (Join-Path $b 'app\\pc2-worker') | Out-Null
Set-Content (Join-Path $b 'config.json') '{"a":1}'; Set-Content (Join-Path $b 'drive.json') '{"d":1}'; Set-Content (Join-Path $b 'app\\pc2-worker\\worker.js') 'old'
$bk = Backup-WorkerBase $b (Join-Path $env:D 'bak')
Check 'backup counted 3 files' ($bk.Count -eq 3)
# The update replaces the folder (new code, a file gone, a file added), then fails: the restore must give back the old tree.
Remove-Item -Recurse -Force $b; New-Item -ItemType Directory -Force (Join-Path $b 'app\\pc2-worker') | Out-Null
Set-Content (Join-Path $b 'app\\pc2-worker\\worker.js') 'new'; Set-Content (Join-Path $b 'extra.txt') 'x'
Check 'checksums and acl map written' ((Test-Path (Join-Path $env:D 'bak.meta\\SHA256SUMS.txt')) -and (Test-Path (Join-Path $env:D 'bak.meta\\acls.json')))
# The rebuilt root gets a different (looser) ACL: the restore must bring the old one back.
$before = (Get-Acl $b).GetSecurityDescriptorSddlForm('Access')
$a = Get-Acl $b; $a.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule('Everyone', 'Modify', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))); Set-Acl $b $a
Check 'root ACL really changed' ((Get-Acl $b).GetSecurityDescriptorSddlForm('Access') -ne $before)
Restore-WorkerBase $b $bk
Check 'restored exactly' (-not (Compare-TreeHashes $bk.Hashes (Get-TreeHashes $b)).Count)
Check 'root ACL restored' ((Get-Acl $b).GetSecurityDescriptorSddlForm('Access') -eq $before)
Check 'every ACL restored' (-not (Compare-TreeHashes $bk.Acls (Get-TreeAcls $b)).Count)
Check 'old code back' ((Get-Content (Join-Path $b 'app\\pc2-worker\\worker.js')) -eq 'old')
Check 'added file gone' (-not (Test-Path (Join-Path $b 'extra.txt')))
$refused = $false; try { $null = Backup-WorkerBase $b (Join-Path $env:D 'bak') } catch { $refused = $true }
Check 'existing backup folder refused' $refused
$refused = $false; try { $null = Backup-WorkerBase (Join-Path $env:D 'missing') (Join-Path $env:D 'bak2') } catch { $refused = $true }
Check 'missing base refused' $refused
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$refused = $false; try { $null = Backup-WorkerBase $b (Join-Path $env:D 'bak3') $me } catch { $refused = $true }
Check 'worker-owned item refused (current user as the worker)' $refused
`, { D: d });
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('worker-identity: adoption is decided before any change and never resets the password, removes the user or skips the backup', () => {
  const decide = wi.indexOf('$adoptLegacy = Test-AdoptLegacyWorker');
  assert.ok(decide > 0, 'adoption decision missing');
  assert.ok(decide < wi.indexOf('Step '), 'adoption must be decided before the first step');
  // The password and user changes live only in the full-install block (if (-not $Update) { ... }), never reached by -Update.
  const full = wi.indexOf('  if (-not $Update) {\n  # Switch the owner');
  assert.ok(full > 0 && wi.indexOf('Set-LocalUser -Name $user -Password') > full, 'password reset outside the full-install block');
  // The backup comes before the base folder is replaced.
  const bk = wi.indexOf('$baseBackup = Backup-WorkerBase');
  const wipe = wi.indexOf('Get-ChildItem -LiteralPath $base -Force | Remove-Item -Recurse -Force');
  assert.ok(bk > 0 && wipe > bk, 'backup must come before the base folder is replaced');
  // drive.json survives every -Update.
  assert.match(wi, /\$driveKeep = if \(\$Update -and/);
  assert.match(wi, /WriteAllBytes\(\(Join-Path \$base 'drive\.json'\), \$driveKeep\)/);
});

test('worker-identity: a failed adopted update restores the backup and switches the old worker on again; it never runs -Remove', () => {
  const c = wi.indexOf('  if ($Update) {\n    $failure = $_.Exception.Message');
  assert.ok(c > 0, 'update failure branch missing');
  const branch = wi.slice(c, wi.indexOf('exit 1', wi.indexOf('if ($adoptLegacy) {', c)));
  assert.match(branch, /if \(\$adoptLegacy\) \{/);
  assert.match(branch, /if \(\$baseBackup\) \{ Restore-WorkerBase \$base \$baseBackup \}/);
  assert.match(branch, /Enable-ScheduledTask -TaskName \$task \| Out-Null; Start-ScheduledTask -TaskName \$task/);
  assert.doesNotMatch(branch, /-Remove|Remove-LocalUser|Unregister-ScheduledTask|Disable-LocalUser/);
});

test('worker-identity: the adopt path checks the task action and re-enables the old task if stopping it fails', () => {
  const blk = wi.slice(wi.indexOf("Step 'Update: keep the worker user and its stored keys'"), wi.indexOf("Step 'The worker''s own keys"));
  assert.match(blk, /if \(\$adoptLegacy\) \{[\s\S]*New-WorkerTaskDefinition \$app[\s\S]*does not run the installer's own action/);
  assert.match(blk, /try \{ Stop-ExistingWorker \}\s*catch \{ Enable-ScheduledTask -TaskName \$task \| Out-Null; Start-ScheduledTask -TaskName \$task; throw/);
});

test('ACL compare ignores the ORDER of identical ACEs but not a changed ACE or protection flag', { skip }, () => {
  run(`
$a = 'D:AI(A;ID;0x1200a9;;;S-1-5-21-1-2-3-1008)(A;ID;FA;;;SY)(A;ID;FA;;;BA)'
$b = 'D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;0x1200a9;;;S-1-5-21-1-2-3-1008)'
Check 'same set, other order = equal' ((ConvertTo-NormalSddl $a) -eq (ConvertTo-NormalSddl $b))
Check 'changed right differs' ((ConvertTo-NormalSddl $a) -ne (ConvertTo-NormalSddl ($a -replace '0x1200a9', 'FA')))
Check 'extra ACE differs' ((ConvertTo-NormalSddl $a) -ne (ConvertTo-NormalSddl ($a + '(A;;FA;;;WD)')))
Check 'allow turned deny differs' ((ConvertTo-NormalSddl $a) -ne (ConvertTo-NormalSddl ($a.Replace('D:AI(A;', 'D:AI(D;'))))
Check 'inheritance flag changed differs' ((ConvertTo-NormalSddl $a) -ne (ConvertTo-NormalSddl ($a.Replace('(A;ID;FA;;;SY)', '(A;OICIID;FA;;;SY)'))))
Check 'dropped duplicate differs' ((ConvertTo-NormalSddl 'D:(A;;FA;;;SY)(A;;FA;;;SY)') -ne (ConvertTo-NormalSddl 'D:(A;;FA;;;SY)'))
Check 'protection flag differs' ((ConvertTo-NormalSddl 'D:PAI(A;;FA;;;SY)') -ne (ConvertTo-NormalSddl 'D:AI(A;;FA;;;SY)'))
$m = ConvertTo-NormalAclMap @{ '.' = $a; 'x' = $b }
Check 'map: both keys normalized alike' ($m['.'] -eq $m['x'])
`);
});

test('worker-identity -Update keeps the exec settings of config.json, so the exec lane stays on (PC1, 2026-12-21)', { skip }, () => {
  const d = mkdtempSync(join(tmpdir(), 'execkeep-')); const f = join(d, 'config.json'); const out = join(d, 'new.json');
  const exec = { enabled: true, base: 'C:\\ProgramData\\MuseOps\\PC1-exec', task: 'MuseOps-PC1Exec', limitMinutes: 45, budgetUsd: 5 };
  try {
    writeFileSync(f, JSON.stringify({ claudePath: 'old', ownerSid: 'S-1', exec }));
    run(`
$k = Get-ExecBlock $env:F; $cfgOut = [ordered]@{ claudePath = 'new' }; if ($null -ne $k) { $cfgOut.exec = $k }
$cfgOut | ConvertTo-Json | Set-Content -Encoding ascii $env:OUT
Set-ExecOnlyConfig "$env:F.mid" $k; $again = Get-ExecBlock "$env:F.mid"; Check 'an update that stopped half-way still has it' (($again | ConvertTo-Json -Compress) -eq ($k | ConvertTo-Json -Compress))
Check 'no file' ($null -eq (Get-ExecBlock "$env:F.none"))
Set-Content -LiteralPath $env:F '{"claudePath":"x"}'; Check 'no exec object' ($null -eq (Get-ExecBlock $env:F))
Set-Content -LiteralPath $env:F '{broken'; $threw = $false; try { Get-ExecBlock $env:F | Out-Null } catch { $threw = $true }; Check 'broken file throws' $threw`, { F: f, OUT: out });
    const now = JSON.parse(readFileSync(out, 'utf8'));
    assert.equal(now.claudePath, 'new'); assert.deepEqual(now.exec, exec); assert.ok(execConfig(now.exec, 'PC1'), 'the worker accepts what was kept');
  } finally { rmSync(d, { recursive: true, force: true }); }
  // Read before anything changes, written back right after the folder is emptied, and part of the full file.
  const read = wi.indexOf("$execKeep = if ($Update) { Get-ExecBlock"); const wipe = wi.indexOf('Get-ChildItem -LiteralPath $base -Force | Remove-Item -Recurse -Force');
  const set = wi.indexOf('$cfgOut.exec = $execKeep'); const write = wi.indexOf('$cfgOut | ConvertTo-Json | Set-Content');
  const back = wi.indexOf("Set-ExecOnlyConfig (Join-Path $base 'config.json') $execKeep"); const copy = wi.indexOf("Copy-Item -Force (Join-Path $PSScriptRoot 'lib.js')"); const user = wi.indexOf('Set-LocalUser -Name $user -Password');
  assert.ok(read > 0 && read < user && read < wipe && wipe < back && back < copy && copy < set && set < write);
});
