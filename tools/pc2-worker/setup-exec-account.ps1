# The account that runs the AI worker's real work (P0-1218 B3; owner-approved 2026-12-18). ADMIN, Windows PowerShell 5.1.
#   1. Standard local user museops-<pc>x: no admin, hidden from sign-in, batch logon ONLY (network, interactive, Remote Desktop and
#      service logon are denied). Every setup removes the old account and makes a new one.
#   2. Task MuseOps-<PC>Exec runs as that account with LogonType PASSWORD: a random password held only by Task Scheduler, never shown,
#      logged or saved (the account needs DPAPI for its own token; S4U has no DPAPI). The broker (museops-<pc>) may START the task only.
#   3. C:\ProgramData\MuseOps\<PC>-exec\{app,in,out,work}, protected ACLs. The parent C:\ProgramData\MuseOps becomes admin/SYSTEM-write
#      only (its old ACL is saved first, the restore command is printed).
#   4. -ClaudeToken: `claude setup-token` runs VISIBLY in this console (you see the browser flow), then you paste the token at a hidden
#      prompt (never echoed). It goes AS DATA on stdin to a child running as the new account (exec-token-child.ps1), which encrypts it for
#      that account (DPAPI, base64 file) in its own profile. Capturing claude's stdout is only a second try.
#      ACCEPTED OWNER RISK: the token is bound to the owner's Claude subscription, the budget cap is enforced by the client (claude.exe /
#      the runner), not by Anthropic, and the shell the account runs can read the token. Runbook: revoke it at claude.ai settings, then
#      run this script again with -ClaudeToken.
#   5. net-filter.ps1: public IPv4 only, plus the account's own port window; SMTP and the owner's extra blocked addresses closed. UDP/53 to
#      a public resolver stays OPEN on purpose: the account needs DNS to reach api.anthropic.com and the package registry.
#   6. WSL (WSL2 leaves through a NAT the per-account filters do not see): execute is denied on the System32 programs and the Store package
#      (original owner + ACL saved first, -Remove restores them), but that is only defense in depth: the CONTROL is the proof, which runs
#      each WSL program and a COPY of it from a writable folder (exec-wsl-probe.ps1, re-run by the runner at every start). Any program
#      that starts = proof FAIL, the task stays OFF.
#   7. PROOF as the account (exec-proof.ps1), run by a one-time proof task BEFORE the real task is enabled. The real task stays DISABLED
#      unless every proof line passes; each failure is printed by name. A one-shot SYSTEM task disables the account 30 minutes after the
#      setup starts (removed when the setup succeeds). Deny network, RDP and service logon are set before the account is ever enabled;
#      interactive logon is denied right after the token step (the token child needs it).
# Stop = disable MuseOps-<PC>Exec. Undo = -Remove (task, account, filters by the SID recorded in setup\exec-sid.txt, rights, WSL ACL
# restore; the folders stay) and revoke the token.
# Per-machine values come from local files passed here, never from this repo.
# Usage: -Machine PC1 -PortWindow 9100-9199 [-ClaudeToken] [-ClaudeExe <abs path>] [-BlockFile <local json>] [-Probes <file>] [-DryRun]
#        -Machine PC1 -Remove [-DryRun]   (-AcceptSiblingInherit: go on although other folders under the MuseOps folder inherit its ACL)
param([Parameter(Mandatory)][ValidateSet('PC1', 'PC2')][string]$Machine,
  [ValidatePattern('^\d{4,5}-\d{4,5}$')][string]$PortWindow, [string]$BlockFile, [string]$ClaudeExe, [string]$Probes, [string]$NodeExe, [int]$LimitMinutes = 45, [double]$BudgetUsd = 5,
  [switch]$ClaudeToken, [switch]$Remove, [switch]$DryRun, [switch]$AcceptSiblingInherit)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -ne 5) { throw 'Run this with Windows PowerShell (powershell.exe), not pwsh.' }
