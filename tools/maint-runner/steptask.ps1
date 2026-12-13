# Task Scheduler driver for ONE job step (production executor, executor.js scheduledTaskExecutor). Runs as SYSTEM inside the
# host. Each step is a one-shot task whose principal is SYSTEM or the job account (S4U, no stored password). The task's
# principal is checked by EXACT SID after registration (a name pattern never decides who a task runs as). The step result
# the host trusts is Task Scheduler's LastTaskResult for that task, recorded by the Task Scheduler service.
# Prints one JSON line. Dot-sourced without -Action it only defines the functions (tests use Test-ExactPrincipal).
param(
  [ValidateSet('Launch', 'Inspect', 'Remove')][string]$Action,
  [ValidatePattern('^MuseOps-Step-[a-z0-9-]{8,120}$')][string]$TaskName,
  [ValidateSet('job', 'system')][string]$RunAs,
  [ValidatePattern('^S-1-5-21-\d+-\d+-\d+-\d+$')][string]$JobSid,
  [ValidatePattern('^[A-Za-z0-9._-]+\\museops-job-[a-z0-9][a-z0-9-]{0,19}$')][string]$JobUser,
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
  # Containment for the job account only (never SYSTEM): every process it owns is ended, matched by SID, and the result is
  # CONFIRMED by a fresh snapshot (up to 3 passes). Returns the number still alive (0 = contained).
  for ($pass = 0; $pass -lt 3; $pass++) {
    $left = 0
    foreach ($p in @(Get-CimInstance Win32_Process)) {
      $o = Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid -ErrorAction SilentlyContinue
      if ($o -and [string]$o.Sid -eq $Sid) { $left++; Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
    }
    if ($left -eq 0) { return 0 }
    Start-Sleep -Milliseconds 700
  }
  return $left
}
# Not found = gone. Any other failure = Task Scheduler unavailable (never read as an outcome).
function Get-StepTask {
  try { return Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction Stop }
  catch { if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { return $null } throw }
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
      $set = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes ($TimeoutMin + 2))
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
      try { $t = Get-StepTask } catch { Out-Json @{ state = 'unavailable' }; break }
      if (-not $t) { Out-Json @{ state = 'lost'; reason = 'no such task' }; break }
      if (-not (Test-ExactPrincipal ([string]$t.Principal.UserId) (Get-ExpectedSid))) { Out-Json @{ state = 'lost'; reason = 'principal changed' }; break }
      if ([string]$t.State -in 'Running', 'Queued') { Out-Json @{ state = 'running' }; break }
      $i = $t | Get-ScheduledTaskInfo
      $started = [datetime]::Parse($StartedAt, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal)
      $boot = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime()
      $code = [int64]$i.LastTaskResult
      # 267009 running, 267011 never ran, 267045 queued: no result yet. 267014 terminated: killed, not finished.
      if ($code -in 267009, 267045) { Out-Json @{ state = 'running' }; break }
      $ran = $i.LastRunTime.ToUniversalTime() -ge $started.AddSeconds(-5)
      if (-not $ran -or $code -eq 267011) { Out-Json @{ state = 'lost'; code = $code }; break }
      # A recorded exit survives a reboot. Only a termination after a reboot (shutdown killed it) is "lost".
      if ($code -eq 267014 -and $boot -gt $started) { Out-Json @{ state = 'lost'; code = $code }; break }
      Out-Json @{ state = 'exited'; code = $code }
    }
    'Remove' {
      Stop-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue
      Unregister-ScheduledTask -TaskName $TaskName -TaskPath '\' -Confirm:$false -ErrorAction SilentlyContinue
      $left = if ($RunAs -eq 'job') { Stop-AccountProcesses $JobSid } else { 0 }
      # a job may have registered its own scheduled task (persistence): every task whose principal is the job account goes
      if ($RunAs -eq 'job') {
        # U3: matched by EXACT SID (a principal is resolved to its SID; a name that does not resolve never matches); a task
        # list that cannot be read counts as not contained
        $sidOf = { param($u) if (-not $u) { return $null }; if ($u -match '^S-1-') { return $u }; try { (New-Object Security.Principal.NTAccount($u)).Translate([Security.Principal.SecurityIdentifier]).Value } catch { $null } }
        try { $all = @(Get-ScheduledTask -ErrorAction Stop) } catch { $all = $null; $left += 1 }
        foreach ($t in @($all | Where-Object { $_ -and (& $sidOf ([string]$_.Principal.UserId)) -eq $JobSid })) {
          Unregister-ScheduledTask -TaskName $t.TaskName -TaskPath $t.TaskPath -Confirm:$false -ErrorAction SilentlyContinue
          if (Get-ScheduledTask -TaskName $t.TaskName -TaskPath $t.TaskPath -ErrorAction SilentlyContinue) { $left += 1 }
        }
      }
      $still = [bool](Get-StepTask)
      Out-Json @{ ok = ($left -eq 0 -and -not $still); reason = "left=$left registered=$still" }
    }
  }
} catch { Out-Json @{ ok = $false; reason = "steptask: $($_.Exception.GetType().Name)" }; exit 4 }
