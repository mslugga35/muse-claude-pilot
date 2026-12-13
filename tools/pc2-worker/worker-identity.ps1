# Dedicated, least-privilege worker identity for PC1 or PC2 (owner 2026-12-04). ONE admin command per PC (works over Remote
# Desktop). Windows PowerShell 5.1 only.
#   1. Creates a STANDARD local Windows user museops-<pc> (no admin, hidden from the sign-in screen). Its random password is
#      generated here, given only to Windows and Task Scheduler, and never shown or saved. A standard user cannot open another
#      user's profile, so the worker has no access to Matt's files: employer folders, ~/.secrets, browser profiles,
#      Credential Manager, Claude memory and rules.
#   2. Code, config and instructions go to C:\ProgramData\MuseOps\<PC> (Administrators/SYSTEM full, worker read+execute).
#      The worker cannot change them. Only its log, state, run output and encrypted keys sit in its own profile.
#   3. The worker's OWN keys (board key, `claude setup-token`, GitHub token for personal repos) are typed into hidden prompts
#      and passed to the worker as DATA on stdin: DPAPI-encrypted for that user, never in script text, a command line or a log.
#   4. PROOF before anything is scheduled, run as the worker: Matt's profile and every folder in it DENIED; code, config and
#      instructions read-only (write, rename, delete denied); no drive-root folder with employer content readable; Claude
#      runs as the worker with ONLY the board MCP server; the in-run guard blocks an employer path. Any failure stops here.
#   5. Registers its OWN task MuseOps-<PC>Worker-Isolated as that user (every 3 min, and 2 min after every restart), starts it
#      once, and checks that it ran (LastTaskResult 0 and a board CHECK in its log). If that fails, the task is switched OFF (kept: it holds the password).
#      The owner's existing task MuseOps-<PC>Worker is NEVER unregistered or replaced (it may hold a stored password that cannot
#      be re-created): it is only DISABLED before the install. On failure, -RestoreOld switches it back on (Enable-ScheduledTask,
#      no password needed). After a successful install it stays disabled, as a zero-password way back.
# Usage (ADMIN Windows PowerShell, from the muse-claude-pilot checkout that has this file):
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\pc2-worker\worker-identity.ps1 -Machine PC1 [-Update | -Resume | -ReplaceKeys | -KeyStatus | -DryRun | -Remove] [-RestoreOld]
# -Remove: full undo. Deletes the worker task (and its stored logon), the worker user, its profile, C:\ProgramData\MuseOps\<PC>,
# its batch-logon right and its ACL grants (by SID). -RestoreOld also switches the owner's own task MuseOps-<PC>Worker back on
# (it runs as the OWNER); only if that task no longer exists is the oldest-known XML backup offered.
# Accepted risk (owner-approved): the worker's own processes can read the worker's own keys (DPAPI for that user, gh credential
# store), so anything the worker runs could use them. They are limited keys: one board room, listed repos, a setup-token.
# -Update: new code on a PC that already has the worker. Keeps the user, its password and its stored keys (no prompts). The old task is
# stopped first, the same isolation proof must pass, and only then is it switched on again.
# Projects: C:\ProgramData\MuseOps\<PC>\repos.json (first filled from %LOCALAPPDATA%\muse-ops-worker\repos.json). Editing it needs no install.
# -NoDenyList: install even without repos-deny.json (excluded private repositories are then NOT checked). Without it, a missing
# deny list stops the install before anything changes.
# KEY LIFECYCLE (owner 2026-12-12: a failed install must never burn the stored keys). The worker's random password exists only
# inside Task Scheduler: the isolated task is registered (DISABLED) right after the password is set, BEFORE any key is stored.
# A failed install keeps the user (disabled), its stored keys and that task (disabled), so Task Scheduler keeps the password.
# Only -Remove deletes them. The password of a user with stored keys is never reset unless every key is replaced.
# -Resume: reuse a kept worker (stored keys + the task that holds its password): no password reset, ONLY the missing keys are
# asked (e.g. just the GitHub token after it was signed out), handed to the worker through its own task over a one-instance
# named pipe; then the same scope check, isolation proof and self-test as a full install. A full install that finds such a
# worker resumes by itself; -ReplaceKeys replaces all 3 instead (new password). -KeyStatus prints which keys are kept and
# which a run would ask for (read-only; install-safe.ps1 asks only for those). -KeyNames (with -Resume -KeysFromStdin): the
# names of the keys on stdin, in the order crosswalk,claude,github ('none' for no key).
# -KeysFromStdin (install-safe.ps1): the 3 keys arrive as 3 lines on stdin (a private pipe from the wrapper, which asked for them
# once), never on the command line, in a file or in a log. -ResultFile: on failure the reason (no key material) is written there,
# so the wrapper can show the real cause next to its rollback.
param([Parameter(Mandatory)][ValidateSet('PC1', 'PC2')][string]$Machine, [switch]$DryRun, [switch]$Remove, [switch]$Update, [switch]$RestoreOld,
  [switch]$KeysFromStdin, [string]$ResultFile, [switch]$NoDenyList, [switch]$Resume, [string]$KeyNames = '', [switch]$KeyStatus, [switch]$ReplaceKeys)
$ErrorActionPreference = 'Stop'
# Text to SecureString without binding the text to a cmdlet parameter (ConvertTo-SecureString -AsPlainText would put it in
# PowerShell module logging / the event log where that is enabled).
function New-SecureText([string]$Text) { $ss = New-Object Security.SecureString; foreach ($c in $Text.ToCharArray()) { $ss.AppendChar($c) }; $ss.MakeReadOnly(); return $ss }
$stdinKeys = $null
# Names of the keys on stdin: all 3 for a full install, the -KeyNames list for -Resume (validated later against what is needed).
$stdinNames = @(if ($Resume) { "$KeyNames" -split ',' | ForEach-Object { $_.Trim().ToLower() } | Where-Object { $_ -and $_ -ne 'none' } } else { 'crosswalk', 'claude', 'github' })
if ($KeysFromStdin) {
  # Read the keys before ANYTHING else runs (git, gh, icacls...), so no native program inherits the pipe with keys still in it.
  # The wrapper closes the pipe after the lines; later programs see an empty stdin.
  $stdinKeys = @(foreach ($i in 1..$stdinNames.Count) { if (-not $stdinNames.Count) { break }; $line = [Console]::In.ReadLine(); if ($null -eq $line) { break }; New-SecureText $line.Trim() })
  $line = $null
}
$newKeys = [ordered]@{}   # name -> SecureString: the keys THIS run stores (all 3, or only the missing ones on -Resume)
# Failure text never carries key material: the known keys and anything shaped like a token are masked before it is shown or saved.
function Hide-Secrets([string]$Text) {
  if (-not $Text) { return $Text }
  foreach ($k in @($stdinKeys) + @($newKeys.Values)) {
    if ($k -is [Security.SecureString] -and $k.Length -ge 8) { $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($k); try { $p = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }; if ($p) { $Text = $Text.Replace($p, '[redacted]') }; $p = $null }
  }
  return ($Text -replace 'github_pat_[A-Za-z0-9_]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|sk-ant-[A-Za-z0-9_-]{8,}', '[redacted]')
}
function Save-FailureReason([string]$Why) { if ($ResultFile) { try { [IO.File]::WriteAllText($ResultFile, (Hide-Secrets $Why)) } catch { } } }
# Any error outside the install's own try/catch (checks before anything changes) still reports its reason, then stops (exit 1).
trap { Save-FailureReason $_.Exception.Message; break }
# Keys typed ahead (an Enter pressed while a slow step ran, or the line end of a paste) wait in the console's input buffer and
# would answer the next hidden prompt at once with an empty value. Clear them before every prompt. No console: nothing to clear.
function Clear-TypeAhead { try { $Host.UI.RawUI.FlushInputBuffer() } catch { } }
if ($PSVersionTable.PSVersion.Major -ne 5) { throw 'Run this with Windows PowerShell (powershell.exe), not pwsh.' }
$user = "museops-$($Machine.ToLower())"
$task = "MuseOps-${Machine}Worker-Isolated"   # = (Get-WorkerTaskNames $Machine).Worker in proof-lib.ps1
$ownerTask = "MuseOps-${Machine}Worker"       # the owner's own task: only ever disabled / enabled here, never removed
$tools = Split-Path $PSScriptRoot -Parent
$ownerProfile = $env:USERPROFILE
$claudeDir = Join-Path $env:APPDATA 'npm\node_modules\@anthropic-ai\claude-code'
$npmExe = Join-Path $claudeDir 'bin\claude.exe'
$nativeExe = Join-Path $ownerProfile '.local\bin\claude.exe'
# npm install: the worker gets read access to that one package folder. Native install: the single claude.exe is copied into
# $base (read-only for the worker), so nothing in the owner's profile is opened. Re-run this script to update that copy.
$native = -not (Test-Path $npmExe)
$claudeExe = if ($native) { $nativeExe } else { $npmExe }
$base = Join-Path $env:ProgramData "MuseOps\$Machine"
$app = Join-Path $base 'app'
# The worker's start-gate status (owner v68, adr8hk B): written by the owner's daily check, read-only for the worker.
$statusDir = Join-Path $env:ProgramData "MuseOps\$Machine-status"
$statusFile = Join-Path $statusDir 'drift-status.json'
$hideKey = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
$bakDir = Join-Path $ownerProfile 'AppData\Local\muse-ops-worker\task-backups'
function Step($t) { Write-Host "== $t" -ForegroundColor Cyan }
. (Join-Path $PSScriptRoot 'proof-lib.ps1')
$oldWarning = 'WARNING: the restored task runs as the OWNER (your own account, full access to your files), not as the isolated worker.'
# SecureString to text for one use; the unmanaged copy is zeroed and freed at once.
$plain = { param($s) $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) } }
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

