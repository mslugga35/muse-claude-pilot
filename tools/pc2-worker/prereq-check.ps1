# READ-ONLY prerequisite check for install-safe.ps1 on the real machine (PC1 12-11, after the LogonType=Password surprise).
# Changes nothing, needs no keys, no admin. Run in a NORMAL PowerShell window as the owner:
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\pc2-worker\prereq-check.ps1 -Machine PC2 -StagedDir <dir> `
#     -ExpectRepoHash .. -ExpectDenyHash .. -ExpectDriftHash .. -ExpectCanonicalHash .. -ExpectFingerprint .. -ExpectCommit <sha>
# Prints one line per check (PASS / WARN / FAIL) and ends with PREREQS PASS or PREREQS FAIL.
param(
  [Parameter(Mandatory)][ValidateSet('PC1', 'PC2')][string]$Machine,
  [Parameter(Mandatory)][string]$StagedDir,
  [Parameter(Mandatory)][string]$ExpectRepoHash, [Parameter(Mandatory)][string]$ExpectDenyHash, [Parameter(Mandatory)][string]$ExpectDriftHash,
  [Parameter(Mandatory)][string]$ExpectCanonicalHash, [Parameter(Mandatory)][string]$ExpectFingerprint, [Parameter(Mandatory)][string]$ExpectCommit
)
$ErrorActionPreference = 'Continue'
$fails = 0; $warns = 0
function Out-Check([string]$Status, [string]$What) { if ($Status -eq 'FAIL') { $script:fails++ } elseif ($Status -eq 'WARN') { $script:warns++ }; Write-Host ("{0,-4} {1}" -f $Status, $What) }
function Sha([string]$p) { (Get-FileHash -Algorithm SHA256 -LiteralPath $p).Hash.ToLower() }
$task = "MuseOps-${Machine}Worker"; $user = "museops-$($Machine.ToLower())"

# 1. Code checkout
$root = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$head = (& git -C $root rev-parse HEAD 2>$null)
if ($ExpectCommit) { if ($head -eq $ExpectCommit) { Out-Check PASS "checkout at $head" } else { Out-Check FAIL "checkout is at $head, expected $ExpectCommit" } } else { Out-Check WARN "checkout at $head (no -ExpectCommit given)" }
$dirty = @(& git -C $root status --porcelain -- tools 2>$null)
if ($LASTEXITCODE -ne 0 -or -not $head) { Out-Check FAIL "git could not read the checkout at $root" }
if ($dirty.Count) { Out-Check FAIL "uncommitted changes under tools/: $($dirty -join '; ')" } else { Out-Check PASS 'no local changes under tools/' }

# 2. Staged files and their hashes (exactly what install-safe will be given)
foreach ($pair in @(@('repos.json', $ExpectRepoHash), @('repos-deny.json', $ExpectDenyHash), @('permissions-drift.mjs', $ExpectDriftHash), @('permissions-canonical.md', $ExpectCanonicalHash))) {
  $p = Join-Path $StagedDir $pair[0]
  if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { Out-Check FAIL "staged $($pair[0]) missing"; continue }
  $h = Sha $p
  if (-not $pair[1]) { Out-Check WARN "staged $($pair[0]) sha256 $h (no expected hash given)" } elseif ($h -eq $pair[1].ToLower()) { Out-Check PASS "staged $($pair[0]) hash matches" } else { Out-Check FAIL "staged $($pair[0]) is $h, expected $($pair[1])" }
}
foreach ($n in 'repos.json', 'repos-deny.json') {
  $p = Join-Path $StagedDir $n
  if (Test-Path -LiteralPath $p) { try { $c = @((Get-Content -Raw -LiteralPath $p | ConvertFrom-Json) | ForEach-Object { $_ }); Out-Check PASS "$n parses: $($c.Count) names" } catch { Out-Check FAIL "$n does not parse" } }
}

# 3. The owner's current task: what the rollback must restore
$t = Get-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction SilentlyContinue
if (-not $t) { Out-Check WARN "no task $task (a fresh install; rollback then has nothing to restore)" } else {
  $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $sid = try { ([Security.Principal.NTAccount]"$($t.Principal.UserId)").Translate([Security.Principal.SecurityIdentifier]).Value } catch { $null }
  if ($sid -eq $me) { Out-Check PASS "$task runs as you ($($t.Principal.UserId)): install-safe will show '(the OWNER)'" } else { Out-Check FAIL "$task runs as $($t.Principal.UserId) (SID $sid), not you ($me): install-safe would not export it" }
  $lt = "$($t.Principal.LogonType)"
  if ($lt -eq 'Password') { Out-Check PASS "LogonType Password: install-safe @ this commit asks for your Windows password once, checks it, and uses it only for a restore" }
  elseif ($lt -in 'Interactive', 'S4U', 'InteractiveOrPassword') { Out-Check PASS "LogonType $lt (restorable from XML)" } else { Out-Check WARN "LogonType $lt (unusual)" }
  try { $null = Get-ScheduledTaskInfo -TaskName $task -TaskPath '\' -ErrorAction Stop } catch { Out-Check FAIL "cannot read task info: $($_.Exception.Message)" }
  Out-Check PASS "state $($t.State), RunLevel $($t.Principal.RunLevel), last result 0x$('{0:X}' -f [long](Get-ScheduledTaskInfo -TaskName $task -TaskPath '\').LastTaskResult)"
  try { $x = Export-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction Stop; if ($x -match '<Task[\s>]') { Out-Check PASS 'task exports (rollback copy possible)' } else { Out-Check FAIL 'task export is empty' } } catch { Out-Check FAIL "task export failed: $($_.Exception.Message)" }
}

# 4. The owner worker's log: the rollback requires a fresh CHECK HERE after restarting your task
$ownerLog = Join-Path $env:LOCALAPPDATA 'muse-ops-worker\worker.log'
if (Test-Path -LiteralPath $ownerLog) {
  $age = (Get-Date) - (Get-Item -LiteralPath $ownerLog).LastWriteTime
  $last = @(Get-Content -LiteralPath $ownerLog -Tail 50 | Where-Object { $_ -match '"event":"CHECK"' }) | Select-Object -Last 1
  if ($last -and $age.TotalMinutes -lt 15) { Out-Check PASS "your worker writes CHECK lines to $ownerLog (last write $([int]$age.TotalMinutes) min ago)" } else { Out-Check FAIL "no recent CHECK in $ownerLog (last write $([int]$age.TotalMinutes) min ago): a rollback could only report UNCONFIRMED" }
} else { Out-Check FAIL "$ownerLog missing: a rollback could only report UNCONFIRMED" }

# 5. Leftovers from earlier attempts
$wu = Get-LocalUser -Name $user -ErrorAction SilentlyContinue
if ($wu) { Out-Check PASS "worker user $user exists (enabled=$($wu.Enabled)); the installer reuses it" } else { Out-Check PASS "no worker user $user yet (the installer creates it)" }
$base = Join-Path $env:ProgramData "MuseOps\$Machine"
Out-Check PASS "$base exists: $(Test-Path $base)"
$bak = Join-Path $env:LOCALAPPDATA 'muse-ops-worker\task-backups'
$n = @(Get-ChildItem -LiteralPath $bak -Filter 'before-identity-*.xml' -ErrorAction SilentlyContinue).Count
Out-Check PASS "older before-identity backups: $n (install-safe @ this commit never restores them; it uses its own export)"
$stale = @(Get-ScheduledTask -TaskName 'MuseOps-PwCheck-*' -ErrorAction SilentlyContinue) + @(Get-ScheduledTask -TaskName 'MuseOps-ZZTEST*' -ErrorAction SilentlyContinue)
if ($stale.Count) { Out-Check WARN "leftover helper tasks: $(@($stale | ForEach-Object TaskName) -join ', ')" } else { Out-Check PASS 'no leftover helper tasks' }

# 6. Tools the install and the rollback need
foreach ($c in 'node', 'gh', 'git') { $g = Get-Command $c -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1; if ($g) { Out-Check PASS "$c at $($g.Source)" } else { Out-Check FAIL "$c not found" } }
$npmExe = Join-Path $env:APPDATA 'npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe'; $nat = Join-Path $env:USERPROFILE '.local\bin\claude.exe'
if ((Test-Path $npmExe) -or (Test-Path $nat)) { Out-Check PASS "claude.exe found ($(if (Test-Path $npmExe) { 'npm' } else { 'native' }))" } else { Out-Check FAIL 'claude.exe not found (npm or native)' }
if ($PSVersionTable.PSVersion.Major -eq 5) { Out-Check PASS "Windows PowerShell $($PSVersionTable.PSVersion)" } else { Out-Check FAIL 'run this in Windows PowerShell 5.1 (powershell.exe)' }
$admins = @(Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction SilentlyContinue | ForEach-Object { "$($_.SID)" })
if ($admins -contains [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { Out-Check PASS 'you are in Administrators (the install runs elevated)' } else { Out-Check WARN 'could not confirm Administrators membership' }
foreach ($k in 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending', 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired') { if (Test-Path $k) { Out-Check WARN "a reboot is pending ($k)" } }
$free = [math]::Round((Get-PSDrive C).Free / 1GB, 1); if ($free -ge 5) { Out-Check PASS "C: free ${free} GB" } else { Out-Check WARN "C: free only ${free} GB" }

# 7. Bypass re-pin: the staged drift tool must print the fingerprint the install will require
$drift = Join-Path $StagedDir 'permissions-drift.mjs'
if ($ExpectFingerprint -and (Test-Path $drift)) {
  $out = & node $drift --print-pin 2>$null
  try { $fp = ($out | Out-String | ConvertFrom-Json).fingerprint } catch { $fp = $null }
  if ($fp -eq $ExpectFingerprint) { Out-Check PASS "staged drift tool prints fingerprint $fp (= expected)" } else { Out-Check FAIL "staged drift tool prints fingerprint '$fp', the install requires $ExpectFingerprint" }
}

Write-Host ''
if ($fails) { Write-Host "PREREQS FAIL ($fails fail, $warns warn)" -ForegroundColor Red; exit 1 } else { Write-Host "PREREQS PASS ($warns warn)" -ForegroundColor Green; exit 0 }
