# The ONE command the owner runs to install the isolated worker (2026-12-11). ADMIN Windows PowerShell 5.1.
#   1. Snapshots the staged files once into an admin-only folder and checks them there (SHA-256 when -Expect*Hash is given;
#      the lists must be JSON arrays of names). Every later step uses exactly those snapshot bytes.
#   2. Asks for the 3 keys ONCE (hidden; keys typed ahead are cleared first, an empty or malformed entry is asked again), then
#      runs preflight.ps1 (read-only) with them on the SAME project lists the installer will use, BEFORE anything is
#      switched off. A failed preflight stops here and NOTHING is changed.
#   3. Copies the snapshot repos.json / repos-deny.json into C:\ProgramData\MuseOps\<PC>\ (worker-identity.ps1 keeps them and
#      sets their ACL: the worker reads, cannot change). The previous lists are kept and put back if the install fails.
#   4. Runs worker-identity.ps1 -Machine <PC> -RestoreOld with the SAME keys. Keys reach both child scripts only as 3 lines on
#      their stdin (a private pipe; -KeysFromStdin): never on a command line, in a file, a log or a transcript. Until 2026-12-12 the
#      installer asked again, and Enter presses made during the slow preflight sat in the console buffer and answered its hidden
#      prompts with empty keys ("A key looks too short", exit 1, rollback). A failing child's exit code stops the run at once; its
#      reason (-ResultFile, no key material) is shown with the rollback.
#   Tasks: the isolated worker has its OWN task \MuseOps-<PC>Worker-Isolated. The owner's existing \MuseOps-<PC>Worker (it may run
#   with a stored password that cannot be re-created) is NEVER unregistered or replaced: the installer only DISABLES it, a
#   rollback only ENABLES it again (no password), and after a verified install it stays disabled as a zero-password way back.
#   5. Verifies HEALTH, not job length: task \MuseOps-<PC>Worker-Isolated exists, its principal is the LOCAL museops-<pc> account (by
#      SID), it is enabled, and either its last run ended with 0 or it is running a job it started after this install (a fresh
#      CHECK or RUN_START in the worker's own log). A real job may take up to 45 minutes; that is not a failure.
#   KEYS ARE KEPT (owner 2026-12-12): before asking, it reads which keys a kept worker still has (worker-identity.ps1 -KeyStatus,
#   read-only). If the worker user, its stored keys and its own task (which holds the worker's password) exist, the install
#   RESUMES (-Resume): no password reset, and ONLY the missing keys are asked (none, or e.g. only the GitHub token after an
#   over-broad one was signed out); the preflight checks only those. -ReplaceKeys asks for all 3 and replaces them.
#   6. On ANY failure rolls back AUTOMATICALLY to the state at the start of this run: a new worker is switched OFF (task and user
#      disabled) but NOT removed, so its stored keys stay usable and a re-run asks only for missing ones (the report says which
#      keys were kept); only an explicit worker-identity.ps1 -Remove deletes it. The previous project lists are put back, and the owner's task,
#      if it was enabled at the start, is ENABLED again and started; its log must then show a fresh CHECK from that start
#      => ROLLED BACK. No fresh CHECK => ROLLBACK UNCONFIRMED. A failed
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
  # Ask for all 3 keys and replace the stored ones (new worker password). Default: keep stored keys, ask only for missing ones.
  [switch]$ReplaceKeys,
  # Required with -StagedDrift: the fingerprint the pin must carry (permissions-drift.mjs --print-pin). A different one stops
  # the re-pin before the pin is written.
  [string]$ExpectFingerprint,
  # Install even without repos-deny.json (excluded private repositories are then NOT checked). Default: a missing list fails.
  [switch]$NoDenyList,
  [double]$WaitMinutes = 4,
  [double]$VerifyMinutes = 5,
  [double]$RemoveMinutes = 10,
  # Hard limits for the two child scripts. A child still running then is stopped (with its child processes) and counted as
  # failed, so the rollback always runs (a hung installer must never leave the owner's task switched off).
  [double]$PreflightMinutes = 30,
  [double]$InstallerMinutes = 60,
  # Test only (each one is rejected unless -TestMode; -TestMode refuses real task names, requires fake preflight AND installer
  # scripts, and refuses every path outside %TEMP%).
  [switch]$TestMode,
  [string]$TaskName, [string]$WorkerUser, [string]$BaseDir, [string]$InstallerScript, [string]$PreflightScript,
  [string]$ClaudeHome, [string]$OwnerLogFile, [string]$TestWorkerDescription, [string]$BackupRoot, [string]$TaskBackupDir, [string]$SeedDir,
  [string]$WorkerLogFile, [string]$OwnerTaskName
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
$testOnly = 'TaskName', 'WorkerUser', 'BaseDir', 'InstallerScript', 'PreflightScript', 'ClaudeHome', 'OwnerLogFile', 'TestWorkerDescription', 'BackupRoot', 'TaskBackupDir', 'SeedDir', 'WorkerLogFile', 'OwnerTaskName'
foreach ($p in $testOnly) { if ($PSBoundParameters.ContainsKey($p) -and -not $TestMode) { Write-Host "-$p is for tests only (needs -TestMode)." -ForegroundColor Red; Result 'NOT INSTALLED (nothing was changed)' Red 1 } }
. (Join-Path $PSScriptRoot 'proof-lib.ps1')

