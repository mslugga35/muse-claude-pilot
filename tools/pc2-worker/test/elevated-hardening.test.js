// 12-16 security review of the MuseOps-PC1-Update task (owner v132): while the installer runs elevated it must not
// (F1) run git inside a folder the owner's normal account can change, (F2) find a tool through PATH, or (F3) delete a
// code folder that holds a junction or, when unattended, one whose items a non-admin owns.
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

test('F1: the installer fetches only when it was not handed a config repo, and reads the prompt from $cfgRepo', () => {
  assert.match(wiText, /if \(-not \$ClaudeConfigRepo\) \{\s*& \(Get-TrustedTool 'git'\) -C \$cfgRepo fetch --quiet origin main/);
  assert.doesNotMatch(wiText, /Get-GitShowUtf8 \(Join-Path \$ownerProfile '\.claude'\)/);
});

test('N1/N4: status folder checked at the top only; unattended refuses an npm install of Claude Code', () => {
  assert.match(wiText, /Get-UnsafeTreeItems \$statusDir -TopOnly/);
  assert.match(wiText, /if \(\$Unattended -and -not \$native\) \{ throw/);
  assert.match(wiText, /'\*S-1-3-4:\(OI\)\(CI\)\(RC\)'/);
  // S1: on the status folder itself the owner gets no delete and no ACL change; Modify only on what is inside.
  assert.match(wiText, /"\*\$\{gateOwner\}:\(OI\)\(CI\)\(IO\)M" "\*\$\{gateOwner\}:\(RD,RA,REA,X,WD,AD,S,RC\)"/);
  assert.doesNotMatch(wiText, /"\*\$\{gateOwner\}:\(OI\)\(CI\)M"/);
});

test('F3: the unsafe-tree check runs before the code folder is deleted', () => {
  const check = wiText.indexOf('$unsafe = @(Get-UnsafeTreeItems $base)');
  const del = wiText.indexOf('if (Test-Path $base) { Remove-Item -Recurse -Force $base }');
  assert.ok(check > 0 && del > 0 && check < del, 'check before delete');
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

test('update task wrapper: clean PATH/TEMP/modules, no credential helper or safe.directory, fixed installer arguments, rate limit', () => {
  const w = readFileSync(join(here, '..', 'update-task', 'run-update.ps1'), 'utf8');
  assert.match(w, /\$env:PATH = @\(/);
  assert.match(w, /\$env:TEMP = \$TmpDir; \$env:TMP = \$TmpDir/);
  assert.match(w, /\$env:PSModulePath = @\(/);
  assert.match(w, /\$env:GIT_CONFIG_GLOBAL\s+= 'NUL'/);
  assert.match(w, /'credential\.helper='/);
  assert.doesNotMatch(w, /safe\.directory/);
  assert.doesNotMatch(w, /auth git-credential/);
  assert.doesNotMatch(w, /Get-Command/);
  assert.match(w, /-File \$installer -Machine \$Machine -Update -NoDenyList -Unattended -ClaudeConfigRepo \$CfgRepo -OwnerProfile \$OwnerProfile/);
  assert.doesNotMatch(w, /\$env:USERPROFILE/, 'the wrapper runs as SYSTEM: the owner profile comes from the task arguments');
  assert.match(w, /\$MinGapMinutes = 15/);
  // The owner's claude-config clone is only ever an object store (alternates) and a commit id: no git -C into it.
  assert.doesNotMatch(w, /-C \$ownerCfg|-C \(Join-Path \$env:USERPROFILE/);
  // N3: the check is the wrapper's own (admin-owned), not the clone's proof-lib.
  assert.match(w, /\$unsafe = @\(Get-UnsafeItems \$Repo\) \+ @\(Get-UnsafeItems \$CfgRepo\)/);
  assert.doesNotMatch(w, /\. \(Join-Path \$Repo/);
  // Forward-only, hash-verified claude-config.
  assert.match(w, /merge-base --is-ancestor \$prevSha \$sha/);
  assert.match(w, /repack -a -d -q[\s\S]*Remove-Item -LiteralPath \(Join-Path \$CfgRepo 'objects\\info\\alternates'\)[\s\S]*fsck --strict/);
  // N6: the stamp is written only right before the installer starts.
  const stamp = w.indexOf("Set-Content -LiteralPath $LastRun"), run = w.indexOf('Log "RUN worker-identity.ps1'), unsafe = w.indexOf('$unsafe = @(Get-UnsafeItems');
  assert.ok(unsafe < stamp && stamp < run, 'stamp after the checks, before the run');
});

test('update task registration: refuses an existing folder, run-only task ACL for the owner, SYSTEM never S4U (L-025)', () => {
  const r = readFileSync(join(here, '..', 'update-task', 'register-update-task.ps1'), 'utf8');
  assert.match(r, /if \(Test-Path -LiteralPath \$Root\) \{ throw/);
  assert.match(r, /\$sddl = "O:BAG:BAD:P\(A;;FA;;;BA\)\(A;;FA;;;SY\)\(A;;FRFX;;;\$Sid\)"/);
  assert.match(r, /Principal\.UserId = 'S-1-5-18'/);
  assert.match(r, /LogonType = 5 /);
  assert.doesNotMatch(r, /LogonType = 2\b/, 'S4U (2) is never used for this task');
  assert.match(r, /RegisterTaskDefinition\(\$TaskName, \$def, 6, 'SYSTEM', \$null, 5, \$sddl\)/);
  assert.match(r, /\$check\.Principal\.LogonType -eq 'S4U'/);
  assert.match(r, /\$di\.Create\(\$sec\)/);
  // S3: the first accepted claude-config commit is one the owner checked, not whatever the clone says.
  assert.match(r, /\[ValidatePattern\('\^\[0-9a-f\]\{40\}\$'\)\]\[string\]\$TrustedClaudeConfigCommit/);
  assert.match(r, /claude-config-accepted\.txt'\) -Value \$TrustedClaudeConfigCommit/);
  // logs and tmp: the owner account reads; BUILTIN\\Users (and so the worker) gets nothing.
  assert.match(r, /New-SecureDir \(Join-Path \$Root \$d\) @\(@\('S-1-5-32-544', 'FullControl'\), @\('S-1-5-18', 'FullControl'\), @\(\$Sid, 'ReadAndExecute'\), \$ownerRightsReadControl\)/);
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
test('the owner profile is never run, imported or put on PATH by the elevated installer or the wrapper', () => {
  const w = readFileSync(join(here, '..', 'update-task', 'run-update.ps1'), 'utf8');
  const derived = ['\\$ownerProfile', '\\$OwnerProfile', '\\$nativeExe', '\\$npmExe', '\\$claudeDir', '\\$seed\\w*', '\\$remList', '\\$ownerCfg'];
  const exec = [/^\s*&\s*\$(ownerProfile|OwnerProfile|nativeExe|npmExe|claudeDir|ownerCfg)\b/, /^\s*\.\s+\(?\s*(Join-Path\s+)?\$(ownerProfile|OwnerProfile|ownerCfg)/,
    /Import-Module[^\n]*\$(ownerProfile|OwnerProfile)/, /FileName\s*=\s*\$(nativeExe|npmExe|claudeExe)/, /Start-Process[^\n]*\$(nativeExe|npmExe|ownerProfile|OwnerProfile)/,
    /\$env:PATH[^\n]*\$(ownerProfile|OwnerProfile)/, /\$env:PSModulePath[^\n]*\$(ownerProfile|OwnerProfile)/];
  for (const [name, text] of [['worker-identity.ps1', wiText], ['run-update.ps1', w]]) {
    text.split(/\r?\n/).forEach((line, i) => {
      if (/^\s*#/.test(line)) return;
      for (const re of exec) assert.doesNotMatch(line, re, `${name}:${i + 1} runs or imports from the owner profile: ${line.trim()}`);
    });
  }
  // claude.exe from the owner profile is only COPIED into the admin-owned base; the worker (not SYSTEM) runs that copy.
  assert.match(wiText, /Copy-Item -Force \$nativeExe \$claudeExe/);
  assert.ok(derived.length);
});

test('unattended: -OwnerProfile required, must be a real local profile and not a link; legacy adoption refused', () => {
  assert.match(wiText, /if \(-not \$OwnerProfile\) \{ throw 'Unattended update refused: -OwnerProfile is required\.' \}/);
  assert.match(wiText, /-not \$_\.Special -and \$_\.LocalPath -ieq \$ownerProfile/);
  assert.match(wiText, /if \(\$adoptLegacy\) \{ throw 'Unattended update refused/);
  assert.doesNotMatch(wiText, /GetCurrent\(\)\.User\.Value\):\(M\)/, 'project lists are granted to the owner account, not whoever runs this');
});
