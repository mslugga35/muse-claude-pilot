# Daily access-drift check for the isolation remediation (PR #42 review L3). Runs AS THE OWNER (no new privilege: no
# stored password, no elevation; it also runs while nobody is signed in), every hour and at sign-in. Installing it needs an elevated shell. It runs
# isolation-remediate.ps1 -Verify against the owner's local list; any drift (e.g. Codex re-granting access) makes the task
# exit 1, and the existing Infra Monitor alerts on any failing scheduled task (Telegram, ntfy backup). No AI, no network.
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\pc2-worker\install-drift-check.ps1 -Machine PC1 [-Remove]
param([Parameter(Mandatory)][ValidateSet('PC1', 'PC2')][string]$Machine, [switch]$Remove)
$ErrorActionPreference = 'Stop'
$task = "MuseOps-$Machine-AccessDrift"
$home2 = Join-Path $env:LOCALAPPDATA 'muse-ops-worker'
$dir = Join-Path $home2 'drift-check'
if ($Remove) {
  Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
  if (Test-Path $dir) { Remove-Item -Recurse -Force $dir }
  Write-Host "Removed $task."; return
}
. (Join-Path $PSScriptRoot 'drift-task.ps1')
$list = Join-Path $home2 "remediation-$Machine.json"
if (-not (Test-Path $list)) { throw "No remediation list at $list. Nothing installed." }
New-Item -ItemType Directory -Force -Path $dir | Out-Null
Copy-Item -Force (Join-Path $PSScriptRoot 'isolation-remediate.ps1'), (Join-Path $PSScriptRoot 'proof-lib.ps1') $dir
# The worker's start gate (adr8hk B) reads this status; the installer creates its folder (owner write, worker read).
$status = Join-Path $env:ProgramData "MuseOps\$Machine-status\drift-status.json"
if (-not (Test-Path (Split-Path $status))) { Write-Host "No worker gate folder ($(Split-Path $status)): the check runs without writing a gate status." -ForegroundColor Yellow; $status = '' }
$def = New-DriftTaskDefinition $dir $Machine $list ([Security.Principal.WindowsIdentity]::GetCurrent().Name) $status
Register-ScheduledTask -TaskName $task -InputObject $def -Force | Out-Null
Start-ScheduledTask -TaskName $task
$end = (Get-Date).AddMinutes(10)
do { Start-Sleep -Seconds 3; $t = Get-ScheduledTask -TaskName $task } while ("$($t.State)" -eq 'Running' -and (Get-Date) -lt $end)
$code = (Get-ScheduledTaskInfo -TaskName $task).LastTaskResult
Write-Host "Installed $task (hourly and at sign-in, with automatic cache fix, as $([Security.Principal.WindowsIdentity]::GetCurrent().Name)). First run: exit $code$(if ($code -eq 0) { ' (no drift)' } else { ' (DRIFT or error: run isolation-remediate.ps1 -Verify to see it)' })."
