// PC1 proof run 2026-12-15 (rolled back): (1) the WSL VM drops SYNs to closed ports, so a probe there times out instead of
// being refused; (2) paths on a drive without any share (Google Drive's virtual G:) can't be tried through a share. Both
// must be accepted ONLY with independent evidence, and nothing the old proof caught may pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const lib = join(here, '..', 'proof-lib.ps1');
const shell = ['powershell', 'pwsh'].find((s) => spawnSync(s, ['-NoProfile', '-Command', 'exit 0']).status === 0);
const skip = shell ? false : 'no PowerShell on this runner';
function run(body) {
  const script = `$ErrorActionPreference = 'Stop'; . $env:PROOF_LIB; $script:fails = 0
function Check([string]$n, $ok) { if (-not $ok) { $script:fails++; Write-Output "FAIL $n" } }
${body}
exit $script:fails`;
  const r = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, PROOF_LIB: lib }, encoding: 'utf8' });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
}

test('no-answer from a WSL address counts only with the same run\'s full scan (control found, 65535 ports, 0 open)', { skip }, () => {
  run(`
$w = @('172.23.87.148')
$good = @('LOOPBACK-NOANSWER 172.23.87.148 8790', 'WSL-SCAN-CONTROL found', 'WSL-SCAN 172.23.87.148 ports=65535 open=0')
Check 'accepted with full evidence' (-not @(Get-NoAnswerProblems $good $w).Count)
Check 'refused: not an owner-listed WSL address' (@(Get-NoAnswerProblems @('LOOPBACK-NOANSWER 127.0.0.1 8790', 'WSL-SCAN-CONTROL found', 'WSL-SCAN 127.0.0.1 ports=65535 open=0') $w).Count -eq 1)
Check 'refused: control listener not found' (@(Get-NoAnswerProblems @('LOOPBACK-NOANSWER 172.23.87.148 8790', 'WSL-SCAN-ERROR control listener-not-found', 'WSL-SCAN 172.23.87.148 ports=65535 open=0') $w).Count -eq 1)
Check 'refused: something open on the VM' (@(Get-NoAnswerProblems @('LOOPBACK-NOANSWER 172.23.87.148 8790', 'WSL-SCAN-CONTROL found', 'WSL-SCAN 172.23.87.148 ports=65535 open=1') $w).Count -eq 1)
Check 'refused: partial scan' (@(Get-NoAnswerProblems @('LOOPBACK-NOANSWER 172.23.87.148 8790', 'WSL-SCAN-CONTROL found', 'WSL-SCAN 172.23.87.148 ports=1000 open=0') $w).Count -eq 1)
Check 'refused: no scan line' (@(Get-NoAnswerProblems @('LOOPBACK-NOANSWER 172.23.87.148 8790', 'WSL-SCAN-CONTROL found') $w).Count -eq 1)
Check 'refused: garbled line' (@(Get-NoAnswerProblems @('LOOPBACK-NOANSWER 172.23.87.148', 'WSL-SCAN-CONTROL found') $w).Count -eq 1)
`);
});

test('share coverage: a path no share covers is counted apart; a path a share covers must be tried (G$ present)', { skip }, () => {
  run(`
$paths = @('C:\\Users\\owner', 'file|C:\\Users\\owner\\.claude.json', 'G:\\My Drive', 'G:\\.Encrypted', 'write|C:\\Windows\\win.ini')
Check 'no G$: the 2 G: paths are uncovered' ((Get-ShareUncoveredCount $paths @('ADMIN$', 'C$', 'IPC$') 'C:\\Windows') -eq 2)
Check 'G$ present: nothing uncovered' ((Get-ShareUncoveredCount $paths @('ADMIN$', 'C$', 'G$', 'IPC$') 'C:\\Windows') -eq 0)
Check 'IPC$ alone covers nothing' ((Get-ShareUncoveredCount $paths @('IPC$') 'C:\\Windows') -eq 5)
Check 'odd forms are never exempt' ((Get-ShareUncoveredCount @('\\\\?\\C:\\x', 'C:/x', 'C:', '\\\\srv\\s\\x') @('ADMIN$', 'IPC$') 'C:\\Windows') -eq 0)
# Worker side, injected probe: C$ reachable and every path DENIED through it.
$probe = { param($unc, $kind) if ($kind -eq 'dir' -and $unc -match '\\\\C\\$$') { 'OPEN' } else { 'DENIED' } }
$out = @(Get-ShareVerdicts -Shares @('C$', 'IPC$') -Paths $paths -WriteDirs @('C:\\Windows') -HostNames @('localhost') -SystemRoot 'C:\\Windows' -Probe $probe)
Check 'no G$: 3 of 5 tried' ($out -contains 'SHARE-PATHS-TRIED 3 of 5')
Check 'no G$: 2 without a share' ($out -contains 'SHARE-PATHS-NO-SHARE 2')
Check 'no G$: not short' (-not @($out | Where-Object { $_ -like 'SHARE-PATHS-SHORT*' }).Count)
# G$ exists but its root is denied: the G: paths are covered by a share, yet not tried => SHORT (the old strictness holds).
$out2 = @(Get-ShareVerdicts -Shares @('C$', 'G$', 'IPC$') -Paths $paths -WriteDirs @('C:\\Windows') -HostNames @('localhost') -SystemRoot 'C:\\Windows' -Probe $probe)
Check 'G$ present: short' (@($out2 | Where-Object { $_ -like 'SHARE-PATHS-SHORT*' }).Count -eq 1)
`);
});

