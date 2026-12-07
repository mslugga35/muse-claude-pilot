// proof-lib.ps1: the pure decisions behind the worker-identity isolation proof (security review 2026-12-07).
// Runs the PowerShell functions for real; skips only when no PowerShell exists on the runner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const lib = join(dirname(fileURLToPath(import.meta.url)), '..', 'proof-lib.ps1');
const shell = ['powershell', 'pwsh'].find((s) => spawnSync(s, ['-NoProfile', '-Command', 'exit 0']).status === 0);
const skip = shell ? false : 'no PowerShell on this runner';

// Each check line: Check '<name>' (<expression that must be $true>). Prints FAIL lines; exit code = failures.
function run(body, env = {}) {
  const script = `$ErrorActionPreference = 'Stop'; . $env:PROOF_LIB; $script:fails = 0
function Check([string]$n, $ok) { if (-not $ok) { $script:fails++; Write-Output "FAIL $n" } }
${body}
exit $script:fails`;
  const r = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, PROOF_LIB: lib, ...env }, encoding: 'utf8' });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
}

test('only a real access-denied counts as DENIED; not-found, too-long and IO errors are ERROR', { skip }, () => {
  run(`
Check 'unauthorized' ((Get-ProbeClass ([UnauthorizedAccessException]::new('x'))) -eq 'DENIED')
Check 'wrapped by PowerShell' ((Get-ProbeClass ([Management.Automation.MethodInvocationException]::new('m', [UnauthorizedAccessException]::new('x')))) -eq 'DENIED')
$io = [IO.IOException]::new('Access is denied', -2147024891)
Check 'IOException 0x80070005' ((Get-ProbeClass $io) -eq 'DENIED')
Check 'not found' ((Get-ProbeClass ([IO.DirectoryNotFoundException]::new('x'))) -eq 'ERROR')
Check 'file not found' ((Get-ProbeClass ([IO.FileNotFoundException]::new('x'))) -eq 'ERROR')
Check 'too long' ((Get-ProbeClass ([IO.PathTooLongException]::new('x'))) -eq 'ERROR')
Check 'sharing violation' ((Get-ProbeClass ([IO.IOException]::new('in use', -2147024864))) -eq 'ERROR')
Check 'null' ((Get-ProbeClass $null) -eq 'ERROR')
`);
});

test('Test-ReadAccess: OPEN for a readable folder/file, ERROR (not DENIED) for a missing path', { skip }, () => {
  const d = mkdtempSync(join(tmpdir(), 'proof-lib-'));
  writeFileSync(join(d, 'a.txt'), 'x');
  try {
    run(`
Check 'dir open' ((Test-ReadAccess -Path $env:T) -eq 'OPEN')
Check 'file open' ((Test-ReadAccess -Path (Join-Path $env:T 'a.txt') -File) -eq 'OPEN')
Check 'missing dir' ((Test-ReadAccess -Path (Join-Path $env:T 'nope')) -like 'ERROR *')
Check 'missing file' ((Test-ReadAccess -Path (Join-Path $env:T 'nope.txt') -File) -like 'ERROR *')
# A .NET exception inside a scriptblock reaches the caller's catch (the proof's Deny-Check pattern).
$got = try { & { [IO.File]::ReadAllText((Join-Path $env:T 'nope.txt')) }; 'none' } catch { Get-ProbeClass $_.Exception }
Check 'scriptblock exception caught' ($got -eq 'ERROR')
`, { T: d });
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('drive-root allowlist and foreign profiles', { skip }, () => {
  run(`
$sys = $env:SystemDrive + '\\'
foreach ($n in 'Windows', 'program files', 'Program Files (x86)', 'ProgramData', 'Users', '$Recycle.Bin') { Check "allowed $n" (Test-RootAllowed $n $sys) }
foreach ($n in 'Work', 'WJG', 'SharePoint', 'inetpub', 'temp', 'OneDriveTemp', 'Data') { Check "not allowed $n" (-not (Test-RootAllowed $n $sys)) }
Check 'other drive: no Windows' (-not (Test-RootAllowed 'Windows' 'Q:\\'))
Check 'other drive: recycle bin ok' (Test-RootAllowed '$Recycle.Bin' 'Q:\\')
$f = @(Select-ForeignProfiles @('C:\\Users\\Public', 'C:\\Users\\Default', 'C:\\Users\\Default User', 'C:\\Users\\All Users', 'C:\\Users\\museops-pc2', 'C:\\Users\\mslug', 'C:\\Users\\andrea') 'C:\\Users\\MUSEOPS-PC2\\')
Check 'foreign = people only' (($f -join ',') -eq 'C:\\Users\\mslug,C:\\Users\\andrea')
`);
});

test('permissive ACEs: allow-read to Everyone, Authenticated Users or Users is flagged', { skip }, () => {
  run(`
Check 'everyone read' (Test-PermissiveAce 'S-1-1-0' 0x120089 'Allow')
Check 'auth users list' (Test-PermissiveAce 'S-1-5-11' 0x1 'Allow')
Check 'users generic read' (Test-PermissiveAce 'S-1-5-32-545' 0x80000000L 'Allow')
Check 'users generic all' (Test-PermissiveAce 'S-1-5-32-545' 0x10000000L 'Allow')
Check 'users full control' (Test-PermissiveAce 'S-1-5-32-545' 0x1F01FF 'Allow')
Check 'batch logon group' (Test-PermissiveAce 'S-1-5-3' 0x120089 'Allow')
Check 'interactive group' (Test-PermissiveAce 'S-1-5-4' 0x120089 'Allow')
Check 'deny ignored' (-not (Test-PermissiveAce 'S-1-1-0' 0x1F01FF 'Deny'))
Check 'owner ignored' (-not (Test-PermissiveAce 'S-1-5-21-1-2-3-1001' 0x1F01FF 'Allow'))
Check 'traverse only' (-not (Test-PermissiveAce 'S-1-1-0' 0x20 'Allow'))
Check 'attributes only' (-not (Test-PermissiveAce 'S-1-5-11' 0x80 'Allow'))
`);
});

test('GitHub token: fine-grained only, repos must be a subset of repos.json, no plaintext hosts.yml', { skip }, () => {
  run(`
Check 'fine-grained ok' (Test-GitHubTokenShape ('github_pat_' + ('A1_' * 20)))
Check 'classic rejected' (-not (Test-GitHubTokenShape ('ghp_' + ('a' * 36))))
Check 'oauth rejected' (-not (Test-GitHubTokenShape ('gho_' + ('a' * 36))))
Check 'short rejected' (-not (Test-GitHubTokenShape 'github_pat_x'))
Check 'empty rejected' (-not (Test-GitHubTokenShape ''))
Check 'subset ok' (@(Get-ExtraRepos @('mslugga35/a', 'MSLUGGA35/B') @('a', 'b', 'c')).Count -eq 0)
$x = @(Get-ExtraRepos @('mslugga35/a', 'mslugga35/secret', 'other/a') @('a'))
Check 'extras listed' (($x -join ',') -eq 'mslugga35/secret,other/a')
Check 'owner/repo form' (@(Get-ExtraRepos @('other/a') @('other/a')).Count -eq 0)
Check 'plaintext token' (Test-HostsPlaintext "github.com:\`n    oauth_token: gho_abc\`n    user: x")
Check 'keyring only' (-not (Test-HostsPlaintext "github.com:\`n    git_protocol: https\`n    users:\`n        mslugga35:\`n    user: mslugga35"))
`);
});
