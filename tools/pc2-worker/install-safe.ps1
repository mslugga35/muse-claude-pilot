# The ONE command the owner runs to install the isolated worker (2026-12-11). ADMIN Windows PowerShell 5.1.
#   1. Checks the staged files first (SHA-256 when -Expect*Hash is given; the lists must be JSON arrays of names).
#   2. Runs preflight.ps1 (read-only; asks for the 3 keys) BEFORE anything is switched off. A failed preflight stops here
#      and NOTHING is changed.
#   3. Copies the staged repos.json / repos-deny.json into C:\ProgramData\MuseOps\<PC>\ (worker-identity.ps1 keeps them and
#      sets their ACL: the worker reads, cannot change).
#   4. Runs worker-identity.ps1 -Machine <PC> -RestoreOld (it asks for the 3 keys again: the keys are not handed over between
#      processes on purpose).
#   5. Verifies: task MuseOps-<PC>Worker exists, runs as museops-<pc>, is enabled, LastTaskResult 0.
#   6. On ANY failure rolls back: the owner's old task (restored by -RestoreOld or only switched off) is enabled and started,
#      and the owner's worker log must show a fresh CHECK. Prints ROLLED BACK (or ROLLBACK INCOMPLETE with the exact command).
#   7. Only after a successful install (-RePin, on by default; -NoRePin turns it off): copies the owner-approved permissions-drift.mjs and
#      permissions-canonical.md into ~/.claude, writes the approval pin (UTF-8, no BOM) and requires a drift check without ERROR.
#      The three files are backed up first and put back if the check fails.
# A run on a PC where the worker is already installed (task runs as the worker, enabled, last result 0) changes nothing but the
# re-pin; -Reinstall installs again anyway.
# Usage: see the -? help or the report in the PR. Example:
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
  [double]$WaitMinutes = 4,
  [double]$VerifyMinutes = 5,
  # Test only (each one is rejected unless -TestMode; -TestMode refuses real task names and paths outside %TEMP%).
  [switch]$TestMode,
  [string]$TaskName, [string]$WorkerUser, [string]$BaseDir, [string]$InstallerScript, [string]$PreflightScript,
  [string]$ClaudeHome, [string]$OwnerLogFile, [string]$TestWorkerDescription, [string]$BackupRoot, [string]$TaskBackupDir
)
$ErrorActionPreference = 'Stop'
if ($NoRePin) { $RePin = $false }
function Step($t) { Write-Host "== $t" -ForegroundColor Cyan }
function Result([string]$Word, [string]$Color, [int]$Code) { Write-Host "RESULT: $Word" -ForegroundColor $Color; exit $Code }

if ($PSVersionTable.PSVersion.Major -ne 5) { Write-Host 'Run this with Windows PowerShell 5.1 (powershell.exe), not pwsh.' -ForegroundColor Red; Result 'NOT INSTALLED (nothing was changed)' Red 1 }
$testOnly = 'TaskName', 'WorkerUser', 'BaseDir', 'InstallerScript', 'PreflightScript', 'ClaudeHome', 'OwnerLogFile', 'TestWorkerDescription', 'BackupRoot', 'TaskBackupDir'
foreach ($p in $testOnly) { if ($PSBoundParameters.ContainsKey($p) -and -not $TestMode) { Write-Host "-$p is for tests only (needs -TestMode)." -ForegroundColor Red; Result 'NOT INSTALLED (nothing was changed)' Red 1 } }
. (Join-Path $PSScriptRoot 'proof-lib.ps1')

$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
function Test-UnderTemp([string]$Path) { return [bool]($Path -and [IO.Path]::GetFullPath($Path).StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase)) }
if ($TestMode) {
  $bad = @()
  if ($TaskName -notlike 'MuseOps-ZZTEST*') { $bad += '-TaskName must start with MuseOps-ZZTEST' }
  foreach ($p in 'BaseDir', 'OwnerLogFile', 'TaskBackupDir') { if (-not (Test-UnderTemp (Get-Variable $p -ValueOnly))) { $bad += "-$p must be under $tempRoot" } }
  foreach ($p in 'ClaudeHome', 'BackupRoot') { if ($RePin -and -not (Test-UnderTemp (Get-Variable $p -ValueOnly))) { $bad += "-$p must be under $tempRoot" } }
  if ($bad.Count) { Write-Host "TestMode refused: $($bad -join '; ')" -ForegroundColor Red; Result 'NOT INSTALLED (nothing was changed)' Red 1 }
  Write-Host "TEST MODE: task $TaskName, base $BaseDir" -ForegroundColor Yellow
} else {
  $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $admin) { Write-Host 'Open Windows PowerShell as Administrator, then run this again.' -ForegroundColor Red; Result 'NOT INSTALLED (nothing was changed)' Red 1 }
}

