# Creates the MuseOps-<PC>-Update scheduled task (owner approval v132, 2026-12-16). Run ONCE in an elevated Windows PowerShell,
# as the owner, from an up-to-date muse-claude-pilot checkout:
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\pc2-worker\update-task\register-update-task.ps1 -Machine PC1
# What it makes:
#   C:\ProgramData\MuseOps\<PC>-Update  owner Administrators; Administrators + SYSTEM full, Users read (the script), OWNER RIGHTS
#     read-control only (so whoever creates a file there gets no implicit right to change its ACL)
#   ...\logs, ...\tmp                    Administrators + SYSTEM full, the owner account read; nobody else (not the worker)
#   task MuseOps-<PC>-Update             runs run-update.ps1 -Machine <PC> -OwnerProfile <this profile> as SYSTEM (never S4U as the
#     owner: lesson L-025), one instance, 60 min cap. Task ACL: Administrators + SYSTEM full; the owner account may read and run it only
#     (no write: a non-elevated session cannot change what it runs).
# -TrustedClaudeConfigCommit: the claude-config main commit checked against GitHub (for example `gh api
#   repos/<owner>/claude-config/commits/main --jq .sha`). The task accepts only that commit and its descendants (12-16 review S3).
#   Reset later (only after checking the new commit on GitHub), elevated:
#   Set-Content C:\ProgramData\MuseOps\<PC>-Update\claude-config-accepted.txt <sha> -Encoding ASCII
# Undo: Unregister-ScheduledTask MuseOps-<PC>-Update; then delete the folder.
param([Parameter(Mandatory)][ValidateSet('PC1', 'PC2')][string]$Machine,
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$TrustedClaudeConfigCommit)
$ErrorActionPreference = 'Stop'
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw 'Open Windows PowerShell as Administrator, then run this again.' }
$TaskName = "MuseOps-$Machine-Update"
$Root = Join-Path $env:ProgramData "MuseOps\$Machine-Update"
$Src  = Join-Path $PSScriptRoot 'run-update.ps1'
$User = "$env:USERDOMAIN\$env:USERNAME"
$Sid  = ([Security.Principal.NTAccount]$User).Translate([Security.Principal.SecurityIdentifier]).Value
if (Test-Path -LiteralPath $Root) { throw "$Root already exists: it may have been prepared by someone else. Remove it (after checking it), then run again." }
if (Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue) { throw "Task $TaskName already exists." }

function New-SecureDir([string]$Path, [object[]]$Aces) {
  # The ACL is applied at creation (no window in which another account could add something inside).
  $sec = New-Object Security.AccessControl.DirectorySecurity
  $sec.SetOwner([Security.Principal.SecurityIdentifier]'S-1-5-32-544')
  $sec.SetAccessRuleProtection($true, $false)
  $inh = [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
  foreach ($a in $Aces) {
    $sec.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule([Security.Principal.SecurityIdentifier]$a[0], [Security.AccessControl.FileSystemRights]$a[1], $inh, 'None', 'Allow')))
  }
  $di = New-Object IO.DirectoryInfo $Path
  $di.Create($sec)
  if (@(Get-ChildItem -LiteralPath $Path -Force).Count) { throw "$Path is not empty right after creation" }
}
$ownerRightsReadControl = @('S-1-3-4', 'ReadPermissions')
New-SecureDir $Root @(@('S-1-5-32-544', 'FullControl'), @('S-1-5-18', 'FullControl'), @('S-1-5-32-545', 'ReadAndExecute'), $ownerRightsReadControl)
foreach ($d in 'logs', 'tmp') {
  New-SecureDir (Join-Path $Root $d) @(@('S-1-5-32-544', 'FullControl'), @('S-1-5-18', 'FullControl'), @($Sid, 'ReadAndExecute'), $ownerRightsReadControl)
}
Copy-Item -LiteralPath $Src -Destination (Join-Path $Root 'run-update.ps1')
Set-Content -LiteralPath (Join-Path $Root 'claude-config-accepted.txt') -Value $TrustedClaudeConfigCommit -Encoding ASCII
$o = (Get-Acl -LiteralPath (Join-Path $Root 'run-update.ps1')).GetOwner([Security.Principal.SecurityIdentifier]).Value
if ($o -ne 'S-1-5-32-544') { throw "run-update.ps1 is owned by $o, expected Administrators" }

$ts = New-Object -ComObject Schedule.Service; $ts.Connect()
$def = $ts.NewTask(0)
$def.RegistrationInfo.Description = "Owner approval v132: runs only worker-identity.ps1 -Machine $Machine -Update -NoDenyList -Unattended from an admin-owned origin/main clone, as SYSTEM. Agents start it with schtasks /run."
$def.Principal.UserId = 'S-1-5-18'    # SYSTEM: no owner logon, so the owner's key store is never touched (L-025)
$def.Principal.LogonType = 5          # TASK_LOGON_SERVICE_ACCOUNT
$def.Principal.RunLevel = 1           # TASK_RUNLEVEL_HIGHEST
$def.Settings.MultipleInstances = 2   # TASK_INSTANCES_IGNORE_NEW
$def.Settings.ExecutionTimeLimit = 'PT60M'
$def.Settings.DisallowStartIfOnBatteries = $false
$def.Settings.StopIfGoingOnBatteries = $false
$def.Settings.Enabled = $true
$act = $def.Actions.Create(0)
$act.Path = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$ownerProfile = $env:USERPROFILE.TrimEnd('\')
if ($ownerProfile -match '"') { throw 'unexpected profile path' }
$act.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$Root\run-update.ps1`" -Machine $Machine -OwnerProfile `"$ownerProfile`""
$sddl = "O:BAG:BAD:P(A;;FA;;;BA)(A;;FA;;;SY)(A;;FRFX;;;$Sid)"
$ts.GetFolder('\').RegisterTaskDefinition($TaskName, $def, 6, 'SYSTEM', $null, 5, $sddl) | Out-Null
$check = Get-ScheduledTask -TaskName $TaskName -TaskPath '\'
if ($check.Principal.LogonType -eq 'S4U' -or $check.Principal.UserId -notmatch '^(SYSTEM|S-1-5-18|NT AUTHORITY\\SYSTEM)$') { throw "Task principal is $($check.Principal.UserId)/$($check.Principal.LogonType); expected SYSTEM. Remove it." }
Write-Host "Registered $TaskName for $User. Start it with: schtasks /run /tn $TaskName"
