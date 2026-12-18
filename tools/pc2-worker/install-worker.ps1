# Install (or reinstall) the PC2 worker task 'MuseOps-PC2Worker' (owner-approved 2026-11-25, T-20261125-01).
# Every 3 minutes (a check is a board read, no AI), current user, no admin rights, no end date. Copies the code to %LOCALAPPDATA%\muse-ops-worker\app.
# The worker prompt (private, not in this public repo) must be at %LOCALAPPDATA%\muse-ops-worker\worker-prompt.md.
# -Machine PC1|PC2 (default PC2 = unchanged). The choice is written to profile.json in the app folder at install time;
# worker.js reads it from there. config.json can never change it. PC1 = task 'MuseOps-PC1Worker', works ONLY tasks that name PC1 (harness-names.json).
param([ValidateSet('PC1', 'PC2')][string]$Machine = 'PC2', [switch]$Validate)
$ErrorActionPreference = 'Stop'
$TaskName = "MuseOps-${Machine}Worker" + $(if ($Validate) { '-VALIDATE' } else { '' })
$home_ = Join-Path $env:LOCALAPPDATA 'muse-ops-worker'
$app = if ($Validate) { Join-Path $env:TEMP 'muse-ops-worker-validate' } else { Join-Path $home_ 'app' }
$src = Split-Path $PSScriptRoot -Parent
# Fail closed BEFORE touching app\ (12-10, jvw1jg): worker.js gives every headless run its board access through
# board-headers.ps1, which reads ONLY creds\crosswalk-key.bin. A legacy install (key in the wake-poller store) would get a
# worker whose runs cannot reach the board. Use worker-identity.ps1 -Machine <PC> (dedicated identity) instead.
$boardKey = Join-Path $home_ 'creds\crosswalk-key.bin'
if (-not $Validate -and -not (Test-Path -LiteralPath $boardKey)) {
  Write-Host "STOP: $boardKey is missing, so this worker build could not reach the board. Nothing was changed." -ForegroundColor Red
  Write-Host "Install with the dedicated identity instead: tools\pc2-worker\worker-identity.ps1 -Machine $Machine (admin PowerShell)."
  exit 2
}
foreach ($d in 'pc2-worker', 'wake-poller') { New-Item -ItemType Directory -Force -Path (Join-Path $app $d) | Out-Null }
Copy-Item -Force (Join-Path $PSScriptRoot 'lib.js'), (Join-Path $PSScriptRoot 'worker.js'), (Join-Path $PSScriptRoot 'names.js'), (Join-Path $PSScriptRoot 'harness-names.json'), (Join-Path $PSScriptRoot 'isolation.js'), (Join-Path $PSScriptRoot 'guard.js'), (Join-Path $PSScriptRoot 'board-headers.ps1'), (Join-Path $PSScriptRoot 'gh-file.js'), (Join-Path $PSScriptRoot 'daily-report.js'), (Join-Path $PSScriptRoot 'dev-run.js'), (Join-Path $PSScriptRoot 'suite-client.js'), (Join-Path $PSScriptRoot 'exec-broker.js'), (Join-Path $PSScriptRoot 'auth-health.js'), (Join-Path $PSScriptRoot 'drive-client.js'), (Join-Path $PSScriptRoot 'drive-auth.ps1') (Join-Path $app 'pc2-worker')
Copy-Item -Force (Join-Path $src 'wake-poller\lib.js'), (Join-Path $src 'wake-poller\poller.js') (Join-Path $app 'wake-poller')
Copy-Item -Force (Join-Path $PSScriptRoot 'run-worker.ps1'), (Join-Path $PSScriptRoot 'worker-gate.ps1') $app
@{ machine = $Machine } | ConvertTo-Json -Compress | Set-Content -Encoding ascii (Join-Path $app 'pc2-worker\profile.json')
'{ "type": "module", "private": true }' | Set-Content -Encoding ascii (Join-Path $app 'package.json')
if (-not $Validate -and -not (Test-Path (Join-Path $home_ 'worker-prompt.md'))) { Write-Warning 'worker-prompt.md missing: runs will log NO_PROMPT_FILE until it exists.' }

$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
$action = New-ScheduledTaskAction -Execute $conhost -Argument "--headless `"$ps`" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$app\run-worker.ps1`"" -WorkingDirectory $app
$everyFew = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes 3)
$logon = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
# 75 min limit = 60 min run timeout + slack. IgnoreNew + the worker's lock: never two runs at once.
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 75) -Hidden -RestartCount 2 -RestartInterval (New-TimeSpan -Minutes 10)
if ($Validate) { $settings.Enabled = $false }
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
# Unattended mode (owner step: hiop/setup/pc2-unattended.ps1 stores the Windows password = LogonType Password, plus an
# at-startup trigger). Re-registering here would silently drop it back to "only while signed in", so for such a task the
# code is updated above and the task itself is left alone; re-run pc2-unattended.ps1 to change its schedule.
$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $Validate -and $existing -and $existing.Principal.LogonType -eq 'Password') {
  Write-Host "Code updated. '$TaskName' runs unattended (stored-password logon): task left unchanged on purpose. Log: $home_\worker.log"
  return
}
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($everyFew, $logon) -Settings $settings -Principal $principal `
  -Description "Muse ops ($Machine): every 3 min, if a board task for this machine is open, runs ONE capped headless Claude Code session for it. Pause: create PAUSE in %LOCALAPPDATA%\muse-ops-worker." -Force | Out-Null
$t = Get-ScheduledTask -TaskName $TaskName
if ($Validate) {
  try {
    [pscustomobject]@{ State = $t.State; Every = $t.Triggers[0].Repetition.Interval; End = $t.Triggers[0].EndBoundary; Limit = $t.Settings.ExecutionTimeLimit
      Multi = $t.Settings.MultipleInstances; Restart = "$($t.Settings.RestartCount)x $($t.Settings.RestartInterval)"; Logon = $t.Principal.LogonType; Level = $t.Principal.RunLevel } | Format-List
  } finally {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Remove-Item -Recurse -Force $app -ErrorAction SilentlyContinue
    Write-Host 'VALIDATE OK: registered disabled, read back, removed.'
  }
  return
}
Write-Host "Installed '$TaskName' (state: $($t.State)). Log: $home_\worker.log"
