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
#   5. Registers MuseOps-<PC>Worker as that user (every 3 min, and 2 min after every restart), starts it once, and checks that
#      it ran (LastTaskResult 0 and a board CHECK in its log). If that fails, the new task is removed and the old one restored.
# Usage (ADMIN Windows PowerShell, from the muse-claude-pilot checkout that has this file):
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\pc2-worker\worker-identity.ps1 -Machine PC1 [-Update | -DryRun | -Remove]
# -Update: new code on a PC that already has the worker. Keeps the user, its password and its stored keys (no prompts). The old task is
# stopped first, the same isolation proof must pass, and only then is it switched on again.
# Projects: C:\ProgramData\MuseOps\<PC>\repos.json (first filled from %LOCALAPPDATA%\muse-ops-worker\repos.json). Editing it needs no install.
param([Parameter(Mandatory)][ValidateSet('PC1', 'PC2')][string]$Machine, [switch]$DryRun, [switch]$Remove, [switch]$Update)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -ne 5) { throw 'Run this with Windows PowerShell (powershell.exe), not pwsh.' }
$user = "museops-$($Machine.ToLower())"
$task = "MuseOps-${Machine}Worker"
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
$hideKey = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
$bakDir = Join-Path $ownerProfile 'AppData\Local\muse-ops-worker\task-backups'
function Step($t) { Write-Host "== $t" -ForegroundColor Cyan }
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if ($Remove) {
  if (-not $admin) { throw 'Run as Administrator.' }
  $t = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
  if ($t -and $t.Principal.UserId -like "*$user") { Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName $task -Confirm:$false; Write-Host "Removed task $task." }
  $old = Get-ChildItem $bakDir -Filter 'before-identity-*.xml' -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -Last 1
  if ($old) { Register-ScheduledTask -TaskName $task -Xml (Get-Content $old.FullName -Raw) -Force | Out-Null; Write-Host "Restored the previous $task from $($old.Name)." }
  Get-CimInstance Win32_Process | Where-Object { try { (Invoke-CimMethod -InputObject $_ -MethodName GetOwner).User -eq $user } catch { $false } } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  if ($u = Get-LocalUser $user -ErrorAction SilentlyContinue) { Disable-LocalUser $user; try { & (Join-Path $PSScriptRoot 'logon-right.ps1') -Sid $u.SID.Value -Remove } catch { }; if (Test-Path $claudeDir) { icacls $claudeDir /remove:g $user /T /Q | Out-Null }; Remove-ItemProperty -Path $hideKey -Name $user -ErrorAction SilentlyContinue; Write-Host "Disabled $user (files kept)." }
  Write-Host 'Also revoke the worker''s keys: crosswalk.to/keys, github.com/settings/personal-access-tokens, claude.ai/settings (the setup-token).'
  return
}

Step 'Plan'
Write-Host "  user $user (standard, hidden) | task $task | code+config $base (read-only for the worker) | owner profile $ownerProfile (worker: no access)"
Write-Host "  claude $claudeExe | node $((Get-Command node -ErrorAction SilentlyContinue).Source) | git $((Get-Command git -ErrorAction SilentlyContinue).Source) | gh $((Get-Command gh -ErrorAction SilentlyContinue).Source)"
Write-Host "  user exists: $([bool](Get-LocalUser $user -ErrorAction SilentlyContinue)) | current task: $(if ($t0 = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) { "$($t0.Principal.UserId) / $($t0.Principal.LogonType)" } else { 'none' })"
if ($DryRun) { Write-Host 'DRY RUN: nothing changed.'; return }
if (-not $admin) { throw 'Open Windows PowerShell as Administrator, then run this again.' }
foreach ($c in 'node', 'git', 'gh') { if (-not (Get-Command $c -ErrorAction SilentlyContinue)) { throw "$c is not installed for all users. Install it, then run again." } }
if (-not (Test-Path $claudeExe)) { throw "Claude Code not found at $npmExe or $nativeExe" }
foreach ($f in 'lib.js', 'worker.js', 'isolation.js', 'guard.js', 'board-headers.ps1', 'run-worker.ps1', 'identity-child.ps1', 'identity-proof.ps1', 'logon-right.ps1') { if (-not (Test-Path (Join-Path $PSScriptRoot $f))) { throw "This checkout is missing $f. Fetch the worker branch, then run again." } }
# Worker instructions straight from claude-config origin/main (fetch only: the local branch and its changes are not touched).
& git -C (Join-Path $ownerProfile '.claude') fetch --quiet origin main
if ($LASTEXITCODE -ne 0) { throw 'Could not fetch claude-config origin/main.' }
$prompt = (& git -C (Join-Path $ownerProfile '.claude') show "origin/main:machine/muse-worker/worker-prompt.$Machine.md") -join "`n"
if ($prompt -notmatch 'Employer isolation' -or $prompt -notmatch 'Dedicated identity') { throw 'origin/main has no worker instructions with the isolation rules.' }

