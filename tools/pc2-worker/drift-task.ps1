# The owner-side drift-check task definition (separate from proof-lib.ps1, whose time-limit line belongs to the worker task).
# Scheduled task definition for the owner-side daily drift check (install-drift-check.ps1). Runs as the owner, only while
# signed in (no stored password, no elevation). NEVER S4U for a task that runs as the owner: Windows then loses the owner's saved logins at a
# restart (DPAPI 0x8009000B, measured 2026-12-14). Cost: after an unattended restart the worker's start gate closes after 3 hours, unless config.json has "ownerSid" and the owner still has no session (worker-gate.ps1 header, ORCH-1221). Hourly plus at the owner's sign-in, one instance, 55 min limit (a busy 4-core PC needed more than 30), hidden console.
function New-DriftTaskDefinition([string]$Dir, [string]$Machine, [string]$List, [string]$User, [string]$Status) {
  $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $arg = "--headless `"$ps`" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$Dir\isolation-remediate.ps1`" -Machine $Machine -Verify -Config `"$List`""
  # adr8hk B (owner 12-08: no 24 h window, no manual fix): with a gate, every run first closes any new Intel cache file to the
  # worker (-FixCache, the owner's own unelevated right), then verifies and refreshes the worker's start-gate status. Hourly;
  # the worker's gate refuses a status older than 3 h, so a missed or failed check stops the worker.
  if ($Status) { $arg += " -FixCache -StatusFile `"$Status`"" }
  $action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\conhost.exe') -Argument $arg
  $hourly = New-ScheduledTaskTrigger -Once -At ([datetime]::Today.AddMinutes(15)) -RepetitionInterval (New-TimeSpan -Hours 1)
  $triggers = @($hourly, (New-ScheduledTaskTrigger -AtLogOn -User $User))
  # ORCH-1221 F1: with a gate, also check whenever the owner leaves (lock, remote disconnect, console disconnect), so the status is
  # fresh when the owner's processes stop. New-ScheduledTaskTrigger has no switch for these: SessionStateChange triggers by CIM class.
  if ($Status) {
    $ssc = Get-CimClass -Namespace Root/Microsoft/Windows/TaskScheduler -ClassName MSFT_TaskSessionStateChangeTrigger
    foreach ($change in 7, 4, 2) { $triggers += New-CimInstance -CimClass $ssc -ClientOnly -Property @{ StateChange = [uint32]$change; UserId = $User; Enabled = $true } }
  }
  $principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited
  # Priority 5 = normal. The default (7, below normal) starved this check on a busy 4-core PC: 6 minutes became more than 30, and the
  # time limit would have stopped it without a fresh status (measured 2026-12-14).
  $settings = New-ScheduledTaskSettingsSet -Priority 5 -MultipleInstances IgnoreNew -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 55) -Hidden
  New-ScheduledTask -Action $action -Trigger $triggers -Principal $principal -Settings $settings -Description 'Hourly isolation access-drift check (exit 1 = drift; Infra Monitor alerts on failing tasks). No AI, no network.'
}
