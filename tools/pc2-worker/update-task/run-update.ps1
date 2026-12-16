# MuseOps-<PC>-Update action script (owner approval v132, 2026-12-16). register-update-task.ps1 copies it to
# C:\ProgramData\MuseOps\<PC>-Update\run-update.ps1 (Administrators/SYSTEM write; Users read) and creates the task, which runs
# it as SYSTEM (never S4U as the owner: lesson L-025, that damaged the owner's saved logins). The owner's profile folder is fixed in
# the task's own arguments at registration. Agents start it with `schtasks /run`; a run cannot pass arguments.
# It runs exactly one thing: worker-identity.ps1 -Machine <PC> -Update -NoDenyList -Unattended, from an admin-owned clone at
# origin/main of muse-claude-pilot, reading the worker instructions from an admin-owned claude-config repository.
# Nothing in the owner's profile is executed, and no git command runs inside a folder the owner's normal account can change.
param([Parameter(Mandatory)][ValidateSet('PC1', 'PC2')][string]$Machine, [Parameter(Mandatory)][string]$OwnerProfile)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

$Root     = Join-Path $env:ProgramData "MuseOps\$Machine-Update"
$Repo     = Join-Path $Root 'repo'
$CfgRepo  = Join-Path $Root 'claude-config.git'
$LogDir   = Join-Path $Root 'logs'
$TmpDir   = Join-Path $Root 'tmp'
$LastRun  = Join-Path $Root 'last-run.txt'
$Accepted = Join-Path $Root 'claude-config-accepted.txt'
$Origin   = 'https://github.com/mslugga35/muse-claude-pilot.git'
$Git      = Join-Path $env:ProgramFiles 'Git\cmd\git.exe'
$PS       = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$MinGapMinutes = 15

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$log = Join-Path $LogDir "update-$stamp.txt"
function Log([string]$m) { Add-Content -LiteralPath $log -Value "$(Get-Date -Format s) $m" -Encoding UTF8 }