$live = Join-Path $base 'repos.json'
$seed = Join-Path $ownerProfile 'AppData\Local\muse-ops-worker\repos.json'
$repos = if (Test-Path $live) { Get-Content $live -Raw } elseif (Test-Path $seed) { Get-Content $seed -Raw } else { throw "The project list is missing: $seed" }
$null = $repos | ConvertFrom-Json

if ($Update) {
  Step 'Update: keep the worker user and its stored keys'
  $u = Get-LocalUser $user -ErrorAction SilentlyContinue
  $t = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
  if (-not $u -or -not $u.Enabled -or -not $t -or $t.Principal.UserId -notlike "*$user") { throw 'The worker is not installed here. Run again without -Update.' }
  $sid = $u.SID.Value
  $wProfile = (Get-CimInstance Win32_UserProfile -Filter "SID='$sid'").LocalPath
  if (-not $wProfile) { throw 'The worker has no profile. Run again without -Update.' }
  $wHome = Join-Path $wProfile 'AppData\Local\muse-ops-worker'
  foreach ($n in 'crosswalk-key', 'claude-token') { if (-not (Test-Path (Join-Path $wHome "creds\$n.bin"))) { throw "Stored key $n is missing. Run again without -Update." } }
  Disable-ScheduledTask -TaskName $task | Out-Null
  Stop-ScheduledTask -TaskName $task
  # Nothing of the old worker may still run: it could write the proof result itself.
  $left = { @(Get-Process -IncludeUserName | Where-Object { $_.UserName -like "*\$user" }) }
  & $left | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 5
  if ((& $left).Count) { throw 'A process of the old worker is still running. Restart the PC and run this again.' }
} else {
Step 'The worker''s own keys (hidden prompts; never shown or saved in plain text)'
Write-Host "  1) Crosswalk: crosswalk.to/keys -> New key `"Claude Code $Machine Worker`", room museclaudepilot ONLY, posts + tasks allowed, no admin."
$k1 = Read-Host -AsSecureString '  Paste the Crosswalk key'
Write-Host '  2) Claude: in a second (normal) PowerShell window run  claude setup-token  , sign in, copy the token it prints.'
$k2 = Read-Host -AsSecureString '  Paste the Claude token'
Write-Host "  3) GitHub: github.com/settings/personal-access-tokens/new -> name museops-$($Machine.ToLower()), Only select repositories = the ones in repos.json (never employer ones), Contents + Pull requests: Read-only."
$k3 = Read-Host -AsSecureString '  Paste the GitHub token'
foreach ($k in $k1, $k2, $k3) { if ($k.Length -lt 20) { throw 'A key looks too short. Nothing changed.' } }
}
$plain = { param($s) [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)) }

$registered = $false
$oldBackup = $null
try {
  if (-not $Update) {
  Step "User $user"
  $bytes = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $pwPlain = [Convert]::ToBase64String($bytes) + 'aZ9!'
  $pw = ConvertTo-SecureString $pwPlain -AsPlainText -Force
  if (Get-LocalUser $user -ErrorAction SilentlyContinue) { Set-LocalUser -Name $user -Password $pw; Enable-LocalUser $user }
  else { New-LocalUser -Name $user -Password $pw -PasswordNeverExpires -UserMayNotChangePassword -AccountNeverExpires -Description 'Muse ops worker (standard automation user)' | Out-Null }
  Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user -ErrorAction SilentlyContinue
  if (Get-LocalGroupMember -SID 'S-1-5-32-544' | Where-Object { $_.Name -like "*\$user" }) { throw "$user is an Administrator; the worker must be a standard user." }
  $sid = (Get-LocalUser $user).SID.Value
  # Never New-Item -Force on an existing key: it would wipe the other hidden accounts listed there.
  if (-not (Test-Path $hideKey)) { New-Item -Force -Path $hideKey | Out-Null }; New-ItemProperty -Force -Path $hideKey -Name $user -Value 0 -PropertyType DWord | Out-Null
  if (-not $native) { icacls $claudeDir /grant "*${sid}:(OI)(CI)RX" /T /Q | Out-Null }
  }

  Step "Read-only code, config and instructions in $base"
  if (Test-Path $base) { Remove-Item -Recurse -Force $base }
  foreach ($d in 'pc2-worker', 'wake-poller') { New-Item -ItemType Directory -Force -Path (Join-Path $app $d) | Out-Null }
  New-Item -ItemType Directory -Force -Path (Join-Path $base 'setup') | Out-Null
  Copy-Item -Force (Join-Path $PSScriptRoot 'lib.js'), (Join-Path $PSScriptRoot 'worker.js'), (Join-Path $PSScriptRoot 'isolation.js'), (Join-Path $PSScriptRoot 'guard.js'), (Join-Path $PSScriptRoot 'board-headers.ps1'), (Join-Path $PSScriptRoot 'gh-file.js'), (Join-Path $PSScriptRoot 'daily-report.js'), (Join-Path $PSScriptRoot 'dev-run.js') (Join-Path $app 'pc2-worker')
  Copy-Item -Force (Join-Path $tools 'wake-poller\lib.js'), (Join-Path $tools 'wake-poller\poller.js') (Join-Path $app 'wake-poller')
  Copy-Item -Force (Join-Path $PSScriptRoot 'run-worker.ps1') $app
  Copy-Item -Force (Join-Path $PSScriptRoot 'identity-child.ps1'), (Join-Path $PSScriptRoot 'identity-proof.ps1') (Join-Path $base 'setup')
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

  if (-not $Update) {
  Step 'Worker profile and keys (as the worker)'
  $r = As-Worker (Join-Path $base 'setup\identity-child.ps1') @() @((& $plain $k1), (& $plain $k2), (& $plain $k3))
  if ($r.code -ne 0) { throw "Worker key setup failed: $($r.err.Trim())" }
  $wProfile = (($r.out -split "`r?`n") | Where-Object { $_ -like 'PROFILE=*' } | Select-Object -Last 1) -replace '^PROFILE=', ''
  $wHome = Join-Path $wProfile 'AppData\Local\muse-ops-worker'
  foreach ($n in 'crosswalk-key', 'claude-token') { if (-not (Test-Path (Join-Path $wHome "creds\$n.bin"))) { throw "Key file $n was not written." } }
  }
  @{ claudePath = $claudeExe; workDir = (Join-Path $wProfile 'src') } | ConvertTo-Json | Set-Content -Encoding ascii (Join-Path $base 'config.json')
  icacls (Join-Path $base 'config.json') /inheritance:r /grant:r '*S-1-5-32-544:F' '*S-1-5-18:F' "*${sid}:R" /Q | Out-Null
  Write-Host "  worker profile: $wProfile"

  Step 'Isolation proof (as the worker)'
  $probe = @($ownerProfile) + @(Get-ChildItem -LiteralPath $ownerProfile -Directory -Force -ErrorAction SilentlyContinue | ForEach-Object FullName) +
    @(foreach ($sub in 'AppData\Local', 'AppData\Roaming') { Get-ChildItem -LiteralPath (Join-Path $ownerProfile $sub) -Directory -Force -ErrorAction SilentlyContinue | ForEach-Object FullName })
  if ($Update) {
    # No password here, so the existing task runs the proof as the worker (run-worker.ps1 does only that while probe.txt exists).
    $result = Join-Path $wHome 'proof-result.txt'; $probeFile = Join-Path $base 'setup\probe.txt'
    Remove-Item -Force $result -ErrorAction SilentlyContinue
    if (Test-Path $result) { throw 'An old proof result could not be removed.' }
    [IO.File]::WriteAllLines($probeFile, [string[]]$probe)
    Enable-ScheduledTask -TaskName $task | Out-Null
    Start-ScheduledTask -TaskName $task
    $end = (Get-Date).AddMinutes(10)
    while (-not (Test-Path $result) -and (Get-Date) -lt $end) { Start-Sleep -Seconds 3 }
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
  $bad = @($open) + @($lines | Where-Object { $_ -match '^(OWN-FAIL|CODE-\w+-ALLOWED|PROMPT-WRITE-ALLOWED|CONFIG-WRITE-ALLOWED|EMPLOYER-READABLE|CLAUDE-NO-INIT|CLAUDE-NO-RESULT|CLAUDE-FOREIGN-MCP|CLAUDE-BOARD-NOT-CONNECTED|GUARD-NOT-BLOCKED)' })
  $lines | Where-Object { $_ -notlike 'DENIED *' } | ForEach-Object { Write-Host "  $_" }
  Write-Host "  DENIED: $(@($lines | Where-Object { $_ -like 'DENIED *' }).Count) of $($probe.Count) owner paths"
  if (-not ($lines -contains 'OWN-OK') -or -not ($lines -contains 'CLAUDE-MCP-ONLY-BOARD') -or -not ($lines -contains 'GUARD-BLOCKED') ) { $bad += 'required PASS line missing' }
  $evidence = Join-Path $bakDir "identity-proof-$Machine-$(Get-Date -Format yyyyMMdd-HHmmss).txt"
  New-Item -ItemType Directory -Force -Path $bakDir | Out-Null; $lines | Set-Content -Encoding utf8 $evidence
  if (@($lines | Where-Object { $_ -like 'DENIED *' }).Count -ne $probe.Count) { $bad += 'not every owner path was tried' }
  if ($bad.Count) { throw "Isolation proof FAILED: $($bad -join '; '). Nothing was scheduled. Evidence: $evidence" }
  Write-Host "  PASS. Evidence: $evidence" -ForegroundColor Green

  if ($Update) { Enable-ScheduledTask -TaskName $task | Out-Null } else {
  Step "Task $task (as $user)"
  if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) {
    $oldBackup = Join-Path $bakDir "before-identity-$(Get-Date -Format yyyyMMdd-HHmmss).xml"
    Export-ScheduledTask -TaskName $task | Set-Content -Encoding Unicode $oldBackup
    Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
  }
  $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
  $action = New-ScheduledTaskAction -Execute $conhost -Argument "--headless `"$ps`" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$app\run-worker.ps1`"" -WorkingDirectory $app
  $every = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(3) -RepetitionInterval (New-TimeSpan -Minutes 3)
  $boot = New-ScheduledTaskTrigger -AtStartup; $boot.Delay = 'PT2M'; $boot.Repetition = $every.Repetition
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 75) -RestartCount 2 -RestartInterval (New-TimeSpan -Minutes 10) -Hidden
  # Task Scheduler cannot start a task as a standard user without this one right (it is not granted automatically).
  & (Join-Path $PSScriptRoot 'logon-right.ps1') -Sid $sid
  Register-ScheduledTask -TaskName $task -Action $action -Trigger @($every, $boot) -Settings $settings -User "$env:COMPUTERNAME\$user" -Password $pwPlain -RunLevel Limited `
    -Description "Muse ops ($Machine) as dedicated standard user $user. Pause: create PAUSE in $wHome." -Force | Out-Null
  $registered = $true
  }

  Step 'Self-test: start the task once, as the worker'
  $logFile = Join-Path $wHome 'worker.log'
  $before = if (Test-Path $logFile) { (Get-Content $logFile).Count } else { 0 }
  Start-ScheduledTask -TaskName $task
  $deadline = (Get-Date).AddSeconds(150); $ok = $false
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 5
    $info = Get-ScheduledTaskInfo -TaskName $task
    $new = if (Test-Path $logFile) { @(Get-Content $logFile | Select-Object -Skip $before) } else { @() }
    if ($new | Where-Object { $_ -match '"event":"(CHECK|RUN_START)"' -and $_ -notmatch 'CONFIG_ERROR|BOARD_READ_FAILED' }) { $ok = $true; break }
    if ($new | Where-Object { $_ -match 'RUNNER_ERROR|CONFIG_ERROR|BOARD_READ_FAILED' }) { break }
    if ($info.LastTaskResult -notin 0, 267009, 267011) { break } # 0 ok, 0x41301 running, 0x41303 not yet run
  }
  if (-not $ok) { throw "Self-test FAILED (LastTaskResult $('0x{0:X}' -f (Get-ScheduledTaskInfo -TaskName $task).LastTaskResult)); see $logFile." }
  Write-Host "  PASS: $(($new | Select-Object -Last 1))" -ForegroundColor Green
  Write-Host "DONE. $task runs as $user every 3 minutes and 2 minutes after every restart. Tell Claude: `"$Machine worker installed`"." -ForegroundColor Green
} catch {
  if ($Update) {
    $failure = $_.Exception.Message
    Disable-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue | Out-Null
    Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
    Write-Host "FAILED: $failure" -ForegroundColor Red
    Write-Host 'The worker is switched off; its keys are kept. Fix the cause and run the same command again.'
    exit 1
  }
  if ($registered) {
    Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
    if ($oldBackup) { Register-ScheduledTask -TaskName $task -Xml (Get-Content $oldBackup -Raw) -Force | Out-Null; Write-Host "Restored the previous $task." }
  }
  $failure = $_.Exception.Message
  if ($u = Get-LocalUser $user -ErrorAction SilentlyContinue) {
    Disable-LocalUser $user -ErrorAction SilentlyContinue
    try { & (Join-Path $PSScriptRoot 'logon-right.ps1') -Sid $u.SID.Value -Remove } catch { } # throws when it was never granted
  }
  Write-Host "FAILED: $failure" -ForegroundColor Red
  Write-Host 'The worker user is disabled and no new task is active. Fix the cause and run this again (it reuses the user).'
  exit 1
} finally {
  $pwPlain = $null; $pw = $null; $k1 = $null; $k2 = $null; $k3 = $null
}
