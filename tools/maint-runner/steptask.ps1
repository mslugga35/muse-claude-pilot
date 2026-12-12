# Task Scheduler driver for ONE job step (production executor, executor.js scheduledTaskExecutor). Runs as SYSTEM inside the
# host. Each step is a one-shot task whose principal is SYSTEM or the job account (S4U, no stored password). The task's
# principal is checked by EXACT SID after registration (a name pattern never decides who a task runs as). The step result
# the host trusts is Task Scheduler's LastTaskResult for that task, recorded by the Task Scheduler service.
# Prints one JSON line. Dot-sourced without -Action it only defines the functions (tests use Test-ExactPrincipal).
param(
  [ValidateSet('Launch', 'Inspect', 'Kill', 'Remove')][string]$Action,
  [ValidatePattern('^MuseOps-Step-[a-z0-9-]{8,120}$')][string]$TaskName,
  [ValidateSet('job', 'system')][string]$RunAs,
  [ValidatePattern('^S-1-5-21-\d+-\d+-\d+-\d+$')][string]$JobSid,
  [ValidatePattern('^[A-Za-z0-9._-]+\\museops-job-pc[12]$')][string]$JobUser,
  [string]$Node, [string]$Shim, [string]$Spec,
  [ValidateRange(1, 240)][int]$TimeoutMin = 60,
  [ValidatePattern('^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$')][string]$StartedAt
)
Set-StrictMode -Version 2

# True only when $UserId (a SID or an account name) resolves to exactly $ExpectedSid. No wildcards, no suffix match.
function Test-ExactPrincipal([string]$UserId, [string]$ExpectedSid) {
  if (-not $UserId -or -not $ExpectedSid) { return $false }
  try {
    $sid = if ($UserId -match '^S-1-\d+(-\d+)+$') { $UserId } else { (New-Object Security.Principal.NTAccount($UserId)).Translate([Security.Principal.SecurityIdentifier]).Value }
    return [string]::Equals($sid, $ExpectedSid, [StringComparison]::Ordinal)
  } catch { return $false }
}
function Get-ExpectedSid { if ($RunAs -eq 'system') { return 'S-1-5-18' } return $JobSid }
function Stop-AccountProcesses([string]$Sid) {
  # Containment for the job account only (never SYSTEM): every process it owns is ended. Matched by SID.
  $n = 0
  foreach ($p in @(Get-CimInstance Win32_Process)) {
    $o = Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid -ErrorAction SilentlyContinue
    if ($o -and [string]$o.Sid -eq $Sid) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; $n++ }
  }
  return $n
}
function Out-Json($o) { Write-Output ($o | ConvertTo-Json -Compress) }

if (-not $Action) { return }
$ErrorActionPreference = 'Stop'
try {
  switch ($Action) {
    'Launch' {
      foreach ($f in $Node, $Shim, $Spec) { if (-not $f -or -not [IO.Path]::IsPathRooted($f) -or -not (Test-Path -LiteralPath $f -PathType Leaf)) { Out-Json @{ ok = $false; reason = 'node, shim and spec must be existing absolute files' }; exit 3 } }
      if (Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue) { Out-Json @{ ok = $false; reason = 'a task with this launch name already exists' }; exit 3 }
      $principal = if ($RunAs -eq 'system') { New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest } else { New-ScheduledTaskPrincipal -UserId $JobUser -LogonType S4U -RunLevel Limited }
      $action = New-ScheduledTaskAction -Execute $Node -Argument "`"$Shim`" `"$Spec`"" -WorkingDirectory ([Environment]::SystemDirectory)
      $set = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes ($TimeoutMin + 10))
      Register-ScheduledTask -TaskName $TaskName -TaskPath '\' -Action $action -Principal $principal -Settings $set | Out-Null
      $t = Get-ScheduledTask -TaskName $TaskName -TaskPath '\'
      if (-not (Test-ExactPrincipal ([string]$t.Principal.UserId) (Get-ExpectedSid))) {
        Unregister-ScheduledTask -TaskName $TaskName -TaskPath '\' -Confirm:$false
        Out-Json @{ ok = $false; reason = 'registered principal is not exactly the expected account; removed' }; exit 3
      }
      Start-ScheduledTask -TaskName $TaskName -TaskPath '\'
      Out-Json @{ ok = $true }
    }
    'Inspect' {
      $t = Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue
      if (-not $t) { Out-Json @{ state = 'lost'; reason = 'no such task' }; break }
      if (-not (Test-ExactPrincipal ([string]$t.Principal.UserId) (Get-ExpectedSid))) { Out-Json @{ state = 'lost'; reason = 'principal changed' }; break }
      if ([string]$t.State -eq 'Running') { Out-Json @{ state = 'running' }; break }
      $i = $t | Get-ScheduledTaskInfo
      $started = [datetime]::Parse($StartedAt, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal)
      $boot = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime()
      $code = [int64]$i.LastTaskResult
      # A reboot after the launch, a task that never ran, or a still-queued task: the step's outcome is unknown = lost.
      if ($boot -gt $started -or $code -in 267011, 267009, 267045 -or $i.LastRunTime.ToUniversalTime() -lt $started.AddSeconds(-5)) { Out-Json @{ state = 'lost'; code = $code }; break }
      Out-Json @{ state = 'exited'; code = $code }
    }
    'Kill' {
      Stop-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue
      $n = if ($RunAs -eq 'job') { Stop-AccountProcesses $JobSid } else { 0 }
      Out-Json @{ ok = $true; killed = $n }
    }
    'Remove' {
      Stop-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue
      Unregister-ScheduledTask -TaskName $TaskName -TaskPath '\' -Confirm:$false -ErrorAction SilentlyContinue
      $n = if ($RunAs -eq 'job') { Stop-AccountProcesses $JobSid } else { 0 }
      Out-Json @{ ok = $true; killed = $n }
    }
  }
} catch { Out-Json @{ ok = $false; reason = "steptask: $($_.Exception.GetType().Name)" }; exit 4 }
