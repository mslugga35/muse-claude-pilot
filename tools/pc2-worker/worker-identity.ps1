# Dedicated, least-privilege worker identity for PC1 or PC2 (owner 2026-12-04). ONE admin command per PC. Replaces
# setup-machine.ps1 + unattended.ps1 for the worker. What it does:
#   1. Creates a STANDARD local Windows user museops-<pc> (no admin, hidden from the sign-in screen, random 32-byte password
#      that nobody ever sees: generated here, given only to Windows and Task Scheduler, then discarded).
#      A standard user cannot open another user's profile, so the worker has NO access to Matt's files: employer folders
#      (SharePoint/Formgen...), ~/.secrets, browser profiles, Credential Manager, Claude memory and rules.
#   2. Stores the worker's OWN three keys, DPAPI-encrypted for that user only (typed into hidden prompts, never printed):
#      a Crosswalk key for the board only, a Claude token (`claude setup-token`), a GitHub fine-grained token limited to
#      the personal repos Matt selects.
#   3. Installs the worker code, its instructions (with the employer-isolation rules) and the in-run guard into that
#      user's profile. The worker works in its own clones (~\src), never in Matt's folders.
#   4. Registers MuseOps-<PC>Worker to run as that user every 3 minutes and 2 minutes after every restart, signed in or not.
#   5. Proves the isolation: as that user, opening Matt's profile, ~/.secrets and the employer folders must be DENIED,
#      and the worker's own folder must work. Then a dry run must read the board. Any failure stops the install.
# Usage (ADMIN PowerShell, from the muse-claude-pilot checkout):
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\pc2-worker\worker-identity.ps1 -Machine PC1
#   ... -DryRun   shows the plan and the current state, changes nothing
#   ... -Remove   unregisters the task and DISABLES the user (nothing deleted; Matt's own old worker, if any, is not restored)
param([Parameter(Mandatory)][ValidateSet('PC1', 'PC2')][string]$Machine, [switch]$DryRun, [switch]$Remove)
$ErrorActionPreference = 'Stop'
$user = "museops-$($Machine.ToLower())"
$task = "MuseOps-${Machine}Worker"
$tools = Split-Path $PSScriptRoot -Parent
$owner = $env:USERNAME
$ownerProfile = $env:USERPROFILE
$claudeDir = Join-Path $env:APPDATA 'npm\node_modules\@anthropic-ai\claude-code'
$claudeExe = Join-Path $claudeDir 'bin\claude.exe'
function Step($t) { Write-Host "== $t" -ForegroundColor Cyan }

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($Remove) {
  if (-not $admin) { throw 'Run as Administrator.' }
  $t = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
  if ($t -and $t.Principal.UserId -like "*$user") { Unregister-ScheduledTask -TaskName $task -Confirm:$false; Write-Host "Removed task $task." }
  if (Get-LocalUser $user -ErrorAction SilentlyContinue) { Disable-LocalUser $user; Write-Host "Disabled user $user (its files are kept)." }
  return
}

Step 'Plan'
Write-Host "  user: $user (standard, hidden)   task: $task   owner profile (NOT accessible to the worker): $ownerProfile"
Write-Host "  claude: $claudeExe   node: $((Get-Command node -ErrorAction SilentlyContinue).Source)   git: $((Get-Command git -ErrorAction SilentlyContinue).Source)   gh: $((Get-Command gh -ErrorAction SilentlyContinue).Source)"
Write-Host "  user exists: $([bool](Get-LocalUser $user -ErrorAction SilentlyContinue))   task: $(if ($t0 = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) { "$($t0.Principal.UserId) / $($t0.Principal.LogonType)" } else { 'none' })"
if ($DryRun) { Write-Host 'DRY RUN: nothing changed.'; return }
if (-not $admin) { throw 'Open PowerShell as Administrator, then run this again.' }
foreach ($c in 'node', 'git') { if (-not (Get-Command $c -ErrorAction SilentlyContinue)) { throw "$c is not installed for all users (Program Files). Install it, then run again." } }
if (-not (Test-Path $claudeExe)) { throw "Claude Code not found at $claudeExe" }
foreach ($f in 'lib.js', 'worker.js', 'isolation.js', 'guard.js', 'run-worker.ps1') { if (-not (Test-Path (Join-Path $PSScriptRoot $f))) { throw "This checkout is missing $f. git pull, then run again." } }
$promptSrc = Join-Path $ownerProfile ".claude\machine\muse-worker\worker-prompt.$Machine.md"
if (-not (Select-String -Quiet -Path $promptSrc -Pattern 'Employer isolation')) { throw "Worker instructions without the employer-isolation rules: git -C $ownerProfile\.claude pull, then run again." }

