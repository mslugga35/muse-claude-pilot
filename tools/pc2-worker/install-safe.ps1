# The ONE command the owner runs to install the isolated worker (2026-12-11). ADMIN Windows PowerShell 5.1.
#   1. Snapshots the staged files once into an admin-only folder and checks them there (SHA-256 when -Expect*Hash is given;
#      the lists must be JSON arrays of names). Every later step uses exactly those snapshot bytes.
#   2. Runs preflight.ps1 (read-only; asks for the 3 keys) on the SAME project lists the installer will use, BEFORE anything is
#      switched off. A failed preflight stops here and NOTHING is changed.
#   3. Copies the snapshot repos.json / repos-deny.json into C:\ProgramData\MuseOps\<PC>\ (worker-identity.ps1 keeps them and
#      sets their ACL: the worker reads, cannot change). The previous lists are kept and put back if the install fails.
#   4. Runs worker-identity.ps1 -Machine <PC> (no -RestoreOld; this script restores) (it asks for the 3 keys again: the keys are not handed over between
#      processes on purpose).
#   5. Verifies HEALTH, not job length: task \MuseOps-<PC>Worker exists, its principal is the LOCAL museops-<pc> account (by
#      SID), it is enabled, and either its last run ended with 0 or it is running a job it started after this install (a fresh
#      CHECK or RUN_START in the worker's own log). A real job may take up to 45 minutes; that is not a failure.
#   6. On ANY failure rolls back AUTOMATICALLY to the state at the start of this run: a new worker task is removed
#      (worker-identity.ps1 -Remove, non-interactive, time limit), the owner's task is re-registered from THIS run's own export
#      (never an older backup), the previous project lists are put back, and the owner's task is enabled and started; its log
#      must then show a fresh CHECK from that start => ROLLED BACK. No fresh CHECK => ROLLBACK UNCONFIRMED. A failed
#      -Reinstall over an already isolated worker only disables it (never hands its jobs to the owner account). Only what it
#      cannot restore => ROLLBACK INCOMPLETE with the exact commands.
#   7. Only after a successful install (on by default; -NoRePin turns it off): copies the owner-approved permissions-drift.mjs
#      and permissions-canonical.md into ~/.claude, writes the approval pin (UTF-8, no BOM) and requires a drift check without
#      ERROR. The files are backed up first (verified) and exactly the touched ones are put back (verified) if anything fails.
# A run on a PC where the worker is already installed (task runs as the worker, enabled, last result 0) changes nothing but the
# re-pin; -Reinstall installs again anyway.
# Note: the preflight runs inside this elevated window (it reads only; the keys go only to its own child processes).
# Example:
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\pc2-worker\install-safe.ps1 -Machine PC2 `
#     -StagedRepos <dir>\repos.json -ExpectRepoHash <sha256> -StagedDeny <dir>\repos-deny.json -ExpectDenyHash <sha256> `
#     -StagedDrift <dir>\permissions-drift.mjs -ExpectDriftHash <sha256> -StagedCanonical <dir>\permissions-canonical.md -ExpectCanonicalHash <sha256>
param(
  [Parameter(Mandatory)][ValidateSet('PC1', 'PC2')][string]$Machine,
  [string]$StagedRepos, [string]$ExpectRepoHash,
  [string]$StagedDeny, [string]$ExpectDenyHash,
  # Re-pin is ON by default. With powershell -File a switch cannot be set to $false (-RePin:$false fails to bind), so
  # -NoRePin turns it off.
  [switch]$RePin = $true, [switch]$NoRePin,
  [string]$StagedDrift, [string]$ExpectDriftHash,
  [string]$StagedCanonical, [string]$ExpectCanonicalHash,
  [switch]$Reinstall,
  # Required with -StagedDrift: the fingerprint the pin must carry (permissions-drift.mjs --print-pin). A different one stops
  # the re-pin before the pin is written.
  [string]$ExpectFingerprint,
  # Install even without repos-deny.json (excluded private repositories are then NOT checked). Default: a missing list fails.
  [switch]$NoDenyList,
  [double]$WaitMinutes = 4,
  [double]$VerifyMinutes = 5,
  [double]$RemoveMinutes = 10,
  # Test only (each one is rejected unless -TestMode; -TestMode refuses real task names, requires fake preflight AND installer
  # scripts, and refuses every path outside %TEMP%).
  [switch]$TestMode,
  [string]$TaskName, [string]$WorkerUser, [string]$BaseDir, [string]$InstallerScript, [string]$PreflightScript,
  [string]$ClaudeHome, [string]$OwnerLogFile, [string]$TestWorkerDescription, [string]$BackupRoot, [string]$TaskBackupDir, [string]$SeedDir,
  [string]$WorkerLogFile, [string]$TestOwnerLogonType
)
$ErrorActionPreference = 'Stop'
if ($NoRePin) { $RePin = $false }
$stage = $null
function Step($t) { Write-Host "== $t" -ForegroundColor Cyan }
function Result([string]$Word, [string]$Color, [int]$Code) {
  if ($stage -and (Test-Path -LiteralPath $stage)) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
  Write-Host "RESULT: $Word" -ForegroundColor $Color; exit $Code
}

if ($PSVersionTable.PSVersion.Major -ne 5) { Write-Host 'Run this with Windows PowerShell 5.1 (powershell.exe), not pwsh.' -ForegroundColor Red; Result 'NOT INSTALLED (nothing was changed)' Red 1 }
$testOnly = 'TaskName', 'WorkerUser', 'BaseDir', 'InstallerScript', 'PreflightScript', 'ClaudeHome', 'OwnerLogFile', 'TestWorkerDescription', 'BackupRoot', 'TaskBackupDir', 'SeedDir', 'WorkerLogFile', 'TestOwnerLogonType'
foreach ($p in $testOnly) { if ($PSBoundParameters.ContainsKey($p) -and -not $TestMode) { Write-Host "-$p is for tests only (needs -TestMode)." -ForegroundColor Red; Result 'NOT INSTALLED (nothing was changed)' Red 1 } }
. (Join-Path $PSScriptRoot 'proof-lib.ps1')