$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
function Test-UnderTemp([string]$Path) { return [bool]($Path -and [IO.Path]::GetFullPath($Path).StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase)) }
if ($TestMode) {
  $bad = @()
  if ($TaskName -notlike 'MuseOps-ZZTEST*') { $bad += '-TaskName must start with MuseOps-ZZTEST' }
  if ($OwnerTaskName -notlike 'MuseOps-ZZTEST*' -or $OwnerTaskName -eq $TaskName) { $bad += '-OwnerTaskName must start with MuseOps-ZZTEST and differ from -TaskName' }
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

$names = Get-WorkerTaskNames $Machine
$task = if ($TaskName) { $TaskName } else { $names.Worker }               # the isolated worker's own task
$ownerTask = if ($OwnerTaskName) { $OwnerTaskName } else { $names.Owner } # the owner's task: only ever disabled / enabled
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
# The way back never needs a password: the owner's task is never removed, only disabled.
$restoreCmd = "Disable-ScheduledTask -TaskName '$task'; Enable-ScheduledTask -TaskName '$ownerTask'; Start-ScheduledTask -TaskName '$ownerTask'"

# Keys typed ahead (an Enter pressed while a slow step ran, the line end of a paste) wait in the console input buffer and would
# answer the next hidden prompt at once. Cleared before every prompt. No console (tests): nothing to clear.
function Clear-TypeAhead { try { $Host.UI.RawUI.FlushInputBuffer() } catch { } }
# Text to SecureString without binding the text to a cmdlet parameter (ConvertTo-SecureString -AsPlainText would put it in
# PowerShell module logging / the event log where that is enabled).
function New-SecureText([string]$Text) { $ss = New-Object Security.SecureString; foreach ($c in $Text.ToCharArray()) { $ss.AppendChar($c) }; $ss.MakeReadOnly(); return $ss }
function ConvertFrom-Secure([Security.SecureString]$S) { $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($S); try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) } }
# The 3 keys, asked once. A too-short or wrongly shaped entry is asked again (3 tries) instead of failing the whole run.
# Only the keys named in $Names (canonical order crosswalk, claude, github); the stored ones are never asked again.
function Read-InstallKeys([string[]]$Names = @('crosswalk', 'claude', 'github')) {
  $all = @('crosswalk', 'claude', 'github')
  if ($TestMode -and $env:MUSEOPS_INSTALL_TEST_KEYS) {
    $tk = @($env:MUSEOPS_INSTALL_TEST_KEYS.Split(',')); Remove-Item Env:MUSEOPS_INSTALL_TEST_KEYS
    return @(for ($i = 0; $i -lt 3; $i++) { if ($Names -contains $all[$i]) { New-SecureText $tk[$i] } })
  }
  $keyName = @{ PC1 = 'Claude Code PC1'; PC2 = 'Pilot Harness (Claude Code PC2)' }[$Machine]
  $ask = @(
    @("  1) Crosswalk: crosswalk.to/keys -> New key named EXACTLY `"$keyName`" (the peer worker trusts only this name), room museclaudepilot ONLY, posts + tasks allowed, no admin.", '  Paste the Crosswalk key', $false, 'crosswalk'),
    @('  2) Claude: in a second (normal) PowerShell window run  claude setup-token  , sign in, copy the token it prints.', '  Paste the Claude token', $false, 'claude'),
    @("  3) GitHub: github.com/settings/personal-access-tokens/new -> name museops-$($Machine.ToLower()), Only select repositories = the ones in repos.json (never employer ones), Contents + Pull requests: Read-only.", '  Paste the GitHub token', $true, 'github'))
  foreach ($a in @($ask | Where-Object { $Names -contains $_[3] })) {
    Write-Host $a[0]
    $ok = $null
    for ($try = 1; $try -le 3 -and -not $ok; $try++) {
      # Test only: simulate a slow step right before the prompt, so a test can type ahead deterministically.
      if ($TestMode -and $env:MUSEOPS_TEST_PROMPT_DELAY_MS) { Start-Sleep -Milliseconds ([int]$env:MUSEOPS_TEST_PROMPT_DELAY_MS) }
      Clear-TypeAhead
      $k = Read-Host -AsSecureString $a[1]
      # Capped at 1000 characters: all 3 keys then fit in the pipe buffer, so handing them to a child never waits on it.
      $why = if ($k.Length -lt 20) { 'too short (empty or cut off)' } elseif ($k.Length -gt 1000) { 'too long (more than 1000 characters)' } elseif ($a[2] -and -not (Test-GitHubTokenShape (ConvertFrom-Secure $k))) { 'not a fine-grained GitHub token (github_pat_...)' } else { $null }
      if ($why) { $k.Dispose(); Write-Host "    That key is $why. Paste it again." -ForegroundColor Yellow } else { $ok = $k }
    }
    if (-not $ok) { Write-Host '  No valid key after 3 tries.' -ForegroundColor Red; Result 'NOT INSTALLED (nothing was changed)' Red 1 }
    $ok
  }
}
# Runs a child script with the keys on its stdin (a private pipe). Its output still goes to this console, live. -NonInteractive: a
# child that tried to prompt anyway fails at once instead of waiting or reading this pipe. The 3 lines are far below the pipe
# buffer, so writing them never waits on the child; the child reads them first thing. Returns @{ Code; Why }: Code is the exit
# code, or -1 when the child had to be stopped at the time limit; Why says what went wrong besides a plain non-zero exit.
function Invoke-WithKeys([string]$File, [string[]]$ArgList, [object[]]$Keys, [double]$Minutes) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $ps
  $psi.Arguments = (@('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', "`"$File`"") + @($ArgList | ForEach-Object { "`"$_`"" })) -join ' '
  $psi.UseShellExecute = $false; $psi.RedirectStandardInput = $true
  $p = [Diagnostics.Process]::Start($psi)
  $null = $p.Handle # PS 5.1: without touching Handle, ExitCode can stay empty after the process ends
  $why = $null
  try { foreach ($k in $Keys) { $p.StandardInput.WriteLine((ConvertFrom-Secure $k)) } } catch { $why = 'the keys could not be handed over (the child ended early)' } finally { try { $p.StandardInput.Close() } catch { } }
  if (-not $p.WaitForExit([int]([Math]::Max(0.05, $Minutes) * 60000))) {
    # Stop the child AND what it started (git, gh, claude...), each wait bounded, and confirm it is gone before the rollback.
    try { $tk = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\taskkill.exe') -ArgumentList @('/PID', $p.Id, '/T', '/F') -NoNewWindow -PassThru; $null = $tk.WaitForExit(30000) } catch { }
    if (-not $p.WaitForExit(30000)) { try { $p.Kill() } catch { }; $null = $p.WaitForExit(30000) }
    if (-not $p.HasExited) { return @{ Code = -2; Why = "it did not finish within $Minutes min and could NOT be stopped (process $($p.Id) is still running; the rollback runs anyway)" } }
    return @{ Code = -1; Why = "it did not finish within $Minutes min and was stopped" }
  }
  $p.WaitForExit() # flush: the bounded wait can return before the exit code is final
  $code = $p.ExitCode
  if ($why -and $code -eq 0) { $code = 1 } # a run that never got its keys is a failure even if the child said 0
  return @{ Code = $code; Why = $why }
}