Step 'The worker''s own keys (typed into hidden prompts; never shown or saved in plain text)'
Write-Host '  1) Crosswalk: crosswalk.to/keys -> New key "Claude Code ' + $Machine + ' Worker", room museclaudepilot ONLY, posts + tasks allowed, no admin.'
$k1 = Read-Host -AsSecureString '  Paste the Crosswalk key'
Write-Host '  2) Claude: in another normal PowerShell window run  claude setup-token  , sign in, copy the token it prints.'
$k2 = Read-Host -AsSecureString '  Paste the Claude token'
Write-Host '  3) GitHub: github.com/settings/personal-access-tokens/new -> name "museops-' + $Machine.ToLower() + '", Only select repositories (your PERSONAL repos only, never employer ones), Contents + Pull requests: Read and write.'
$k3 = Read-Host -AsSecureString '  Paste the GitHub token'
foreach ($k in $k1, $k2, $k3) { if ($k.Length -lt 20) { throw 'A key looks too short. Nothing changed.' } }

Step "User $user"
$bytes = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$pwPlain = [Convert]::ToBase64String($bytes) + 'aZ9!'
$pw = ConvertTo-SecureString $pwPlain -AsPlainText -Force
try {
  if (Get-LocalUser $user -ErrorAction SilentlyContinue) { Set-LocalUser -Name $user -Password $pw; Enable-LocalUser $user }
  else { New-LocalUser -Name $user -Password $pw -PasswordNeverExpires -UserMayNotChangePassword -AccountNeverExpires -Description 'Muse ops worker: automation identity, standard user, no admin' | Out-Null }
  Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user -ErrorAction SilentlyContinue # Users only
  $isAdmin = Get-LocalGroupMember -SID 'S-1-5-32-544' | Where-Object { $_.Name -like "*\$user" }
  if ($isAdmin) { throw "$user is an Administrator. Stopping: the worker must be a standard user." }
  $hide = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
  New-Item -Force -Path $hide | Out-Null; New-ItemProperty -Force -Path $hide -Name $user -Value 0 -PropertyType DWord | Out-Null
  # Claude Code lives in Matt's npm folder: read+execute on that one package folder only (no secrets in it).
  icacls $claudeDir /grant "${user}:(OI)(CI)RX" /T /Q | Out-Null

  # Runs a PowerShell script AS the worker user (creates its profile on first use). The script text goes through stdin,
  # so keys never appear on a command line or on disk.
  function As-Worker([string]$script) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $psi.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command -'
    $psi.UserName = $user; $psi.Domain = $env:COMPUTERNAME; $psi.Password = $pw; $psi.LoadUserProfile = $true
    $psi.UseShellExecute = $false; $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
    $psi.WorkingDirectory = $env:SystemRoot
    $p = [System.Diagnostics.Process]::Start($psi)
    $p.StandardInput.WriteLine($script); $p.StandardInput.Close()
    $out = $p.StandardOutput.ReadToEnd(); $err = $p.StandardError.ReadToEnd(); $p.WaitForExit()
    return @{ code = $p.ExitCode; out = $out; err = $err }
  }
  $b64 = { param($s) [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)))) }

  Step 'Worker profile, keys and git identity (as the worker user)'
  $r = As-Worker @"
