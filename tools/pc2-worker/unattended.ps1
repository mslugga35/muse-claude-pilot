# Unattended mode for a worker PC (PC1 or PC2), owner-approved 2026-12-03/04. Makes the machine's robot jobs run whether or not
# Matt is signed in, start 2 minutes after a restart, and catch up after a missed start. Reversible: every job is exported
# first; -Rollback restores the latest backup.
#   Dry run (no changes):  powershell -NoProfile -ExecutionPolicy Bypass -File <repo>\tools\pc2-worker\unattended.ps1 -Machine PC1 -DryRun
#   Apply (ADMIN shell):   powershell -NoProfile -ExecutionPolicy Bypass -File <repo>\tools\pc2-worker\unattended.ps1 -Machine PC1
#   Undo  (ADMIN shell):   powershell -NoProfile -ExecutionPolicy Bypass -File <repo>\tools\pc2-worker\unattended.ps1 -Machine PC1 -Rollback
# The Windows password is typed ONLY into the Windows credential box. It is never printed, logged or saved by this script;
# Windows keeps it in its own protected store for the scheduled jobs. Jobs that do not exist on this PC are skipped.
param([Parameter(Mandatory)][ValidateSet('PC1', 'PC2')][string]$Machine, [switch]$DryRun, [switch]$Rollback)
$ErrorActionPreference = 'Stop'
$all = @(
  @{ Path = '\';      Name = "MuseOps-${Machine}Worker"; Boot = $true },
  @{ Path = '\';      Name = 'MusePilot-WakePoller';     Boot = $true },
  @{ Path = '\HIOP\'; Name = 'HetznerPullBackup';        Boot = $false },
  @{ Path = '\HIOP\'; Name = 'HetznerRestoreTest';       Boot = $false }
)
$jobs = @($all | Where-Object { Get-ScheduledTask -TaskPath $_.Path -TaskName $_.Name -ErrorAction SilentlyContinue })
if (-not ($jobs | Where-Object { $_.Name -eq "MuseOps-${Machine}Worker" })) { throw "MuseOps-${Machine}Worker is not installed. Run setup-machine.ps1 -Machine $Machine first." }
$bakRoot = Join-Path $env:LOCALAPPDATA 'muse-ops-worker\task-backups'

if ($Rollback) {
  $b = Get-ChildItem $bakRoot -Directory -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -Last 1
  if (-not $b) { throw "No backup found under $bakRoot" }
  foreach ($j in $jobs) {
    $xml = Join-Path $b.FullName "$($j.Name).xml"
    if (Test-Path $xml) { Register-ScheduledTask -TaskPath $j.Path -TaskName $j.Name -Xml (Get-Content $xml -Raw) -Force | Out-Null; Write-Host "Restored $($j.Name) from $($b.Name)." }
  }
  return
}

function Show($label) {
  Write-Host $label
  foreach ($j in $jobs) {
    $t = Get-ScheduledTask -TaskPath $j.Path -TaskName $j.Name
    $boot = @($t.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskBootTrigger' }).Count
    $ok = $t.Principal.LogonType -eq 'Password' -and $t.Settings.StartWhenAvailable -and (($boot -gt 0) -or -not $j.Boot)
    Write-Host ("  {0,-22} logon={1,-12} atStartup={2} startWhenMissed={3} {4}" -f $j.Name, $t.Principal.LogonType, ($boot -gt 0), $t.Settings.StartWhenAvailable, $(if ($ok) { 'OK' } else { '-' }))
  }
}
Show 'Now:'
if ($DryRun) { Write-Host 'DRY RUN: nothing changed. Target: logon=Password, atStartup=True (worker + poller), startWhenMissed=True.'; return }
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw 'Open PowerShell as Administrator (Start, type PowerShell, right-click, Run as administrator), then run this again.' }

$user = "$env:USERDOMAIN\$env:USERNAME"
$cred = Get-Credential -UserName $user -Message 'Your Windows sign-in password (for a Microsoft account: that account password, not the PIN). Typed only here.'
if (-not $cred) { throw 'Cancelled. Nothing changed.' }
$bak = Join-Path $bakRoot (Get-Date -Format 'yyyyMMdd-HHmmss')
New-Item -ItemType Directory -Force -Path $bak | Out-Null
foreach ($j in $jobs) { Export-ScheduledTask -TaskPath $j.Path -TaskName $j.Name | Set-Content -Encoding Unicode (Join-Path $bak "$($j.Name).xml") }
Write-Host "Backup: $bak"

$pw = $cred.GetNetworkCredential().Password
try {
  foreach ($j in $jobs) {
    $t = Get-ScheduledTask -TaskPath $j.Path -TaskName $j.Name
    $s = $t.Settings
    $s.StartWhenAvailable = $true
    $s.MultipleInstances = 'IgnoreNew'
    $triggers = @($t.Triggers)
    if ($j.Name -like 'MuseOps-*Worker') { foreach ($tr in $triggers) { if ($tr.Repetition -and $tr.Repetition.Interval) { $tr.Repetition.Interval = 'PT3M' } } }
    if ($j.Boot -and -not ($triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskBootTrigger' })) {
      $bt = New-ScheduledTaskTrigger -AtStartup
      $bt.Delay = 'PT2M'
      $triggers += $bt
    }
    Set-ScheduledTask -TaskPath $j.Path -TaskName $j.Name -User $user -Password $pw -Trigger $triggers -Settings $s | Out-Null
  }
} catch {
  Write-Host "FAILED: $($_.Exception.Message). Restoring the backup..." -ForegroundColor Red
  foreach ($j in $jobs) { Register-ScheduledTask -TaskPath $j.Path -TaskName $j.Name -Xml (Get-Content (Join-Path $bak "$($j.Name).xml") -Raw) -Force | Out-Null }
  throw
} finally { $pw = $null; $cred = $null }
Show 'Result:'
Write-Host "Done. The worker now starts 2 minutes after every restart, signed in or not."
