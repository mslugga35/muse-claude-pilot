# Automatic draft pull requests for saved worker changes (apply-change.js --auto). No AI. Run once, as the owner, in Windows PowerShell.
# Only on a PC whose AI worker has its OWN Windows user (worker-identity.ps1): the key below is encrypted for the owner's user, so that
# worker cannot read it. The key is typed into a hidden prompt and never shown, logged or put on a command line.
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\pc2-worker\install-apply.ps1 [-Remove]
# Projects: %LOCALAPPDATA%\muse-ops-apply\projects.json. Approvers: approvers.json next to it:
#   { "allowedNumbers": [review worker / Muse poster numbers], "writerNumbers": { "pc1": "<PC1 worker number>", "pc2": "<PC2 worker number>" },
#     "postsFile": "C:\\ProgramData\\MuseOps\\<PC>-apply\\board-posts.json", "maxAgeMinutes": 30 }
#   Nobody approves their own work: a change from pc1/<id> is never approved by writerNumbers.pc1. The board export (postsFile) is written by the
#   broker into a folder only the broker may write and the owner may read; apply-change.js copies it here before use and ignores one older than 30 min.
# Log: apply.log next to it (every refusal is logged). This folder gets an ACL for the owner, SYSTEM and Administrators only.
#
# THE KEY (create it at github.com/settings/personal-access-tokens, "Fine-grained token", Resource owner = mslugga35, expiry 90 days or less):
#   Repository access : "Only select repositories" = exactly the projects listed in projects.json, plus mslugga35/worker-changes.
#   Permissions       : Contents Read and write | Pull requests Read and write | Metadata Read | Secrets Read | Administration Read
#                       Webhooks Read | Actions Read | Commit statuses Read | Checks Read | Deployments Read.   NOTHING ELSE.
#   Why each one      : Contents+Pull requests = push worker/<id> and open the DRAFT pull request. The others = the safety check reads them;
#                       if one is missing the check cannot run and the change is NOT applied (tried again next run).
#   HONEST LIMITS     : a fine-grained token has the SAME permissions on every selected repository, so it also has Contents Read and write on
#                       worker-changes, and it acts as the owner: GitHub itself would let it push a default branch or merge. What stops that
#                       is the code (pushes only worker/<id>[-vN], opens only --draft pull requests, has no merge or deploy path) and that the
#                       token is held only by this owner-user task, where no AI ever runs. Stronger later option: a GitHub App identity
#                       installed on those repositories only, with a short-lived token.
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
if (-not (Test-Path (Join-Path $base 'approvers.json'))) { Write-Host "NOTE: $base\approvers.json is missing, so nothing will be applied until it exists." }
$key = Read-Host -AsSecureString 'Paste the museops-apply GitHub key (hidden). Fine-grained; only the listed projects + worker-changes; Contents RW, Pull requests RW, Metadata R, Secrets R, Administration R, Webhooks R, Actions R, Commit statuses R, Checks R, Deployments R'
if ($key.Length -lt 40) { throw 'That key looks too short. Nothing changed.' }
$app = Join-Path $base 'app'
New-Item -ItemType Directory -Force -Path $app | Out-Null
# Only the owner, SYSTEM and Administrators may read or change this folder (inheritance off, nobody else listed). By SID, so it works on any language of Windows.
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
& icacls.exe $base /inheritance:r /grant:r "*${me}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Could not protect $base (icacls exit $LASTEXITCODE). Nothing installed." }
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