`$ErrorActionPreference = 'Stop'
`$home_ = Join-Path `$env:LOCALAPPDATA 'muse-ops-worker'; `$c = Join-Path `$home_ 'creds'
New-Item -ItemType Directory -Force -Path `$c, (Join-Path `$home_ 'runs'), (Join-Path `$env:USERPROFILE 'src') | Out-Null
foreach (`$pair in @(@('crosswalk-key','$(& $b64 $k1)'), @('claude-token','$(& $b64 $k2)'), @('github-token','$(& $b64 $k3)'))) {
  `$v = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(`$pair[1]))
  New-Object PSCredential('k', (ConvertTo-SecureString `$v -AsPlainText -Force)) | Export-Clixml (Join-Path `$c (`$pair[0] + '.xml'))
}
git config --global user.name 'mslugga35'
git config --global user.email '200022958+mslugga35@users.noreply.github.com'
git config --global credential.helper '!gh auth git-credential'
Write-Output `$env:USERPROFILE
"@
  if ($r.code -ne 0) { throw "Could not set up the worker profile: $($r.err.Trim())" }
  $wProfile = ($r.out.Trim() -split "`r?`n")[-1]
  $wHome = Join-Path $wProfile 'AppData\Local\muse-ops-worker'
  Write-Host "  worker profile: $wProfile"

  Step 'Worker code, instructions and guard'
  $app = Join-Path $wHome 'app'
  foreach ($d in 'pc2-worker', 'wake-poller') { New-Item -ItemType Directory -Force -Path (Join-Path $app $d) | Out-Null }
  Copy-Item -Force (Join-Path $PSScriptRoot 'lib.js'), (Join-Path $PSScriptRoot 'worker.js'), (Join-Path $PSScriptRoot 'isolation.js'), (Join-Path $PSScriptRoot 'guard.js') (Join-Path $app 'pc2-worker')
  Copy-Item -Force (Join-Path $tools 'wake-poller\lib.js'), (Join-Path $tools 'wake-poller\poller.js') (Join-Path $app 'wake-poller')
  Copy-Item -Force (Join-Path $PSScriptRoot 'run-worker.ps1') $app
  @{ machine = $Machine } | ConvertTo-Json -Compress | Set-Content -Encoding ascii (Join-Path $app 'pc2-worker\profile.json')
  '{ "type": "module", "private": true }' | Set-Content -Encoding ascii (Join-Path $app 'package.json')
  Copy-Item -Force $promptSrc (Join-Path $wHome 'worker-prompt.md')
  @{ claudePath = $claudeExe; workDir = (Join-Path $wProfile 'src') } | ConvertTo-Json | Set-Content -Encoding ascii (Join-Path $wHome 'config.json')
  # The worker may run its code but not change it (the guard also blocks this inside runs).
  icacls $app /inheritance:r /grant:r "Administrators:(OI)(CI)F" "SYSTEM:(OI)(CI)F" "${user}:(OI)(CI)RX" /T /Q | Out-Null
  icacls (Join-Path $wHome 'config.json') /inheritance:r /grant:r "Administrators:F" "SYSTEM:F" "${user}:R" /Q | Out-Null

  Step 'Isolation proof (as the worker user)'
  $targets = @($ownerProfile, (Join-Path $ownerProfile '.secrets'), (Join-Path $ownerProfile 'SharePoint'), (Join-Path $ownerProfile 'AppData\Local\Microsoft\Edge\User Data'), (Join-Path $ownerProfile '.claude'))
  $probe = ($targets | ForEach-Object { "try { Get-ChildItem -LiteralPath '$_' -ErrorAction Stop | Out-Null; 'OPEN $_' } catch { 'DENIED $_' }" }) -join "`n"
  $probe += "`ntry { Get-ChildItem -LiteralPath (Join-Path `$env:LOCALAPPDATA 'muse-ops-worker') -ErrorAction Stop | Out-Null; 'OWN-OK' } catch { 'OWN-FAIL' }"
  $probe += "`ntry { Set-Content -Path (Join-Path `$env:LOCALAPPDATA 'muse-ops-worker\app\x.txt') -Value x -ErrorAction Stop; 'APP-WRITABLE' } catch { 'APP-READONLY' }"
  $r = As-Worker $probe
  $lines = $r.out -split "`r?`n" | Where-Object { $_ }
  $lines | ForEach-Object { Write-Host "  $_" }
  $missing = $targets | Where-Object { Test-Path $_ } | Where-Object { -not ($lines -contains "DENIED $_") }
  if ($missing -or -not ($lines -contains 'OWN-OK') -or -not ($lines -contains 'APP-READONLY')) { throw "Isolation proof FAILED (see above). The task was not registered." }
  Write-Host '  PASS: the worker cannot open Matt''s profile, secrets, employer folders, browser data or Claude config; its own folder works; its code is read-only.' -ForegroundColor Green

  Step "Task $task (as $user, every 3 min + 2 min after restart)"
  $old = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
  if ($old) {
    $bk = Join-Path $ownerProfile "AppData\Local\muse-ops-worker\task-backups\before-identity-$(Get-Date -Format yyyyMMdd-HHmmss).xml"
    New-Item -ItemType Directory -Force -Path (Split-Path $bk) | Out-Null
    Export-ScheduledTask -TaskName $task | Set-Content -Encoding Unicode $bk
    Write-Host "  previous task saved: $bk"
  }
  $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
  $action = New-ScheduledTaskAction -Execute $conhost -Argument "--headless `"$ps`" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$app\run-worker.ps1`"" -WorkingDirectory $app
  $every = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes 3)
  $boot = New-ScheduledTaskTrigger -AtStartup; $boot.Delay = 'PT2M'; $boot.Repetition = $every.Repetition
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 75) -RestartCount 2 -RestartInterval (New-TimeSpan -Minutes 10) -Hidden
  Register-ScheduledTask -TaskName $task -Action $action -Trigger @($every, $boot) -Settings $settings -User "$env:COMPUTERNAME\$user" -Password $pwPlain -RunLevel Limited `
    -Description "Muse ops ($Machine) as dedicated standard user $user. Pause: create PAUSE in $wHome." -Force | Out-Null

  Step 'Self-test: one board check as the worker'
  # A separate powershell for the runner: its "exit" must not end this script before the log line is read.
  $r = As-Worker "& '$ps' -NoProfile -NonInteractive -ExecutionPolicy Bypass -File '$app\run-worker.ps1' -DryRun | Out-Null; Get-Content (Join-Path `$env:LOCALAPPDATA 'muse-ops-worker\worker.log') -Tail 1"
  $last = ($r.out -split "`r?`n" | Where-Object { $_ })[-1]
  Write-Host "  $last"
  if ($last -notmatch '"event":"CHECK"' -or $last -match 'CONFIG_ERROR|BOARD_READ_FAILED|RUNNER_ERROR') { throw 'Self-test FAILED: the worker could not read the board with its key. Check the Crosswalk key and run again.' }
  Write-Host "DONE. $task runs as $user every 3 minutes and after every restart. Tell Claude: `"$Machine worker installed`"." -ForegroundColor Green
} finally {
  $pwPlain = $null; $pw = $null; $k1 = $null; $k2 = $null; $k3 = $null
}
