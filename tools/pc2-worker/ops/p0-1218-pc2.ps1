# P0-1218: bring PC2 to the state PC1 proved on 2026-12-18 (claim -> sandbox -> publish -> close). Run ONCE, by the owner, on PC2, in an
# ADMIN Windows PowerShell, window MAXIMISED (the token must print on one line). The only owner-only parts: the Claude sign-in in the
# browser and pasting the token at the hidden prompt. Stops at the first error; changes are backed up; prints a verification summary.
#   powershell -ExecutionPolicy Bypass -File <repo>\tools\pc2-worker\ops\p0-1218-pc2.ps1 [-Repo <muse-claude-pilot checkout>]
# Steps: 1 reviewed main commit in a detached worktree; 2 worker code install (verified, backed up); 3 admin-only BlockFile (this
# home's public IP + Hetzner); 4 sandbox account setup with TOKEN-CHECK and the access proof; 5 exec block in the worker config.json.
# Undo: setup-exec-account.ps1 -Machine PC2 -Remove; the installer prints its own rollback command; config.json backup is printed.
param([string]$Repo = (Join-Path $env:USERPROFILE 'muse-claude-pilot'))
$ErrorActionPreference = 'Stop'
function Step($t) { Write-Host "== $t" -ForegroundColor Cyan }
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run this in an ADMIN PowerShell.' }
if ($PSVersionTable.PSVersion.Major -ne 5) { throw 'Run this in Windows PowerShell 5.1 (powershell.exe), not pwsh.' }
if (-not (Test-Path -LiteralPath (Join-Path $Repo '.git'))) { throw "No muse-claude-pilot checkout at $Repo. Pass -Repo <path>." }
$root = 'C:\ProgramData\MuseOps'
foreach ($p in "$root\PC2\app\pc2-worker\worker.js", "$root\PC2\bin\claude.exe", "$root\PC2\config.json") { if (-not (Test-Path -LiteralPath $p)) { throw "Missing ${p}: the PC2 worker install is not where expected. Stop and tell the PC1 session." } }
if (-not (Get-LocalUser -Name 'museops-pc2' -ErrorAction SilentlyContinue)) { throw 'The worker account museops-pc2 does not exist on this PC.' }

Step '1. The reviewed main commit'
& git -C $Repo fetch -q origin main; if ($LASTEXITCODE) { throw 'git fetch failed' }
$sha = (& git -C $Repo rev-parse origin/main).Trim()
$wt = Join-Path $env:ProgramData "MuseOps-p0-1218-src-$($sha.Substring(0,7))"
if (-not (Test-Path -LiteralPath $wt)) { & git -C $Repo worktree add -q --detach $wt $sha; if ($LASTEXITCODE) { throw 'git worktree add failed' } }
Write-Host "  main = $sha, checked out at $wt"
$pw = Join-Path $wt 'tools\pc2-worker'

Step '2. Worker code (verified copy, backup first)'
$env:MACHINE = 'PC2'; $env:REPO = $Repo
for ($i = 1; $i -le 12; $i++) {
  & node (Join-Path $pw 'ops\install-worker-commit.cjs') $sha --apply
  if ($LASTEXITCODE -eq 0) { break }
  if ($LASTEXITCODE -ne 2) { throw 'worker install failed (see above)' }
  Write-Host '  the worker is mid-check; trying again in 20 s'; Start-Sleep 20
}
if ($LASTEXITCODE -ne 0) { throw 'the worker stayed busy for 4 minutes; run this script again' }

Step '3. BlockFile (admin-only): this home''s public IP + the Hetzner server'
$ip = (Invoke-RestMethod -Uri 'https://api.ipify.org' -TimeoutSec 15).ToString().Trim()
if ($ip -notmatch '^\d{1,3}(\.\d{1,3}){3}$') { throw 'could not read this home''s public IPv4' }
$bdir = 'C:\ProgramData\MuseOpsBlock'; New-Item -ItemType Directory -Force -Path $bdir | Out-Null
$acl = New-Object System.Security.AccessControl.DirectorySecurity; $acl.SetAccessRuleProtection($true, $false)
foreach ($s in 'S-1-5-32-544', 'S-1-5-18') { $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule (New-Object System.Security.Principal.SecurityIdentifier $s), 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')) }
$acl.SetOwner((New-Object System.Security.Principal.SecurityIdentifier 'S-1-5-32-544')); Set-Acl -LiteralPath $bdir -AclObject $acl
$bfile = Join-Path $bdir 'pc2-exec-block.json'
[IO.File]::WriteAllText($bfile, "{`"block`": [`"87.99.132.176/32`", `"$ip/32`"]}")
& icacls $bfile /setowner '*S-1-5-32-544' /Q | Out-Null
Write-Host "  $bfile (blocks 87.99.132.176 and $ip)"

Step '4. Sandbox account museops-pc2x: token (TOKEN-CHECK) + access proof'
$before = Get-Date
& "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File (Join-Path $pw 'setup-exec-account.ps1') -Machine PC2 -PortWindow 9100-9199 -BlockFile $bfile -AcceptSiblingInherit -ClaudeToken
$passed = "$root\PC2-exec\setup\passed.txt"
if (-not (Test-Path -LiteralPath $passed) -or (Get-Item -LiteralPath $passed).LastWriteTime -lt $before) { throw 'setup did not pass (no new proof marker): read the STOPPED line above and send it to the PC1 session' }
if ((Get-ScheduledTask -TaskName 'MuseOps-PC2Exec').State -eq 'Disabled') { throw 'setup passed but MuseOps-PC2Exec is disabled (no token?)' }

Step '5. Worker config.json: exec on (backup first)'
$cfgFile = "$root\PC2\config.json"; $bak = "$cfgFile.before-exec-$(Get-Date -Format yyyyMMddHHmmss)"
Copy-Item -LiteralPath $cfgFile -Destination $bak
$cfg = Get-Content -LiteralPath $cfgFile -Raw | ConvertFrom-Json
$cfg | Add-Member -NotePropertyName exec -NotePropertyValue ([pscustomobject]@{ enabled = $true; base = "$root\PC2-exec"; task = 'MuseOps-PC2Exec'; limitMinutes = 45; budgetUsd = 5 }) -Force
[IO.File]::WriteAllText($cfgFile, ($cfg | ConvertTo-Json -Depth 6))
Write-Host "  exec block added; backup $bak"

Step 'Verification'
$j = Get-Content -LiteralPath "$root\PC2-exec\app\exec.json" -Raw | ConvertFrom-Json
$h = (Get-FileHash -Algorithm SHA256 -LiteralPath $passed).Hash.ToLower()
"  main commit:          $sha"
"  sandbox task:         $((Get-ScheduledTask -TaskName 'MuseOps-PC2Exec').State)"
"  token file length:    $((Get-Item -LiteralPath $j.tokenFile).Length) (436 = a complete token)"
"  proof fingerprint ok: $($h -eq $j.proofSha256)"
"  config keys:          $((Get-Content -LiteralPath $cfgFile -Raw | ConvertFrom-Json).PSObject.Properties.Name -join ',')"
Write-Host 'PC2 READY. Tell the PC1 session; it runs the PC2 validation task next.' -ForegroundColor Green