# SID of a task principal ("user", "MACHINE\user" or a SID). $null when it does not resolve.
function Get-PrincipalSid([string]$UserId) {
  if (-not $UserId) { return $null }
  if ($UserId -match '^S-1-[0-9-]+$') { return $UserId }
  try { return ([Security.Principal.NTAccount]$UserId).Translate([Security.Principal.SecurityIdentifier]).Value } catch { return $null }
}
# State of exactly \<Name> (default: the worker task). A task that does not exist is Exists=$false; any OTHER query error throws
# (never read as "missing").
function Get-TaskState([string]$Name = $task) {
  try { $t = Get-ScheduledTask -TaskName $Name -TaskPath '\' -ErrorAction Stop }
  catch {
    if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { return @{ Name = $Name; Exists = $false; IsWorker = $false; IsOwner = $false; Enabled = $false; LastResult = $null; UserId = ''; LogonType = '' } }
    throw "could not query task ${Name}: $($_.Exception.Message)"
  }
  $uid = "$($t.Principal.UserId)"
  $sid = Get-PrincipalSid $uid
  if ($TestMode -and $TestWorkerDescription) { $isWorker = "$($t.Description)" -eq $TestWorkerDescription }
  else {
    $wu = Get-LocalUser -Name $user -ErrorAction SilentlyContinue
    $isWorker = [bool]($wu -and $sid -and $sid -eq $wu.SID.Value)
  }
  $isOwner = (-not $isWorker) -and $sid -eq $ownerSid
  $info = Get-ScheduledTaskInfo -TaskName $Name -TaskPath '\' -ErrorAction Stop
  @{ Name = $Name; Exists = $true; IsWorker = $isWorker; IsOwner = $isOwner; Enabled = ("$($t.State)" -ne 'Disabled'); LastResult = $info.LastTaskResult; UserId = $uid; LogonType = "$($t.Principal.LogonType)" }
}
function Show-State([string]$Label, $S) {
  if (-not $S.Exists) { Write-Host "  ${Label}: task $($S.Name) does not exist"; return }
  $who = if ($S.IsWorker) { 'the worker' } elseif ($S.IsOwner) { 'the OWNER' } else { 'someone else' }
  $last = if ($null -eq $S.LastResult) { 'unknown' } else { '0x{0:X}' -f [long]$S.LastResult }
  Write-Host "  ${Label}: task $($S.Name) runs as $($S.UserId) ($who, logon $($S.LogonType)), $(if ($S.Enabled) { 'enabled' } else { 'DISABLED' }), last result $last"
}
function Show-StateSafe([string]$Label) { foreach ($n in $task, $ownerTask) { try { Show-State $Label (Get-TaskState $n) } catch { Write-Host "  ${Label}: $($_.Exception.Message)" -ForegroundColor Red } } }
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
    $o = Get-TaskState $ownerTask
    if ($o.Exists -and $o.Enabled) { return @{ Ok = $false; Why = "your own task $ownerTask is still enabled (two workers would work the board)" } }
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
# Which keys a kept worker still has (worker-identity.ps1 -KeyStatus: read-only, no key is read). Returns
# @{ State = fresh|resumable|orphaned; Kept; Needed }. Throws when it cannot be read: guessing "fresh" would reset the password
# of a worker that has stored keys.
function Get-KeyStatus {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $ps
  $psi.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$installer`" -Machine $Machine -KeyStatus"
  $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.RedirectStandardInput = $true
  $p = [Diagnostics.Process]::Start($psi)
  $o = $p.StandardOutput.ReadToEndAsync(); $e = $p.StandardError.ReadToEndAsync(); $p.StandardInput.Close()
  if (-not $p.WaitForExit(120000)) { try { $p.Kill() } catch { }; throw 'the key status check did not finish within 2 minutes' }
  $p.WaitForExit()
  $kv = @{}; foreach ($l in @("$($o.Result)" -split "`r?`n")) { if ($l -match '^(KEYSTATE|KEPT|NEEDED)=(.*)$') { $kv[$Matches[1]] = $Matches[2].Trim() } }
  if ($p.ExitCode -ne 0 -or $kv['KEYSTATE'] -notin 'fresh', 'resumable', 'orphaned') { throw "the key status check failed (exit $($p.ExitCode)): $("$($e.Result)".Trim())" }
  $split = { param($t) @("$t" -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ -in 'crosswalk', 'claude', 'github' }) }
  @{ State = $kv['KEYSTATE']; Kept = @(& $split $kv['KEPT']); Needed = @(& $split $kv['NEEDED']) }
}
function Show-KeyReport($Ks) {
  if ($Ks.State -eq 'resumable') {
    Write-Host "  Stored keys KEPT and still valid (the worker's password was not changed; its task still holds it): $(if ($Ks.Kept.Count) { $Ks.Kept -join ', ' } else { 'none' })." -ForegroundColor Yellow
    Write-Host "  A re-run asks ONLY for: $(if ($Ks.Needed.Count) { $Ks.Needed -join ', ' } else { 'nothing (no key is asked)' })." -ForegroundColor Yellow
  } else { Write-Host "  No reusable stored keys ($($Ks.State)): a re-run asks for all 3." -ForegroundColor Yellow }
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
try { $s0 = Get-TaskState $task; $o0 = Get-TaskState $ownerTask } catch { Write-Host "  $($_.Exception.Message)" -ForegroundColor Red; Result 'NOT INSTALLED (nothing was changed)' Red 1 }
Show-State 'before' $s0
Show-State 'before' $o0
if ($o0.Exists -and $o0.IsWorker) { Write-Host "  $ownerTask runs as the worker (an install made before 2026-12-11). Remove it first: worker-identity.ps1 -Machine $Machine -Remove" -ForegroundColor Red; Result 'NOT INSTALLED (nothing was changed)' Red 1 }
$outcome = $null
# A worker that is busy with a job (0x41301) is installed and healthy too: a re-run must not reinstall (and stop) it.
if ($s0.Exists -and $s0.IsWorker -and $s0.Enabled -and $s0.LastResult -in 0, 267009 -and -not $Reinstall) {
  Write-Host '  The worker is already installed and healthy: nothing to install (use -Reinstall to install again). The staged project lists were NOT copied.'
  $outcome = 'ALREADY INSTALLED'
  if ($o0.Exists -and $o0.Enabled) { Write-Host "  WARNING: your own $ownerTask is ENABLED too (two workers). Disable it: Disable-ScheduledTask -TaskName '$ownerTask'" -ForegroundColor Yellow }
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
  Step 'Stored keys (read-only: which keys a kept worker still has)'
  try { $ks0 = Get-KeyStatus } catch { Write-Host "  FAILED: $($_.Exception.Message)" -ForegroundColor Red; Result 'NOT INSTALLED (nothing was changed)' Red 1 }
  $allKeys = @('crosswalk', 'claude', 'github')
  $resume = (-not $ReplaceKeys) -and $ks0.State -eq 'resumable'
  $askNames = if ($resume) { @($ks0.Needed) } else { $allKeys }
  if ($resume) { Write-Host "  kept from an earlier run, NOT asked again: $(if ($ks0.Kept.Count) { $ks0.Kept -join ', ' } else { 'none' }) (the worker's password is not reset)" }
  elseif ($ReplaceKeys) { Write-Host '  -ReplaceKeys: all 3 keys are asked and the stored ones replaced (new worker password).' }
  elseif ($ks0.State -eq 'orphaned') { Write-Host '  stored keys exist, but no task holds the worker''s password any more (an older installer removed it): they cannot be reused; all 3 are asked.' -ForegroundColor Yellow }
  $instMode = if ($resume) { @('-Resume', '-KeyNames', $(if ($askNames.Count) { $askNames -join ',' } else { 'none' })) } elseif ($ReplaceKeys) { @('-ReplaceKeys') } else { @() }
  Step "Keys (asked ONCE: $(if ($askNames.Count) { $askNames -join ', ' } else { 'none needed' }); used by the preflight and the installer, never saved or shown)"
  $pfCode = $null; $pfWhy = $null
  try {
    $keys = @(if ($askNames.Count) { Read-InstallKeys $askNames })
    if ($askNames.Count) {
      $pf = Invoke-WithKeys $preflight (@('-Machine', $Machine, '-Repos', $pfRepos, '-Deny', $pfDeny, '-KeysFromStdin', '-KeyNames', ($askNames -join ',')) + $noDeny) $keys $PreflightMinutes
      $pfCode = $pf.Code; $pfWhy = $pf.Why
    } else { Write-Host '  preflight skipped: no new key to check (the stored keys are re-checked as the worker: GitHub scope, isolation proof, self-test).'; $pfCode = 0 }
  } catch { $pfCode = 1; $pfWhy = "the preflight could not be started: $($_.Exception.Message)" }
  if ($pfCode -ne 0) {
    if ($keys) { foreach ($k in $keys) { $k.Dispose() } }; $keys = $null
    Write-Host "  Preflight failed (exit $pfCode$(if ($pfWhy) { "; $pfWhy" })). Nothing was switched off or changed." -ForegroundColor Red
    Show-StateSafe 'now'
    Result 'NOT INSTALLED (preflight failed; nothing was changed)' Red 1
  }

  # --- 4..6. Lists, install, verify: one failure path ---------------------------------------------------------------------
  $failure = $null
  # Both live lists are backed up (the installer rebuilds $base) to the stage AND to a durable folder of the owner's.
  $listBackup = @{}   # destination -> @{ Existed; Copy; Hash }
  $durable = Join-Path $seedDir ("list-backups\" + (Get-Date -Format yyyyMMdd-HHmmss) + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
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
    Step "Install: $installer -Machine $Machine -RestoreOld $($instMode -join ' ') (uses the keys from the start; nothing to type)"
    # Second-level precision is enough: worker log lines carry ISO timestamps; 2 s of slack for clock rounding.
    $installStartUtc = (Get-Date).ToUniversalTime().AddSeconds(-2)
    $instResult = Join-Path $stage 'installer-failure.txt'
    try { $inst = Invoke-WithKeys $installer (@('-Machine', $Machine, '-RestoreOld', '-KeysFromStdin', '-ResultFile', $instResult) + $instMode + $noDeny) $keys $InstallerMinutes }
    catch { $inst = @{ Code = 1; Why = "the installer could not be started: $($_.Exception.Message)" } }
    finally { foreach ($k in $keys) { $k.Dispose() }; $keys = $null }
    if ($inst.Code -ne 0) {
      # The exit code stays the primary fact; the child's own reason (already masked by it) is added when it can be read.
      $why = $inst.Why
      if (-not $why) { try { $t = [IO.File]::ReadAllText($instResult).Trim(); if ($t) { $why = $t } } catch { } }
      if (-not $why) { $why = 'no reason recorded (see the red lines above)' }
      throw "the installer failed (exit $($inst.Code)): $why"
    }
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
    # (a) The worker task first. It is NEVER removed automatically: it holds the worker's password, the only thing that keeps the
    # stored keys usable (owner 2026-12-12). A new or kept worker is switched OFF (task disabled and stopped, user disabled);
    # an isolated worker that was installed and ON before (a failed -Reinstall) is disabled too, never handed to the owner.
    # The owner's task is only ever re-ENABLED in (c): it was never unregistered or replaced, so its stored logon is intact.
    $s2 = $null; $verdict = 'ROLLBACK INCOMPLETE'; $workerFail = $false; $parked = $false
    try {
      $s2 = Get-TaskState $task
      Show-State 'found' $s2
      if ($s2.Exists -and $s2.IsWorker) {
        Disable-ScheduledTask -TaskName $task -TaskPath '\' | Out-Null; Stop-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction SilentlyContinue
        if ((Get-TaskState $task).Enabled) { throw "task $task is still enabled after disabling it" }
        if ($s0.Exists -and $s0.IsWorker -and $s0.Enabled) {
          Write-Host '  The worker was already installed before this run and the re-install did not verify; it is now DISABLED (not removed).' -ForegroundColor Red
          Write-Host "  Fix the cause, then run this command again with -Reinstall. To switch it back on as it is: Enable-ScheduledTask -TaskName '$task'"
        } else {
          $parked = $true
          Write-Host '  The new worker did not verify: it is switched OFF (task and user disabled), NOT removed, so its stored keys stay usable.'
        }
      }
    } catch { $workerFail = $true; Write-Host "  Rollback step failed: $($_.Exception.Message). Switch it off with: Disable-ScheduledTask -TaskName '$task'" -ForegroundColor Red }
    # The worker ACCOUNT is switched off by itself too (by name -> SID, whether or not its task exists: an installer stopped at its
    # time limit can leave the user enabled before any task was registered). A worker that was ON before this run is left as is.
    if (-not $TestMode -and -not ($s0.Exists -and $s0.IsWorker -and $s0.Enabled)) {
      try {
        $wu = Get-LocalUser -Name $user -ErrorAction SilentlyContinue
        if ($wu) {
          if ($wu.Enabled) { Disable-LocalUser -SID $wu.SID }
          if ((Get-LocalUser -SID $wu.SID).Enabled) { throw "the worker account $user is still enabled" }
          Write-Host "  worker account $user is disabled."
        }
      } catch { $workerFail = $true; Write-Host "  Rollback step failed: $($_.Exception.Message). Switch it off with: Disable-LocalUser -Name '$user'" -ForegroundColor Red }
    }
    # What is left on purpose (F9): say it, with the command that removes it.
    Write-Host "  Left in place on purpose (switched off, not running): the disabled worker user $user if it was created, its profile with the stored (encrypted) keys and gh login, its disabled task $task (it holds the worker's password), $base with the project lists and repos-deny.verified. To delete all of it (then all 3 keys must be made again): powershell -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'worker-identity.ps1')`" -Machine $Machine -Remove"
    try { Show-KeyReport (Get-KeyStatus) } catch { Write-Host "  (could not read which keys are kept: $($_.Exception.Message))" -ForegroundColor Yellow }
    # (b) Project lists: put back exactly what was there before this run, verified. After -Remove the base folder is gone on
    # purpose: the previous lists then stay in the durable copy (and -Remove's own backup). A list that cannot be put back makes
    # the result ROLLBACK INCOMPLETE whatever happens to the task.
    $listFails = @()
    foreach ($dst in @($listBackup.Keys)) {
      $b = $listBackup[$dst]
      try {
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
    # (c) The owner's task: exactly as at the start. Enabled then => Enable (no password: it was never removed) + start + a fresh
    # CHECK. Disabled then (or a -Reinstall over an isolated worker) => stays disabled. It never existed => nothing to do.
    # A worker that was installed and ON at the start (a failed -Reinstall) is left disabled: that is INCOMPLETE. A kept,
    # switched-off worker from an earlier failed run is not.
    $wasOn = [bool]($s0.Exists -and $s0.IsWorker -and $s0.Enabled)
    try {
      $o2 = Get-TaskState $ownerTask
      Show-State 'found' $o2
      if (-not $o0.Exists) {
        if (-not $o2.Exists -and -not $wasOn) {
          Write-Host "  There was no task $ownerTask before this run and there is none now: no owner task to restore."
          if (-not $listFails.Count -and -not ((Get-TaskState $task).Enabled)) { $verdict = 'ROLLED BACK (no owner task existed before; none exists now)' }
        } elseif ($wasOn) { $verdict = 'ROLLBACK INCOMPLETE (the isolated worker is disabled; see above)' }
      } elseif (-not $o2.Exists) {
        # Should be impossible (nothing here unregisters it). Say so plainly; never re-register it (that would need the password).
        Write-Host "  Your task $ownerTask existed at the start and is gone now. It was NOT removed by this script. Look in Task Scheduler." -ForegroundColor Red
      } elseif (-not $o0.Enabled) {
        Write-Host "  Your task $ownerTask was already disabled at the start of this run; it stays disabled."
        if (-not $listFails.Count -and -not $wasOn) { $verdict = 'ROLLED BACK (your task was disabled before and stays disabled)' }
        elseif ($wasOn) { $verdict = 'ROLLBACK INCOMPLETE (the isolated worker is disabled; see above)' }
      } else {
        if (-not $o2.Enabled) { Enable-ScheduledTask -TaskName $ownerTask -TaskPath '\' | Out-Null; Write-Host "  re-enabled your own task $ownerTask (its stored logon was never touched)" }
        $before = Get-LogLineCount
        $rbStart = (Get-Date).AddSeconds(-2)
        Start-ScheduledTask -TaskName $ownerTask -TaskPath '\'
        $o3 = Get-TaskState $ownerTask
        if (-not $o3.Enabled) { throw 'your own task is not enabled after re-enabling it' }
        Write-Host "  waiting up to $WaitMinutes min for a fresh CHECK in $ownerLog ..."
        # The CHECK must come from THIS start of your task (its LastRunTime), not from an older process still writing the log.
        if ((Wait-FreshCheck $before) -and (Get-ScheduledTaskInfo -TaskName $ownerTask -TaskPath '\').LastRunTime -ge $rbStart) {
          Write-Host '  your own worker logged a fresh CHECK.' -ForegroundColor Green
          $verdict = if ($parked) { 'ROLLED BACK (new worker switched off, its keys kept; your own task re-enabled and running)' } else { 'ROLLED BACK (your own worker is running again)' }
        } else {
          Write-Host "  No fresh CHECK in $ownerLog within $WaitMinutes min, although your task is enabled and was started. Look at the log." -ForegroundColor Red
          $verdict = 'ROLLBACK UNCONFIRMED (task enabled and started, no fresh CHECK seen)'
        }
      }
    } catch {
      Write-Host "  Rollback step failed: $($_.Exception.Message)" -ForegroundColor Red
      Write-Host "  Restore your own task in this admin window with: $restoreCmd" -ForegroundColor Red
      $verdict = 'ROLLBACK INCOMPLETE'
    }
    if ($workerFail -and $verdict -like 'ROLLED BACK*') { $verdict = "ROLLBACK INCOMPLETE (your own worker is running again, but the new worker task $task could not be switched off: command above)" }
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