$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
function Test-UnderTemp([string]$Path) { return [bool]($Path -and [IO.Path]::GetFullPath($Path).StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase)) }
if ($TestMode) {
  $bad = @()
  if ($TaskName -notlike 'MuseOps-ZZTEST*') { $bad += '-TaskName must start with MuseOps-ZZTEST' }
  foreach ($p in 'BaseDir', 'OwnerLogFile', 'TaskBackupDir', 'InstallerScript', 'PreflightScript', 'SeedDir') { if (-not (Test-UnderTemp (Get-Variable $p -ValueOnly))) { $bad += "-$p must be given and under $tempRoot" } }
  foreach ($p in 'ClaudeHome', 'BackupRoot') { if ($RePin -and -not (Test-UnderTemp (Get-Variable $p -ValueOnly))) { $bad += "-$p must be given and under $tempRoot" } }
  if ($WorkerLogFile -and -not (Test-UnderTemp $WorkerLogFile)) { $bad += "-WorkerLogFile must be under $tempRoot" }
  if ($bad.Count) { Write-Host "TestMode refused: $($bad -join '; ')" -ForegroundColor Red; Result 'NOT INSTALLED (nothing was changed)' Red 1 }
  Write-Host "TEST MODE: task $TaskName, base $BaseDir" -ForegroundColor Yellow
} else {
  # A real run pins exactly the bytes the owner approved: every staged file needs its expected SHA-256 (checked before admin,
  # so nothing at all happens without them).
  $missing = @()
  foreach ($pair in @(@('StagedRepos', 'ExpectRepoHash'), @('StagedDeny', 'ExpectDenyHash'), @('StagedDrift', 'ExpectDriftHash'), @('StagedCanonical', 'ExpectCanonicalHash'))) {
    if ((Get-Variable $pair[0] -ValueOnly) -and -not (Get-Variable $pair[1] -ValueOnly)) { $missing += "-$($pair[1]) (for -$($pair[0]))" }
  }
  if ($missing.Count) { Write-Host "Expected SHA-256 required outside -TestMode: $($missing -join ', ')" -ForegroundColor Red; Result 'NOT INSTALLED (nothing was changed)' Red 1 }
  $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $admin) { Write-Host 'Open Windows PowerShell as Administrator, then run this again.' -ForegroundColor Red; Result 'NOT INSTALLED (nothing was changed)' Red 1 }
}

$task = if ($TaskName) { $TaskName } else { "MuseOps-${Machine}Worker" }
$user = if ($WorkerUser) { $WorkerUser } else { "museops-$($Machine.ToLower())" }
$base = if ($BaseDir) { $BaseDir } else { Join-Path $env:ProgramData "MuseOps\$Machine" }
$seedDir = if ($SeedDir) { $SeedDir } else { Join-Path $env:LOCALAPPDATA 'muse-ops-worker' }
$installer = if ($InstallerScript) { $InstallerScript } else { Join-Path $PSScriptRoot 'worker-identity.ps1' }
$preflight = if ($PreflightScript) { $PreflightScript } else { Join-Path $PSScriptRoot 'preflight.ps1' }
$claudeDir = if ($ClaudeHome) { $ClaudeHome } else { Join-Path $env:USERPROFILE '.claude' }
$ownerLog = if ($OwnerLogFile) { $OwnerLogFile } else { Join-Path $env:LOCALAPPDATA 'muse-ops-worker\worker.log' }
$taskBak = if ($TaskBackupDir) { $TaskBackupDir } else { Join-Path $env:LOCALAPPDATA 'muse-ops-worker\task-backups' }
$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$ownerTaskXml = $null   # this run's own export of the owner task (step 4), the ONLY source an automatic restore uses
$ownerPw = $null        # SecureString, only when the owner task has a stored-password logon (memory only, never written)
$ownerUser = $null
# $true when Windows accepts $Pw for $User: registers a throwaway task (no trigger, never runs) with that logon and deletes it.
# A wrong password fails the registration; the right one is the password Task Scheduler already stores, so nothing changes.
function Test-OwnerPassword([string]$User, [Security.SecureString]$Pw) {
  if ($TestMode) { return ((New-Object Net.NetworkCredential('', $Pw)).Password -ceq "$env:ZZ_OWNER_PW_OK") }
  $tn = 'MuseOps-PwCheck-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Pw)
  try {
    $a = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\cmd.exe') -Argument '/c exit 0'
    Register-ScheduledTask -TaskName $tn -TaskPath '\' -Action $a -Settings (New-ScheduledTaskSettingsSet -Hidden) -User $User -Password ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)) -RunLevel Limited -ErrorAction Stop | Out-Null
    return $true
  } catch { return $false }
  finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b)
    Unregister-ScheduledTask -TaskName $tn -TaskPath '\' -Confirm:$false -ErrorAction SilentlyContinue
  }
}
$restoreCmd = "powershell -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'worker-identity.ps1')`" -Machine $Machine -Remove; then re-register your task from the export named above (with -User/-Password if it ran logged-off); Enable-ScheduledTask -TaskName '$task'; Start-ScheduledTask -TaskName '$task'"

