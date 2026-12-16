// 12-16 security reviews (PR #89). The installer runs elevated, so it must not (F2) find a tool through PATH, (F3) delete
// through a junction or re-create its code folder (a junction could be planted in the gap), (S1) leave the owner able to swap
// the status folder, or install a claude.exe that is not validly signed by Anthropic.
// The agent-startable update task (v132) was DROPPED after 4 review rounds: an attended installer does not become safe
// agent-triggered SYSTEM code by patching (lesson L-045).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const lib = join(here, '..', 'proof-lib.ps1');
const wiText = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8');
const libText = readFileSync(lib, 'utf8');
const shell = ['powershell', 'pwsh'].find((s) => spawnSync(s, ['-NoProfile', '-Command', 'exit 0']).status === 0);
const skip = shell ? false : 'no PowerShell on this runner';
const ps = (script, env = {}) => spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, PROOF_LIB: lib, ...env }, encoding: 'utf8' });

test('F2: no PATH lookup of git, gh, node or tailscale in the elevated installer or its library', () => {
  for (const [name, text] of [['worker-identity.ps1', wiText], ['proof-lib.ps1', libText]]) {
    assert.doesNotMatch(text, /Get-Command\s+(git|gh|node|tailscale)\b/, `${name}: Get-Command lookup`);
    assert.doesNotMatch(text, /Get-Command \$c\b/, `${name}: Get-Command over a tool list`);
    assert.doesNotMatch(text, /FileName = 'git'/, `${name}: bare git`);
    assert.doesNotMatch(text, /^\s*& git /m, `${name}: bare git call`);
  }
});

test('S1/F3: a junction at the status folder or in the code folder refuses; owner cannot delete or re-ACL the status folder', () => {
  assert.match(wiText, /@\(Get-UnsafeTreeItems \$base\) \+ @\(Get-UnsafeTreeItems \$statusDir -TopOnly\) \| Where-Object \{ \$_ -like 'reparse point:\*' \}/);
  assert.match(wiText, /'\*S-1-3-4:\(OI\)\(CI\)\(RC\)'/);
  // S1: on the status folder itself the owner gets no delete and no ACL change; Modify only on what is inside.
  assert.match(wiText, /"\*\$\{gateOwner\}:\(OI\)\(CI\)\(IO\)M" "\*\$\{gateOwner\}:\(RD,RA,REA,X,WD,AD,S,RC\)"/);
  assert.doesNotMatch(wiText, /"\*\$\{gateOwner\}:\(OI\)\(CI\)M"/);
});

test('Get-TrustedTool: only the listed names, only under Program Files, with a git test seam', { skip }, () => {
  const r = ps(`. $env:PROOF_LIB
$bad = $false; try { $null = Get-TrustedTool 'curl' } catch { $bad = $true }
if (-not $bad) { 'NO-VALIDATION'; exit 0 }
$saved = $env:ProgramFiles; $env:ProgramFiles = $env:EMPTY_DIR
'tailscale=' + [string](Get-TrustedTool 'tailscale'); 'git=' + [string](Get-TrustedTool 'git')
$script:GitExeOverride = 'C:\\fake\\git.exe'; 'override=' + (Get-TrustedTool 'git')
$env:ProgramFiles = $saved`, { EMPTY_DIR: mkdtempSync(join(tmpdir(), 'pf-')) });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /NO-VALIDATION/);
  assert.match(r.stdout, /tailscale=\r?\n/);
  assert.match(r.stdout, /git=\r?\n/);
  assert.match(r.stdout, /override=C:\\fake\\git\.exe/);
});