test('owner side uses ITS OWN no-share count; the worker\'s number is ignored', { skip }, () => {
  run(`
$l = @('SHARE-REACHABLE C$ hosts=localhost', 'SHARE-LOCAL-ONLY C$ paths=549 writes=3', 'SHARE-PATHS-TRIED 549 of 552', 'SHARE-PATHS-NO-SHARE 3', 'SHARE-WRITES-TRIED 3 of 3')
Check 'owner counts 3 uncovered: ok' (-not @(Get-SharePathProblems $l 552 3 3).Count)
Check 'owner counts 0 uncovered: short (the worker line does not help)' (@(Get-SharePathProblems $l 552 3 0).Count -eq 1)
$l2 = @('SHARE-REACHABLE C$ hosts=localhost', 'SHARE-PATHS-TRIED 548 of 552', 'SHARE-PATHS-NO-SHARE 4', 'SHARE-WRITES-TRIED 3 of 3')
Check 'one covered path not tried: short' (@(Get-SharePathProblems $l2 552 3 3).Count -eq 1)
`);
});

test('static: NOANSWER only for owner-listed WSL addresses on the first connect; the owner side checks both new rules', () => {
  const pl = readFileSync(lib, 'utf8').replace(/\r\n/g, '\n');
  const ip = readFileSync(join(here, '..', 'identity-proof.ps1'), 'utf8');
  const wi = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8');
  assert.match(pl, /\$na = \(\$attempts -eq 0\) -and \(@\(\$NoAnswerAddresses\) -contains "\$\(\$t\.Address\)"\)\s*\n\s*\$attempts\+\+/);
  assert.match(pl, /\$n = 0; \$closed = \$false; \$noAnswer = \$false; \$attempts = 0/);
  assert.equal((pl.match(/-NoAnswerKind:/g) || []).length, 1, 'NoAnswerKind passed in exactly one place');
  assert.match(pl, /if \(\$NoAnswerKind\) \{ return \[pscustomobject\]@\{ Kind = 'NOANSWER' \} \}; throw \[TimeoutException\]/);
  assert.match(ip, /-NoAnswerAddresses \$wslAddrs/);
  assert.match(wi, /Get-SharePathProblems \$lines \$probe\.Count \$shareWrites\.Count \(Get-ShareUncoveredCount \$probe \$ownerShares\)/);
  assert.match(wi, /\$bad \+= @\(Get-NoAnswerProblems \$lines \$wslAddrs\)/);
});

test('behaviour (B-1): NOANSWER only on the very first attempt; an answer or error first, then a timeout, still FAILS', { skip }, () => {
  run(`
$apps = @{ 8790 = @{ DataRoutes = @('/'); HealthPaths = @(); Markers = 'secret' } }
$common = @{ Ports = @(8790); Listeners = @(); LocalIPv4 = @(); LocalIPv6 = @(); Always = @('172.23.87.148'); UseServeMap = $true; ServeMap = @(); Apps = $apps; Tries = 3 }
# A: the VM drops every SYN: the first attempt is NOANSWER.
function Invoke-LoopbackRequest { param([string]$Address, [int]$Port, [string]$Method, [string]$Path, [string]$TlsHost, [switch]$Upgrade, [string]$Body, [int]$TimeoutMs, [string]$TlsPin, [hashtable]$Headers, [switch]$NoAnswerKind)
  if ($NoAnswerKind) { [pscustomobject]@{ Kind = 'NOANSWER' } } else { [pscustomobject]@{ Kind = 'ERROR'; Err = 'TimeoutException' } } }
$a = @(Test-LoopbackPorts @common -NoAnswerAddresses @('172.23.87.148'))
Check 'A: no-answer line' ($a -contains 'LOOPBACK-NOANSWER 172.23.87.148 8790')
Check 'A: no OPEN' (-not @($a | Where-Object { $_ -like 'LOOPBACK-OPEN *' }).Count)
# B: first attempt connects and errors (slow TLS / reset), the retry gets no SYN-ACK: must NOT become NOANSWER.
$script:calls = 0
function Invoke-LoopbackRequest { param([string]$Address, [int]$Port, [string]$Method, [string]$Path, [string]$TlsHost, [switch]$Upgrade, [string]$Body, [int]$TimeoutMs, [string]$TlsPin, [hashtable]$Headers, [switch]$NoAnswerKind)
  $script:calls++
  if ($script:calls -eq 1) { return [pscustomobject]@{ Kind = 'ERROR'; Err = 'IOException' } }
  if ($NoAnswerKind) { [pscustomobject]@{ Kind = 'NOANSWER' } } else { [pscustomobject]@{ Kind = 'ERROR'; Err = 'TimeoutException' } } }
$b = @(Test-LoopbackPorts @common -NoAnswerAddresses @('172.23.87.148'))
Check 'B: no no-answer line' (-not @($b | Where-Object { $_ -like 'LOOPBACK-NOANSWER *' }).Count)
Check 'B: fails (OPEN/ERROR)' (@($b | Where-Object { $_ -like 'LOOPBACK-OPEN *' }).Count -ge 1)
# C: the address is not an owner-listed WSL address: a timeout stays ERROR.
$script:calls = 0
$c = @(Test-LoopbackPorts @common -NoAnswerAddresses @())
Check 'C: not listed => no no-answer' (-not @($c | Where-Object { $_ -like 'LOOPBACK-NOANSWER *' }).Count)
Check 'C: fails' (@($c | Where-Object { $_ -like 'LOOPBACK-OPEN *' }).Count -ge 1)
`);
});