# SID of a task principal ("user", "MACHINE\user" or a SID). $null when it does not resolve.
function Get-PrincipalSid([string]$UserId) {
  if (-not $UserId) { return $null }
  if ($UserId -match '^S-1-[0-9-]+$') { return $UserId }
  try { return ([Security.Principal.NTAccount]$UserId).Translate([Security.Principal.SecurityIdentifier]).Value } catch { return $null }
}
# State of exactly \<task>. A task that does not exist is Exists=$false; any OTHER query error throws (never read as "missing").
function Get-TaskState {
  try { $t = Get-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction Stop }
  catch {
    if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { return @{ Exists = $false; IsWorker = $false; IsOwner = $false; Enabled = $false; LastResult = $null; UserId = '' } }
    throw "could not query task ${task}: $($_.Exception.Message)"
  }
  $uid = "$($t.Principal.UserId)"
  $sid = Get-PrincipalSid $uid
  if ($TestMode -and $TestWorkerDescription) { $isWorker = "$($t.Description)" -eq $TestWorkerDescription }
  else {
    $wu = Get-LocalUser -Name $user -ErrorAction SilentlyContinue
    $isWorker = [bool]($wu -and $sid -and $sid -eq $wu.SID.Value)
  }
  $isOwner = (-not $isWorker) -and $sid -eq $ownerSid
  $info = Get-ScheduledTaskInfo -TaskName $task -TaskPath '\' -ErrorAction Stop
  @{ Exists = $true; IsWorker = $isWorker; IsOwner = $isOwner; Enabled = ("$($t.State)" -ne 'Disabled'); LastResult = $info.LastTaskResult; UserId = $uid }
}
function Show-State([string]$Label, $S) {
  if (-not $S.Exists) { Write-Host "  ${Label}: task $task does not exist"; return }
  $who = if ($S.IsWorker) { 'the worker' } elseif ($S.IsOwner) { 'the OWNER' } else { 'someone else' }
  $last = if ($null -eq $S.LastResult) { 'unknown' } else { '0x{0:X}' -f [long]$S.LastResult }
  Write-Host "  ${Label}: task $task runs as $($S.UserId) ($who), $(if ($S.Enabled) { 'enabled' } else { 'DISABLED' }), last result $last"
}
function Show-StateSafe([string]$Label) { try { Show-State $Label (Get-TaskState) } catch { Write-Host "  ${Label}: $($_.Exception.Message)" -ForegroundColor Red } }
function Get-FileSha([string]$Path) { (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLower() }
function Get-LogLineCount { if (Test-Path -LiteralPath $ownerLog) { @(Get-Content -LiteralPath $ownerLog).Count } else { 0 } }
function Wait-FreshCheck([int]$Before) {
  $end = (Get-Date).AddMinutes($WaitMinutes)
  while ((Get-Date) -lt $end) {
    try {
      if (Test-Path -LiteralPath $ownerLog) {
        foreach ($l in @(Get-Content -LiteralPath $ownerLog | Select-Object -Skip $Before)) {
          try { if ((ConvertFrom-Json $l).event -eq 'CHECK') { return $true } } catch { }
        }
      }
    } catch { }
    Start-Sleep -Seconds 3
  }
  $false
}
# The NEW worker's own log (its profile: <profile>\AppData\Local\muse-ops-worker\worker.log). $null when there is no such user
# or profile yet.
function Get-WorkerLogPath {
  if ($WorkerLogFile) { return $WorkerLogFile }
  $wu = Get-LocalUser -Name $user -ErrorAction SilentlyContinue
  if (-not $wu) { return $null }
  $prof = Get-CimInstance Win32_UserProfile -Filter "SID='$($wu.SID.Value)'" -ErrorAction SilentlyContinue
  if (-not $prof -or -not $prof.LocalPath) { return $null }
  Join-Path $prof.LocalPath 'AppData\Local\muse-ops-worker\worker.log'
}
# Worker activity logged at or after $SinceUtc: 'CHECK' / 'RUN_START' (healthy), another verdict word (unhealthy), or $null.
# Uses each line's own "ts", so a log that existed before this install cannot count.
function Get-FreshWorkerVerdict([datetime]$SinceUtc) {
  $log = Get-WorkerLogPath
  if (-not $log -or -not (Test-Path -LiteralPath $log -PathType Leaf)) { return $null }
  $events = @()
  foreach ($l in @(Get-Content -LiteralPath $log -ErrorAction SilentlyContinue)) {
    try {
      $e = ConvertFrom-Json $l
      if (-not $e -or -not $e.ts) { continue }
      $ts = if ($e.ts -is [datetime]) { $e.ts.ToUniversalTime() } else { [datetime]::Parse("$($e.ts)", [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal -bor [Globalization.DateTimeStyles]::AssumeUniversal) }
      if ($ts -ge $SinceUtc) { $events += , $e }
    } catch { }
  }
  Get-SelfTestVerdict $events
}
# HEALTH of the new worker, separate from how long its current job takes (owner, 12-11). Healthy = the worker logged a CHECK or
# RUN_START since this install started (by the log line's own ts) AND the task either ended that run with 0 or is still running
# it (0x41301). A 0 without fresh log activity never counts (a re-registered task can carry an old result). Waits at most
# $VerifyMinutes for that first log line, never for a job to finish. A run that ENDS non-zero inside the window is a failure on
# purpose (conservative). Accepted limit: a worker that logs RUN_START and then hangs passes; the task's 75-minute limit ends it.
# Returns @{ Ok; Why }.
function Test-WorkerHealth([datetime]$SinceUtc) {
  $end = (Get-Date).AddMinutes($VerifyMinutes)
  while ($true) {
    $s = Get-TaskState
    if (-not $s.Exists) { return @{ Ok = $false; Why = "task $task does not exist after the install" } }
    if (-not $s.IsWorker) { return @{ Ok = $false; Why = "task $task does not run as the local account $user" } }
    if (-not $s.Enabled) { return @{ Ok = $false; Why = "task $task is disabled" } }
    $v = Get-FreshWorkerVerdict $SinceUtc
    if ($v -and $v -notin 'CHECK', 'RUN_START') { return @{ Ok = $false; Why = "the worker logged $v after the install" } }
    if ($s.LastResult -eq 0 -and $v) { return @{ Ok = $true; Why = 'it logged a board CHECK after the install and its run ended with 0' } }
    if ($s.LastResult -eq 267009 -and $v) {
      $what = if ($v -eq 'RUN_START') { 'it is running a job it started after the install (a job may take up to 45 min; that is not a failure)' } else { 'it is running and logged a board CHECK after the install' }
      return @{ Ok = $true; Why = $what }
    }
    if ($s.LastResult -notin 0, 267009, 267011) { return @{ Ok = $false; Why = ('task {0} last result is 0x{1:X}' -f $task, [long]$s.LastResult) } }
    if ((Get-Date) -ge $end) {
      $why = switch ($s.LastResult) {
        267009 { "task $task is running but its log shows no CHECK or RUN_START since the install (within $VerifyMinutes min)" }
        0 { "task $task ended with 0 but its log shows no CHECK or RUN_START since the install (within $VerifyMinutes min)" }
        default { "task $task has not run (0x41303) within $VerifyMinutes min" }
      }
      return @{ Ok = $false; Why = $why }
    }
    Start-Sleep -Seconds 5
  }
}
# The owner's task exactly as it was at the START of this run (exported by this run, never an older backup), re-registered.
# $true when registered.
function Register-OwnerTaskFromExport {
  if (-not $ownerTaskXml -or -not (Test-Path -LiteralPath $ownerTaskXml -PathType Leaf)) { Write-Host '  no export of your task from this run' -ForegroundColor Red; return $false }
  try {
    $xmlText = Get-Content -Raw -LiteralPath $ownerTaskXml
    if ($ownerPw -and -not $TestMode) {
      # A "run whether logged on or not" (Password logon) task cannot be registered from XML without its password: use the one
      # checked at the start of this run (memory only), so the task gets back exactly its stored logon.
      $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($ownerPw)
      try { Register-ScheduledTask -TaskName $task -TaskPath '\' -Xml $xmlText -User $ownerUser -Password ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)) -Force -ErrorAction Stop | Out-Null }
      finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
      Write-Host "  re-registered your own task $task from this run's export, with its stored-password logon"
      return $true
    }
    Register-ScheduledTask -TaskName $task -TaskPath '\' -Xml $xmlText -Force -ErrorAction Stop | Out-Null
    if ($ownerPw) { Write-Host '  (TestMode: the password logon is simulated)' }
    Write-Host "  re-registered your own task $task from this run's export ($ownerTaskXml)"
    return $true
  } catch {
    Write-Host "  could not re-register $task from ${ownerTaskXml}: $($_.Exception.Message)" -ForegroundColor Red
    return $false
  }
}
# worker-identity.ps1 -Remove (NO -RestoreOld: its backup folder may hold an older task), non-interactive, with a time limit.
# Returns the exit code, or -1 on timeout (the process is then killed).
function Invoke-WorkerRemove {
  $p = Start-Process -FilePath $ps -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', "`"$installer`"", '-Machine', $Machine, '-Remove') -NoNewWindow -PassThru
  $null = $p.Handle # PS 5.1: without touching Handle, ExitCode can stay empty after the process ends
  if (-not $p.WaitForExit([int]($RemoveMinutes * 60000))) { try { $p.Kill() } catch { }; return -1 }
  $p.ExitCode
}

# --- 1. Snapshot and check the staged files --------------------------------------------------------------------------------
Step 'Staged files (snapshot once; every later step uses these bytes)'
$snap = @{}
try {
  $stage = if ($TestMode) { Join-Path (Split-Path $base -Parent) ("install-stage-" + [guid]::NewGuid().ToString('N')) } else { Join-Path $env:ProgramData ("MuseOps\install-stage-$Machine-" + [guid]::NewGuid().ToString('N')) }
  New-Item -ItemType Directory -Path $stage | Out-Null
  if (-not $TestMode) {
    icacls $stage /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "could not protect $stage (icacls exit $LASTEXITCODE)" }
  }
  $inputs = @(@('repos.json', $StagedRepos, $ExpectRepoHash, $true), @('repos-deny.json', $StagedDeny, $ExpectDenyHash, $true))
  if ($RePin) { $inputs += , @('permissions-drift.mjs', $StagedDrift, $ExpectDriftHash, $false); $inputs += , @('permissions-canonical.md', $StagedCanonical, $ExpectCanonicalHash, $false) }
  foreach ($i in $inputs) {
    $name, $src, $expect, $isList = $i
    if ($expect -and -not $src) { throw "an expected hash was given for $name but no staged file" }
    if (-not $src) { continue }
    if (-not $expect) { throw "every staged file needs its expected SHA-256 (-Expect...Hash) - missing for $name" }
    # One absolute provider path (PowerShell's location and .NET's working directory can differ in 5.1).
    $src = (Resolve-Path -LiteralPath $src -ErrorAction Stop).ProviderPath
    if (-not (Test-Path -LiteralPath $src -PathType Leaf)) { throw "$name not found: $src" }
    $copy = Join-Path $stage $name
    [IO.File]::WriteAllBytes($copy, [IO.File]::ReadAllBytes($src))
    $h = Get-FileSha $copy
    if ($expect -and $h -ne $expect.Trim().ToLower()) { throw "$name hash mismatch: $src is $h, expected $expect" }
    if ($isList) { $n = @(Read-RepoList $copy).Count; Write-Host "  $name OK: $n names, sha256 $h" } else { Write-Host "  $name OK: sha256 $h" }
    $snap[$name] = @{ Path = $copy; Hash = $h }
  }
  if ($RePin -and $snap['permissions-drift.mjs'] -and $ExpectFingerprint -notmatch '^[0-9a-f]{8,64}$') { throw '-ExpectFingerprint (the approved permissions fingerprint, hex) is required for the re-pin' }
} catch { Write-Host "  FAILED: $($_.Exception.Message)" -ForegroundColor Red; Result 'NOT INSTALLED (nothing was changed)' Red 1 }

# --- 2. Current state ---------------------------------------------------------------------------------------------------------
Step 'Current state'
try { $s0 = Get-TaskState } catch { Write-Host "  $($_.Exception.Message)" -ForegroundColor Red; Result 'NOT INSTALLED (nothing was changed)' Red 1 }
Show-State 'before' $s0
$outcome = $null
# A worker that is busy with a job (0x41301) is installed and healthy too: a re-run must not reinstall (and stop) it.
if ($s0.Exists -and $s0.IsWorker -and $s0.Enabled -and $s0.LastResult -in 0, 267009 -and -not $Reinstall) {
  Write-Host '  The worker is already installed and healthy: nothing to install (use -Reinstall to install again). The staged project lists were NOT copied.'
  $outcome = 'ALREADY INSTALLED'
}

if (-not $outcome) {
  # --- 3. Preflight (read-only) on a snapshot of the lists the installer will use -----------------------------------------
  # Lists that were not staged are snapshotted too (from the place worker-identity.ps1 would read them), and step 4 writes the
  # snapshot into $base, so the installer reads exactly the bytes the preflight checked.
  Step 'Preflight (read-only; nothing has been changed so far)'
  try {
    $eff = Resolve-RepoListPaths $base $seedDir
    foreach ($pair in @(@('repos.json', $eff.Repos), @('repos-deny.json', $eff.Deny))) {
      if ($snap[$pair[0]] -or -not (Test-Path -LiteralPath $pair[1])) { continue }
      $copy = Join-Path $stage $pair[0]
      [IO.File]::WriteAllBytes($copy, [IO.File]::ReadAllBytes($pair[1]))
      $null = @(Read-RepoList $copy)
      $snap[$pair[0]] = @{ Path = $copy; Hash = (Get-FileSha $copy) }
      Write-Host "  using $($pair[0]) from $($pair[1]) (sha256 $($snap[$pair[0]].Hash))"
    }
    if (-not $snap['repos.json']) { throw "no repos.json (staged, $($eff.Repos))" }
  } catch { Write-Host "  FAILED: $($_.Exception.Message)" -ForegroundColor Red; Result 'NOT INSTALLED (nothing was changed)' Red 1 }
  $pfRepos = $snap['repos.json'].Path
  $pfDeny = if ($snap['repos-deny.json']) { $snap['repos-deny.json'].Path } else { Join-Path $stage 'no-repos-deny.json' }
  $noDeny = @(if ($NoDenyList) { '-NoDenyList' })
  & $ps -NoProfile -ExecutionPolicy Bypass -File $preflight -Machine $Machine -Repos $pfRepos -Deny $pfDeny @noDeny
  $pfCode = $LASTEXITCODE
  if ($pfCode -ne 0) {
    Write-Host "  Preflight failed (exit $pfCode). Nothing was switched off or changed." -ForegroundColor Red
    Show-StateSafe 'now'
    Result 'NOT INSTALLED (preflight failed; nothing was changed)' Red 1
  }

  # --- 4..6. Lists, install, verify: one failure path ---------------------------------------------------------------------
  $failure = $null
  # Both live lists are backed up (the installer rebuilds $base) to the stage AND to a durable folder of the owner's.
  $listBackup = @{}   # destination -> @{ Existed; Copy; Hash }
  $durable = Join-Path $seedDir ("list-backups\" + (Get-Date -Format yyyyMMdd-HHmmss) + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
  # The owner's task exactly as it is now: the only thing an automatic rollback re-registers (never an older backup). Nothing
  # has been changed yet, so a failed export stops here.
  if ($s0.Exists -and $s0.IsOwner) {
    try {
      New-Item -ItemType Directory -Force -Path $durable | Out-Null
      $ownerTaskXml = Join-Path $durable 'owner-task-before.xml'
      $x = Export-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction Stop
      if (-not $x -or $x -notmatch '<Task[\s>]') { throw 'the export is empty' }
      [IO.File]::WriteAllText($ownerTaskXml, $x, (New-Object Text.UnicodeEncoding $false, $true))
      Write-Host "  your task exported (for an automatic rollback): $ownerTaskXml"
    } catch { Write-Host "  could not export your task ${task}: $($_.Exception.Message)" -ForegroundColor Red; Result 'NOT INSTALLED (nothing was changed)' Red 1 }
    # Your task runs "whether you are logged on or not" (LogonType Password): Windows can only re-create it with your Windows
    # password. Ask for it ONCE now (nothing has changed yet), prove it by registering and deleting a throwaway task that never
    # runs, keep it in memory only, and use it only to put your task back if the install fails. Your stored credentials are not
    # changed (the same password is what Task Scheduler already holds).
    $lt = if ($TestMode -and $TestOwnerLogonType) { $TestOwnerLogonType } else { "$((Get-ScheduledTask -TaskName $task -TaskPath '\').Principal.LogonType)" }
    $ownerUser = "$($s0.UserId)"
    if ($lt -eq 'Password') {
      Step 'Your Windows password (only to restore your task if the install fails; checked now, kept in memory, never saved)'
      for ($try = 1; $try -le 3 -and -not $ownerPw; $try++) {
        $sec = if ($TestMode) { ConvertTo-SecureString -String "$env:ZZ_OWNER_PW" -AsPlainText -Force } else { Read-Host -AsSecureString "  Windows password for $ownerUser" }
        if (Test-OwnerPassword $ownerUser $sec) { $ownerPw = $sec; Write-Host '  password OK (checked with a throwaway task that was deleted again)' -ForegroundColor Green }
        else { Write-Host "  that password was not accepted by Windows (try $try of 3)" -ForegroundColor Red }
      }
      if (-not $ownerPw) { Result 'NOT INSTALLED (the Windows password was not accepted; nothing was changed)' Red 1 }
    }
  }
  try {
    Step "Project lists into $base"
    New-Item -ItemType Directory -Force -Path $base | Out-Null
    foreach ($name in 'repos.json', 'repos-deny.json') {
      $dst = Join-Path $base $name
      $existed = Test-Path -LiteralPath $dst -PathType Leaf
      $b = @{ Existed = $existed; Copy = (Join-Path $durable $name); Hash = $null }
      if ($existed) {
        New-Item -ItemType Directory -Force -Path $durable | Out-Null
        [IO.File]::WriteAllBytes($b.Copy, [IO.File]::ReadAllBytes($dst)); $b.Hash = Get-FileSha $b.Copy
      } elseif (Test-Path -LiteralPath $dst) { throw "$dst exists but is not a file" }
      $listBackup[$dst] = $b
    }
    if (Test-Path -LiteralPath $durable) { Write-Host "  previous lists backed up to $durable" }
    foreach ($name in 'repos.json', 'repos-deny.json') {
      if (-not $snap[$name]) { continue }
      $dst = Join-Path $base $name
      [IO.File]::WriteAllBytes($dst, [IO.File]::ReadAllBytes($snap[$name].Path))
      Write-Host "  $name written (sha256 $($snap[$name].Hash))"
    }
    # Last check right before the installer reads them. A deny list that was absent at the preflight must still be absent
    # (live and seed), so the installer cannot pick up a list the preflight never saw.
    foreach ($name in 'repos.json', 'repos-deny.json') {
      if ($snap[$name] -and (Get-FileSha (Join-Path $base $name)) -ne $snap[$name].Hash) { throw "$name in $base changed after it was checked" }
    }
    if (-not $snap['repos-deny.json']) {
      foreach ($p in (Join-Path $base 'repos-deny.json'), (Join-Path $seedDir 'repos-deny.json')) { if (Test-Path -LiteralPath $p) { throw "$p appeared after the preflight; run this again so it is checked" } }
    }
    # No -RestoreOld: the installer's own restore re-registers from XML WITHOUT a password, which breaks (or silently downgrades) a
    # stored-password owner task. This script restores from its own export, with the password when needed (step 7).
    Step "Install: $installer -Machine $Machine (it asks for the 3 keys again)"
    # Second-level precision is enough: worker log lines carry ISO timestamps; 2 s of slack for clock rounding.
    $installStartUtc = (Get-Date).ToUniversalTime().AddSeconds(-2)
    & $ps -NoProfile -ExecutionPolicy Bypass -File $installer -Machine $Machine @noDeny
    $instCode = $LASTEXITCODE
    if ($instCode -ne 0) { throw "the installer failed (exit $instCode)" }
    Step 'Verify (worker health, not job length)'
    $health = Test-WorkerHealth $installStartUtc
    Show-StateSafe 'after'
    if (-not $health.Ok) { throw $health.Why }
    Write-Host "  healthy: $($health.Why)" -ForegroundColor Green
  } catch { $failure = $_.Exception.Message }

  # --- 7. Roll back on any failure ----------------------------------------------------------------------------------------
  if ($failure) {
    Write-Host "  FAILED: $failure" -ForegroundColor Red
    Step 'Roll back (automatic)'
    # (a) The task first, back to exactly what it was at the start of this run:
    #   - it was YOUR task: a new worker task is removed (worker-identity.ps1 -Remove, non-interactive, time limit; it stops the
    #     worker and its processes and deletes task, user, profile and $base), then your task is re-registered from THIS run's
    #     export (never an older backup);
    #   - there was NO task: a new worker task is removed; nothing is registered;
    #   - it was already the WORKER (a failed -Reinstall): not removed automatically (its stored logon cannot be re-created from
    #     an export, and removing it would leave your own account running the jobs); it is disabled with the exact command.
    # The project lists are put back AFTER this, because -Remove deletes $base.
    $s2 = $null; $removed = $false; $note = ''; $verdict = 'ROLLBACK INCOMPLETE'
    try {
      $s2 = Get-TaskState
      Show-State 'found' $s2
      if ($s2.Exists -and $s2.IsWorker -and -not ($s0.Exists -and $s0.IsWorker)) {
        Write-Host '  The new worker did not verify: removing it and restoring your own worker automatically ...'
        Stop-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction SilentlyContinue
        $rmCode = Invoke-WorkerRemove; $removed = $true
        # A partial -Remove (e.g. a profile still in use until a restart) can still have removed the task: the state decides.
        if ($rmCode -eq -1) { Write-Host "  the removal did not finish within $RemoveMinutes min (stopped)" -ForegroundColor Yellow }
        elseif ($rmCode -ne 0) { Write-Host "  the removal reported exit $rmCode; checking the task itself" -ForegroundColor Yellow }
        $s2 = Get-TaskState
        Show-State 'after removal' $s2
      }
      if (-not $s2.Exists -and $s0.Exists -and $s0.IsOwner) {
        Write-Host "  re-registering your own task $task as it was at the start of this run ..."
        if (Register-OwnerTaskFromExport) { $s2 = Get-TaskState; Show-State 'after re-register' $s2 }
      }
    } catch { Write-Host "  Rollback step failed: $($_.Exception.Message)" -ForegroundColor Red; $s2 = $null }
    # What a rollback without -Remove leaves on purpose (F9): say it, with the command that removes it.
    if (-not $removed) {
      $note = "  Left in place (switched off, not running): the disabled worker user $user if it was created, its profile with the stored (encrypted) keys and gh login, $base with the project lists and repos-deny.verified. To remove all of it: powershell -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'worker-identity.ps1')`" -Machine $Machine -Remove"
      Write-Host $note
    }
    # (b) Project lists: put back exactly what was there before this run, verified. After -Remove the base folder is gone on
    # purpose: the previous lists then stay in the durable copy (and -Remove's own backup). A list that cannot be put back makes
    # the result ROLLBACK INCOMPLETE whatever happens to the task.
    $listFails = @()
    foreach ($dst in @($listBackup.Keys)) {
      $b = $listBackup[$dst]
      try {
        if ($removed -and -not (Test-Path -LiteralPath (Split-Path $dst -Parent))) {
          if ($b.Existed) { Write-Host "  $(Split-Path $dst -Leaf) was removed with the worker (-Remove); the previous copy is kept at $($b.Copy)" }
          continue
        }
        if ($b.Existed) {
          New-Item -ItemType Directory -Force -Path (Split-Path $dst -Parent) | Out-Null
          [IO.File]::WriteAllBytes($dst, [IO.File]::ReadAllBytes($b.Copy))
          if ((Get-FileSha $dst) -ne $b.Hash) { throw 'restored bytes differ' }
          Write-Host "  put back the previous $(Split-Path $dst -Leaf)"
        } elseif (Test-Path -LiteralPath $dst) {
          Remove-Item -LiteralPath $dst -Force
          if (Test-Path -LiteralPath $dst) { throw 'still present' }
          Write-Host "  removed $(Split-Path $dst -Leaf) (it did not exist before)"
        }
      } catch {
        Write-Host "  could not put back ${dst}: $($_.Exception.Message)" -ForegroundColor Red
        $listFails += $(if ($b.Existed) { "New-Item -ItemType Directory -Force -Path '$(Split-Path $dst -Parent)'; Copy-Item -LiteralPath '$($b.Copy)' -Destination '$dst' -Force" } else { "Remove-Item -LiteralPath '$dst' -Force" })
      }
    }
    if ($listFails.Count) {
      Write-Host '  To put the project lists back, run in this admin window:' -ForegroundColor Red
      $listFails | ForEach-Object { Write-Host "    $_" }
      if ($verdict -notlike 'ROLLBACK INCOMPLETE*') { $verdict = "ROLLBACK INCOMPLETE (project lists not all put back, commands above; also: $verdict)" }
    }
    # (c) Start the owner's task and require a fresh CHECK.
    try {
      if (-not $s2) { $s2 = Get-TaskState }
      if (-not $s2.Exists -and -not $s0.Exists) {
        Write-Host "  There was no task $task before this run and there is none now: nothing to restore."
        if (-not $listFails.Count) { Result 'ROLLED BACK (no task existed before; none exists now)' Yellow 1 }
      } elseif (-not $s2.Exists) {
        Write-Host "  Task $task is missing and was not restored. Restore it in this admin window with:" -ForegroundColor Red
        if ($ownerTaskXml -and (Test-Path -LiteralPath $ownerTaskXml)) { Write-Host "    Register-ScheduledTask -TaskName '$task' -Xml (Get-Content -Raw '$ownerTaskXml') -Force$(if ($ownerPw) { " -User '$ownerUser' -Password (Read-Host 'Windows password')" }); Enable-ScheduledTask -TaskName '$task'; Start-ScheduledTask -TaskName '$task'" }
        else {
          $xml = Get-ChildItem -LiteralPath $taskBak -Filter 'before-identity-*.xml' -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -Last 1
          if ($xml) { Write-Host "    (check first that this older backup is the task you want) Register-ScheduledTask -TaskName '$task' -Xml (Get-Content -Raw '$($xml.FullName)') -Force; Enable-ScheduledTask -TaskName '$task'; Start-ScheduledTask -TaskName '$task'" }
          else { Write-Host "    (no export and no backup in $taskBak) $restoreCmd" }
        }
      } elseif ($s2.IsWorker -and $s0.Exists -and $s0.IsWorker) {
        # A failed re-install over an already isolated worker: never switched back to your own account automatically.
        Disable-ScheduledTask -TaskName $task -TaskPath '\' | Out-Null; Stop-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction SilentlyContinue
        Write-Host '  The worker was already installed before this run and the re-install did not verify; it is now DISABLED (not removed,' -ForegroundColor Red
        Write-Host '  so your own account does not take over its jobs). Fix the cause, then run this command again with -Reinstall.' -ForegroundColor Red
        Write-Host "  To switch the worker back on as it is: Enable-ScheduledTask -TaskName '$task'"
      } elseif ($s2.IsWorker) {
        # Only when the automatic removal above could not remove it.
        Disable-ScheduledTask -TaskName $task -TaskPath '\' | Out-Null; Stop-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction SilentlyContinue
        Write-Host '  The new worker task could not be removed automatically; it is now DISABLED. To bring back your own task:' -ForegroundColor Red
        Write-Host "    powershell -NoProfile -ExecutionPolicy Bypass -File `"$installer`" -Machine $Machine -Remove"
        if ($ownerTaskXml) { Write-Host "    Register-ScheduledTask -TaskName '$task' -Xml (Get-Content -Raw '$ownerTaskXml') -Force$(if ($ownerPw) { " -User '$ownerUser' -Password (Read-Host 'Windows password')" }); Enable-ScheduledTask -TaskName '$task'; Start-ScheduledTask -TaskName '$task'" }
      } elseif ($s2.IsOwner) {
        if (-not $s2.Enabled) { Enable-ScheduledTask -TaskName $task -TaskPath '\' | Out-Null; Write-Host "  re-enabled your own task $task" }
        $before = Get-LogLineCount
        $rbStart = (Get-Date).AddSeconds(-2)
        Start-ScheduledTask -TaskName $task -TaskPath '\'
        $s3 = Get-TaskState
        if (-not ($s3.Enabled -and $s3.IsOwner)) { throw 'your own task is not enabled after re-enabling it' }
        Write-Host "  waiting up to $WaitMinutes min for a fresh CHECK in $ownerLog ..."
        # The CHECK must come from THIS start of your task (its LastRunTime), not from an older process still writing the log.
        if ((Wait-FreshCheck $before) -and (Get-ScheduledTaskInfo -TaskName $task -TaskPath '\').LastRunTime -ge $rbStart) {
          Write-Host '  your own worker logged a fresh CHECK.' -ForegroundColor Green
          Write-Host '  A disabled worker user left by a failed install (if any) stays on purpose; the next run reuses it.'
          Show-StateSafe 'now'
          if ($listFails.Count) { Result 'ROLLBACK INCOMPLETE (your own worker runs again, but the project lists were not all put back; commands above)' Red 1 }
          Result 'ROLLED BACK (your own worker is running again)' Yellow 1
        }
        Write-Host "  No fresh CHECK in $ownerLog within $WaitMinutes min, although your task is enabled and was started. Look at the log." -ForegroundColor Red
        $verdict = 'ROLLBACK UNCONFIRMED (task enabled and started, no fresh CHECK seen)'
      } else {
        Write-Host "  Task $task runs as $($s2.UserId), neither the worker nor you: left as it is. Check it, then: $restoreCmd" -ForegroundColor Red
      }
    } catch {
      Write-Host "  Rollback step failed: $($_.Exception.Message)" -ForegroundColor Red
      Write-Host "  Restore your own task in this admin window with: $restoreCmd" -ForegroundColor Red
    }
    if ($listFails.Count -and $verdict -notlike 'ROLLBACK INCOMPLETE*') { $verdict = "ROLLBACK INCOMPLETE (project lists not all put back, commands above; also: $verdict)" }
    Show-StateSafe 'now'
    Result $verdict $(if ($verdict -like 'ROLLED BACK*') { 'Yellow' } else { 'Red' }) 1
  }
  $outcome = 'INSTALLED'
}

# --- 8. Re-pin (only after a successful install) ------------------------------------------------------------------------------
Write-Host "  install result: $outcome" -ForegroundColor Green
if (-not $RePin) { Result "$outcome (re-pin skipped: -NoRePin)" Green 0 }
if (-not $snap['permissions-drift.mjs'] -or -not $snap['permissions-canonical.md']) { Result "$outcome (re-pin skipped: -StagedDrift / -StagedCanonical not given)" Yellow 0 }
Step 'Permission drift patch and re-pin'
$driftDst = Join-Path $claudeDir 'machine\tools\permissions-drift.mjs'
$canonDst = Join-Path $claudeDir 'rules\permissions-canonical.md'
$pinDst = Join-Path $claudeDir 'permissions-approved.json'
$bakRoot = if ($BackupRoot) { $BackupRoot } else { Join-Path $env:USERPROFILE ("archive\{0}\permissions-backup" -f (Get-Date -Format yyyy-MM-dd)) }
$bak = Join-Path $bakRoot ("install-safe-{0}-{1}" -f (Get-Date -Format HHmmss), [guid]::NewGuid().ToString('N').Substring(0, 8))
$orig = @{}      # destination -> @{ Existed; Copy; Hash }
$touched = New-Object System.Collections.Generic.List[string]
function Invoke-Drift([string[]]$DriftArgs) {
  # The drift tool finds ~/.claude through USERPROFILE: point it at the folder being pinned (the same one in a real run).
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  # The admin-only stage copy (checked hash) runs, never the user-writable copy in ~\.claude; node from its admin-owned folder.
  $node = Get-TrustedTool 'node'
  if (-not $node) { throw "node is not installed at $(Join-Path $env:ProgramFiles 'nodejs\node.exe')" }
  if ((Get-FileSha $snap['permissions-drift.mjs'].Path) -ne $snap['permissions-drift.mjs'].Hash) { throw 'the staged drift tool changed' }
  $psi.FileName = $node
  $psi.Arguments = (@("`"$($snap['permissions-drift.mjs'].Path)`"") + $DriftArgs) -join ' '
  $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
  $psi.EnvironmentVariables['USERPROFILE'] = (Split-Path $claudeDir -Parent)
  $psi.WorkingDirectory = $stage
  $p = [Diagnostics.Process]::Start($psi)
  $o = $p.StandardOutput.ReadToEndAsync(); $e = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit(300000)) { try { $p.Kill() } catch { }; return @{ Code = -1; Out = ''; Err = 'drift tool did not finish within 5 minutes' } }
  @{ Code = $p.ExitCode; Out = $o.Result; Err = $e.Result }
}
# Backup first, completely and verified, before any destination changes.
try {
  New-Item -ItemType Directory -Path $bak | Out-Null
  $sums = @()
  foreach ($d in $driftDst, $canonDst, $pinDst) {
    $existed = Test-Path -LiteralPath $d -PathType Leaf
    $copy = Join-Path $bak (Split-Path $d -Leaf)
    $h = $null
    if ($existed) {
      [IO.File]::WriteAllBytes($copy, [IO.File]::ReadAllBytes($d)); $h = Get-FileSha $d
      if ((Get-FileSha $copy) -ne $h) { throw "backup of $d does not match the original" }
      $sums += "$h  $(Split-Path $d -Leaf)"
    } elseif (Test-Path -LiteralPath $d) { throw "$d exists but is not a file" }
    $orig[$d] = @{ Existed = $existed; Copy = $copy; Hash = $h }
  }
  [IO.File]::WriteAllText((Join-Path $bak 'SHA256SUMS'), (($sums -join "`n") + "`n"), (New-Object Text.UTF8Encoding $false))
  Write-Host "  backup of the current files (verified): $bak"
} catch { Write-Host "  could not back up the permission files: $($_.Exception.Message). Nothing was changed." -ForegroundColor Red; Result "$outcome, but RE-PIN NOT DONE (backup failed; permission files unchanged)" Red 1 }
try {
  foreach ($pair in @(@('permissions-drift.mjs', $driftDst), @('permissions-canonical.md', $canonDst))) {
    New-Item -ItemType Directory -Force -Path (Split-Path $pair[1] -Parent) | Out-Null
    $touched.Add($pair[1])
    [IO.File]::WriteAllBytes($pair[1], [IO.File]::ReadAllBytes($snap[$pair[0]].Path))
    if ((Get-FileSha $pair[1]) -ne $snap[$pair[0]].Hash) { throw "$($pair[1]) does not match the checked file after copying" }
    Write-Host "  copied $($pair[0]) (sha256 $($snap[$pair[0]].Hash))"
  }
  $r = Invoke-Drift @('--print-pin')
  if ($r.Code -ne 0) { throw "permissions-drift --print-pin failed (exit $($r.Code))" }
  $pinText = "$($r.Out)".Trim()
  $pin = ConvertFrom-Json $pinText
  if (-not $pin.fingerprint) { throw 'permissions-drift --print-pin printed no fingerprint' }
  if ("$($pin.fingerprint)" -ne $ExpectFingerprint) { throw "the permissions fingerprint is $($pin.fingerprint), not the approved $ExpectFingerprint; the pin was NOT written" }
  # UTF-8 WITHOUT BOM (Windows PowerShell's > writes UTF-16 and Set-Content -Encoding utf8 adds a BOM).
  $touched.Add($pinDst)
  [IO.File]::WriteAllText($pinDst, $pinText + "`n", (New-Object Text.UTF8Encoding $false))
  Write-Host "  pin written: $pinDst"
  $c = Invoke-Drift @()
  $lines = @("$($c.Out)$($c.Err)" -split "`r?`n" | Where-Object { $_ })
  $lines | ForEach-Object { Write-Host "    $_" }
  $errors = @($lines | Where-Object { $_ -match '^\s*ERROR' })
  if ($errors.Count -or $c.Code -ge 2 -or $c.Code -lt 0) { throw "the drift check reports $($errors.Count) ERROR line(s) (exit $($c.Code))" }
} catch {
  Write-Host "  RE-PIN FAILED: $($_.Exception.Message)" -ForegroundColor Red
  $restoreFails = @()
  foreach ($d in $touched) {
    $o = $orig[$d]
    try {
      if ($o.Existed) {
        [IO.File]::WriteAllBytes($d, [IO.File]::ReadAllBytes($o.Copy))
        if ((Get-FileSha $d) -ne $o.Hash) { throw 'restored bytes differ' }
      } elseif (Test-Path -LiteralPath $d) {
        Remove-Item -LiteralPath $d -Force
        if (Test-Path -LiteralPath $d) { throw 'still present' }
      }
    } catch { $restoreFails += $(if ($o.Existed) { "Copy-Item -LiteralPath '$($o.Copy)' -Destination '$d' -Force" } else { "Remove-Item -LiteralPath '$d' -Force" }) }
  }
  if ($restoreFails.Count) {
    Write-Host '  Could NOT put every file back. Run these in this window:' -ForegroundColor Red
    $restoreFails | ForEach-Object { Write-Host "    $_" }
    Result "$outcome, but RE-PIN FAILED and the previous permission files were NOT all restored (commands above)" Red 1
  }
  Write-Host "  the previous files were put back and verified (backup: $bak)."
  Result "$outcome, but RE-PIN FAILED (previous permission files restored)" Red 1
}
Result "$outcome + RE-PIN OK" Green 0
