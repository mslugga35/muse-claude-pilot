# The owner-side drift-check task definition (separate from proof-lib.ps1, whose time-limit line belongs to the worker task).
# Scheduled task definition for the owner-side daily drift check (install-drift-check.ps1). Interactive token only (no
# stored password, no elevation), daily 09:15 plus at the owner's sign-in, one instance, 30 min limit, hidden console.
function New-DriftTaskDefinition([string]$Dir, [string]$Machine, [string]$List, [string]$User, [string]$Status) {
  $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $arg = "--headless `"$ps`" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$Dir\isolation-remediate.ps1`" -Machine $Machine -Verify -Config `"$List`""
  # adr8hk B: the same run also refreshes the worker's start-gate status (OK/DRIFT); a missing or stale status stops the worker.
  if ($Status) { $arg += " -StatusFile `"$Status`"" }
  $action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\conhost.exe') -Argument $arg
  $triggers = @((New-ScheduledTaskTrigger -Daily -At '09:15'), (New-ScheduledTaskTrigger -AtLogOn -User $User))
  $principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -Hidden
  New-ScheduledTask -Action $action -Trigger $triggers -Principal $principal -Settings $settings -Description 'Daily isolation access-drift check (exit 1 = drift; Infra Monitor alerts on failing tasks). No AI, no network.'
}