$task = if ($TaskName) { $TaskName } else { "MuseOps-${Machine}Worker" }
$user = if ($WorkerUser) { $WorkerUser } else { "museops-$($Machine.ToLower())" }
$base = if ($BaseDir) { $BaseDir } else { Join-Path $env:ProgramData "MuseOps\$Machine" }
$installer = if ($InstallerScript) { $InstallerScript } else { Join-Path $PSScriptRoot 'worker-identity.ps1' }
$preflight = if ($PreflightScript) { $PreflightScript } else { Join-Path $PSScriptRoot 'preflight.ps1' }
$claudeDir = if ($ClaudeHome) { $ClaudeHome } else { Join-Path $env:USERPROFILE '.claude' }
$ownerLog = if ($OwnerLogFile) { $OwnerLogFile } else { Join-Path $env:LOCALAPPDATA 'muse-ops-worker\worker.log' }
$taskBak = if ($TaskBackupDir) { $TaskBackupDir } else { Join-Path $env:LOCALAPPDATA 'muse-ops-worker\task-backups' }
$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$me = [Security.Principal.WindowsIdentity]::GetCurrent()
$ownerName = $me.Name.Split('\')[-1]; $ownerSid = $me.User.Value
$restoreCmd = "powershell -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'worker-identity.ps1')`" -Machine $Machine -Remove -RestoreOld"

function Get-TaskState {
  $t = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
  if (-not $t) { return @{ Exists = $false; IsWorker = $false; IsOwner = $false; Enabled = $false; LastResult = $null; UserId = '' } }
  $uid = "$($t.Principal.UserId)"
  $isWorker = if ($TestMode -and $TestWorkerDescription) { "$($t.Description)" -eq $TestWorkerDescription } else { Test-WorkerPrincipal $uid $user }
  $isOwner = (-not $isWorker) -and ((Test-WorkerPrincipal $uid $ownerName) -or $uid -eq $ownerSid)
  $info = Get-ScheduledTaskInfo -TaskName $task -ErrorAction SilentlyContinue
  @{ Exists = $true; IsWorker = $isWorker; IsOwner = $isOwner; Enabled = ("$($t.State)" -ne 'Disabled'); LastResult = $(if ($info) { $info.LastTaskResult } else { $null }); UserId = $uid }
}
function Show-State([string]$Label, $S) {
  if (-not $S.Exists) { Write-Host "  ${Label}: task $task does not exist"; return }
  $who = if ($S.IsWorker) { 'the worker' } elseif ($S.IsOwner) { 'the OWNER' } else { 'someone else' }
  $last = if ($null -eq $S.LastResult) { 'unknown' } else { '0x{0:X}' -f [long]$S.LastResult }
  Write-Host "  ${Label}: task $task runs as $($S.UserId) ($who), $(if ($S.Enabled) { 'enabled' } else { 'DISABLED' }), last result $last"
}
function Get-FileSha([string]$Path) { (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLower() }
function Assert-Staged([string]$Label, [string]$Path, [string]$Expect, [switch]$List) {
  if ($Expect -and -not $Path) { throw "-Expect hash given for $Label but no staged file" }
  if (-not $Path) { return }
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "$Label not found: $Path" }
  $h = Get-FileSha $Path
  if ($Expect -and $h -ne $Expect.Trim().ToLower()) { throw "$Label hash mismatch: $Path is $h, expected $Expect" }
  if ($List) { $n = @(Read-RepoList $Path).Count; Write-Host "  $Label OK: $n names, sha256 $h" } else { Write-Host "  $Label OK: sha256 $h" }
}
function Get-LogLineCount { if (Test-Path -LiteralPath $ownerLog) { @(Get-Content -LiteralPath $ownerLog).Count } else { 0 } }
function Wait-FreshCheck([int]$Before) {
  $end = (Get-Date).AddMinutes($WaitMinutes)
  while ((Get-Date) -lt $end) {
    if (Test-Path -LiteralPath $ownerLog) {
      foreach ($l in @(Get-Content -LiteralPath $ownerLog | Select-Object -Skip $Before)) {
        try { if ((ConvertFrom-Json $l).event -eq 'CHECK') { return $true } } catch { }
      }
    }
    Start-Sleep -Seconds 3
  }
  $false
}

# --- 1. Staged files --------------------------------------------------------------------------------------------------
Step 'Staged files'
try {
  Assert-Staged 'repos.json' $StagedRepos $ExpectRepoHash -List
  Assert-Staged 'repos-deny.json' $StagedDeny $ExpectDenyHash -List
  if ($RePin) {
    Assert-Staged 'permissions-drift.mjs' $StagedDrift $ExpectDriftHash
    Assert-Staged 'permissions-canonical.md' $StagedCanonical $ExpectCanonicalHash
  }
} catch { Write-Host "  FAILED: $($_.Exception.Message)" -ForegroundColor Red; Result 'NOT INSTALLED (nothing was changed)' Red 1 }

# --- 2. Current state ---------------------------------------------------------------------------------------------------
Step 'Current state'
$s0 = Get-TaskState
Show-State 'before' $s0
$outcome = $null
if ($s0.Exists -and $s0.IsWorker -and $s0.Enabled -and $s0.LastResult -eq 0 -and -not $Reinstall) {
  Write-Host '  The worker is already installed and healthy: nothing to install (use -Reinstall to install again). The staged project lists were NOT copied.'
  $outcome = 'ALREADY INSTALLED'
}

if (-not $outcome) {
  # --- 3. Preflight (read-only) -----------------------------------------------------------------------------------------
  Step 'Preflight (read-only; nothing has been changed so far)'
  $pfRepos = if ($StagedRepos) { $StagedRepos } else { Join-Path $base 'repos.json' }
  $pfDeny = if ($StagedDeny) { $StagedDeny } else { Join-Path $base 'repos-deny.json' }
  & $ps -NoProfile -ExecutionPolicy Bypass -File $preflight -Machine $Machine -Repos $pfRepos -Deny $pfDeny
  $pfCode = $LASTEXITCODE
  if ($pfCode -ne 0) {
    Write-Host "  Preflight failed (exit $pfCode). Nothing was switched off or changed." -ForegroundColor Red
    Show-State 'now' (Get-TaskState)
    Result 'NOT INSTALLED (preflight failed; nothing was changed)' Red 1
  }

  # --- 4. Project lists -------------------------------------------------------------------------------------------------
  $failure = $null
  try {
    if ($StagedRepos -or $StagedDeny) {
      Step "Project lists into $base"
      New-Item -ItemType Directory -Force -Path $base | Out-Null
      foreach ($pair in @(@($StagedRepos, 'repos.json'), @($StagedDeny, 'repos-deny.json'))) {
        if (-not $pair[0]) { continue }
        $dst = Join-Path $base $pair[1]
        $want = Get-FileSha $pair[0]
        Copy-Item -LiteralPath $pair[0] -Destination $dst -Force
        if ((Get-FileSha $dst) -ne $want) { throw "$dst does not match the staged file after copying" }
        Write-Host "  $($pair[1]) copied (sha256 $want)"
      }
    }
  } catch { $failure = "copying the project lists failed: $($_.Exception.Message)" }
  if ($failure) {
    # The worker task has not been touched yet: report, do not roll anything back.
    Write-Host "  $failure" -ForegroundColor Red
    Show-State 'now' (Get-TaskState)
    Result 'NOT INSTALLED (the task was not touched)' Red 1
  }

  # --- 5. Install -------------------------------------------------------------------------------------------------------
  Step "Install: $installer -Machine $Machine -RestoreOld (it asks for the 3 keys again)"
  try {
    & $ps -NoProfile -ExecutionPolicy Bypass -File $installer -Machine $Machine -RestoreOld
    $instCode = $LASTEXITCODE
    if ($instCode -ne 0) { $failure = "the installer failed (exit $instCode)" }
  } catch { $failure = "the installer could not run: $($_.Exception.Message)" }

  # --- 6. Verify --------------------------------------------------------------------------------------------------------
  if (-not $failure) {
    Step 'Verify'
    $end = (Get-Date).AddMinutes($VerifyMinutes)
    $s1 = Get-TaskState
    while ($s1.Exists -and $s1.LastResult -eq 267009 -and (Get-Date) -lt $end) { Start-Sleep -Seconds 5; $s1 = Get-TaskState } # 0x41301 = running
    Show-State 'after' $s1
    if (-not $s1.Exists) { $failure = "task $task does not exist after the install" }
    elseif (-not $s1.IsWorker) { $failure = "task $task does not run as $user" }
    elseif (-not $s1.Enabled) { $failure = "task $task is disabled" }
    elseif ($s1.LastResult -ne 0) { $failure = ('task {0} last result is 0x{1:X}, not 0' -f $task, [long]$s1.LastResult) }
  }

  # --- 7. Roll back on any failure -------------------------------------------------------------------------------------
  if ($failure) {
    Write-Host "  FAILED: $failure" -ForegroundColor Red
    Step 'Roll back'
    $s2 = Get-TaskState
    Show-State 'found' $s2
    $rolled = $false
    try {
      if (-not $s2.Exists -and -not $s0.Exists) {
        Write-Host "  There was no task $task before this run and there is none now: nothing to restore."
        Show-State 'now' $s2
        Result 'ROLLED BACK (no task existed before; none exists now)' Yellow 1
      } elseif (-not $s2.Exists) {
        $xml = Get-ChildItem -LiteralPath $taskBak -Filter 'before-identity-*.xml' -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -Last 1
        Write-Host "  Task $task is missing and was not restored. Restore it in this admin window with:" -ForegroundColor Red
        if ($xml) { Write-Host "    Register-ScheduledTask -TaskName '$task' -Xml (Get-Content -Raw '$($xml.FullName)') -Force; Enable-ScheduledTask -TaskName '$task'; Start-ScheduledTask -TaskName '$task'" }
        else { Write-Host "    (no backup in $taskBak) $restoreCmd" }
      } elseif ($s2.IsWorker) {
        Disable-ScheduledTask -TaskName $task | Out-Null; Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
        Write-Host "  The new worker task did not verify; it is now DISABLED. To undo the install and bring back your own task:" -ForegroundColor Red
        Write-Host "    $restoreCmd"
      } elseif ($s2.IsOwner) {
        if (-not $s2.Enabled) { Enable-ScheduledTask -TaskName $task | Out-Null; Write-Host "  re-enabled your own task $task" }
        $before = Get-LogLineCount
        Start-ScheduledTask -TaskName $task
        $s3 = Get-TaskState
        if ($s3.Enabled -and $s3.IsOwner) { $rolled = $true }
      } else {
        Write-Host "  Task $task runs as $($s2.UserId), neither the worker nor you: left as it is. Check it, then: $restoreCmd" -ForegroundColor Red
      }
    } catch { Write-Host "  Rollback step failed: $($_.Exception.Message)" -ForegroundColor Red; $rolled = $false }
    if (-not $rolled) { Show-State 'now' (Get-TaskState); Result 'ROLLBACK INCOMPLETE (see the command above)' Red 1 }
    Write-Host "  waiting up to $WaitMinutes min for a fresh CHECK in $ownerLog ..."
    if (Wait-FreshCheck $before) { Write-Host '  your own worker logged a fresh CHECK.' -ForegroundColor Green; Show-State 'now' (Get-TaskState); Write-Host '  Left in place on purpose: the (disabled) worker user and the copied project lists; re-running this command reuses them.'; Result 'ROLLED BACK (your own worker is running again)' Yellow 1 }
    Write-Host "  WARNING: no fresh CHECK in $ownerLog within $WaitMinutes min, although the task is enabled and was started. Look at the log." -ForegroundColor Red
    Show-State 'now' (Get-TaskState)
    Result 'ROLLED BACK (task enabled and started, but NO fresh CHECK seen yet)' Red 1
  }
  $outcome = 'INSTALLED'
}

# --- 8. Re-pin (only after a successful install) -------------------------------------------------------------------------
Write-Host "  install result: $outcome" -ForegroundColor Green
if (-not $RePin) { Result "$outcome (re-pin skipped: -NoRePin)" Green 0 }
if (-not $StagedDrift -or -not $StagedCanonical) { Result "$outcome (re-pin skipped: -StagedDrift / -StagedCanonical not given)" Yellow 0 }
Step 'Permission drift patch and re-pin'
$driftDst = Join-Path $claudeDir 'machine\tools\permissions-drift.mjs'
$canonDst = Join-Path $claudeDir 'rules\permissions-canonical.md'
$pinDst = Join-Path $claudeDir 'permissions-approved.json'
$bakRoot = if ($BackupRoot) { $BackupRoot } else { Join-Path $env:USERPROFILE ("archive\{0}\permissions-backup" -f (Get-Date -Format yyyy-MM-dd)) }
$bak = Join-Path $bakRoot ("install-safe-" + (Get-Date -Format HHmmss))
$saved = @{}
function Restore-Pinned {
  foreach ($d in $driftDst, $canonDst, $pinDst) {
    try {
      if ($saved[$d]) { Copy-Item -LiteralPath $saved[$d] -Destination $d -Force }
      elseif (Test-Path -LiteralPath $d) { Remove-Item -LiteralPath $d -Force }
    } catch { Write-Host "  could not put back ${d}: $($_.Exception.Message)" -ForegroundColor Red }
  }
}
function Invoke-Drift([string[]]$DriftArgs) {
  # The drift tool finds ~/.claude through USERPROFILE: point it at the folder being pinned (the same one in a real run).
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = (Get-Command node).Source
  $psi.Arguments = (@("`"$driftDst`"") + $DriftArgs) -join ' '
  $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
  $psi.EnvironmentVariables['USERPROFILE'] = (Split-Path $claudeDir -Parent)
  $psi.WorkingDirectory = $claudeDir
  $p = [Diagnostics.Process]::Start($psi)
  $o = $p.StandardOutput.ReadToEndAsync(); $e = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit(300000)) { try { $p.Kill() } catch { }; return @{ Code = -1; Out = ''; Err = 'drift tool did not finish within 5 minutes' } }
  @{ Code = $p.ExitCode; Out = $o.Result; Err = $e.Result }
}
try {
  New-Item -ItemType Directory -Force -Path $bak | Out-Null
  $sums = @()
  foreach ($d in $driftDst, $canonDst, $pinDst) {
    if (Test-Path -LiteralPath $d) {
      $copy = Join-Path $bak (Split-Path $d -Leaf); Copy-Item -LiteralPath $d -Destination $copy -Force; $saved[$d] = $copy
      $sums += "$(Get-FileSha $copy)  $(Split-Path $d -Leaf)"
    }
  }
  [IO.File]::WriteAllText((Join-Path $bak 'SHA256SUMS'), (($sums -join "`n") + "`n"), (New-Object Text.UTF8Encoding $false))
  Write-Host "  backup of the current files: $bak"
  foreach ($pair in @(@($StagedDrift, $driftDst), @($StagedCanonical, $canonDst))) {
    New-Item -ItemType Directory -Force -Path (Split-Path $pair[1] -Parent) | Out-Null
    $want = Get-FileSha $pair[0]
    Copy-Item -LiteralPath $pair[0] -Destination $pair[1] -Force
    if ((Get-FileSha $pair[1]) -ne $want) { throw "$($pair[1]) does not match the staged file after copying" }
    Write-Host "  copied $(Split-Path $pair[1] -Leaf) (sha256 $want)"
  }
  $r = Invoke-Drift @('--print-pin')
  if ($r.Code -ne 0) { throw "permissions-drift --print-pin failed (exit $($r.Code)): $($r.Out)$($r.Err)" }
  $pinText = "$($r.Out)".Trim()
  $pin = ConvertFrom-Json $pinText
  if (-not $pin.fingerprint) { throw 'permissions-drift --print-pin printed no fingerprint' }
  # UTF-8 WITHOUT BOM (Windows PowerShell's > and Set-Content -Encoding utf8 would add a BOM or write UTF-16).
  [IO.File]::WriteAllText($pinDst, $pinText + "`n", (New-Object Text.UTF8Encoding $false))
  Write-Host "  pin written: $pinDst"
  $c = Invoke-Drift @()
  $lines = @("$($c.Out)$($c.Err)" -split "`r?`n" | Where-Object { $_ })
  $lines | ForEach-Object { Write-Host "    $_" }
  $errors = @($lines | Where-Object { $_ -match '^\s*ERROR' })
  if ($errors.Count -or $c.Code -ge 2 -or $c.Code -lt 0) { throw "the drift check still reports $($errors.Count) ERROR line(s) (exit $($c.Code))" }
} catch {
  Write-Host "  RE-PIN FAILED: $($_.Exception.Message)" -ForegroundColor Red
  Restore-Pinned
  Write-Host "  the previous drift tool, rules file and pin were put back (backup: $bak)."
  Result "$outcome, but RE-PIN FAILED (previous permission files restored)" Red 1
}
Result "$outcome + RE-PIN OK" Green 0