# A clean environment: system folders and the admin-owned tool folders only, so no program is found in a user-writable folder;
# temp files in an admin-only folder; only system PowerShell modules.
$env:PATH = @(
  (Join-Path $env:SystemRoot 'System32'), $env:SystemRoot, (Join-Path $env:SystemRoot 'System32\Wbem'),
  (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0'),
  (Join-Path $env:ProgramFiles 'Git\cmd'), (Join-Path $env:ProgramFiles 'nodejs'), (Join-Path $env:ProgramFiles 'GitHub CLI')
) -join ';'
$env:TEMP = $TmpDir; $env:TMP = $TmpDir
$env:PSModulePath = @(
  (Join-Path $env:ProgramFiles 'WindowsPowerShell\Modules'),
  (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\Modules')
) -join ';'

# Git: no system or user config; command-line overrides for anything that runs a program. No credential helper: the only
# network fetch is the public muse-claude-pilot repository.
$env:GIT_CONFIG_NOSYSTEM = '1'
$env:GIT_CONFIG_GLOBAL   = 'NUL'
$env:GIT_TERMINAL_PROMPT = '0'
$overrides = @('core.hooksPath=NUL', 'core.fsmonitor=false', 'core.askPass=', 'credential.helper=',
  'protocol.allow=never', 'protocol.https.allow=always')
$env:GIT_CONFIG_COUNT = "$($overrides.Count)"
for ($i = 0; $i -lt $overrides.Count; $i++) {
  $k, $v = $overrides[$i] -split '=', 2
  Set-Item "env:GIT_CONFIG_KEY_$i" $k
  Set-Item "env:GIT_CONFIG_VALUE_$i" $v
}
# Reparse points anywhere, and items whose owner could rewrite the ACL (owner not Administrators/SYSTEM/TrustedInstaller and
# no OWNER RIGHTS entry capping it). Kept here, in the admin-owned script, so the check is not defined by the clone it checks.
function Get-UnsafeItems([string]$Path) {
  $out = New-Object Collections.Generic.List[string]
  if (-not (Test-Path -LiteralPath $Path)) { return @() }
  $todo = New-Object Collections.Generic.Stack[string]; $todo.Push($Path); $all = New-Object Collections.Generic.List[string]; $all.Add($Path)
  while ($todo.Count) { foreach ($c in [IO.Directory]::EnumerateFileSystemEntries($todo.Pop())) {
    $all.Add($c)
    $a = [IO.File]::GetAttributes($c)
    if (($a -band [IO.FileAttributes]::Directory) -and -not ($a -band [IO.FileAttributes]::ReparsePoint)) { $todo.Push($c) } } }
  foreach ($e in $all) {
    if ([IO.File]::GetAttributes($e) -band [IO.FileAttributes]::ReparsePoint) { $out.Add("reparse point: $e"); continue }
    $acl = Get-Acl -LiteralPath $e
    if (-not (Test-AclOwnerSafe $acl)) { $out.Add("acl not safe (owner $($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value)): $e") }
  }
  return @($out)
}
# An ACL is safe against its owner when (a) no Allow entry outside Administrators, SYSTEM, TrustedInstaller and OWNER RIGHTS
# carries ChangePermissions or TakeOwnership (FullControl includes both), and (b) the owner is one of those three accounts, or an
# OWNER RIGHTS (S-1-3-4) Allow entry that applies to the item itself (not inherit-only) grants at most read-control, read
# attributes and synchronize, which takes the owner's implicit right to rewrite the ACL away (12-16 review S2).
function Test-AclOwnerSafe($Acl) {
  $trusted = @('S-1-5-32-544', 'S-1-5-18', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
  $danger = [Security.AccessControl.FileSystemRights]'ChangePermissions,TakeOwnership'
  $readOnly = [int]([Security.AccessControl.FileSystemRights]'ReadPermissions,ReadAttributes,Synchronize')
  $rules = @($Acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.AccessControlType -eq 'Allow' })
  foreach ($r in $rules) {
    $sid = $r.IdentityReference.Value
    if ($trusted -contains $sid -or $sid -eq 'S-1-3-4') { continue }
    if ($r.FileSystemRights -band $danger) { return $false }
  }
  if ($trusted -contains $Acl.GetOwner([Security.Principal.SecurityIdentifier]).Value) { return $true }
  foreach ($r in $rules) {
    if ($r.IdentityReference.Value -ne 'S-1-3-4') { continue }
    if ($r.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { continue }
    if (([int]$r.FileSystemRights -band (-bnot $readOnly)) -eq 0) { return $true }
  }
  return $false
}
function G([string]$Dir) { & $Git -C $Dir @args; if ($LASTEXITCODE -ne 0) { throw "git $($args -join ' ') failed ($LASTEXITCODE)" } }

$exit = 1
try {
  foreach ($d in $LogDir, $TmpDir) { if (-not (Test-Path -LiteralPath $d -PathType Container)) { throw "missing folder $d (run register-update-task.ps1)" } }
  Log "START user=$([Security.Principal.WindowsIdentity]::GetCurrent().Name) machine=$Machine"
  $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $admin) { throw 'not elevated' }
  if (-not (Test-Path -LiteralPath $Git -PathType Leaf)) { throw "git not found at $Git" }

  # At most one installer run per $MinGapMinutes: an agent cannot keep restarting the worker with this task. The stamp is
  # written only when the installer is about to start; an unreadable stamp counts as old.
  if (Test-Path -LiteralPath $LastRun) {
    $prev = $null
    try { $prev = [datetime]::Parse((Get-Content -LiteralPath $LastRun -Raw).Trim(), [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind) } catch { Log 'last-run stamp unreadable; treated as old' }
    if ($prev) {
      $age = (Get-Date).ToUniversalTime() - $prev.ToUniversalTime()
      if ($age.TotalMinutes -lt $MinGapMinutes) { throw "last installer run started $([int]$age.TotalMinutes) min ago; minimum gap is $MinGapMinutes min" }
    }
  }

  # 1. muse-claude-pilot at origin/main in the admin-owned clone.
  if (-not (Test-Path -LiteralPath (Join-Path $Repo '.git'))) {
    & $Git clone --quiet --no-checkout $Origin $Repo
    if ($LASTEXITCODE -ne 0) { throw 'clone failed' }
  }
  $url = "$(& $Git -C $Repo remote get-url origin)".Trim()
  if ($url -ne $Origin) { throw "origin is $url, expected $Origin" }
  G $Repo fetch --quiet --prune origin main
  G $Repo checkout --quiet --force --detach origin/main
  G $Repo clean -ffdxq
  $head = "$(& $Git -C $Repo rev-parse HEAD)".Trim()
  $want = "$(& $Git -C $Repo rev-parse origin/main)".Trim()
  $dirty = @(& $Git -C $Repo status --porcelain --untracked-files=all)
  if ($head -ne $want) { throw "HEAD $head != origin/main $want" }
  if ($dirty.Count) { throw "tree not clean: $($dirty -join '; ')" }
  Log "CHECKOUT muse-claude-pilot origin/main $head"

  # 2. claude-config: an admin-owned bare repository that borrows the object store of the owner's clone (alternates) and
  # takes only its origin/main commit id. Objects are content-addressed data; nothing of that clone's config, hooks or
  # credential helpers is ever read or run. The owner's clone is fetched by a normal (non-elevated) session beforehand.
  # The owner's profile is data only here: an object store and a commit id are read from it; nothing in it is run.
  $prof = @(Get-CimInstance Win32_UserProfile | Where-Object { -not $_.Special -and $_.LocalPath -ieq $OwnerProfile.TrimEnd('\') })
  if ($prof.Count -ne 1) { throw "$OwnerProfile is not a local user profile" }
  $ownerCfg = Join-Path $OwnerProfile '.claude\.git'
  if (-not (Test-Path -LiteralPath (Join-Path $ownerCfg 'objects') -PathType Container)) { throw "no claude-config clone at $ownerCfg" }
  if (-not (Test-Path -LiteralPath (Join-Path $CfgRepo 'HEAD'))) { & $Git init --quiet --bare $CfgRepo; if ($LASTEXITCODE -ne 0) { throw 'init of the claude-config mirror failed' } }
  [IO.File]::WriteAllText((Join-Path $CfgRepo 'objects\info\alternates'), (Join-Path $ownerCfg 'objects') + "`n")
  $sha = $null
  $refFile = Join-Path $ownerCfg 'refs\remotes\origin\main'
  if (Test-Path -LiteralPath $refFile -PathType Leaf) { $sha = (Get-Content -LiteralPath $refFile -Raw).Trim() }
  else {
    $packed = Join-Path $ownerCfg 'packed-refs'
    if (Test-Path -LiteralPath $packed) { $m = Select-String -LiteralPath $packed -Pattern '^([0-9a-f]{40}) refs/remotes/origin/main$' | Select-Object -First 1; if ($m) { $sha = $m.Matches[0].Groups[1].Value } }
  }
  if ($sha -notmatch '^[0-9a-f]{40}$') { throw 'claude-config origin/main commit id not found or malformed' }
  G $CfgRepo update-ref refs/remotes/origin/main $sha
  # Only forward: the new commit must descend from the last one this task accepted (no rollback or swap to an unrelated history).
  $prevSha = if (Test-Path -LiteralPath $Accepted) { (Get-Content -LiteralPath $Accepted -Raw).Trim() } else { '' }
  if ($prevSha) {
    & $Git -C $CfgRepo merge-base --is-ancestor $prevSha $sha
    if ($LASTEXITCODE -ne 0) { throw "claude-config origin/main $sha does not descend from the last accepted $prevSha" }
  }
  # Copy the objects in, stop borrowing, and verify every object's hash: content filed under a wrong id is rejected.
  G $CfgRepo update-ref refs/accepted/last $sha
  G $CfgRepo repack -a -d -q
  Remove-Item -LiteralPath (Join-Path $CfgRepo 'objects\info\alternates') -Force
  G $CfgRepo fsck --strict --no-dangling --no-progress
  $promptSha = (& $Git -C $CfgRepo rev-parse "$($sha):machine/muse-worker/worker-prompt.$Machine.md")
  Log "CLAUDE-CONFIG origin/main $sha ($("$(& $Git -C $CfgRepo log -1 --format=%cI $sha)".Trim())); prompt blob $promptSha; previous $(if ($prevSha) { $prevSha } else { 'none' })"
  if ($prevSha -and $prevSha -ne $sha) { Log "PROMPT CHANGE: $("$(& $Git -C $CfgRepo diff --stat $prevSha $sha -- "machine/muse-worker/worker-prompt.$Machine.md")".Trim())" }
  # Residual (accepted, review 12-16): the owner's account, or an agent running as it, can still move that clone's origin/main
  # forward to a commit it made itself; only signed commits would close that. The worker is less privileged than that account.

  # 3. Everything this task runs from: no links, and no owner who could rewrite an ACL.
  $unsafe = @(Get-UnsafeItems $Repo) + @(Get-UnsafeItems $CfgRepo)
  if ($unsafe.Count) { throw "unsafe items: $(($unsafe | Select-Object -First 5) -join '; ')" }

  # 4. The installer, unattended.
  $installer = Join-Path $Repo 'tools\pc2-worker\worker-identity.ps1'
  if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) { throw 'installer missing at origin/main' }
  Set-Content -LiteralPath $LastRun -Value ((Get-Date).ToUniversalTime().ToString('o')) -Encoding ASCII
  Log "RUN worker-identity.ps1 -Machine $Machine -Update -NoDenyList -Unattended -ClaudeConfigRepo $CfgRepo -OwnerProfile $OwnerProfile"
  & $PS -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $installer -Machine $Machine -Update -NoDenyList -Unattended -ClaudeConfigRepo $CfgRepo -OwnerProfile $OwnerProfile *>&1 |
    ForEach-Object { Add-Content -LiteralPath $log -Value "$_" -Encoding UTF8 }
  $exit = $LASTEXITCODE
  Log "END installer exit=$exit commit=$head claude-config=$sha"
  if ($exit -eq 0) { Set-Content -LiteralPath $Accepted -Value $sha -Encoding ASCII }
} catch {
  Log "REFUSED/FAILED: $($_.Exception.Message)"
  $exit = 1
}
exit $exit