# Switch an existing worker off completely: task disabled and stopped, every process of the worker user ended (it could write
# results or hold the run lock), then the killed run's lock removed so the next check is not RUN_IN_PROGRESS for up to an hour.
function Stop-ExistingWorker {
  foreach ($n in $task, $ownerTask) {
    # The owner's task is DISABLED and stopped only (never unregistered): two workers must never work the board at once.
    if (Get-ScheduledTask -TaskName $n -TaskPath '\' -ErrorAction SilentlyContinue) {
      Disable-ScheduledTask -TaskName $n -TaskPath '\' | Out-Null
      Stop-ScheduledTask -TaskName $n -TaskPath '\' -ErrorAction SilentlyContinue
    }
  }
  $left = { @(Get-Process -IncludeUserName | Where-Object { $_.UserName -like "*\$user" }) }
  & $left | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 5
  if ((& $left).Count) { throw 'A process of the old worker is still running. Restart the PC and run this again.' }
  $wu = Get-LocalUser $user -ErrorAction SilentlyContinue
  if ($wu) {
    $wp = (Get-CimInstance Win32_UserProfile -Filter "SID='$($wu.SID.Value)'").LocalPath
    if ($wp) {
      $lock = Join-Path $wp 'AppData\Local\muse-ops-worker\poller.lock'
      if (Test-Path -LiteralPath $lock) { Remove-Item -LiteralPath $lock -Recurse -Force; Write-Host '  removed the stopped run''s lock.' }
    }
  }
}

