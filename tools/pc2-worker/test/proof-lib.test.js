// proof-lib.ps1: the pure decisions behind the worker-identity isolation proof (security review 2026-12-07).
// Runs the PowerShell functions for real; skips only when no PowerShell exists on the runner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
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

test('round 3: repo scope needs at least one repo, every listed repo, and nothing else', { skip }, () => {
  run(`
Check 'exact match ok' (@(Get-RepoScopeProblems @('mslugga35/a', 'mslugga35/B') @('a', 'b')).Count -eq 0)
Check 'nothing visible fails' (@(Get-RepoScopeProblems @() @('a')) -contains 'the token sees no repositories')
Check 'nothing visible, empty list fails' (@(Get-RepoScopeProblems @() @()).Count -ge 1)
$p = @(Get-RepoScopeProblems @('mslugga35/a') @('a', 'b'))
Check 'missing listed repo fails' (($p -join ';') -eq 'repos.json entry not visible to the token: mslugga35/b')
$p = @(Get-RepoScopeProblems @('mslugga35/a', 'mslugga35/x') @('a'))
Check 'extra repo fails' (($p -join ';') -eq 'visible but not in repos.json: mslugga35/x')
`);
});

test('round 3: ACL scan never skips silently; bounded walk records listing errors and skips junctions', { skip }, () => {
  const d = mkdtempSync(join(tmpdir(), 'proof-walk-'));
  try {
    run(`
$r = $env:T
New-Item -ItemType Directory -Force -Path (Join-Path $r 'a/b/c/d') | Out-Null
foreach ($f in 'top.txt', 'a/one.txt', 'a/b/two.txt', 'a/b/c/three.txt', 'a/b/c/d/four.txt') { Set-Content -LiteralPath (Join-Path $r $f) -Value x }
$e = New-Object System.Collections.Generic.List[string]
$t = @(Get-TreeItems $r 3 $e)
Check 'no errors' ($e.Count -eq 0)
Check 'depth bounded (3 levels = Get-ChildItem -Depth 2)' (-not ($t | Where-Object { $_.Path -like '*three.txt' -or $_.Path -like '*four.txt' }))
Check 'level 3 reached' ([bool]($t | Where-Object { $_.Path -like '*two.txt' -and $_.Depth -eq 3 }))
$s = @(Select-SampleFiles $t 3)
Check 'three samples' ($s.Count -eq 3)
Check 'deepest first' ($s[0] -like '*two.txt')
$s4 = @(Select-SampleFiles @(Get-TreeItems $r 4 $e) 3)
Check 'four levels = -Depth 3' ($s4[0] -like '*three.txt')
Check 'one sample when one file' (@(Select-SampleFiles @([pscustomobject]@{ Path = 'x'; Depth = 1; IsDir = $false }) 3).Count -eq 1)
Check 'no samples when no files' (@(Select-SampleFiles @() 3).Count -eq 0)
$e2 = New-Object System.Collections.Generic.List[string]
$null = @(Get-TreeItems (Join-Path $r 'missing') 3 $e2)
Check 'unlistable root recorded' ($e2.Count -eq 1 -and $e2[0] -like '*missing*')
$out = @(Find-PermissiveAcl @((Join-Path $r 'missing.txt')))
Check 'unreadable ACL reported' (($out -join ';') -like 'ACLERROR *missing.txt')
`, { T: d });
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('round 3: worker profile naming and orphan SIDs for -Remove', { skip }, () => {
  run(`
Check 'exact' (Test-WorkerProfileLeaf 'museops-pc2' 'museops-pc2')
Check 'machine suffix' (Test-WorkerProfileLeaf 'museops-pc2.MSLUGGA247' 'museops-pc2')
Check 'numeric suffix' (Test-WorkerProfileLeaf 'museops-pc2.000' 'museops-pc2')
Check 'principal bare' (Test-WorkerPrincipal 'museops-pc2' 'museops-pc2')
Check 'principal machine' (Test-WorkerPrincipal 'PC2BOX\\museops-pc2' 'museops-pc2')
Check 'principal suffix-only rejected' (-not (Test-WorkerPrincipal 'other-museops-pc2' 'museops-pc2'))
Check 'principal owner rejected' (-not (Test-WorkerPrincipal 'PC2BOX\\mslug' 'museops-pc2'))
Check 'principal empty rejected' (-not (Test-WorkerPrincipal '' 'museops-pc2'))
Check 'other pc' (-not (Test-WorkerProfileLeaf 'museops-pc1' 'museops-pc2'))
Check 'prefix only' (-not (Test-WorkerProfileLeaf 'museops-pc22' 'museops-pc2'))
Check 'owner' (-not (Test-WorkerProfileLeaf 'mslug' 'museops-pc2'))
Check 'two dots' (-not (Test-WorkerProfileLeaf 'museops-pc2.a.b' 'museops-pc2'))
$known = @('S-1-5-21-1-2-3-1001')
$o = @(Select-OrphanSids @('S-1-5-21-1-2-3-1001', 'S-1-5-21-1-2-3-1005', 'S-1-5-32-544', 'S-1-5-18', 'S-1-5-21-1-2-3-1005') { param($s) $known -contains $s })
Check 'only unresolved local SIDs, once' (($o -join ',') -eq 'S-1-5-21-1-2-3-1005')
`);
});

test('worker task definition: every 3 min + 2 min after restart, never two at once, 75-min limit', { skip: process.platform === 'win32' ? skip : 'ScheduledTasks module is Windows-only (CI runs Linux pwsh)' }, () => {
  run(`
$d = New-WorkerTaskDefinition 'C:/ProgramData/MuseOps/PC2/app'
Check 'IgnoreNew' ("$($d.Settings.MultipleInstances)" -eq 'IgnoreNew')
Check 'settings text' ((($d.Settings | Out-String) -match 'MultipleInstances *: *IgnoreNew'))
Check 'time limit 75 min' ($d.Settings.ExecutionTimeLimit -eq 'PT1H15M')
Check 'hidden' ($d.Settings.Hidden -eq $true)
Check 'two triggers' ($d.Triggers.Count -eq 2)
Check 'repeat every 3 min' ($d.Triggers[0].Repetition.Interval -eq 'PT3M')
Check 'startup trigger' ($d.Triggers[1].CimClass.CimClassName -eq 'MSFT_TaskBootTrigger')
Check 'startup delay 2 min' ($d.Triggers[1].Delay -eq 'PT2M')
Check 'startup repeats too' ($d.Triggers[1].Repetition.Interval -eq 'PT3M')
Check 'runs run-worker.ps1 headless' ($d.Action.Execute -like '*conhost.exe' -and $d.Action.Arguments -like '--headless*run-worker.ps1*')
`);
});

test('self-test verdict: only a real board CHECK or a run start passes', { skip }, () => {
  run(`
$e = { param($ev, $out) [pscustomobject]@{ event = $ev; outcome = $out } }
Check 'board check' ((Get-SelfTestVerdict @((& $e 'CHECK' 'NO_HARNESS_TASKS'))) -eq 'CHECK')
Check 'run start' ((Get-SelfTestVerdict @((& $e 'RUN_START' $null))) -eq 'RUN_START')
foreach ($bad in 'RUN_IN_PROGRESS', 'PAUSED', 'CONFIG_ERROR', 'BOARD_READ_FAILED') { Check "fails on $bad" ((Get-SelfTestVerdict @((& $e 'CHECK' $bad))) -eq $bad) }
Check 'runner error' ((Get-SelfTestVerdict @((& $e 'RUNNER_ERROR' $null))) -eq 'RUNNER_ERROR')
Check 'nothing yet' ($null -eq (Get-SelfTestVerdict @((& $e 'TASK_BLOCKED' $null))))
Check 'empty' ($null -eq (Get-SelfTestVerdict @()))
`);
});

test('Get-UniquePaths: case-insensitive, first-seen order, drops empties, linear on a profile-sized list', { skip }, () => {
  run(`
$u = @(Get-UniquePaths @('C:/A/b', 'c:/a/B', '', $null, 'C:/y', 'C:/A/b'))
Check 'dedup ignores case' ($u.Count -eq 2)
Check 'first-seen order' (($u -join '|') -eq 'C:/A/b|C:/y')
$big = @(1..60000 | ForEach-Object { "C:/Users/o/d$($_ % 50000)/f.txt" })
$sw = [Diagnostics.Stopwatch]::StartNew(); $n = @(Get-UniquePaths $big).Count; $sw.Stop()
Check 'big list deduped' ($n -eq 50000)
Check "60000 items in under 20 s (took $($sw.Elapsed.TotalSeconds) s)" ($sw.Elapsed.TotalSeconds -lt 20)
`);
});

test('Find-PermissiveAcl stops at its time limit with an ACLERROR line (the proof then fails closed)', { skip }, () => {
  run(`
$out = @(Find-PermissiveAcl @($env:TEMP, $env:TEMP) 0 0)
Check 'one line' ($out.Count -eq 1)
Check 'timeout reported as ACLERROR' ($out[0] -like 'ACLERROR scan stopped after 0 minutes at item 1 of 2')
Check 'normal scan unaffected' (@(Find-PermissiveAcl @($env:TEMP)).Count -le 1)
`);
});

test('Test-SharedShaderCache: only Intel driver cache entries with the driver SIDs; everything else stays a finding', { skip: process.platform === 'win32' ? skip : 'Windows paths and SIDs only (CI runs Linux pwsh)' }, () => {
  const d = mkdtempSync(join(tmpdir(), 'proof-lib-'));
  const low = join(d, 'AppData', 'LocalLow');
  const hex = 'a'.repeat(64);
  mkdirSync(join(low, 'Intel', 'ShaderCache'), { recursive: true });
  writeFileSync(join(low, hex), Buffer.from('INSC\u00d4F\u0000\u0000rest', 'latin1'));
  writeFileSync(join(low, 'b'.repeat(64)), 'NOTI shader');
  writeFileSync(join(low, 'secret.txt'), 'INSC but wrong name');
  try {
    run(`
$p = $env:T; $low = Join-Path $p 'AppData\\LocalLow'; $h = 'a' * 64
Check 'cache file, Authenticated Users' (Test-SharedShaderCache "$low\\$h (S-1-5-11)" $p)
Check 'cache file, Guests' (Test-SharedShaderCache "$low\\$h (S-1-5-32-546)" $p)
Check 'cache file, Anonymous' (Test-SharedShaderCache "$low\\$h (S-1-5-7)" $p)
Check 'Intel folder' (Test-SharedShaderCache "$low\\Intel (S-1-5-11)" $p)
Check 'below Intel' (Test-SharedShaderCache "$low\\Intel\\ShaderCache (S-1-5-11)" $p)
Check 'cache file, Everyone is NOT shared' (-not (Test-SharedShaderCache "$low\\$h (S-1-1-0)" $p))
Check 'cache file, Users group is NOT shared' (-not (Test-SharedShaderCache "$low\\$h (S-1-5-32-545)" $p))
Check 'hex name without INSC is NOT shared' (-not (Test-SharedShaderCache "$low\\$('b' * 64) (S-1-5-11)" $p))
Check 'other name is NOT shared' (-not (Test-SharedShaderCache "$low\\secret.txt (S-1-5-11)" $p))
Check 'missing file is NOT shared' (-not (Test-SharedShaderCache "$low\\$('c' * 64) (S-1-5-11)" $p))
Check 'IntelX sibling is NOT shared' (-not (Test-SharedShaderCache "$low\\IntelX (S-1-5-11)" $p))
Check 'deeper hex file is NOT shared' (-not (Test-SharedShaderCache "$low\\Sub\\$h (S-1-5-11)" $p))
Check 'other profile is NOT shared' (-not (Test-SharedShaderCache "$low\\$h (S-1-5-11)" 'C:\\Users\\someone'))
Check 'ACLERROR line is NOT shared' (-not (Test-SharedShaderCache "ACLERROR $low\\$h" $p))
`, { T: d });
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('shader cache helpers: cache file list, per-SID deny detection, write probe that never writes', { skip: process.platform === 'win32' ? skip : 'icacls is Windows-only (CI runs Linux pwsh)' }, () => {
  const d = mkdtempSync(join(tmpdir(), 'proof-lib-'));
  const low = join(d, 'AppData', 'LocalLow');
  mkdirSync(low, { recursive: true });
  writeFileSync(join(low, 'a'.repeat(64)), Buffer.from('INSCdata', 'latin1'));
  writeFileSync(join(low, 'b'.repeat(64)), 'NOTI');
  writeFileSync(join(low, 'plain.txt'), 'x');
  try {
    run(`
$low = Join-Path $env:T 'AppData\\LocalLow'; $a = Join-Path $low ('a' * 64)
$files = @(Get-ShaderCacheFiles $env:T)
Check "only the INSC hex file is a cache file ($($files -join ','))" ($files.Count -eq 1 -and $files[0] -ieq $a)
$guests = 'S-1-5-32-546'
Check 'no deny yet' (-not (Test-WorkerDenied $a $guests))
icacls $a /deny "*$($guests):(F)" | Out-Null
Check 'deny detected' (Test-WorkerDenied $a $guests)
Check 'deny for another SID is not this one' (-not (Test-WorkerDenied $a 'S-1-5-7'))
$before = [IO.File]::ReadAllText($a)
Check 'owner can open for write' ((Test-WriteAccess $a) -eq 'OPEN')
Check 'write probe changed nothing' ([IO.File]::ReadAllText($a) -eq $before)
Check 'missing file is ERROR, not DENIED' ((Test-WriteAccess (Join-Path $low 'nope')) -like 'ERROR *')
icacls $a /remove:d "*$guests" | Out-Null
`, { T: d });
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('Invoke-BoundedAclScan: a frozen scan is stopped and fails closed; a normal scan returns its findings', { skip }, () => {
  run(`
$sw = [Diagnostics.Stopwatch]::StartNew()
$out = @(Invoke-BoundedAclScan @('x') 0 3 'Start-Sleep -Seconds 120; "never"')
$sw.Stop()
Check 'frozen scan reported' (($out -join '|') -like '*ACLERROR scan did not finish within 0 minutes + 3 s*')
Check 'frozen scan output not passed through' (-not (($out -join '|') -like '*never*'))
Check "stopped quickly (took $($sw.Elapsed.TotalSeconds) s)" ($sw.Elapsed.TotalSeconds -lt 60)
$ok = @(Invoke-BoundedAclScan @($env:TEMP) 5 30 '"C:/a (S-1-1-0)"; "ACLERROR C:/b"; "ACLSCAN-COMPLETE 1"')
Check "normal results relayed ($($ok -join '|'))" (($ok -join '|') -eq 'C:/a (S-1-1-0)|ACLERROR C:/b')
$short = @(Invoke-BoundedAclScan @($env:TEMP, $env:TEMP) 5 30 '"ACLSCAN-COMPLETE 1"')
Check "a scan that covered fewer paths than asked fails closed ($($short -join '|'))" (($short -join '|') -like '*ACLERROR scan did not report completion of all 2 paths*')
$found = @(Invoke-BoundedAclScan @($env:TEMP) 5 30 'throw "boom"')
Check "an error inside the scan fails closed ($($found -join '|'))" (($found -join '|') -like '*ACLERROR scan job failed: boom*')
$real = @(Invoke-BoundedAclScan @($env:TEMP) 5 30)
Check 'real scan of TEMP finishes without a timeout line' (-not (($real -join '|') -like '*did not finish*'))
Check 'completion marker never leaks' (-not (($real -join '|') -like '*ACLSCAN-COMPLETE*'))
$missing = @(Invoke-BoundedAclScan @($env:TEMP) 5 30 'No-SuchScanCommand $paths')
Check "missing scan command fails closed ($($missing -join '|'))" (($missing -join '|') -like '*ACLERROR scan*')
$badLib = @(Invoke-BoundedAclScan @($env:TEMP) 5 30 'Find-PermissiveAcl $paths $max 5000' 'C:/no/such/proof-lib.ps1')
Check "unloadable lib fails closed ($($badLib -join '|'))" (($badLib -join '|') -like '*ACLERROR scan*')
$quietExit = @(Invoke-BoundedAclScan @($env:TEMP) 5 30 'return')
Check "scan that exits early without results fails closed ($($quietExit -join '|'))" (($quietExit -join '|') -like '*ACLERROR scan*')
`);
});

test('key lifecycle: resume plan, key-name lists and over-broad scope', { skip }, () => {
  run(`
$p = Get-KeyResumePlan $true $true $true @('crosswalk', 'claude')
Check 'resumable' ($p.State -eq 'resumable' -and ($p.Kept -join ',') -eq 'crosswalk,claude' -and ($p.Needed -join ',') -eq 'github')
$p = Get-KeyResumePlan $true $true $true @('github', 'crosswalk', 'claude')
Check 'all kept, nothing needed' ($p.State -eq 'resumable' -and $p.Needed.Count -eq 0)
$p = Get-KeyResumePlan $true $false $true @('crosswalk')
Check 'orphaned without the task' ($p.State -eq 'orphaned' -and ($p.Needed -join ',') -eq 'crosswalk,claude,github' -and ($p.Unusable -join ',') -eq 'crosswalk')
$p = Get-KeyResumePlan $true $true $true @()
Check 'no keys = fresh' ($p.State -eq 'fresh' -and $p.Needed.Count -eq 3)
$p = Get-KeyResumePlan $false $false $false @()
Check 'no user = fresh' ($p.State -eq 'fresh')
Check 'names canonical order' ((ConvertTo-KeyNameList 'github, crosswalk') -join ',' -eq 'crosswalk,github')
Check 'none' ((ConvertTo-KeyNameList 'none').Count -eq 0)
Check 'empty' ((ConvertTo-KeyNameList '').Count -eq 0)
$bad = $false; try { ConvertTo-KeyNameList 'github,evil' } catch { $bad = $true }; Check 'unknown refused' $bad
$bad = $false; try { ConvertTo-KeyNameList 'github,github' } catch { $bad = $true }; Check 'repeat refused' $bad
$o = Select-OverBroadScope @('token can read excluded repo: mslugga35/x', 'repos.json entry not readable by the token: mslugga35/a', 'visible but not in repos.json: mslugga35/y', 'could not check excluded repo mslugga35/z: timeout')
Check 'over-broad only' ($o.Count -eq 2 -and $o[0] -like 'token can read*' -and $o[1] -like 'visible but*')
Check 'under-scoped keeps' ((Select-OverBroadScope @('repos.json entry not readable by the token: mslugga35/a')).Count -eq 0)
`);
});

test('key hand-over pipe: only the named SID may open it, the lines arrive in order, a second server on the name is refused', { skip: process.platform === 'win32' ? skip : 'Windows named pipes' }, () => {
  const name = `museops-keys-test-${process.pid}-${Date.now()}`;
  run(`
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$srv = New-KeyPipeServer '${name}' $me
$dup = $false; try { $x = New-KeyPipeServer '${name}' $me; $x.Dispose() } catch { $dup = $true }
Check 'second server refused' $dup
$acl = $srv.GetAccessControl().GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }
Check 'acl only me, admins, system' ((@($acl | Sort-Object -Unique) -join ',') -eq (@($me, 'S-1-5-18', 'S-1-5-32-544') | Sort-Object -Unique) -join ',')
# The client runs in another process (a background job), like the worker's run-worker.ps1.
$job = Start-Job -ScriptBlock { param($lib, $n) . $lib; 'GOT=' + ((Receive-KeyLines $n 2 20000) -join '|') } -ArgumentList $env:PROOF_LIB, '${name}'
$ss = New-Object Security.SecureString; foreach ($ch in 'second-line'.ToCharArray()) { $ss.AppendChar($ch) }
Send-KeyLines $srv @('first-line', $ss) 30000 $me
$out = Receive-Job $job -Wait -AutoRemoveJob
$srv.Dispose()
Check "lines arrive in order: $out" ("$out" -match 'GOT=first-line\\|second-line')
$t = $false; $s2 = New-KeyPipeServer '${name}-b' $me; try { Send-KeyLines $s2 @('x') 1500 $me } catch { $t = $_.Exception.Message -like '*did not collect*' } finally { $s2.Dispose() }
Check 'nobody connects => bounded failure' $t
# A client that is not the expected account gets nothing (here: the expected SID is SYSTEM, the client runs as this user).
$s3 = New-KeyPipeServer '${name}-c' $me
$j3 = Start-Job -ScriptBlock { param($lib, $n) . $lib; 'GOT=' + ((Receive-KeyLines $n 1 20000) -join '|') } -ArgumentList $env:PROOF_LIB, '${name}-c'
$refused = $false; try { Send-KeyLines $s3 @('must-not-arrive') 30000 'S-1-5-18' } catch { $refused = $_.Exception.Message -like '*not the worker*' } finally { $s3.Dispose() }
$o3 = Receive-Job $j3 -Wait -AutoRemoveJob
Check "wrong peer refused, nothing sent: $o3" ($refused -and "$o3" -notmatch 'must-not-arrive')
`);
});

test('worker task definition can be registered DISABLED (the password holder before any key is stored)', { skip: process.platform === 'win32' ? skip : 'ScheduledTasks module is Windows-only' }, () => {
  run(`
Check 'disabled' ((New-WorkerTaskDefinition 'C:/x/app' -Disabled).Settings.Enabled -eq $false)
Check 'default enabled' ((New-WorkerTaskDefinition 'C:/x/app').Settings.Enabled -eq $true)
`);
});