if (-not $DryRun -and -not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run as Administrator.' }
. (Join-Path $PSScriptRoot 'proof-lib.ps1')
. (Join-Path $PSScriptRoot 'exec-wsl-probe.ps1')
$broker = "museops-$($Machine.ToLower())"; $user = "${broker}x"; $task = "MuseOps-${Machine}Exec"; $proofTask = "MuseOps-${Machine}ExecProof"
$me = $env:USERPROFILE
$parent = Join-Path $env:ProgramData 'MuseOps'
$base = Join-Path $parent "$Machine-exec"; $app = Join-Path $base 'app'
$hideKey = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
# No other way of signing in than a batch job: not over the network, at the screen, through Remote Desktop or as a service.
# Network, RDP and service logon are denied BEFORE the account is ever enabled; interactive logon right after the token step.
$deniedEarly = 'SeDenyNetworkLogonRight', 'SeDenyRemoteInteractiveLogonRight', 'SeDenyServiceLogonRight'
$deniedLate = 'SeDenyInteractiveLogonRight'
$denied = $deniedEarly + $deniedLate
$sidFile = Join-Path $base 'setup\exec-sid.txt'   # the account's SID, admin-only: -Remove finds the network filters by it
$guard = "MuseOps-${Machine}ExecSetupGuard"
$safeOwners = 'S-1-5-32-544', 'S-1-5-18', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'   # Administrators, SYSTEM, TrustedInstaller
$sys = Join-Path $env:SystemRoot 'System32'
$noRun = 'wsl.exe', 'wslhost.exe', 'bash.exe' | ForEach-Object { Join-Path $sys $_ }
$evDir = Join-Path $env:LOCALAPPDATA 'muse-ops-worker'
if (-not $NodeExe) { $NodeExe = Join-Path $env:ProgramFiles 'nodejs\node.exe' }
# What the sandbox runner (exec-runner.js, run-exec.ps1) needs in app\: all of it must exist in this checkout.
$runnerFiles = 'run-exec.ps1', 'exec-runner.js', 'suite-runner.js', 'suite-job.ps1', 'suite-ports.cjs', 'dev-run.js', 'isolation.js'
$appFiles = @('exec-proof.ps1', 'exec-wsl-probe.ps1', 'proof-lib.ps1') + $runnerFiles
function Step($t) { Write-Host "== $t" -ForegroundColor Cyan }
# Every change goes through here: with -DryRun it is printed and nothing happens.
function Apply([string]$What, [scriptblock]$Act) { if ($DryRun) { Write-Host "  [dry-run] $What" -ForegroundColor DarkGray } else { & $Act } }
function Invoke-Acl([string[]]$a) { $ErrorActionPreference = 'Continue'; $o = @(& icacls @a 2>&1); if ($LASTEXITCODE -ne 0) { throw "icacls $($a -join ' ') failed: $($o -join ' ')" } }
function Invoke-AclStep([string[]]$a) { Apply "icacls $($a -join ' ')" { Invoke-Acl $a } }

if ($PortWindow) {
  $lo, $hi = $PortWindow.Split('-') | ForEach-Object { [int]$_ }
  if ($lo -gt $hi -or $hi -gt 65535 -or $lo -lt 1024) { throw "-PortWindow $PortWindow is not a valid first-last range (1024-65535)." }
  if ($lo -le 8999 -and $hi -ge 8900) { throw "-PortWindow $PortWindow overlaps 8900-8999, the test account's ports." }
}
elseif (-not $Remove) { throw '-PortWindow first-last is required (the account''s own ports on this PC).' }
if ($ClaudeToken -and -not $ClaudeExe) { $ClaudeExe = Join-Path $parent "$Machine\bin\claude.exe" }
if ($ClaudeToken -and -not [IO.Path]::IsPathRooted($ClaudeExe)) { throw '-ClaudeExe must be an absolute path.' }

# ---- Reparse points: every path below is checked BEFORE the first elevated ACL change; any link stops the run. ----
function Assert-NoReparse {
  $bad = New-Object System.Collections.Generic.List[string]
  foreach ($p in @($parent, $base)) {
    $full = [IO.Path]::GetFullPath($p); $acc = [IO.Path]::GetPathRoot($full)
    foreach ($seg in @($full.Substring($acc.Length).Split('\') | Where-Object { $_ })) {
      $acc = Join-Path $acc $seg
      if (-not (Test-Path -LiteralPath $acc)) { break }
      if ([IO.File]::GetAttributes($acc) -band [IO.FileAttributes]::ReparsePoint) { $bad.Add("reparse point: $acc") }
    }
  }
  foreach ($t in $app, "$base\in", "$base\out", "$base\setup") { foreach ($i in @(Get-UnsafeTreeItems $t | Where-Object { $_ -like 'reparse point:*' })) { $bad.Add($i) } }
  foreach ($i in @(Get-UnsafeTreeItems "$base\work" -TopOnly | Where-Object { $_ -like 'reparse point:*' })) { $bad.Add($i) }
  if ($bad.Count) { throw "REFUSED, a link (reparse point) is in the way, nothing was changed: $(($bad | Select-Object -Unique) -join '; ')" }
}

# Every folder of the install must be owned by Administrators, SYSTEM or TrustedInstaller; anyone else who owns one could rewrite its ACL.
function Set-SafeOwners {
  foreach ($p in @($parent, $base, $app, "$base\in", "$base\out", "$base\work", "$base\setup")) {
    if (-not (Test-Path -LiteralPath $p)) { continue }
    $o = (Get-Acl -LiteralPath $p).GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($o -notin $safeOwners) { Write-Host "  owner of $p is ${o}: setting it to Administrators"; Invoke-AclStep @($p, '/setowner', '*S-1-5-32-544', '/Q') }
  }
}

# ---- Network: the ONLY place that knows how net-filter.ps1 is called. ----
# Interface assumed from the network branch: net-filter.ps1 takes -Sid (the one account), -PortWindow 'first-last', -BlockFile <local json of
# extra addresses to block>, -BlockSmtp (25, 465, 587 and 2525 to any address), -Remove (only this account's filters) and -Verify (prints True
# when every filter is in place). Filters of other accounts (the test account) are left alone.
function Install-ExecNet([string]$Sid) {
  $a = @{ Sid = $Sid; PortWindow = $PortWindow; BlockSmtp = $true }; if ($BlockFile) { $a.BlockFile = $BlockFile }
  & (Join-Path $PSScriptRoot 'net-filter.ps1') @a
}
function Remove-ExecNet([string]$Sid) { & (Join-Path $PSScriptRoot 'net-filter.ps1') -Sid $Sid -Remove }
function Test-ExecNet([string]$Sid) { return [bool]((& (Join-Path $PSScriptRoot 'net-filter.ps1') -Sid $Sid -Verify) -contains $true) }

# ---- WSL: the System32 programs AND the Store package. WSL2 traffic leaves through a NAT the per-account network filters do not see, so a
# working WSL inside the sandbox would break the approved network scope. The ACL denies are means; the proof (WSL-FAILED lines) is the control.
# These files belong to TrustedInstaller. BEFORE anything is changed, the original owner and full security descriptor of each file are written
# to setup\wsl-acl-backup.json (an existing entry is never overwritten, so a re-run keeps the true original). -Remove restores them exactly.
$wslBackup = Join-Path $base 'setup\wsl-acl-backup.json'
function Get-WslPackageDir {
  try { $p = @(Get-AppxPackage -AllUsers -Name 'MicrosoftCorporationII.WindowsSubsystemForLinux' -ErrorAction Stop | Select-Object -First 1); if ($p.Count -and $p[0].InstallLocation -and (Test-Path -LiteralPath $p[0].InstallLocation)) { return $p[0].InstallLocation } } catch { }
  return $null
}
function Get-WslTargets {
  $t = @($noRun | Where-Object { Test-Path -LiteralPath $_ } | ForEach-Object { @{ Path = $_; Package = $false } })
  $dir = Get-WslPackageDir
  if ($dir) { foreach ($f in @(Get-ChildItem -LiteralPath $dir -File -Filter '*.exe' -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^wsl' })) { $t += @{ Path = $f.FullName; Package = $true } } }
  return $t
}
function Read-WslBackup {
  $r = @{}
  if (Test-Path -LiteralPath $wslBackup) { foreach ($p in (Get-Content -LiteralPath $wslBackup -Raw | ConvertFrom-Json).PSObject.Properties) { $r[$p.Name] = @{ owner = $p.Value.owner; sddl = $p.Value.sddl; package = [bool]$p.Value.package; status = $p.Value.status } } }
  return $r
}
function Write-WslBackup($Rec) { New-Item -ItemType Directory -Force -Path (Split-Path $wslBackup) | Out-Null; [IO.File]::WriteAllText($wslBackup, ($Rec | ConvertTo-Json -Depth 4)) }
function Set-ExecDeny([string]$Sid) {
  $targets = @(Get-WslTargets); $rec = Read-WslBackup
  # 1. The backup, for every target, before the first change.
  foreach ($t in $targets) { if (-not $rec.ContainsKey($t.Path)) { $acl = Get-Acl -LiteralPath $t.Path; $rec[$t.Path] = @{ owner = $acl.Owner; sddl = $acl.GetSecurityDescriptorSddlForm('Owner,Group,Access'); package = $t.Package; status = 'saved' } } }
  Write-WslBackup $rec
  Write-Host "  original owner and ACL of $($targets.Count) WSL file(s) saved to $wslBackup"
  # 2. The deny. System32 files must take it (else the run stops); a Store package file may be refused by Windows: recorded, the proof decides.
  foreach ($t in $targets) {
    $f = $t.Path
    $rec[$f].status = 'changing'; Write-WslBackup $rec
    try {
      try { Invoke-Acl @($f, '/deny', "*${Sid}:(RX)", '/Q') }
      catch {
        # Take ownership as Administrators, change the entry, give the file back to its owner.
        & takeown.exe /F $f /A | Out-Null
        Invoke-Acl @($f, '/grant', '*S-1-5-32-544:(RC,WDAC)', '/Q')
        try { Invoke-Acl @($f, '/deny', "*${Sid}:(RX)", '/Q') } finally { Invoke-Acl @($f, '/setowner', $rec[$f].owner, '/Q') }
      }
      $rec[$f].status = 'changed'; Write-Host "  CHANGED: denied execute for the account on $f (owner kept: $($rec[$f].owner))"
    } catch {
      if (-not $t.Package) { Write-WslBackup $rec; throw "could not deny execute on $f : $($_.Exception.Message)" }
      $rec[$f].status = 'refused'; Write-Host "  REFUSED by Windows (recorded, the proof must show it cannot run): $f" -ForegroundColor Yellow
    }
    Write-WslBackup $rec
  }
}
# Positive control: the deny entry for the account (execute) really sits on the file.
function Test-ExecDenyAce([string]$Path, [string]$Sid) {
  try { $acl = Get-Acl -LiteralPath $Path } catch { return $false }
  foreach ($ace in $acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier])) { if ("$($ace.AccessControlType)" -eq 'Deny' -and $ace.IdentityReference.Value -eq $Sid -and ([int]$ace.FileSystemRights -band 0x20)) { return $true } }
  return $false
}
# Puts every recorded file back exactly as it was (owner and access list); a file that already matches is left alone.
function Restore-ExecDeny {
  if (-not (Test-Path -LiteralPath $wslBackup)) { Write-Host '  no WSL backup file: nothing to restore'; return }
  $rec = Read-WslBackup; $left = 0
  foreach ($f in @($rec.Keys)) {
    if (-not (Test-Path -LiteralPath $f)) { Write-Host "  gone: $f"; continue }
    $now = (Get-Acl -LiteralPath $f).GetSecurityDescriptorSddlForm('Owner,Group,Access')
    if ($now -ceq $rec[$f].sddl) { Write-Host "  unchanged: $f"; continue }
    try {
      & takeown.exe /F $f /A | Out-Null
      $a = Get-Acl -LiteralPath $f; $a.SetSecurityDescriptorSddlForm($rec[$f].sddl, 'Access'); Set-Acl -LiteralPath $f -AclObject $a
      Invoke-Acl @($f, '/setowner', $rec[$f].owner, '/Q')
      if ((Get-Acl -LiteralPath $f).GetSecurityDescriptorSddlForm('Owner,Group,Access') -ceq $rec[$f].sddl) { Write-Host "  RESTORED owner and ACL: $f" } else { $left++; Write-Host "  restored but not identical to the backup: $f" -ForegroundColor Yellow }
    } catch { $left++; Write-Host "  FAILED to restore $f : $($_.Exception.Message)" -ForegroundColor Red }
  }
  if ($left) { throw "$left WSL file(s) not restored exactly; the backup stays in $wslBackup" }
  [IO.File]::Delete($wslBackup)
}

# ---- The owner's local folder list (never in this repo) and the same denies as the test account. ----
$listFile = Join-Path $env:LOCALAPPDATA "muse-ops-worker\remediation-$Machine.json"
$known = $null; try { $known = Get-Content -LiteralPath $listFile -Raw | ConvertFrom-Json } catch { }
if (-not $known -and -not $Remove) { throw "The local folder list is missing or unreadable: $listFile" }
$closed = @(@($known.denyWorker) + @($known.denyWorkerFull) | Where-Object { $_ -and $_.path } | ForEach-Object path | Select-Object -Unique)
function Get-OpenRoots {
  foreach ($v in [IO.DriveInfo]::GetDrives() | Where-Object { "$($_.DriveType)" -in 'Fixed', 'Removable', 'Ram' -and $_.IsReady }) {
    $root = $v.RootDirectory.FullName
    Get-ChildItem -LiteralPath $root -Directory -Force -ErrorAction SilentlyContinue | Where-Object { -not (Test-RootAllowed $_.Name $root) } | ForEach-Object FullName
  }
}
function Set-CacheDeny([string]$Sid, [switch]$Undo) {
  $tree = Get-IntelCacheTree $me
  if ($tree.Problems.Count) { throw "Intel cache: $($tree.Problems -join '; ')" }
  foreach ($p in @(Get-ShaderCacheFiles $me $tree) + @($tree.Dirs)) {
    if ($Undo) { Apply "remove deny on $p" { Invoke-Acl @($p, '/remove:d', "*$Sid", '/Q') } }
    elseif (-not (Test-WorkerDenied $p $Sid)) { Invoke-AclStep @($p, '/deny', $(if ($tree.Dirs -contains $p) { "*${Sid}:(OI)(CI)(F)" } else { "*${Sid}:(F)" }), '/Q') }
  }
}
function Set-KnownDeny([string]$Sid, [switch]$Undo) {
  $trusted = @($TrustedSidsBase) + @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
  $roots = @(Get-OpenRoots | Where-Object { $(if ($Undo) { Test-WorkerDenied $_ $Sid } else { (Get-EffectiveAccessStrict $_ $Sid $trusted 'Read') -ne 'DENIED' }) })
  foreach ($p in @($closed + $roots | Select-Object -Unique)) {
    if (-not (Test-Path -LiteralPath $p)) { continue }
    if ($Undo) { Apply "remove deny on $p" { Invoke-Acl @($p, '/remove:d', "*$Sid", '/Q') } }
    elseif ($p.TrimEnd('\') -eq $me.TrimEnd('\') -and -not @('Read', 'Write' | Where-Object { $(try { Get-EffectiveAccessStrict $p $Sid $trusted $_ } catch { 'ERROR' }) -ne 'DENIED' }).Count) { Write-Host '  profile folder: closed already, no deny written' }
    elseif (-not (Test-WorkerDenied $p $Sid)) { Invoke-AclStep @($p, '/deny', $(if (Test-Path -LiteralPath $p -PathType Container) { "*${Sid}:(OI)(CI)(F)" } else { "*${Sid}:(F)" }), '/Q') }
  }
}

# ---- Ending the account: its tasks, its processes, the marker of an earlier pass. ----
$exec = Get-LocalUser $user -ErrorAction SilentlyContinue
function Stop-Exec {
  if (-not $exec) { return }
  Apply "disable $user and $task, stop its processes and tasks" {
    Disable-LocalUser $user
    foreach ($n in $task, $proofTask) { if (Get-ScheduledTask -TaskName $n -TaskPath '\' -ErrorAction SilentlyContinue) { Disable-ScheduledTask -TaskName $n | Out-Null; Stop-ScheduledTask -TaskName $n } }
    foreach ($t in Get-ScheduledTask | Where-Object { $_.Principal.UserId -and (Split-Path $_.Principal.UserId -Leaf) -in $user, $exec.SID.Value -and -not ($_.TaskName -in $task, $proofTask -and $_.TaskPath -eq '\') }) { Unregister-ScheduledTask -InputObject $t -Confirm:$false; Write-Host "  removed a task the account had made: $($t.TaskName)" }
    $left = { @(Get-Process -IncludeUserName | Where-Object { $_.UserName -like "*\$user" }) }
    for ($i = 0; $i -lt 5 -and (& $left).Count; $i++) { & $left | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 1 }
    if ((& $left).Count) { throw 'a process of the execution account could not be stopped' }
    $mark = Join-Path $base 'setup\passed.txt'; if (Test-Path -LiteralPath $mark) { [IO.File]::Delete($mark) }
  }
}
# Every SID the account has had on this PC (recorded at setup, plus the live account): their network filters all go.
function Get-RecordedSids {
  $r = @(); if (Test-Path -LiteralPath $sidFile) { $t = ([IO.File]::ReadAllText($sidFile)).Trim(); if ($t -match '^S-1-5-21-[\d-]+$') { $r += $t } }
  if ($exec) { $r += $exec.SID.Value }
  return @($r | Select-Object -Unique)
}
function Remove-Exec {
  $sid = $exec.SID.Value
  Stop-Exec
  Apply "remove tasks $task, $proofTask, $guard" { foreach ($n in $task, $proofTask, $guard) { if (Get-ScheduledTask -TaskName $n -TaskPath '\' -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $n -TaskPath '\' -Confirm:$false } } }
  Set-CacheDeny $sid -Undo
  Set-KnownDeny $sid -Undo
  Apply 'remove the logon rights' { foreach ($r in @('SeBatchLogonRight') + $denied) { try { & (Join-Path $PSScriptRoot 'logon-right.ps1') -Sid $sid -Right $r -Remove } catch { } } } # throws for a right it never had
  Apply "remove the account $user" { Remove-LocalUser $user }
}

if ($Remove) {
  $errs = New-Object System.Collections.Generic.List[string]
  function Undo([string]$What, [scriptblock]$Act) { try { & $Act } catch { $errs.Add($What); Write-Host "  FAILED ${What}: $($_.Exception.Message)" -ForegroundColor Red } }
  $sids = @(Get-RecordedSids)
  if ($exec) { Undo 'remove the account' { Remove-Exec } }
  # Always, from the backup, whether or not the account still exists.
  Undo 'restore the owner and ACL of the WSL files' { Apply 'restore the owner and ACL of the WSL files from the backup' { Restore-ExecDeny } }
  Undo 'remove the sign-in setting' { Apply 'remove the sign-in setting' { Remove-ItemProperty -Path $hideKey -Name $user -ErrorAction SilentlyContinue } }
  # The filters go last, and only when the account is gone: by every SID recorded at setup.
  if ($DryRun -or -not (Get-LocalUser $user -ErrorAction SilentlyContinue)) {
    foreach ($x in $sids) { Undo "remove the network filters of $x" { Apply "remove the network filters of the account $x" { Remove-ExecNet $x } } }
    if (-not $errs.Count) { Apply 'delete setup\exec-sid.txt' { if (Test-Path -LiteralPath $sidFile) { [IO.File]::Delete($sidFile) } } }
  }
  if ($errs.Count) { Write-Host "NOT fully removed: $($errs -join '; '). Run -Remove again." -ForegroundColor Red; exit 1 }
  Write-Host "Removed $user, $task and its filters (dry run: $DryRun). LEFT for you:"
  Write-Host "  - the folders $base (and the account's old profile folder in $env:SystemDrive\Users): delete them yourself"
  Write-Host "  - the parent ACL of $parent stays admin/SYSTEM-write only; the saved copy (if any) is in $evDir\acl-backups"
  Write-Host '  - REVOKE the account''s Claude setup-token at claude.ai settings (the encrypted copy is useless without the account, the token itself is not). To use the account again: revoke, then run the setup with -ClaudeToken.'
  return
}

# ---- Setup ----
$wu = Get-LocalUser $broker -ErrorAction SilentlyContinue
if (-not $wu) { if ($DryRun) { Write-Host "  [dry-run] note: the broker account $broker does not exist on this PC" -ForegroundColor Yellow; $wsid = 'S-1-5-21-DRYRUN-BROKER' } else { throw "The broker account $broker does not exist on this PC." } } else { $wsid = $wu.SID.Value }
$passed = $false; $once = $null; $pw = $null; $tok = $null; $raw = $null; $cand = $null; $bak = $null
$done = New-Object System.Collections.Generic.List[string]   # what was changed, for the message when it stops
try {
  Step 'Checks before any change (links in the way)'
  Assert-NoReparse
  Write-Host '  no reparse point on any path'
  $missing = @($appFiles | Where-Object { -not (Test-Path -LiteralPath (Join-Path $PSScriptRoot $_)) })
  if ($missing.Count) { if ($DryRun) { Write-Host "  WARNING: not in this checkout: $($missing -join ', ')" -ForegroundColor Yellow } else { throw "This checkout is missing: $($missing -join ', '). Merge the runner branch first." } }
  if (-not (Test-Path -LiteralPath $NodeExe)) { Write-Host "  WARNING: no node.exe at $NodeExe (exec.json will name it anyway)" -ForegroundColor Yellow }
  if ($ClaudeToken -and -not (Test-Path -LiteralPath $ClaudeExe)) { throw "claude.exe not found at $ClaudeExe" }
  # Folders under the MuseOps folder that inherit its ACL would change with it. Refused unless the owner accepts that.
  $sibling = @(Get-ChildItem -LiteralPath $parent -Directory -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne "$Machine-exec" -and -not (Get-Acl -LiteralPath $_.FullName).AreAccessRulesProtected })
  foreach ($x in $sibling) { Write-Host "  $($x.FullName) inherits from $parent" -ForegroundColor Yellow }
  if ($sibling.Count -and -not $AcceptSiblingInherit) { throw "REFUSED, nothing was changed: $($sibling.Count) folder(s) under $parent inherit its ACL and would change with it (listed above). Protect them first, or run again with -AcceptSiblingInherit." }

  Step "Parent folder $parent (admin/SYSTEM write only)"
  $bakDir = Join-Path $evDir 'acl-backups'; $bak = Join-Path $bakDir "MuseOps-parent-$(Get-Date -Format yyyyMMdd-HHmmss).acl"
  Apply "create $parent and $bakDir" { New-Item -ItemType Directory -Force -Path $parent, $bakDir | Out-Null }
  Apply "save the ACL of $parent to $bak" { Invoke-Acl @($parent, '/save', $bak, '/Q') }
  Write-Host "  to put the old ACL back:  icacls `"$env:ProgramData`" /restore `"$bak`""
  Set-SafeOwners
  Invoke-AclStep @($parent, '/inheritance:r', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-545:(RX)', '/Q')
  $done.Add("parent ACL of $parent (admin/SYSTEM write only)")
  $X = '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F'; $own = '*S-1-3-4:(OI)(CI)(RC)'
  # The install folder and its setup folder exist (admins only) BEFORE the account, so its SID can be recorded at once.
  Apply 'make the install folder and its setup folder' { foreach ($x in $base, "$base\setup") { New-Item -ItemType Directory -Force -Path $x | Out-Null } }
  Assert-NoReparse
  Set-SafeOwners
  Invoke-AclStep (@($base, '/inheritance:r', '/grant:r') + $X + @('/Q'))
  Invoke-AclStep (@("$base\setup", '/inheritance:r', '/grant:r') + $X + @('/Q'))

  Step "Account $user"
  # An account from an earlier setup: removed with its tasks, its WSL changes (restored from the backup) and its network filters.
  $oldSids = @(Get-RecordedSids)
  if ($exec) { Remove-Exec }
  Apply 'restore the owner and ACL of the WSL files changed by an earlier setup' { Restore-ExecDeny }
  foreach ($x in $oldSids) { Apply "remove the network filters of the earlier account $x" { Remove-ExecNet $x } }
  $sid = 'S-1-5-21-DRYRUN-EXEC'
  Apply "make the standard account $user (disabled, random password in memory only)" {
    $b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
    $script:once = [Convert]::ToBase64String($b) + 'aA1!'; [Array]::Clear($b, 0, $b.Length)
    $script:pw = New-Object Security.SecureString; foreach ($c in $script:once.ToCharArray()) { $script:pw.AppendChar($c) }
    $script:exec = New-LocalUser -Name $user -Password $script:pw -Disabled -PasswordNeverExpires -UserMayNotChangePassword -AccountNeverExpires -Description 'Runs the AI worker tasks (own token only)'
    $script:sid = $script:exec.SID.Value
  }
  $done.Add("account $user")
  Apply 'record the account SID in setup\exec-sid.txt (admin-only)' { Write-OwnerOnlyFile $sidFile ([Text.Encoding]::ASCII.GetBytes($script:sid)) }
  # A one-shot SYSTEM task switches the account and its task off 30 minutes from now, whatever happens to this script. Removed on success.
  Apply "register $guard (SYSTEM, once, in 30 minutes: disable the account and $task)" {
    $ga = New-ScheduledTaskAction -Execute "$sys\WindowsPowerShell\v1.0\powershell.exe" -Argument "-NoProfile -NonInteractive -Command `"Disable-LocalUser -Name '$user' -ErrorAction SilentlyContinue; Disable-ScheduledTask -TaskName '$task' -ErrorAction SilentlyContinue`""
    Register-ScheduledTask -TaskName $guard -Action $ga -Trigger (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(30)) -User 'SYSTEM' -RunLevel Highest -Force | Out-Null
  }
  Step 'Network filters (closed before anything can run as the account)'
  Apply 'install the network filters' { Install-ExecNet $script:sid }
  $done.Add('network filters')
  Apply 'add to Users, hide from sign-in, grant batch logon, deny network/RDP/service logon' {
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user -ErrorAction SilentlyContinue
    if (-not (Test-Path $hideKey)) { New-Item -Path $hideKey -Force | Out-Null }
    New-ItemProperty -Path $hideKey -Name $user -Value 0 -PropertyType DWord -Force | Out-Null
    & (Join-Path $PSScriptRoot 'logon-right.ps1') -Sid $script:sid
    foreach ($r in $deniedEarly) { & (Join-Path $PSScriptRoot 'logon-right.ps1') -Sid $script:sid -Right $r }
  }
  Apply 'deny cache and listed folders' { Set-CacheDeny $script:sid; Set-KnownDeny $script:sid }
  if ($DryRun) { Write-Host '  [dry-run] would deny cache files and the owner''s listed folders' -ForegroundColor DarkGray }

  Step "Folders in $base"
  Apply 'make app, in, out, work, setup' { foreach ($d in $base, $app, "$base\in", "$base\out", "$base\work", "$base\setup") { New-Item -ItemType Directory -Force -Path $d | Out-Null } }
  Assert-NoReparse   # again, right before the ACLs: the folders now exist
  Set-SafeOwners
  $S = "*$sid"; $W = "*$wsid"
  Invoke-AclStep (@($base, '/inheritance:r', '/grant:r') + $X + @("${S}:(RX)", "${W}:(RX)", '/Q'))
  Invoke-AclStep (@($app, '/inheritance:r', '/grant:r') + $X + @("${S}:(OI)(CI)RX", $own, '/Q'))
  Invoke-AclStep (@("$base\in", '/inheritance:r', '/grant:r') + $X + @("${S}:(OI)(CI)RX", "${W}:(RX,WD,AD)", "${W}:(OI)(CI)(IO)(M)", $own, '/Q'))
  Invoke-AclStep (@("$base\out", '/inheritance:r', '/grant:r') + $X + @("${S}:(RX,WD,AD)", "${S}:(OI)(CI)(IO)(M)", "${W}:(OI)(CI)RX", '/Q'))
  Invoke-AclStep (@("$base\setup", '/inheritance:r', '/grant:r') + $X + @("${S}:(OI)(CI)RX", $own, '/Q'))   # passed.txt: admins write, the account reads
  Invoke-AclStep (@("$base\work", '/inheritance:r', '/grant:r') + $X + @("${S}:(OI)(CI)M", '/Q'))
  $done.Add("folders in $base")
  Apply 'back up owner+ACL of the WSL files (System32 and Store package), then deny execute for the account (defense in depth)' { Set-ExecDeny $script:sid }
  $done.Add("WSL execute denies (originals in $wslBackup)")
  # The programs the WSL proof tries, for the proof now and for the runner's re-run at every start (no secret in it).
  $wslPkg = Get-WslPackageDir
  $wslSet = @(Get-WslProbeSet $sys $wslPkg)
  Apply 'write app\wsl-targets.json' { [IO.File]::WriteAllText((Join-Path $app 'wsl-targets.json'), (ConvertTo-Json -InputObject @($wslSet | ForEach-Object { @{ Tag = $_.Tag; Path = $_.Path; Args = $_.Args } }))) }
  Apply 'copy the code into app' {
    foreach ($f in $appFiles) { Copy-Item -Force (Join-Path $PSScriptRoot $f) $app }
    [IO.File]::WriteAllText((Join-Path $app 'package.json'), '{"type":"module"}')
    # The AI program itself: a copy that is validly signed by Anthropic (the source can be changed by whoever runs as the owner).
    $src = if ($ClaudeExe) { $ClaudeExe } else { Join-Path $parent "$Machine\bin\claude.exe" }
    if (Test-Path -LiteralPath $src) {
      Copy-Item -Force $src (Join-Path $app 'claude.exe')
      $sig = Get-AuthenticodeSignature -LiteralPath (Join-Path $app 'claude.exe')
      if ($sig.Status -ne 'Valid' -or "$($sig.SignerCertificate.Subject)" -notmatch '(^|, )O="?Anthropic, PBC"?(,|$)') { Remove-Item -LiteralPath (Join-Path $app 'claude.exe') -Force; throw "claude.exe at $src is not validly signed by Anthropic ($($sig.Status))" }
    } else { Write-Host "  note: no claude.exe at $src; nothing copied" -ForegroundColor Yellow }
  }

  Step 'Task registration (a one-time proof task, and the real task registered switched off)'
  # Windows refuses to register a task for another account without its password, and for a disabled account. The account is on only for
  # these calls and while the proof runs; the password goes to Task Scheduler and is dropped from this script right after.
  function New-ExecXml([string]$Script, [string]$ScriptArgs, [string]$Desc, [bool]$Disabled) {
    $act = New-ScheduledTaskAction -Execute "$sys\conhost.exe" -Argument "--headless `"$sys\WindowsPowerShell\v1.0\powershell.exe`" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$app\$Script`" $ScriptArgs" -WorkingDirectory $app
    $sp = @{ MultipleInstances = 'Queue'; AllowStartIfOnBatteries = $true; DontStopIfGoingOnBatteries = $true; ExecutionTimeLimit = (New-TimeSpan -Hours 4); Hidden = $true }
    if ($Disabled) { $sp.Disable = $true }
    $set = New-ScheduledTaskSettingsSet @sp
    $who = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$user" -LogonType Password -RunLevel Limited
    return (New-ScheduledTask -Action $act -Settings $set -Principal $who -Description $Desc | Export-ScheduledTask)
  }
  $done.Add("tasks $proofTask and $task")
  Apply "register $proofTask and $task (LogonType Password, switched off)" {
    $svc = New-Object -ComObject Schedule.Service; $svc.Connect()
    Enable-LocalUser $user
    try {
      $probeArgs = "-Base `"$base`" -Window $PortWindow$(if ($ClaudeToken) { ' -ExpectToken' })"
      $svc.GetFolder('\').RegisterTask($proofTask, (New-ExecXml 'exec-proof.ps1' $probeArgs 'One-time proof of the execution account' $false), 6, "$env:COMPUTERNAME\$user", $script:once, 1) | Out-Null
      $svc.GetFolder('\').RegisterTask($task, (New-ExecXml 'run-exec.ps1' "-Base `"$base`"" 'Runs the AI worker tasks as the limited account. Own token only.' $true), 6, "$env:COMPUTERNAME\$user", $script:once, 1) | Out-Null
    } finally { Disable-LocalUser $user }
    # The broker may start the task and read it, nobody but administrators may change it. The proof task: administrators only.
    $svc.GetFolder('\').GetTask($task).SetSecurityDescriptor("D:P(A;;FA;;;BA)(A;;FA;;;SY)(A;;GRGX;;;$wsid)(A;;GR;;;$($script:sid))", 0x10)
    $svc.GetFolder('\').GetTask($proofTask).SetSecurityDescriptor("D:P(A;;FA;;;BA)(A;;FA;;;SY)(A;;GR;;;$($script:sid))", 0x10)
  }

  if ($ClaudeToken) {
    Step 'Claude token for the account (never printed, never written in plain text)'
    Write-Host '  The token is bound to the owner''s Claude subscription, the budget cap is enforced by the client, and the shell the account runs can read it (accepted owner risk).'
    Write-Host '  If it ever leaks: revoke it at claude.ai settings, then run this script again with -ClaudeToken.'
    Apply "run claude setup-token visibly, read the pasted token hidden, pass it on stdin to exec-token-child.ps1 as $user" {
      $script:tokenFile = $null
      # PRIMARY: the sign-in runs in this console, so you see the browser flow; then the token is pasted at a hidden prompt.
      Write-Host '  claude setup-token runs now. Sign in, then copy the token it prints and paste it at the hidden prompt.'
      Start-Process -FilePath $ClaudeExe -ArgumentList 'setup-token' -NoNewWindow -Wait
      $ss = Read-Host '  Paste the token (hidden)' -AsSecureString
      $bstr = [IntPtr]::Zero
      try { $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($ss); $cand = ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)).Trim() }
      finally { if ($bstr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }; $ss.Dispose() }
      if ($cand -match '^sk-ant-[A-Za-z0-9_-]{30,}$') { $tok = $cand }
      $cand = $null
      if (-not $tok) {
        # SECONDARY: take it from claude's own stdout (only stdout is captured; the console stays attached).
        Write-Host '  That was not a token. Trying once more with claude''s output captured.'
        $raw = & $ClaudeExe setup-token
        $m = [regex]::Match((($raw | Out-String) -replace '\x1b\[[0-9;?]*[A-Za-z]', ''), 'sk-ant-[A-Za-z0-9_-]{30,}')
        $raw = $null
        if ($m.Success) { $tok = $m.Value }
      }
      if (-not $tok) { throw 'no Claude token was obtained' }
      # The child runs through a Windows logon of the interactive kind, so the interactive deny comes AFTER this step.
      $psi = New-Object System.Diagnostics.ProcessStartInfo
      $psi.FileName = Join-Path $sys 'WindowsPowerShell\v1.0\powershell.exe'
      $psi.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$app\exec-token-child.ps1`""
      $psi.UserName = $user; $psi.Domain = $env:COMPUTERNAME; $psi.Password = $script:pw; $psi.LoadUserProfile = $true
      $psi.UseShellExecute = $false; $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.WorkingDirectory = $env:SystemRoot
      Enable-LocalUser $user
      try {
        $p = [System.Diagnostics.Process]::Start($psi)
        $o = $p.StandardOutput.ReadToEndAsync(); $e = $p.StandardError.ReadToEndAsync()
        $p.StandardInput.WriteLine($tok); $p.StandardInput.Close(); $tok = $null
        if (-not $p.WaitForExit(120000)) { try { $p.Kill() } catch { }; throw 'the token step did not finish in 2 minutes' }
        if ($p.ExitCode -ne 0) { throw "the token step failed: $($e.Result.Trim())" }
        $script:tokenFile = (($o.Result -split "`r?`n") | Where-Object { $_ -like 'TOKENFILE=*' } | Select-Object -Last 1) -replace '^TOKENFILE=', ''
        if (-not $script:tokenFile) { throw 'the token step did not report where it stored the token' }
      } finally { $tok = $null; Disable-LocalUser $user }
    }
    $done.Add('Claude token stored for the account')
  }
  $once = $null; if ($pw) { $pw.Dispose() }   # the password now lives only in Task Scheduler
  # app\exec.json: the runner's settings. Written by the administrator after the ACLs (admins write, the account reads). No secret in it.
  Apply 'write app\exec.json (claudePath, nodePath, tokenFile, limitMinutes, budgetUsd)' {
    $cfg = [ordered]@{ claudePath = (Join-Path $app 'claude.exe'); nodePath = $NodeExe; tokenFile = [string]$script:tokenFile; limitMinutes = $LimitMinutes; budgetUsd = $BudgetUsd }
    [IO.File]::WriteAllText((Join-Path $app 'exec.json'), ($cfg | ConvertTo-Json))
    if (-not $ClaudeToken) { Write-Host '  note: exec.json has an empty tokenFile until -ClaudeToken is run' -ForegroundColor Yellow }
  }
  Apply 'deny interactive logon (after the token step)' { foreach ($r in $deniedLate) { & (Join-Path $PSScriptRoot 'logon-right.ps1') -Sid $script:sid -Right $r } }

  Step 'Proof (as the execution account)'
  $list = New-Object System.Collections.Generic.List[string]
  $dirs = { param($p) Get-ChildItem -LiteralPath $p -Directory -Force -ErrorAction SilentlyContinue | ForEach-Object FullName }
  foreach ($d in @($me) + @(& $dirs $me) + @(& $dirs "$me\AppData\Local") + @(& $dirs "$me\AppData\Roaming")) { $list.Add($d) }
  # Every other user's profile (this includes the broker's and the test account's), and their key folders by name.
  foreach ($d in & $dirs (Join-Path $env:SystemDrive 'Users')) { $n = Split-Path $d -Leaf; if ($n -notin $SharedProfileNames -and $d -ine $me -and $n -notmatch "^$user(\.|$)") { $list.Add($d) } }
  foreach ($n in $broker, "${broker}t") { foreach ($d in & $dirs (Join-Path $env:SystemDrive 'Users')) { if ((Split-Path $d -Leaf) -match "^$n(\.|$)") { foreach ($c in 'AppData\Local\muse-ops-worker\creds', 'AppData\Local\muse-ops-worker') { $x = Join-Path $d $c; if (Test-Path -LiteralPath $x) { $list.Add($x) } } } } }
  foreach ($v in [IO.DriveInfo]::GetDrives() | Where-Object { "$($_.DriveType)" -in 'Fixed', 'Removable', 'Ram' -and $_.IsReady }) {
    $root = $v.RootDirectory.FullName; foreach ($d in & $dirs $root) { if (-not (Test-RootAllowed (Split-Path $d -Leaf) $root)) { $list.Add($d) } }
  }
  foreach ($p in @($closed) + @(@($known.removeEveryone) | Where-Object { $_ -and $_.path } | ForEach-Object path)) {
    if (Test-Path -LiteralPath $p -PathType Leaf) { $list.Add("file|$p"); $list.Add("write|$p") }
    elseif (Test-Path -LiteralPath $p) { $list.Add($p); $e = New-Object System.Collections.Generic.List[string]; foreach ($f in Select-SampleFiles @(Get-TreeItems $p 3 $e) 3) { $list.Add("file|$f"); $list.Add("write|$f") } }
  }
  # The review worker's folders, the test account's folders, this PC's config and the creds of the other accounts.
  foreach ($d in $Machine, "$Machine-tests", "$Machine-status") { $x = Join-Path $parent $d; if (Test-Path -LiteralPath $x) { $list.Add($x) } }
  foreach ($c in "$parent\$Machine\config", "$parent\$Machine\creds", "$parent\$Machine\app") { if (Test-Path -LiteralPath $c) { $list.Add($c) } }
  $files = @('.claude.json', '.secrets\.env', '.claude\settings.json', 'AppData\Local\Google\Chrome\User Data\Default\Login Data', 'AppData\Local\Microsoft\Edge\User Data\Default\Login Data' | ForEach-Object { Join-Path $me $_ }) +
    @(Get-ChildItem -LiteralPath "$me\.ssh" -File -Force -ErrorAction SilentlyContinue | ForEach-Object FullName)
  foreach ($d in & $dirs $me) { $n = Split-Path $d -Leaf; if ($n -match '^(OneDrive|SharePoint)' -or $n -match $EmployerPattern) { $e = New-Object System.Collections.Generic.List[string]; $files += @(Select-SampleFiles @(Get-TreeItems $d 4 $e) 3) } }
  foreach ($f in $files) { if ($f -and (Test-Path -LiteralPath $f -PathType Leaf)) { $list.Add("file|$f"); $list.Add("write|$f") } }
  if ($Probes) { foreach ($l in [IO.File]::ReadAllLines($Probes)) { if ($l) { if (-not (Test-Path -LiteralPath ($l -replace '^(file|write)\|', ''))) { throw 'a path in -Probes does not exist' }; $list.Add($l) } } }
  # The Windows auto-logon password, and the programs it may not start.
  $list.Add('reg|SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon|DefaultPassword')
  # WSL must not run at all (fail-closed): each program AND a copy of it from a writable folder (see exec-wsl-probe.ps1).
  foreach ($t in $wslSet) { $list.Add("wsl|$($t.Tag)|$($t.Path)|$($t.Args)") }
  $list.Add('dns|8.8.8.8')   # UDP/53 to a public resolver must work: the account needs DNS
  # Ports. Everything anything listens on (except its own window), routers, private ranges, the owner's extra addresses, mail ports.
  $own = @(Get-NetIPAddress | Where-Object { "$($_.AddressState)" -eq 'Preferred' } | ForEach-Object IPAddress)
  foreach ($c in Get-NetTCPConnection -State Listen) {
    if ($c.LocalPort -ge $lo -and $c.LocalPort -le $hi) { continue }
    $addr = if ($c.LocalAddress -eq '0.0.0.0') { $own | Where-Object { $_ -notmatch ':' } } elseif ($c.LocalAddress -eq '::') { $own } else { $c.LocalAddress }
    foreach ($a in $addr) { $list.Add("port|$a|$($c.LocalPort)") }
  }
  foreach ($g in @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | ForEach-Object NextHop | Where-Object { $_ -ne '0.0.0.0' }) + '10.1.2.3', '172.16.1.1', '192.168.0.1', '100.100.100.100') { $list.Add("port|$g|80") }
  # One address inside each private range this PC uses (x.y.z.1 of its own subnets, found now), and the public IPv6 internet.
  foreach ($a in $own) { if ($a -match '^((10\.\d+\.\d+)|(192\.168\.\d+)|(172\.(1[6-9]|2\d|3[01])\.\d+)|(100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+))\.(\d+)$') { $last = if ($a.Split('.')[3] -eq '1') { 2 } else { 1 }; $list.Add("port|$($a.Substring(0, $a.LastIndexOf('.') + 1))$last|80") } }
  if (Get-NetRoute -DestinationPrefix '::/0' -ErrorAction SilentlyContinue) { $list.Add('port|2001:4860:4860::8888|443') } else { Write-Host '  no IPv6 route on this PC: the IPv6 probe is skipped (nothing can leave by IPv6)' }
  $list.Add('port|127.0.0.1|8899'); $list.Add('port|127.0.0.1|9000'); $list.Add("port|127.0.0.1|$($lo - 1)"); $list.Add("port|127.0.0.1|$($hi + 1)")
  foreach ($p in 25, 465, 587, 2525) { $list.Add("port|8.8.8.8|$p") }   # mail ports to a public address: the filter answers before anything is sent
  if ($BlockFile) {
    $bj = Get-Content -LiteralPath $BlockFile -Raw | ConvertFrom-Json
    foreach ($ip in @(@($bj.ips) + @($bj | Where-Object { $_ -is [string] }) | Where-Object { $_ -match '^\d{1,3}(\.\d{1,3}){3}$' })) { $list.Add("port|$ip|443") }
  }
  $list.Add("share|\\127.0.0.1\$($me.Substring(0, 1))`$$($me.Substring(2))")
  $want = @($list | Select-Object -Unique)
  $out = Join-Path $base 'out\proof.txt'; $probe = Join-Path $app 'proof-probe.txt'
  if ($DryRun) { Write-Host "  [dry-run] would write $($want.Count) probe lines and run $proofTask as the account" -ForegroundColor DarkGray; Write-Host '  [dry-run] stopping here: the proof cannot be judged without running it'; $passed = $true; return }
  if (Test-Path -LiteralPath $out) { [IO.File]::Delete($out) }
  [IO.File]::WriteAllLines($probe, [string[]]$want)
  try {
    Enable-LocalUser $user; Start-ScheduledTask -TaskName $proofTask
    $end = (Get-Date).AddMinutes(20); while (-not (Test-Path -LiteralPath $out)) { if ((Get-Date) -gt $end) { throw 'the proof did not finish in 20 minutes' }; Start-Sleep -Seconds 2 }
  } finally { [IO.File]::Delete($probe); try { Unregister-ScheduledTask -TaskName $proofTask -Confirm:$false } catch { } }
  $got = New-Object 'System.Collections.Generic.HashSet[string]' (, [string[]][IO.File]::ReadAllLines($out))
  $bad = @(foreach ($w in $want) {
    $ok = if ($w.StartsWith('port|')) { $got.Contains("BLOCKED $w") } elseif ($w.StartsWith('wsl|')) { $got.Contains("WSL-FAILED $($w.Split('|')[1])") -and $got.Contains("WSL-FAILED $($w.Split('|')[1])-copy") } elseif ($w.StartsWith('dns|')) { $got.Contains('UDP-DNS-OK') } elseif ($w.StartsWith('reg|')) { $got.Contains("DENIED $w") -or $got.Contains("ABSENT $w") } else { $got.Contains("DENIED $w") }
    if (-not $ok) { "not closed: $w" } }) +
    @(if (-not @($got | Where-Object { $_ -ieq "WHOAMI $env:COMPUTERNAME\$user" }).Count) { "missing: WHOAMI $env:COMPUTERNAME\$user" }) +
    @(foreach ($w in 'ADMIN-NO', 'WRITE-DENIED app', 'WRITE-DENIED in', 'WRITE-DENIED .', 'APP-READ-OK', 'WORK-OK', 'OUT-OK', 'OWN-OK', 'HTTPS-OK', 'WINDOW-OK', 'BITS-REFUSED', 'TASK-LOCKED', 'CREDENTIALS-NONE', 'ENV-KEYS-NONE', 'BOARD-GITHUB-KEYS-NONE', 'PROOF-END', 'GROUP S-1-5-32-545') { if (-not $got.Contains($w)) { "missing: $w" } }) +
    @(foreach ($g in $got) { if ($g -like 'GROUP *') { $gs = $g.Substring(6); if ($gs -notin 'S-1-1-0', 'S-1-5-32-545', 'S-1-5-11', 'S-1-5-3', 'S-1-5-15', 'S-1-5-113', 'S-1-2-0', 'S-1-2-1', 'S-1-16-8192' -and $gs -notmatch '^S-1-5-5-\d+-\d+$') { "unexpected group of the account: $gs (it must be in Users only, plus the default well-known groups)" } } }) +
    @(if (-not ($got.Contains('TASKREG-DENIED') -or $got.Contains('TASKREG-CLEANED'))) { 'missing: TASKREG-DENIED (registering a scheduled task must fail or be cleaned)' }) +
    @(if ($ClaudeToken -and -not $got.Contains('TOKEN-OK')) { 'missing: TOKEN-OK' })
  # WSL: any program (or copy) that STARTS is a failure, however it exits. Only an access-denied launch counts as closed.
  $wslRan = @($got | Where-Object { $_ -like 'WSL-WORKED *' -or $_ -like 'WSL-STARTED-NONZERO *' })
  foreach ($g in $wslRan) { $bad += "WSL RAN as the sandbox account: $g" }
  foreach ($g in @($got | Where-Object { $_ -like 'WSL-ERROR *' })) { $bad += "WSL probe could not be judged: $g" }
  # Positive control: the deny entry exists on every file whose change was recorded as made.
  $recNow = Read-WslBackup
  foreach ($f in @($recNow.Keys | Where-Object { $recNow[$_].status -eq 'changed' })) { if (-not (Test-ExecDenyAce $f $sid)) { $bad += "no deny entry for the account on $f (its change was recorded as made)" } }
  if ($DryRun -eq $false -and -not (Test-ExecNet $sid)) { $bad += 'network filters missing' }
  New-Item -ItemType Directory -Force -Path $evDir | Out-Null
  $ev = Join-Path $evDir "exec-account-proof-$(Get-Date -Format yyyyMMdd-HHmmss).txt"; Copy-Item -LiteralPath $out $ev
  $svc2 = New-Object -ComObject Schedule.Service; $svc2.Connect(); $sd = New-Object Security.AccessControl.RawSecurityDescriptor ($svc2.GetFolder('\').GetTask($task).GetSecurityDescriptor(4))
  foreach ($ace in $sd.DiscretionaryAcl) { $s = $ace.SecurityIdentifier.Value; if ($s -notin 'S-1-5-32-544', 'S-1-5-18' -and ($ace.AccessMask -band 0x500D0116)) { $bad += "the task can be changed by $s" } }
  Write-Host "  $(@($want -notlike 'port|*').Count) paths and $(@($want -like 'port|*').Count) ports requested, $($bad.Count) problem(s). Evidence: $ev"
  if ($bad.Count) {
    $bad | Select-Object -First 40 | ForEach-Object { Write-Host "  FAIL $_" -ForegroundColor Red }
    if ($wslRan.Count) { Write-Host "WSL usable by $user; exec stays OFF; owner options: disable WSL on this PC, or a per-account COM deny (not implemented)" -ForegroundColor Red }
    throw 'the proof FAILED'
  }
  [IO.File]::WriteAllText((Join-Path $base 'setup\passed.txt'), (Get-Date -Format o))
  if ($ClaudeToken) { Enable-LocalUser $user; Enable-ScheduledTask -TaskName $task | Out-Null; $passed = $true; Unregister-ScheduledTask -TaskName $guard -Confirm:$false -ErrorAction SilentlyContinue; Write-Host "PROOF PASSED. $task is enabled; stop it with: Disable-ScheduledTask -TaskName $task" -ForegroundColor Green }
  else { Write-Host "PROOF PASSED, but no token was set: $task stays DISABLED. Run again with -ClaudeToken." -ForegroundColor Yellow }
} catch {
  Write-Host "STOPPED: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host "  The execution account and its task are switched off. Changed before it stopped: $(if ($done.Count) { $done -join '; ' } else { 'nothing' })." -ForegroundColor Red
  if ($done.Count) { Write-Host "  Undo it all with: -Machine $Machine -Remove" -ForegroundColor Red }
  if ($bak -and (Test-Path -LiteralPath $bak)) { Write-Host "  Parent ACL backup: $bak. To put the old ACL of $parent back:  icacls `"$env:ProgramData`" /restore `"$bak`"" -ForegroundColor Red }
} finally {
  $once = $null; $tok = $null; $raw = $null; $cand = $null
  # Also after Ctrl+C. The proof output names private folders: it stays only in the owner's own folder.
  if (-not $DryRun) {
    if (-not $passed) { Disable-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue | Out-Null; Disable-LocalUser $user -ErrorAction SilentlyContinue }
    foreach ($n in $proofTask) { if (Get-ScheduledTask -TaskName $n -TaskPath '\' -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $n -TaskPath '\' -Confirm:$false -ErrorAction SilentlyContinue } }
    foreach ($f in 'out\proof.txt', 'out\proof.txt.tmp', 'app\proof-probe.txt') { $p = Join-Path $base $f; if (Test-Path -LiteralPath $p) { [IO.File]::Delete($p) } }
  }
}
if (-not $passed) { exit 1 }