# Which keys a kept worker still has, read-only (no key is read or decrypted). The task holds the password only if it is the
# worker's own Password-logon task; without it, stored keys cannot be reused (proof-lib.ps1 Get-KeyResumePlan).
function Get-WorkerKeyState {
  $wu = Get-LocalUser $user -ErrorAction SilentlyContinue
  # A query error is NOT "no task": reading it as missing would mark usable keys orphaned and reset the password. Abort instead.
  $wt = try { Get-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction Stop } catch { if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { $null } else { throw "could not query task ${task}: $($_.Exception.Message). Nothing changed." } }
  # The holder must be the LOCAL worker account (by SID, never by name: OTHERDOMAIN\museops-pc2 would match a name) with a
  # Password logon, and its action must be this machine's run-worker.ps1 (resume starts it to hand keys over).
  $pSid = $null
  if ($wt) { try { $pSid = if ("$($wt.Principal.UserId)" -match '^S-1-[0-9-]+$') { "$($wt.Principal.UserId)" } else { ([Security.Principal.NTAccount]"$($wt.Principal.UserId)").Translate([Security.Principal.SecurityIdentifier]).Value } } catch { $pSid = $null } }
  $actionOk = [bool]($wt -and @($wt.Actions).Count -eq 1 -and "$(@($wt.Actions)[0].Arguments)" -like "*-File `"$app\run-worker.ps1`"")
  $holds = [bool]($wu -and $wt -and "$($wt.Principal.LogonType)" -eq 'Password' -and $pSid -eq $wu.SID.Value -and $actionOk)
  $wp = if ($wu) { (Get-CimInstance Win32_UserProfile -Filter "SID='$($wu.SID.Value)'").LocalPath } else { $null }
  $stored = @(if ($wp) { foreach ($n in $WorkerKeyNames) { if (Test-Path -LiteralPath (Join-Path $wp "AppData\Local\muse-ops-worker\creds\$($WorkerKeyFiles[$n])")) { $n } } })
  $plan = Get-KeyResumePlan ([bool]$wu) $holds ([bool]$wp) $stored
  $plan.Profile = $wp; $plan.Stored = $stored
  return $plan
}
# One line for the owner: what is kept and what the next run asks for.
function Show-KeyState($Ks) {
  if ($Ks.State -eq 'resumable') {
    Write-Host "  Stored keys KEPT (still valid: the password was not changed and $task still holds it): $($Ks.Kept -join ', ')." -ForegroundColor Yellow
    Write-Host "  The next run asks ONLY for: $(if ($Ks.Needed.Count) { $Ks.Needed -join ', ' } else { 'nothing (no key is asked)' })." -ForegroundColor Yellow
  } elseif ($Ks.State -eq 'orphaned') { Write-Host "  Stored keys found ($($Ks.Unusable -join ', ')) but no task holds the worker's password any more: they cannot be reused; the next run asks for all 3." -ForegroundColor Yellow }
  else { Write-Host '  No stored keys: the next run asks for all 3.' -ForegroundColor Yellow }
}

if (@($Remove, $Update, $Resume, $KeyStatus, $ReplaceKeys | Where-Object { $_ }).Count -gt 1) { throw 'Use only one of -Remove, -Update, -Resume, -KeyStatus, -ReplaceKeys.' }
if ($KeyStatus) {
  if (-not $admin) { throw 'Run as Administrator.' }
  $ks = Get-WorkerKeyState
  Write-Output "KEYSTATE=$($ks.State)"; Write-Output "KEPT=$($ks.Kept -join ',')"; Write-Output "NEEDED=$($ks.Needed -join ',')"
  return
}

if ($Remove) {
  if (-not $admin) { throw 'Run as Administrator.' }
  # Every step runs on its own: one failure is recorded and the rest still run (safe to run again). Non-zero exit if any failed.
  $errs = New-Object System.Collections.Generic.List[string]
  function Undo([string]$What, [scriptblock]$Do) { try { & $Do } catch { $errs.Add("${What}: $($_.Exception.Message)"); Write-Host "  FAILED ${What}: $($_.Exception.Message)" -ForegroundColor Red } }
  # Capture the SID first: every later step (ACLs, logon right, profile) is by SID, and the name is gone after Remove-LocalUser.
  $u = Get-LocalUser $user -ErrorAction SilentlyContinue
  $sid = if ($u) { $u.SID.Value } else { $null }
  # User already gone (an earlier, partial -Remove): find the SID from its profile folder (exactly museops-<pc> or museops-<pc>.<suffix>).
  $profs = @(Get-CimInstance Win32_UserProfile | Where-Object { $_.LocalPath -and (Test-WorkerProfileLeaf (Split-Path $_.LocalPath -Leaf) $user) -and (-not $sid -or $_.SID -eq $sid) })
  if (-not $sid -and $profs.Count -eq 1) { $sid = $profs[0].SID; Write-Host "  user $user is gone; using SID $sid from its profile $($profs[0].LocalPath)." }
  elseif (-not $sid -and $profs.Count -gt 1) { $errs.Add("several profiles look like $($user): $(@($profs | ForEach-Object LocalPath) -join ', '); remove them by hand") }
  Undo 'remove the task' {
    # The isolated task, and (an install made before 2026-12-11) a MuseOps-<PC>Worker that runs as the WORKER. A task that runs
    # as anyone else (the owner's own) is never removed here.
    foreach ($n in $task, $ownerTask) {
      $t = Get-ScheduledTask -TaskName $n -TaskPath '\' -ErrorAction SilentlyContinue
      if ($t -and ((Test-WorkerPrincipal $t.Principal.UserId $user) -or ($sid -and $t.Principal.UserId -eq $sid))) {
        Stop-ScheduledTask -TaskName $n -TaskPath '\' -ErrorAction SilentlyContinue
        # The registration holds the worker's stored password (batch logon); unregistering deletes it.
        Unregister-ScheduledTask -TaskName $n -TaskPath '\' -Confirm:$false -ErrorAction Stop; Write-Host "Removed task $n and its stored logon."
      }
    }
  }
  Undo 'stop worker processes' { Get-CimInstance Win32_Process | Where-Object { try { (Invoke-CimMethod -InputObject $_ -MethodName GetOwner).User -eq $user } catch { $false } } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } }
  if ($sid) { try { & (Join-Path $PSScriptRoot 'logon-right.ps1') -Sid $sid -Remove; Write-Host 'Removed its batch-logon right.' } catch { Write-Host '  (no batch-logon right to remove)' } }
  Undo "remove ACL grants on $claudeDir" {
    if (Test-Path $claudeDir) {
      # Known SID: remove exactly that one. Unknown: only explicit grants to local SIDs that no longer resolve (orphans), named here.
      $drop = if ($sid) { @($sid) } else {
        $explicit = @((Get-Acl -LiteralPath $claudeDir).GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value })
        @(Select-OrphanSids $explicit { param($x) try { [void]([Security.Principal.SecurityIdentifier]$x).Translate([Security.Principal.NTAccount]); $true } catch { $false } })
      }
      foreach ($d in $drop) {
        icacls $claudeDir /remove:g "*$d" /T /Q | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "icacls exit $LASTEXITCODE for $d" }
        Write-Host "Removed the ACL grant for $d on $claudeDir."
      }
    }
  }
  Undo 'remove the worker denies on the shader cache' {
    if ($sid) {
      $intelDir = Join-Path $ownerProfile 'AppData\LocalLow\Intel'
      foreach ($f in @(Get-ShaderCacheFiles $ownerProfile) + @((Get-IntelCacheTree $ownerProfile).Dirs)) {
        if (-not (Test-WorkerDenied $f $sid)) { continue }
        icacls $f /remove:d "*$sid" /Q | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "icacls exit $LASTEXITCODE on $f" }
      }
      Write-Host 'Removed the worker denies on the shader cache.'
    }
  }
  Undo 'unhide from the sign-in screen' { if (Get-ItemProperty -Path $hideKey -Name $user -ErrorAction SilentlyContinue) { Remove-ItemProperty -Path $hideKey -Name $user -ErrorAction Stop } }
  Undo "remove $statusDir" { if (Test-Path $statusDir) { Remove-Item -Recurse -Force $statusDir -ErrorAction Stop; Write-Host "Removed $statusDir." } }
  Undo "remove $base" {
    if (Test-Path $base) {
      $keep = Join-Path $base 'repos.json'
      if (Test-Path $keep) { New-Item -ItemType Directory -Force -Path $bakDir | Out-Null; Copy-Item -Force $keep (Join-Path $bakDir "repos-$Machine-$(Get-Date -Format yyyyMMdd-HHmmss).json") }
      $keepDeny = Join-Path $base 'repos-deny.json'
      if (Test-Path $keepDeny) { New-Item -ItemType Directory -Force -Path $bakDir | Out-Null; Copy-Item -Force $keepDeny (Join-Path $bakDir "repos-deny-$Machine-$(Get-Date -Format yyyyMMdd-HHmmss).json") }
      Remove-Item -Recurse -Force $base -ErrorAction Stop; Write-Host "Removed $base (project list copied to $bakDir)."
    }
  }
  Undo "remove user $user" { if (Get-LocalUser $user -ErrorAction SilentlyContinue) { Remove-LocalUser -Name $user -ErrorAction Stop; Write-Host "Removed user $user." } }
  Undo 'remove its profile' {
    if ($sid) {
      $prof = Get-CimInstance Win32_UserProfile -Filter "SID='$sid'"
      if ($prof) { $path = $prof.LocalPath; $prof | Remove-CimInstance -ErrorAction Stop; Write-Host "Removed its profile $path." }
    }
  }
  if ($RestoreOld) {
    Undo 'switch the owner task back on' {
      $ot = Get-ScheduledTask -TaskName $ownerTask -TaskPath '\' -ErrorAction SilentlyContinue
      if ($ot) {
        # It was only ever disabled: Enable keeps its stored logon (no password needed).
        Write-Host $oldWarning -ForegroundColor Yellow
        Enable-ScheduledTask -TaskName $ownerTask -TaskPath '\' | Out-Null; Start-ScheduledTask -TaskName $ownerTask -TaskPath '\'
        Write-Host "Switched your own $ownerTask back on."
      } else {
        $old = Get-ChildItem $bakDir -Filter 'before-identity-*.xml' -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -Last 1
        if ($old) { Write-Host "$ownerTask does not exist. A copy is in $($old.FullName); re-registering it may ask for your password: Register-ScheduledTask -TaskName '$ownerTask' -Xml (Get-Content -Raw '$($old.FullName)') -User '$env:USERNAME' -Password <yours>" -ForegroundColor Yellow }
        else { Write-Host "$ownerTask does not exist and there is no backup." }
      }
    }
  } else { Write-Host 'The old as-owner task was NOT restored (add -RestoreOld to bring it back).' }
  Write-Host 'Also revoke the worker''s keys: crosswalk.to/keys, github.com/settings/personal-access-tokens, claude.ai/settings (the setup-token).'
  if ($errs.Count) { Write-Host "NOT fully removed ($($errs.Count) step(s) failed; a profile still in use needs a restart). Run -Remove again:" -ForegroundColor Red; $errs | ForEach-Object { Write-Host "  - $_" }; exit 1 }
  Write-Host 'Fully removed.' -ForegroundColor Green
  return
}

Step 'Plan'
Write-Host "  user $user (standard, hidden) | task $task | code+config $base (read-only for the worker) | owner profile $ownerProfile (worker: no access)"
Write-Host "  claude $claudeExe | node $((Get-Command node -ErrorAction SilentlyContinue).Source) | git $((Get-Command git -ErrorAction SilentlyContinue).Source) | gh $((Get-Command gh -ErrorAction SilentlyContinue).Source)"
Write-Host "  user exists: $([bool](Get-LocalUser $user -ErrorAction SilentlyContinue)) | worker task $($task): $(if ($t0 = Get-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction SilentlyContinue) { "$($t0.Principal.UserId) / $($t0.Principal.LogonType) / $($t0.State)" } else { 'none' }) | owner task $($ownerTask): $(if ($o0 = Get-ScheduledTask -TaskName $ownerTask -TaskPath '\' -ErrorAction SilentlyContinue) { "$($o0.Principal.UserId) / $($o0.Principal.LogonType) / $($o0.State) (only ever disabled/enabled)" } else { 'none' })"
if ($DryRun) { Write-Host 'DRY RUN: nothing changed.'; return }
if (-not $admin) { throw 'Open Windows PowerShell as Administrator, then run this again.' }
foreach ($c in 'node', 'git', 'gh') { if (-not (Get-Command $c -ErrorAction SilentlyContinue)) { throw "$c is not installed for all users. Install it, then run again." } }
if (-not (Test-Path $claudeExe)) { throw "Claude Code not found at $npmExe or $nativeExe" }
foreach ($f in 'lib.js', 'worker.js', 'names.js', 'harness-names.json', 'isolation.js', 'guard.js', 'board-headers.ps1', 'run-worker.ps1', 'worker-gate.ps1', 'identity-child.ps1', 'identity-proof.ps1', 'proof-lib.ps1', 'logon-right.ps1') { if (-not (Test-Path (Join-Path $PSScriptRoot $f))) { throw "This checkout is missing $f. Fetch the worker branch, then run again." } }
# Worker instructions straight from claude-config origin/main (fetch only: the local branch and its changes are not touched).
& git -C (Join-Path $ownerProfile '.claude') fetch --quiet origin main
if ($LASTEXITCODE -ne 0) { throw 'Could not fetch claude-config origin/main.' }
$prompt = (& git -C (Join-Path $ownerProfile '.claude') show "origin/main:machine/muse-worker/worker-prompt.$Machine.md") -join "`n"
if ($prompt -notmatch 'Employer isolation' -or $prompt -notmatch 'Dedicated identity') { throw 'origin/main has no worker instructions with the isolation rules.' }

$live = Join-Path $base 'repos.json'
$seed = Join-Path $ownerProfile 'AppData\Local\muse-ops-worker\repos.json'
$repos = if (Test-Path $live) { Get-Content $live -Raw } elseif (Test-Path $seed) { Get-Content $seed -Raw } else { throw "The project list is missing: $seed" }
$null = $repos | ConvertFrom-Json
# Repositories the GitHub token must NOT read (identity-child.ps1 probes each: it must answer 404). Same place, seed and ACL as
# repos.json. Missing: the install still runs, but excluded private repositories are not checked (a warning says so).
$liveDeny = Join-Path $base 'repos-deny.json'
$seedDeny = Join-Path $ownerProfile 'AppData\Local\muse-ops-worker\repos-deny.json'
$reposDeny = if (Test-Path $liveDeny) { Get-Content $liveDeny -Raw } elseif (Test-Path $seedDeny) { Get-Content $seedDeny -Raw } else { $null }
if ($null -ne $reposDeny) { $null = $reposDeny | ConvertFrom-Json }
elseif ($NoDenyList) { Write-Host "  WARNING: no repos-deny.json ($liveDeny or $seedDeny) and -NoDenyList: excluded private repositories will NOT be checked." -ForegroundColor Yellow }
else { throw "No repos-deny.json ($liveDeny or $seedDeny). Add one, or run again with -NoDenyList to accept that excluded private repositories are not checked. Nothing changed." }
# The deny list is checked against the GitHub token only by a full install (identity-child.ps1). -Update keeps the token, so it
# refuses a deny list that differs from the one last checked (hash kept in $base, which only admins can write).
# Hash of the bytes written to the live file below (WriteAllText = UTF-8 without BOM).
$denyHash = if ($null -ne $reposDeny) { Get-BytesSha256 ([Text.Encoding]::UTF8.GetBytes($reposDeny)) } else { 'none' }
$denyVerified = Join-Path $base 'repos-deny.verified'
if ($Update) {
  $was = if (Test-Path -LiteralPath $denyVerified) { ([IO.File]::ReadAllText($denyVerified)).Trim() } else { 'none' }
  if ($was -ne $denyHash) { throw 'repos-deny.json changed since it was last checked against the worker''s GitHub token. Run a full install (without -Update) so the token is checked against it.' }
}

# Key lifecycle: what is stored and who holds the password decides between a full install, -Resume and -ReplaceKeys.
$keyState = Get-WorkerKeyState
if (-not $Update -and -not $Resume -and -not $ReplaceKeys -and $keyState.State -eq 'resumable') {
  if ($KeysFromStdin) { throw "A kept worker with stored keys ($($keyState.Kept -join ', ')) exists, but 3 new keys were handed over. Run the wrapper again (it asks only for the missing keys). Nothing changed." }
  Write-Host "  A kept worker exists: stored keys $($keyState.Kept -join ', ') and $task still holds its password. RESUMING: no password reset, only missing keys are asked. (-ReplaceKeys replaces all 3 instead.)" -ForegroundColor Yellow
  $Resume = $true
}
if ($Resume -and $keyState.State -ne 'resumable') { throw "Nothing to resume ($($keyState.State): $(if ($keyState.State -eq 'orphaned') { 'stored keys exist but no task holds the worker''s password' } else { 'no stored keys' })). Run again without -Resume (all 3 keys are asked). Nothing changed." }
if ($Update) {
  Step 'Update: keep the worker user and its stored keys'
  $u = Get-LocalUser $user -ErrorAction SilentlyContinue
  $t = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
  if (-not $u -or -not $u.Enabled -or -not $t -or -not (Test-WorkerPrincipal $t.Principal.UserId $user)) { throw 'The worker is not installed here. Run again without -Update (a kept, switched-off worker resumes by itself).' }
  $sid = $u.SID.Value
  $wProfile = (Get-CimInstance Win32_UserProfile -Filter "SID='$sid'").LocalPath
  if (-not $wProfile) { throw 'The worker has no profile. Run again without -Update.' }
  $wHome = Join-Path $wProfile 'AppData\Local\muse-ops-worker'
  foreach ($n in 'crosswalk-key', 'claude-token') { if (-not (Test-Path (Join-Path $wHome "creds\$n.bin"))) { throw "Stored key $n is missing. Run again without -Update." } }
  # Nothing of the old worker may still run: it could write the proof result itself.
  Stop-ExistingWorker
} else {
  # Full install: all 3 keys. Resume: ONLY the missing ones (the stored ones are kept and never asked again).
  $askNames = if ($Resume) { @($keyState.Needed) } else { @($WorkerKeyNames) }
  if ($Resume) { Step "Resume: keep the worker user, its password (held by $task) and its stored keys ($($keyState.Kept -join ', '))" }
  Step "The worker's own keys: $(if ($askNames.Count) { $askNames -join ', ' } else { 'none needed (every key is stored)' }) (hidden prompts; never shown or saved in plain text)"
  $keyName = @{ PC1 = 'Claude Code PC1'; PC2 = 'Pilot Harness (Claude Code PC2)' }[$Machine] # must equal lib.js WORKER_VIA (peer-review trust)
  $keyHelp = @{
    crosswalk = @("  1) Crosswalk: crosswalk.to/keys -> New key named EXACTLY `"$keyName`" (the peer worker trusts only this name), room museclaudepilot ONLY, posts + tasks allowed, no admin.", '  Paste the Crosswalk key')
    claude = @('  2) Claude: in a second (normal) PowerShell window run  claude setup-token  , sign in, copy the token it prints.', '  Paste the Claude token')
    github = @("  3) GitHub: github.com/settings/personal-access-tokens/new -> name museops-$($Machine.ToLower()), Only select repositories = the ones in repos.json (never employer ones), Contents + Pull requests: Read-only.", '  Paste the GitHub token')
  }
  if ($KeysFromStdin) {
    Write-Host '  (the keys you entered once at the start are used; nothing to type here)'
    if (($stdinNames -join ',') -ne ($askNames -join ',')) { throw "The wrapper handed over keys for '$($stdinNames -join ',')', but this run needs '$($askNames -join ',')'. Nothing changed." }
    if ($stdinKeys.Count -ne $askNames.Count) { throw "The wrapper handed over $($stdinKeys.Count) of $($askNames.Count) keys. Nothing changed." }
    for ($i = 0; $i -lt $askNames.Count; $i++) { $newKeys[$askNames[$i]] = $stdinKeys[$i] }
  } else {
    foreach ($n in $askNames) {
      Write-Host $keyHelp[$n][0]
      Clear-TypeAhead
      $newKeys[$n] = Read-Host -AsSecureString $keyHelp[$n][1]
    }
  }
  foreach ($n in @($newKeys.Keys)) { if ($newKeys[$n].Length -lt 20) { throw "The $n key looks too short. Nothing changed." } }
  if ($newKeys.Contains('github') -and -not (Test-GitHubTokenShape (& $plain $newKeys['github']))) { throw 'The GitHub token must be a fine-grained token (starts with github_pat_). Nothing changed.' }
}

$registered = $false
$ownerWasEnabled = $false
try {
  if (-not $Update) {
  # Switch the owner's task and any existing isolated worker off BEFORE the password changes or $base is replaced, so a live task
  # never points at half-copied code or a stale password. The owner's task is only DISABLED (a copy of its definition is kept
  # as evidence); it is never unregistered or replaced. The catch below switches it back on with -RestoreOld.
  if ($o0 = Get-ScheduledTask -TaskName $ownerTask -TaskPath '\' -ErrorAction SilentlyContinue) {
    if (-not (Test-WorkerPrincipal $o0.Principal.UserId $user)) {
      $ownerWasEnabled = "$($o0.State)" -ne 'Disabled'
      New-Item -ItemType Directory -Force -Path $bakDir | Out-Null
      Export-ScheduledTask -TaskName $ownerTask -TaskPath '\' | Set-Content -Encoding Unicode (Join-Path $bakDir "before-identity-$(Get-Date -Format yyyyMMdd-HHmmss).xml")
    }
  }
  Step "Switch off $ownerTask (disabled, never removed) and any existing $task"
  Stop-ExistingWorker
  }
  if ($Resume) {
    Step "User $user (switched on again; its password is NOT reset, so its stored keys stay readable)"
    $sid = (Get-LocalUser $user).SID.Value
    $wProfile = $keyState.Profile
    $wHome = Join-Path $wProfile 'AppData\Local\muse-ops-worker'
    Enable-LocalUser $user
  } elseif (-not $Update) {
  Step "User $user"
  # Every key is replaced in this run, so a password reset loses nothing. Old key files would become unreadable: delete them
  # now so nothing ever looks "kept" that cannot be read.
  if (@($keyState.Stored).Count -and $keyState.Profile) {
    Write-Host "  replacing every key: the old stored keys ($($keyState.Stored -join ', ')) are deleted first (a new password makes them unreadable)." -ForegroundColor Yellow
    foreach ($n in $WorkerKeyNames) { Remove-Item -LiteralPath (Join-Path $keyState.Profile "AppData\Local\muse-ops-worker\creds\$($WorkerKeyFiles[$n])") -Force -ErrorAction SilentlyContinue }
  }
  $bytes = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $pwPlain = [Convert]::ToBase64String($bytes) + 'aZ9!'
  $pw = New-SecureText $pwPlain
  if (Get-LocalUser $user -ErrorAction SilentlyContinue) { Set-LocalUser -Name $user -Password $pw; Enable-LocalUser $user }
  else { New-LocalUser -Name $user -Password $pw -PasswordNeverExpires -UserMayNotChangePassword -AccountNeverExpires -Description 'Muse ops worker (standard automation user)' | Out-Null }
  $sid = (Get-LocalUser $user).SID.Value
  }
  if (-not $Update) {
  Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user -ErrorAction SilentlyContinue
  if (Get-LocalGroupMember -SID 'S-1-5-32-544' | Where-Object { $_.Name -like "*\$user" }) { throw "$user is an Administrator; the worker must be a standard user." }
  # Never New-Item -Force on an existing key: it would wipe the other hidden accounts listed there.
  if (-not (Test-Path $hideKey)) { New-Item -Force -Path $hideKey | Out-Null }; New-ItemProperty -Force -Path $hideKey -Name $user -Value 0 -PropertyType DWord | Out-Null
  if (-not $native) { icacls $claudeDir /grant "*${sid}:(OI)(CI)RX" /T /Q | Out-Null }
  # Task Scheduler cannot start a task as a standard user without this one right (it is not granted automatically; a failed
  # run takes it away again).
  & (Join-Path $PSScriptRoot 'logon-right.ps1') -Sid $sid
  }
  if (-not $Update -and -not $Resume) {
  # The password goes to Task Scheduler NOW, before any key is stored: the task is registered DISABLED, so from here on a
  # failure never loses the password (tested 12-12 with a throwaway account: a disabled Password-logon task runs again after
  # the account was disabled and re-enabled, with no password; its action cannot be changed without it, so it is final).
  Step "Task $task (registered now, DISABLED; Task Scheduler holds the worker's password before any key is stored)"
  $def = New-WorkerTaskDefinition $app -Disabled
  Register-ScheduledTask -TaskName $task -Action $def.Action -Trigger $def.Triggers -Settings $def.Settings -User "$env:COMPUTERNAME\$user" -Password $pwPlain -RunLevel Limited `
    -Description "Muse ops ($Machine) as dedicated standard user $user. Pause: create PAUSE in the worker's %LOCALAPPDATA%\muse-ops-worker." -Force | Out-Null
  Disable-ScheduledTask -TaskName $task -TaskPath '\' | Out-Null
  $registered = $true
  $pwPlain = $null
  }

  Step "Read-only code, config and instructions in $base"
  if (Test-Path $base) { Remove-Item -Recurse -Force $base }
  foreach ($d in 'pc2-worker', 'wake-poller') { New-Item -ItemType Directory -Force -Path (Join-Path $app $d) | Out-Null }
  New-Item -ItemType Directory -Force -Path (Join-Path $base 'setup') | Out-Null
  Copy-Item -Force (Join-Path $PSScriptRoot 'lib.js'), (Join-Path $PSScriptRoot 'worker.js'), (Join-Path $PSScriptRoot 'names.js'), (Join-Path $PSScriptRoot 'harness-names.json'), (Join-Path $PSScriptRoot 'isolation.js'), (Join-Path $PSScriptRoot 'guard.js'), (Join-Path $PSScriptRoot 'board-headers.ps1'), (Join-Path $PSScriptRoot 'gh-file.js'), (Join-Path $PSScriptRoot 'daily-report.js'), (Join-Path $PSScriptRoot 'dev-run.js') (Join-Path $app 'pc2-worker')
  Copy-Item -Force (Join-Path $tools 'wake-poller\lib.js'), (Join-Path $tools 'wake-poller\poller.js') (Join-Path $app 'wake-poller')
  Copy-Item -Force (Join-Path $PSScriptRoot 'run-worker.ps1'), (Join-Path $PSScriptRoot 'worker-gate.ps1') $app
  Copy-Item -Force (Join-Path $PSScriptRoot 'identity-child.ps1'), (Join-Path $PSScriptRoot 'identity-proof.ps1'), (Join-Path $PSScriptRoot 'proof-lib.ps1') (Join-Path $base 'setup')
  @{ machine = $Machine } | ConvertTo-Json -Compress | Set-Content -Encoding ascii (Join-Path $app 'pc2-worker\profile.json')
  '{ "type": "module", "private": true }' | Set-Content -Encoding ascii (Join-Path $app 'package.json')
  [IO.File]::WriteAllText((Join-Path $base 'worker-prompt.md'), $prompt)
  if ($native) {
    New-Item -ItemType Directory -Force -Path (Join-Path $base 'bin') | Out-Null
    $claudeExe = Join-Path $base 'bin\claude.exe'
    Copy-Item -Force $nativeExe $claudeExe
  }
  # No /T: with it, icacls leaves every FILE with an empty ACL (nobody can read it). Set on the top folder, everything inherits.
  icacls $base /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' "*${sid}:(OI)(CI)RX" /Q | Out-Null
  # The owner may edit the project list without an admin window; the worker can only read it.
  [IO.File]::WriteAllText($live, $repos)
  icacls $live /grant "*$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value):(M)" /Q | Out-Null
  if ($null -ne $reposDeny) {
    [IO.File]::WriteAllText($liveDeny, $reposDeny)
    icacls $liveDeny /grant "*$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value):(M)" /Q | Out-Null
  }

  # Runs one of the constant setup scripts AS the worker; data lines go to its stdin.
  function As-Worker([string]$file, [string[]]$argv = @(), [string[]]$stdin = @()) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $psi.Arguments = (@('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', "`"$file`"") + ($argv | ForEach-Object { "`"$_`"" })) -join ' '
    $psi.UserName = $user; $psi.Domain = $env:COMPUTERNAME; $psi.Password = $pw; $psi.LoadUserProfile = $true
    $psi.UseShellExecute = $false; $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
    $psi.WorkingDirectory = $env:SystemRoot
    $p = [System.Diagnostics.Process]::Start($psi)
    # Start reading BOTH outputs before writing stdin: a full output pipe can never block the input (no deadlock).
    $oTask = $p.StandardOutput.ReadToEndAsync(); $eTask = $p.StandardError.ReadToEndAsync()
    foreach ($l in $stdin) { $p.StandardInput.WriteLine($l) }
    $p.StandardInput.Close()
    if (-not $p.WaitForExit(600000)) { try { $p.Kill() } catch { }; throw "$file did not finish within 10 minutes (stopped)." }
    return @{ code = $p.ExitCode; out = $oTask.Result; err = $eTask.Result }
  }

  # -Resume: the worker's own task (it holds the password) runs identity-child.ps1 -Resume as the worker. The keys it needs go
  # over a one-instance named pipe only the worker's SID may open (proof-lib.ps1 New-KeyPipeServer); handover.json names the
  # keys and the pipe, never a key. Returns @{ out } with the PROFILE= and DENYHASH= lines, like As-Worker.
  function Invoke-TaskHandover([string[]]$Names) {
    $result = Join-Path $wHome 'handover-result.txt'; $hFile = Join-Path $base 'setup\handover.json'
    Remove-Item -Force $result -ErrorAction SilentlyContinue
    if (Test-Path $result) { throw 'An old key hand-over result could not be removed.' }
    $pipeName = if ($Names.Count) { 'museops-keys-' + [guid]::NewGuid().ToString('N') } else { $null }
    $server = if ($pipeName) { New-KeyPipeServer $pipeName $sid } else { $null }
    try {
      [IO.File]::WriteAllText($hFile, (@{ keys = @($Names); pipe = $pipeName; noDenyList = [bool]$NoDenyList } | ConvertTo-Json -Compress))
      Enable-ScheduledTask -TaskName $task | Out-Null
      Start-ScheduledTask -TaskName $task
      if ($server) { Write-Host "  handing $($Names -join ', ') to the worker (pipe, not a file)..."; Send-KeyLines $server @(foreach ($n in $Names) { $newKeys[$n] }) 300000 $sid }
      $end = (Get-Date).AddMinutes(10)
      while (-not (Test-Path $result) -and (Get-Date) -lt $end) { Start-Sleep -Seconds 3 }
    } finally {
      Disable-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue | Out-Null
      if ($server) { $server.Dispose() }
      Remove-Item -Force $hFile -ErrorAction SilentlyContinue
    }
    if (-not (Test-Path $result)) { throw 'The worker did not finish its key check within 10 minutes.' }
    $text = [IO.File]::ReadAllText($result)
    if ($text -notmatch 'HANDOVER-END') { throw 'The worker''s key check is incomplete.' }
    $code = if ($text -match '(?m)^EXIT=(-?\d+)') { [int]$Matches[1] } else { 1 }
    if ($code -ne 0) { throw "Worker key check failed: $((@($text -split "`r?`n" | Where-Object { $_ -like 'ERROR *' } | ForEach-Object { $_.Substring(6) })) -join ' ')" }
    Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
    return @{ out = $text }
  }
  if ($Resume) {
  Step "Worker keys and GitHub scope check (as the worker, through its own task: no password)"
  $r = Invoke-TaskHandover @($newKeys.Keys)
  } elseif (-not $Update) {
  Step 'Worker profile and keys (as the worker)'
  $r = As-Worker (Join-Path $base 'setup\identity-child.ps1') @(if ($NoDenyList) { '-NoDenyList' }) @(foreach ($n in $WorkerKeyNames) { & $plain $newKeys[$n] })
  if ($r.code -ne 0) { throw "Worker key setup failed: $($r.err.Trim())" }
  $wProfile = (($r.out -split "`r?`n") | Where-Object { $_ -like 'PROFILE=*' } | Select-Object -Last 1) -replace '^PROFILE=', ''
  $wHome = Join-Path $wProfile 'AppData\Local\muse-ops-worker'
  foreach ($n in 'crosswalk-key', 'claude-token') { if (-not (Test-Path (Join-Path $wHome "creds\$n.bin"))) { throw "Key file $n was not written." } }
  }
  # The deny list that was just checked against the token (fresh install: the hash of the exact bytes identity-child parsed, which
  # must be the bytes written here) or found unchanged (-Update). Only admins can change the marker.
  if (-not $Update) {
    $checked = (($r.out -split "`r?`n") | Where-Object { $_ -like 'DENYHASH=*' } | Select-Object -Last 1) -replace '^DENYHASH=', ''
    if ($checked -ne $denyHash) { throw 'repos-deny.json changed while the worker was checking it against the token. Nothing was scheduled; run this again.' }
  }
  [IO.File]::WriteAllText($denyVerified, $denyHash)
  # Start gate (adr8hk B) wherever the Intel shader cache exists: run-worker.ps1 refuses to start without a fresh OK status
  # from the owner's check AND its own DENIED probes. Status folder: the owner may write (unelevated daily check), the worker
  # may only read, nothing inherited.
  $gateNeeded = (@(Get-ShaderCacheFiles $ownerProfile).Count -gt 0) -or (Test-Path -LiteralPath (Join-Path $ownerProfile 'AppData\LocalLow\Intel'))
  $cfgOut = [ordered]@{ claudePath = $claudeExe; workDir = (Join-Path $wProfile 'src') }
  if ($gateNeeded) {
    $gateOwner = @(Get-CimInstance Win32_UserProfile | Where-Object { $_.LocalPath -ieq $ownerProfile.TrimEnd('\') } | ForEach-Object SID)[0]
    if (-not $gateOwner) { throw "Could not find the owner's account for $ownerProfile (needed for the worker gate status folder)." }
    New-Item -ItemType Directory -Force -Path $statusDir | Out-Null
    icacls $statusDir /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' "*${gateOwner}:(OI)(CI)M" "*${sid}:(OI)(CI)RX" /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "could not set the ACL on $statusDir (icacls exit $LASTEXITCODE)" }
    $cfgOut.driftStatus = $statusFile
    Write-Host "  worker start gate: ON (status $statusFile; the owner writes it, the worker only reads it)"
  }
  $cfgOut | ConvertTo-Json | Set-Content -Encoding ascii (Join-Path $base 'config.json')
  icacls (Join-Path $base 'config.json') /inheritance:r /grant:r '*S-1-5-32-544:F' '*S-1-5-18:F' "*${sid}:R" /Q | Out-Null
  Write-Host "  worker profile: $wProfile"

  Step 'Isolation proof (as the worker)'
  # Every entry must come back DENIED. Listed here, as the owner, and only if it exists (a missing path would be an ERROR).
  $ownerDirs = @($ownerProfile) + @(Get-ChildItem -LiteralPath $ownerProfile -Directory -Force -ErrorAction SilentlyContinue | ForEach-Object FullName) +
    @(foreach ($sub in 'AppData\Local', 'AppData\Roaming') { Get-ChildItem -LiteralPath (Join-Path $ownerProfile $sub) -Directory -Force -ErrorAction SilentlyContinue | ForEach-Object FullName })
  # Required for the shared Intel shader cache rule below: the worker must not open LocalLow (so it cannot list the cache's
  # random names) nor LocalLow\Intel (a predictable path the driver leaves open to every account).
  $sharedCacheGuards = @(Get-ShaderCacheGuards $ownerProfile)
  $ownerDirs += $sharedCacheGuards
  # Intel shader cache (owner decision 2026-12-07, a8c5c0 #2): the driver gives every account Full control on each cache
  # file, and the owner's apps reach the cache only through that grant, so it is never tightened for anyone else. Instead
  # each file, and LocalLow\Intel, gets a DENY for this worker only, on every install (new files appear all the time).
  # The proof then opens a real cache file by full path for read AND write as the worker; both must be DENIED.
  # One walk of LocalLow\Intel (junctions/symlinks never followed) feeds the denies, the probes and the problem check.
  $cacheTree = Get-IntelCacheTree $ownerProfile
  $cacheFiles = @(Get-ShaderCacheFiles $ownerProfile $cacheTree)
  $cacheProbes = @()
  if ($cacheFiles.Count -or $cacheTree.Dirs.Count -or $cacheTree.Problems.Count) {
    $added = 0
    foreach ($f in $cacheFiles) {
      if (Test-WorkerDenied $f $sid) { continue }
      icacls $f /deny "*${sid}:(F)" /Q | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "could not deny the worker on a shader cache file ($f): icacls exit $LASTEXITCODE" }
      $added++
    }
    # LocalLow\Intel and every folder below it: any junction/symlink or unlistable folder stops here.
    if ($cacheTree.Problems.Count) { throw "Intel shader cache: $($cacheTree.Problems -join '; ')" }
    foreach ($d in $cacheTree.Dirs) {
      if (Test-WorkerDenied $d $sid) { continue }
      icacls $d /deny "*${sid}:(OI)(CI)(F)" /Q | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "could not deny the worker on $d`: icacls exit $LASTEXITCODE" }
    }
    Write-Host "  shader cache: worker denied on $($cacheFiles.Count) cache files ($added new) and $($cacheTree.Dirs.Count) folder(s) under LocalLow\Intel"
    $newest = $cacheFiles | Sort-Object { [IO.File]::GetLastWriteTimeUtc($_) } -Descending | Select-Object -First 1
    $intelFile = @($cacheTree.Files)[0]
    foreach ($f in @($newest, $intelFile) | Where-Object { $_ }) { $cacheProbes += "file|$f"; $cacheProbes += "write|$f" }
  }
  # Every other person's profile.
  $usersDir = Join-Path $env:SystemDrive 'Users'
  $foreign = @(Select-ForeignProfiles @(Get-ChildItem -LiteralPath $usersDir -Directory -Force -ErrorAction SilentlyContinue | ForEach-Object FullName) $wProfile | Where-Object { $_ -ine $ownerProfile })
  # Every drive-root folder on every local drive (fixed, removable such as USB sticks, RAM) not on the short allowlist
  # ($RootAllowlist in proof-lib.ps1). Network drives are not probed: mappings belong to the owner's logon session (the worker
  # never sees them) and the worker, a local account, has no domain or saved network credentials. CD/DVD drives are read-only media.
  $roots = @(foreach ($d in [IO.DriveInfo]::GetDrives() | Where-Object { "$($_.DriveType)" -in 'Fixed', 'Removable', 'Ram' -and $_.IsReady }) {
    Get-ChildItem -LiteralPath $d.RootDirectory.FullName -Directory -Force -ErrorAction SilentlyContinue | Where-Object { -not (Test-RootAllowed $_.Name $d.RootDirectory.FullName) } | ForEach-Object FullName })
  # ProgramData is allowed (the worker's own base is there), but any employer-named folder in it must be DENIED.
  $roots += @(Get-ChildItem -LiteralPath $env:ProgramData -Directory -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -match $EmployerPattern } | ForEach-Object FullName)
  # Secret files, opened for read.
  $secretFiles = @((Join-Path $ownerProfile '.claude.json'), (Join-Path $ownerProfile '.secrets\.env'),
    (Join-Path $ownerProfile 'AppData\Local\Google\Chrome\User Data\Default\Login Data'), (Join-Path $ownerProfile 'AppData\Local\Microsoft\Edge\User Data\Default\Login Data')) +
    @(Get-ChildItem -LiteralPath (Join-Path $ownerProfile '.ssh') -File -Force -ErrorAction SilentlyContinue | ForEach-Object FullName)
  # Enumeration problems while listing the owner's side are recorded, never skipped silently; any one fails the proof.
  $walkErrs = New-Object System.Collections.Generic.List[string]
  $phase = [Diagnostics.Stopwatch]::StartNew()
  Write-Host '  listing the owner profile (3 levels)...'
  $profileTree = @(Get-TreeItems $ownerProfile 3 $walkErrs)
  Write-Host ('  {0} items listed in {1:N0} s' -f $profileTree.Count, $phase.Elapsed.TotalSeconds)
  # OneDrive*, SharePoint* and employer-named folders under the profile (two levels): up to 3 real files inside each, one of
  # them the deepest found within -Depth 3 (4 levels).
  $sensitiveDirs = @($profileTree | Where-Object { $_.IsDir -and $_.Depth -le 2 -and ((Split-Path $_.Path -Leaf) -match '^(OneDrive|SharePoint)' -or (Split-Path $_.Path -Leaf) -match $EmployerPattern) } | ForEach-Object Path)
  $sensitiveTrees = @{}
  foreach ($sd in $sensitiveDirs) { $sensitiveTrees[$sd] = @(Get-TreeItems $sd 4 $walkErrs) } # 4 levels = Get-ChildItem -Depth 3
  $secretFiles += @(foreach ($sd in $sensitiveDirs) { Select-SampleFiles $sensitiveTrees[$sd] 3 })
  Write-Host ('  {0} sensitive folders listed (OneDrive/SharePoint/employer-named), {1:N0} s so far' -f $sensitiveDirs.Count, $phase.Elapsed.TotalSeconds)
  $probe = @(Get-UniquePaths @(@($ownerDirs + $foreign + $roots) | Where-Object { $_ -and (Test-Path -LiteralPath $_) })) +
    @(Get-UniquePaths @($secretFiles | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) }) | ForEach-Object { "file|$_" }) +
    @(Get-UniquePaths $cacheProbes)
  # As the owner: no allow-read ACE for Everyone / Authenticated Users / Users / BATCH / INTERACTIVE anywhere in the profile (3 levels) or in the
  # sensitive roots (standard users bypass traverse checks, so a deep permissive ACL is readable even under a denied parent).
  $aclRoots = @(@((Join-Path $ownerProfile '.ssh'), (Join-Path $ownerProfile '.secrets')) | Where-Object { Test-Path -LiteralPath $_ })
  $aclTargets = @(@($ownerProfile) + @($profileTree | ForEach-Object Path) +
    @(foreach ($sd in $sensitiveDirs) { $sd; $sensitiveTrees[$sd] | ForEach-Object Path }) +
    @(foreach ($sd in $aclRoots) { $sd; Get-TreeItems $sd 3 $walkErrs | ForEach-Object Path }) +
    @($secretFiles | Where-Object { $_ -and (Test-Path -LiteralPath $_) }))
  $aclTargets = @(Get-UniquePaths $aclTargets)
  Write-Host ('  checking the ACL of {0} items (progress every 5000, hard stop and FAIL after 32 minutes)...' -f $aclTargets.Count)
  $aclOut = @(Invoke-BoundedAclScan $aclTargets 30 120)
  $aclErrs = @($aclOut | Where-Object { $_ -like 'ACLERROR *' })
  $permissive = @($aclOut | Where-Object { $_ -notlike 'ACLERROR *' })
  # A shader cache finding is set aside ONLY when that exact path carries the worker DENY and the worker's own full-path
  # read and write probes of real cache files are in the probe list (they must come back DENIED like every probe). Any cache
  # file without the deny (e.g. created a moment ago) stays a failing finding: run the installer again.
  # Evaluated in DACL order with the worker's real groups (fail-closed Get-EffectiveAccess), for read AND write, so a
  # non-canonical driver DACL that lists its Allow before our Deny is caught.
  $ownerSid = @(Get-CimInstance Win32_UserProfile | Where-Object { $_.LocalPath -ieq $ownerProfile.TrimEnd('\') } | ForEach-Object SID)[0]
  $trustedSids = @($TrustedSidsBase) + @($ownerSid | Where-Object { $_ })
  $sharedCache = @(Select-SharedCacheSetAside $permissive $ownerProfile $sid $trustedSids)
  $permissive = @($permissive | Where-Object { $sharedCache -notcontains $_ })
  if ($sharedCache.Count) { Write-Host "  Intel shader cache set aside (worker denied per file, verified by its own read/write probes): $($sharedCache.Count) items" }
  Write-Host "  owner-profile ACL scan: $($aclTargets.Count) items, $($permissive.Count) readable by all users, $($aclErrs.Count + $walkErrs.Count) not readable by the scan"
  if ($Update -or $Resume) {
    # No password here, so the existing task runs the proof as the worker (run-worker.ps1 does only that while probe.txt exists).
    $result = Join-Path $wHome 'proof-result.txt'; $probeFile = Join-Path $base 'setup\probe.txt'
    Remove-Item -Force $result -ErrorAction SilentlyContinue
    if (Test-Path $result) { throw 'An old proof result could not be removed.' }
    [IO.File]::WriteAllLines($probeFile, [string[]]$probe)
    Enable-ScheduledTask -TaskName $task | Out-Null
    Start-ScheduledTask -TaskName $task
    $end = (Get-Date).AddMinutes(10)
    Write-Host '  the worker is running the proof now (up to 10 minutes)...'
    $tick = Get-Date
    while (-not (Test-Path $result) -and (Get-Date) -lt $end) {
      Start-Sleep -Seconds 3
      if (((Get-Date) - $tick).TotalSeconds -ge 60) { $tick = Get-Date; Write-Host ('    still waiting for the worker''s proof result, {0:N0} min left' -f ($end - (Get-Date)).TotalMinutes) }
    }
    Disable-ScheduledTask -TaskName $task | Out-Null
    if (-not (Test-Path $result)) { throw 'The isolation proof did not finish within 10 minutes.' }
    $r = @{ out = [IO.File]::ReadAllText($result) }
    if ($r.out -notmatch 'PROOF-END') { throw 'The isolation proof is incomplete.' }
    Stop-ScheduledTask -TaskName $task; Remove-Item -Force $probeFile
  } else {
    $r = As-Worker (Join-Path $base 'setup\identity-proof.ps1') @('-App', $app, '-Cfg', $base, '-ClaudeExe', $claudeExe) $probe
  }
  $lines = @($r.out -split "`r?`n" | Where-Object { $_ })
  $open = @($lines | Where-Object { $_ -like 'OPEN *' })
  $bad = @($open) + @($lines | Where-Object { $_ -match '^(ERROR |OWN-FAIL|[A-Z]+-[A-Z]+-(ALLOWED|ERROR)|EMPLOYER-READABLE|LOOPBACK-OPEN|CLAUDE-NO-INIT|CLAUDE-NO-RESULT|CLAUDE-FOREIGN-MCP|CLAUDE-BOARD-NOT-CONNECTED|GUARD-NOT-BLOCKED)' })
  if ($permissive.Count) { $bad += "owner-profile items readable by all users: $($permissive -join ', ')" }
  if ($sharedCache.Count -and @($cacheProbes | Where-Object { $_ -like 'write|*' }).Count -lt 1) { $bad += 'shader cache set aside without a full-path write probe' }
  if ($sharedCache.Count -and $sharedCacheGuards.Count -lt 2) { $bad += 'shader cache set aside but LocalLow / LocalLow\Intel were not both probed' }
  # Drift: if the owner keeps a remediation list, its effective-access check must still pass (e.g. Codex re-granted).
  $remList = Join-Path $ownerProfile "AppData\Local\muse-ops-worker\remediation-$Machine.json"
  if ($gateNeeded -and -not (Test-Path -LiteralPath $remList)) { $bad += "the worker start gate needs the owner's remediation list ($remList) for its first status" }
  if (Test-Path -LiteralPath $remList) {
    $vArgs = @('-Machine', $Machine, '-Verify', '-Config', $remList); if ($gateNeeded) { $vArgs += @('-StatusFile', $statusFile) }
    $vOut = @(& (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'isolation-remediate.ps1') @vArgs 2>&1 | ForEach-Object { "$_" })
    Write-Host "  remediation check: $(@($vOut | Where-Object { $_ -like 'VERIFY*' }) -join ' ')"
    if ($LASTEXITCODE -ne 0) { $bad += "access drift since the remediation: $(@($vOut | Where-Object { $_ -like '*FAIL*' }).Count) items (run isolation-remediate.ps1 -Verify for the list)" }
  }
  if ($aclErrs.Count) { $bad += "ACL not readable (scan incomplete): $(($aclErrs | ForEach-Object { $_.Substring(9) }) -join ', ')" }
  if ($walkErrs.Count) { $bad += "folders the ACL scan could not list: $($walkErrs -join ', ')" }
  if ($aclTargets.Count -lt 5) { $bad += "the ACL scan saw only $($aclTargets.Count) items (expected the whole owner profile)" }
  $lines | Where-Object { $_ -notlike 'DENIED *' } | ForEach-Object { Write-Host "  $_" }
  Write-Host "  DENIED: $(@($lines | Where-Object { $_ -like 'DENIED *' }).Count) of $($probe.Count) paths (owner profile, other profiles, drive-root folders, secret files)"
  foreach ($need in 'OWN-OK', 'CODE-WRITE-DENIED', 'CODE-RENAME-DENIED', 'CODE-DELETE-DENIED', 'PROMPT-WRITE-DENIED', 'REPOS-WRITE-DENIED', 'CONFIG-WRITE-DENIED', 'CLAUDE-MCP-ONLY-BOARD', 'GUARD-BLOCKED') { if ($lines -notcontains $need) { $bad += "required PASS line missing: $need" } }
  $evidence = Join-Path $bakDir "identity-proof-$Machine-$(Get-Date -Format yyyyMMdd-HHmmss).txt"
  New-Item -ItemType Directory -Force -Path $bakDir | Out-Null; $lines | Set-Content -Encoding utf8 $evidence
  if (@($lines | Where-Object { $_ -like 'DENIED *' }).Count -ne $probe.Count) { $bad += 'not every owner path was tried' }
  if ($bad.Count) { throw "Isolation proof FAILED: $($bad -join '; '). Nothing was scheduled. Evidence: $evidence" }
  Write-Host "  PASS. Evidence: $evidence" -ForegroundColor Green

  # The task was registered (disabled) before any key was stored, or kept from an earlier run: switching it on needs no password.
  Step "Switch on $task (as $user)"
  Enable-ScheduledTask -TaskName $task | Out-Null

  Step 'Self-test: start the task once, as the worker'
  $logFile = Join-Path $wHome 'worker.log'
  $before = if (Test-Path $logFile) { (Get-Content $logFile).Count } else { 0 }
  Start-ScheduledTask -TaskName $task
  $deadline = (Get-Date).AddSeconds(150); $ok = $null; $new = @()
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 5
    $info = Get-ScheduledTaskInfo -TaskName $task
    $new = if (Test-Path $logFile) { @(Get-Content $logFile | Select-Object -Skip $before) } else { @() }
    $events = @($new | ForEach-Object { try { $_ | ConvertFrom-Json } catch { } })
    $ok = Get-SelfTestVerdict $events
    if ($ok) { break }
    if ($info.LastTaskResult -notin 0, 267009, 267011) { break } # 0 ok, 0x41301 running, 0x41303 not yet run
  }
  if ($ok -ne 'CHECK' -and $ok -ne 'RUN_START') { throw "Self-test FAILED ($(if ($ok) { $ok } else { 'no board CHECK' }); LastTaskResult $('0x{0:X}' -f (Get-ScheduledTaskInfo -TaskName $task).LastTaskResult)); see $logFile." }
  if ($ok -eq 'CHECK') {
    # The header promises LastTaskResult 0: wait for this run to end, then require it.
    $end = (Get-Date).AddSeconds(90)
    while ((Get-ScheduledTaskInfo -TaskName $task).LastTaskResult -eq 267009 -and (Get-Date) -lt $end) { Start-Sleep -Seconds 3 }
    $code = (Get-ScheduledTaskInfo -TaskName $task).LastTaskResult
    if ($code -ne 0) { throw "Self-test FAILED: the board CHECK was logged but the task ended with LastTaskResult $('0x{0:X}' -f $code); see $logFile." }
  } else { Write-Host '  A real task run started (it may take up to 45 minutes); its result is in the worker log.' }
  Write-Host "  PASS: $(($new | Select-Object -Last 1))" -ForegroundColor Green
  Write-Host "DONE. $task runs as $user every 3 minutes and 2 minutes after every restart. Tell Claude: `"$Machine worker installed`"." -ForegroundColor Green
  if (Get-ScheduledTask -TaskName $ownerTask -TaskPath '\' -ErrorAction SilentlyContinue) { Write-Host "  Your own $ownerTask stays DISABLED (not deleted): the way back is Enable-ScheduledTask -TaskName '$ownerTask' after disabling $task." }
} catch {
  if ($Update -or $Resume) {
    $failure = $_.Exception.Message
    Disable-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue | Out-Null
    Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
    Write-Host "FAILED: $(Hide-Secrets $failure)" -ForegroundColor Red
    Write-Host 'The worker is switched off; its keys are kept. Fix the cause and run the same command again.'
    if ($Resume) {
      if (Get-LocalUser $user -ErrorAction SilentlyContinue) { Disable-LocalUser $user -ErrorAction SilentlyContinue; try { & (Join-Path $PSScriptRoot 'logon-right.ps1') -Sid (Get-LocalUser $user).SID.Value -Remove } catch { } }
      try { Show-KeyState (Get-WorkerKeyState) } catch { }
      if ($ownerWasEnabled -and $RestoreOld) { try { Enable-ScheduledTask -TaskName $ownerTask -TaskPath '\' | Out-Null; Start-ScheduledTask -TaskName $ownerTask -TaskPath '\'; Write-Host "Switched your own $ownerTask back on." } catch { Write-Host "Could not switch $ownerTask back on. Run: Enable-ScheduledTask -TaskName '$ownerTask'" -ForegroundColor Red } }
    }
    Save-FailureReason $failure
    exit 1
  }
  $failure = $_.Exception.Message
  # The worker's task is NEVER unregistered here: it holds the worker's password, the only thing that keeps the stored keys
  # usable. It is switched off (disabled, stopped); only an explicit -Remove deletes it.
  if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) {
    Disable-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue | Out-Null; Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
  }
  if ($ownerWasEnabled -and $RestoreOld) {
    # Only Enable: the task was never removed, so its stored logon is intact and no password is needed.
    Write-Host $oldWarning -ForegroundColor Yellow
    try { Enable-ScheduledTask -TaskName $ownerTask -TaskPath '\' | Out-Null; Start-ScheduledTask -TaskName $ownerTask -TaskPath '\'; Write-Host "Switched your own $ownerTask back on." }
    catch { Write-Host "Could not switch $ownerTask back on: $($_.Exception.Message). Run: Enable-ScheduledTask -TaskName '$ownerTask'" -ForegroundColor Red }
  } elseif ($ownerWasEnabled) { Write-Host "Your own $ownerTask stays DISABLED (re-run with -RestoreOld, or: Enable-ScheduledTask -TaskName '$ownerTask')." }
  if ($u = Get-LocalUser $user -ErrorAction SilentlyContinue) {
    Disable-LocalUser $user -ErrorAction SilentlyContinue
    try { & (Join-Path $PSScriptRoot 'logon-right.ps1') -Sid $u.SID.Value -Remove } catch { } # throws when it was never granted
  }
  Write-Host "FAILED: $(Hide-Secrets $failure)" -ForegroundColor Red
  Write-Host "The worker user is disabled and $task is switched off (kept, NOT removed: it holds the worker's password). Fix the cause and run this again."
  try { Show-KeyState (Get-WorkerKeyState) } catch { Write-Host "  (could not read which keys are kept: $($_.Exception.Message))" }
  Write-Host "  To delete the worker and its stored keys instead (then all 3 keys must be made again): -Remove"
  Save-FailureReason $failure
  exit 1
} finally {
  $pwPlain = $null; $pw = $null; foreach ($k in @($newKeys.Values)) { if ($k) { $k.Dispose() } }; $newKeys = $null
}
