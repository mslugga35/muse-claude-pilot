# Automatic draft pull requests for saved worker changes (apply-change.js --auto). No AI. Run once, as the owner, in Windows PowerShell.
# Only on a PC whose AI worker has its OWN Windows user (worker-identity.ps1): the key below is encrypted for the owner's user, so that
# worker cannot read it. The key is typed into a hidden prompt and never shown, logged or put on a command line.
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\pc2-worker\install-apply.ps1 [-Remove]
# Projects: %LOCALAPPDATA%\muse-ops-apply\projects.json. Log: apply.log next to it.
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$task = 'MuseOps-ApplyChanges'
$base = Join-Path $env:LOCALAPPDATA 'muse-ops-apply'
if ($Remove) {
  Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
  Remove-Item -Force (Join-Path $base 'key.xml') -ErrorAction SilentlyContinue
  Write-Host "Removed $task and its stored key. Also delete the key at github.com/settings/personal-access-tokens."
  return
}
if ($PSVersionTable.PSVersion.Major -ne 5) { throw 'Run this with Windows PowerShell (powershell.exe), not pwsh.' }
# An ENABLED worker task that runs as you (the owner's own MuseOps-PC*Worker stays registered but DISABLED once the isolated
# MuseOps-PC*Worker-Isolated is installed; that is fine).
$worker = Get-ScheduledTask -TaskName 'MuseOps-PC*Worker*' -ErrorAction SilentlyContinue | Where-Object { $_.Principal.UserId -notmatch 'museops-pc' -and "$($_.State)" -ne 'Disabled' }
if ($worker -or -not (Get-LocalUser 'museops-pc*' -ErrorAction SilentlyContinue)) { throw 'The AI worker on this PC runs as you. Install its own user first (worker-identity.ps1).' }
if (-not (Test-Path (Join-Path $base 'projects.json'))) { throw "The project list is missing: $base\projects.json" }
$key = Read-Host -AsSecureString 'Paste the museops-apply GitHub key (hidden)'
if ($key.Length -lt 40) { throw 'That key looks too short. Nothing changed.' }
$app = Join-Path $base 'app'
New-Item -ItemType Directory -Force -Path $app | Out-Null
Copy-Item -Force (Join-Path $PSScriptRoot 'apply-change.js'), (Join-Path $PSScriptRoot 'dev-run.js'), (Join-Path $PSScriptRoot 'isolation.js'), (Join-Path $PSScriptRoot 'run-apply.ps1') $app
'{ "type": "module", "private": true }' | Set-Content -Encoding ascii (Join-Path $app 'package.json')
New-Object Management.Automation.PSCredential('github', $key) | Export-Clixml (Join-Path $base 'key.xml')
$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\conhost.exe') -Argument "--headless `"$ps`" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$app\run-apply.ps1`""
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 15)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 14)
Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Settings $settings -Description 'Saved worker changes become draft pull requests. No AI, no merge, no deploy.' -Force | Out-Null
Start-ScheduledTask -TaskName $task
$end = (Get-Date).AddSeconds(90)
do { Start-Sleep -Seconds 3; $state = (Get-ScheduledTask -TaskName $task).State } while ($state -eq 'Running' -and (Get-Date) -lt $end)
Write-Host "INSTALLED. Last line of the log: $(Get-Content (Join-Path $base 'apply.log') -Tail 1 -ErrorAction SilentlyContinue)"