test('Get-UnsafeTreeItems: missing path is clean; owners outside BA/SYSTEM/TrustedInstaller are listed', { skip }, () => {
  const d = mkdtempSync(join(tmpdir(), 'tree-'));
  try {
    mkdirSync(join(d, 'sub')); writeFileSync(join(d, 'sub', 'f.txt'), 'x');
    const r = ps(`. $env:PROOF_LIB
'missing=' + @(Get-UnsafeTreeItems (Join-Path $env:D 'nope')).Count
$own = (Get-Acl -LiteralPath (Join-Path $env:D 'sub\\f.txt')).GetOwner([Security.Principal.SecurityIdentifier]).Value
$ok = @('S-1-5-32-544', 'S-1-5-18', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464') -contains $own
$items = @(Get-UnsafeTreeItems $env:D)
'expectFlag=' + (-not $ok); 'flagged=' + [bool]($items | Where-Object { $_ -like '*f.txt' })`, { D: d });
    if (process.platform !== 'win32') return; // ownership SIDs are a Windows concept
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /missing=0/);
    const expect = /expectFlag=(True|False)/.exec(r.stdout)[1];
    assert.match(r.stdout, new RegExp(`flagged=${expect}`));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('Get-UnsafeTreeItems: a junction is listed and never walked into', { skip: process.platform !== 'win32' ? 'junctions are Windows only' : skip }, () => {
  const d = mkdtempSync(join(tmpdir(), 'junc-'));
  const target = mkdtempSync(join(tmpdir(), 'jt-'));
  try {
    writeFileSync(join(target, 'outside.txt'), 'x');
    const mk = spawnSync('cmd', ['/c', 'mklink', '/J', join(d, 'link'), target], { encoding: 'utf8' });
    assert.equal(mk.status, 0, mk.stdout + mk.stderr);
    const r = ps(`. $env:PROOF_LIB
$items = @(Get-UnsafeTreeItems $env:D)
'junction=' + [bool]($items | Where-Object { $_ -like 'reparse point:*link' })
'walked=' + [bool]($items | Where-Object { $_ -like '*outside.txt' })
'root=' + (@(Get-UnsafeTreeItems (Join-Path $env:D 'link')) -join '|')`, { D: d });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /junction=True/);
    assert.match(r.stdout, /walked=False/);
    assert.match(r.stdout, /root=reparse point:/);
  } finally {
    if (existsSync(join(d, 'link'))) spawnSync('cmd', ['/c', 'rmdir', join(d, 'link')]);
    rmSync(d, { recursive: true, force: true }); rmSync(target, { recursive: true, force: true });
  }
});

test('Get-UnsafeTreeItems: an OWNER RIGHTS read-control entry makes a non-admin owner acceptable; -TopOnly skips children', { skip: process.platform !== 'win32' ? 'Windows ACLs' : skip }, () => {
  const d = mkdtempSync(join(tmpdir(), 'orights-'));
  try {
    mkdirSync(join(d, 'sub')); writeFileSync(join(d, 'sub', 'f.txt'), 'x');
    const r = ps(`. $env:PROOF_LIB
$f = Join-Path $env:D 'sub\\f.txt'
$own = (Get-Acl -LiteralPath $f).GetOwner([Security.Principal.SecurityIdentifier]).Value
if (@('S-1-5-32-544', 'S-1-5-18') -contains $own) { 'ADMIN-OWNED'; exit 0 }
icacls $f /inheritance:r /grant:r '*S-1-5-32-544:F' '*S-1-5-18:F' "*$($own):R" /Q | Out-Null
'before=' + [bool](@(Get-UnsafeTreeItems $env:D) | Where-Object { $_ -like '*f.txt' })
'top=' + @(Get-UnsafeTreeItems $env:D -TopOnly | Where-Object { $_ -like '*f.txt' }).Count
icacls $f /grant '*S-1-3-4:(RC)' /Q | Out-Null
'after=' + [bool](@(Get-UnsafeTreeItems $env:D) | Where-Object { $_ -like '*f.txt' })
icacls $f /grant '*S-1-5-32-545:F' /Q | Out-Null
'usersfull=' + [bool](@(Get-UnsafeTreeItems $env:D) | Where-Object { $_ -like '*f.txt' })
icacls $f /remove:g '*S-1-5-32-545' /Q | Out-Null
icacls $f /grant '*S-1-3-4:(WDAC)' /Q | Out-Null
'wdac=' + [bool](@(Get-UnsafeTreeItems $env:D) | Where-Object { $_ -like '*f.txt' })
$sub = Join-Path $env:D 'sub'
icacls $sub /grant '*S-1-3-4:(OI)(CI)(IO)(RC)' /Q | Out-Null
'inheritonly=' + [bool](@(Get-UnsafeTreeItems $env:D) | Where-Object { $_ -like '*\\sub' })`, { D: d });
    assert.equal(r.status, 0, r.stderr);
    if (/ADMIN-OWNED/.test(r.stdout)) return; // runner creates admin-owned files: nothing to show here
    assert.match(r.stdout, /before=True/);
    assert.match(r.stdout, /top=0/);
    assert.match(r.stdout, /after=False/);
    assert.match(r.stdout, /usersfull=True/);
    assert.match(r.stdout, /wdac=True/);
    assert.match(r.stdout, /inheritonly=True/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// Coordinator rule for the SYSTEM design (12-16): SYSTEM never executes or imports anything from a user-writable path. The owner
// profile (and anything derived from it) is data only: scanned, read, or copied FROM into the worker's own area.

test('F3: the junction check runs before the code folder is emptied, and the folder itself is never deleted', () => {
  const check = wiText.indexOf("$unsafe = @(@(Get-UnsafeTreeItems $base)");
  const empty = wiText.indexOf('Get-ChildItem -LiteralPath $base -Force | Remove-Item -Recurse -Force');
  assert.ok(check > 0 && empty > 0 && check < empty, 'check before emptying');
  assert.doesNotMatch(wiText, /if \(Test-Path \$base\) \{ Remove-Item -Recurse -Force \$base \}/, 'no delete-and-recreate of the code folder');
});

test('claude.exe: only a copy validly signed by Anthropic, PBC is installed', () => {
  const i = wiText.indexOf('Copy-Item -Force $nativeExe $claudeExe');
  const sig = wiText.indexOf('Get-AuthenticodeSignature -LiteralPath $claudeExe');
  assert.ok(i > 0 && sig > i, 'signature checked on the installed copy');
  assert.match(wiText, /\$sig\.Status -ne 'Valid' -or "\$\(\$sig\.SignerCertificate\.Subject\)" -notmatch '\(\^\|, \)O="\?Anthropic, PBC"\?\(,\|\$\)'/);
  const re = /(^|, )O="?Anthropic, PBC"?(,|$)/;
  assert.ok(re.test('CN="Anthropic, PBC", O="Anthropic, PBC", L=San Francisco, C=US'));
  assert.ok(!re.test('CN=Evil, O="Not Anthropic, PBC Ltd", C=US'));
  assert.ok(!re.test('CN="Anthropic, PBC", O=Evil Corp, C=US'), 'the CN alone does not count');
});

test('the dropped update task leaves no installer parameters behind', () => {
  assert.doesNotMatch(wiText, /\$ClaudeConfigRepo|\$Unattended|\$OwnerProfile/);
  assert.match(wiText, /& \(Get-TrustedTool 'git'\) -C \$cfgRepo fetch --quiet origin main/);
});
