# Positive control for the worker start gate's owner-presence lookups (ORCH-1221 F2). Run it AS THE WORKER ACCOUNT while the owner is
# signed in, e.g. as a one-shot scheduled task under museops-<pc> started by an admin (the installer's -Update proof does the same
# check automatically). Prints OWNER_SEEN_BY_QUSER, SYSTEM_LOG_READABLE and HKU_READABLE as yes/no and exits 1 if SYSTEM_LOG_READABLE or HKU_READABLE is "no":
# above all if the worker does not see the owner's registry hive while the owner is signed in, the gate would read "owner absent"
# wrongly. OWNER_SEEN_BY_QUSER is informational (a batch-logon worker does not see other users' sessions; measured 2026-12-21).
# Meaningful only with the owner signed in: HKU_READABLE=yes means the worker saw the owner's loaded hive.
# Windows PowerShell 5.1. Reads only; with -OutFile the three lines are also written there (a task has no console).
#   verify-gate-lookups.ps1 [-OwnerSid <sid>] [-OutFile <path>]     (-OwnerSid defaults to "ownerSid" in ..\config.json)
param([string]$OwnerSid, [string]$OutFile)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'worker-gate.ps1')
if (-not $OwnerSid) {
  $cfg = Join-Path (Split-Path $PSScriptRoot -Parent) 'config.json'
  if (Test-Path -LiteralPath $cfg) { $OwnerSid = "$((Get-Content -LiteralPath $cfg -Raw | ConvertFrom-Json).ownerSid)" }
}
if (-not $OwnerSid) { Write-Output 'NO_OWNER_SID: pass -OwnerSid or set ownerSid in config.json'; if ($OutFile) { Set-Content -LiteralPath $OutFile -Value 'NO_OWNER_SID' }; exit 2 }
$lines = @(Get-GateLookupCheck $OwnerSid)
$lines | ForEach-Object { Write-Output $_ }
if ($OutFile) { Set-Content -LiteralPath $OutFile -Value $lines }
if (@($lines | Where-Object { $_ -in 'SYSTEM_LOG_READABLE=no', 'HKU_READABLE=no' }).Count) { exit 1 }
exit 0
