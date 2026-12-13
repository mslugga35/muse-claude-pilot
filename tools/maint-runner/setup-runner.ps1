# ONE-TIME owner setup of the maintenance runner v2 on one PC (DESIGN-v2.md section 8). ADMIN Windows PowerShell 5.1.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\maint-runner\setup-runner.ps1 -Machine PC2 `
#     -OwnerPublicKey 'ssh-ed25519 AAAA... museops-owner' `
#     -ReviewerKeys @{ 'reviewer-pc1' = 'ssh-ed25519 AAAA...'; 'reviewer-pc2' = 'ssh-ed25519 AAAA...' }
#   ... -Uninstall      undo every recorded step (job history kept)
#
# Steps (each recorded in secure\setup-record.json; a failure undoes every recorded step):
#   1 Preflight: admin, PS 5.1, admin-owned node.exe, ssh-keygen, the OWNER key (required) and >= 2 distinct reviewer keys.
#   2 Code  -> %ProgramFiles%\MuseOps\Runner\app (Administrators/SYSTEM write, others read).
#   3 Job account museops-job-<pc>: standard user, random password never stored or shown (steps run as S4U tasks).
#   4 Data  %ProgramData%\MuseOps\Runner: trust\ (admin-owned, read-only to everyone else), secure\ (Administrators+SYSTEM
#     only), runs\ (the host grants the job account one run at a time), inbox\ (owner may write requests), outbox\ (read).
#   5 Trust: allowed_signers (owner + reviewer keys, each with its namespaces) and policy.json, owned by Administrators.
#   6 Employer isolation: an explicit inherited DENY for the job account on every employer folder (prior ACL saved).
#   7 Task \MuseOps-Runner-<PC> as SYSTEM: at startup + every 5 minutes, one instance.
#   8 Verify: trust files pass the host's own ACL check, the deny ACEs are present, one host cycle completes.
# It never opens a remoting endpoint (no WinRM, no JEA) and never touches any user's Claude Code configuration.
param(
  [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9][A-Za-z0-9-]{1,31}$')][string]$Machine,
  [string]$OwnerPublicKey,
  [hashtable]$ReviewerKeys = @{},
  [ValidateRange(1, 4)][int]$ReviewersRequired = 1,
  [string[]]$EmployerRoots = @(),
  # Optional: the owner-signed standing policy (ROUTINE class) and its signature (<file>.sig). Without it, every job needs
  # the owner's signature. Changing it later = re-running setup (admin): a policy change is always PRIVILEGED.
  [string]$StandingPolicyFile,
  # Every private signing key kept on THIS host: path=account (N5). Setup proves each one by CHALLENGE: it signs a fresh
  # random nonce with the private key and verifies the signature against the pinned public key of the principal named by
  # <path>.pub. The private file must be owned by that account and readable by NOBODY else. Every standing-policy reviewer
  # whose host is this machine must be proven. Fails closed. (Run setup as the account that owns the keys.)
  [hashtable]$SigningKeys = @{},
  # The mandatory post-check (N8): the owner's permission drift checker (copied into the admin-owned app folder and pinned
  # by sha256; never run from the profile) and the Claude settings files whose defaultMode must stay the bypass mode.
  [string]$DriftScript,
  [string[]]$ClaudeSettingsFiles = @(),
  # Files the job account must never read or write besides the settings (N2), e.g. the approval pin. The real-token probe
  # attempts read and write on each of them, the owner profile and the runner's own files, at setup and every host start.
  [string[]]$ProtectedFiles = @(),
  [switch]$Uninstall,
  [string]$NodeExe = (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
  # Tests only: everything under -TestRoot (must be under %TEMP%); no account, no ACL change, no task. -TestProfile stands
  # in for the owner's profile when looking for employer folders.
  [switch]$TestMode, [string]$TestRoot, [string]$TestProfile
)
$ErrorActionPreference = 'Stop'
function Step($t) { Write-Host "== $t" -ForegroundColor Cyan }
function Done([string]$Word, [string]$Color, [int]$Code) { Write-Host "RESULT: $Word" -ForegroundColor $Color; exit $Code }
$NotInstalled = 'NOT INSTALLED (nothing was changed)'

if ($PSVersionTable.PSVersion.Major -ne 5) { Write-Host 'Run this with Windows PowerShell 5.1 (powershell.exe).' -ForegroundColor Red; Done $NotInstalled Red 1 }
$pc = $Machine.ToLower()
# Windows local account names are at most 20 characters: the job account takes the first 8 characters of the host name
# (any host name the policy allows works; accounts are local, so two hosts sharing a prefix do not collide).
$jobUser = "museops-job-$($pc.Substring(0, [Math]::Min(8, $pc.Length)).TrimEnd('-'))"
$taskName = "MuseOps-Runner-$Machine"
$src = Split-Path $PSScriptRoot -Parent # tools\
$profileDir = $env:USERPROFILE
if ($TestMode) {
  $tmp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
  if (-not $TestRoot -or -not ([IO.Path]::GetFullPath($TestRoot)).StartsWith($tmp, [StringComparison]::OrdinalIgnoreCase)) { Write-Host "TestMode needs -TestRoot under $tmp" -ForegroundColor Red; Done $NotInstalled Red 1 }
  $prog = Join-Path $TestRoot 'ProgramFiles\MuseOps\Runner'; $data = Join-Path $TestRoot 'ProgramData\MuseOps\Runner'
  if ($TestProfile) { $profileDir = $TestProfile }
  $taskName = "MuseOps-ZZTEST-Runner-$Machine"
  Write-Host "TEST MODE under $TestRoot (no account, no ACL change, no task)" -ForegroundColor Yellow
} else {
  if ($TestRoot -or $TestProfile) { Write-Host '-TestRoot / -TestProfile need -TestMode.' -ForegroundColor Red; Done $NotInstalled Red 1 }
  $prog = Join-Path $env:ProgramFiles 'MuseOps\Runner'; $data = Join-Path $env:ProgramData 'MuseOps\Runner'
}
$app = Join-Path $prog 'app'
$trust = Join-Path $data 'trust'; $secure = Join-Path $data 'secure'
$recordFile = Join-Path $secure 'setup-record.json'
$ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$keyLine = '^ssh-ed25519 ([A-Za-z0-9+/]{68})(\s+[\x21-\x7e ]{0,80})?$'
$A = '*S-1-5-32-544:(OI)(CI)F'; $S = '*S-1-5-18:(OI)(CI)F'
$plan = New-Object System.Collections.Generic.List[string] # TestMode: what would have been changed

function Save-Record($r) { New-Item -ItemType Directory -Force -Path $secure | Out-Null; $r | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $recordFile -Encoding UTF8 }
function Invoke-Icacls([string[]]$IcArgs) {
  if ($TestMode) { $plan.Add('icacls ' + ($IcArgs -join ' ')); return }
  & (Join-Path $env:SystemRoot 'System32\icacls.exe') @IcArgs | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls exit $LASTEXITCODE on $($IcArgs[0])" }
}
# The ONLY place setup changes a DACL it did not create: the prior DACL is saved and recorded BEFORE the change, so undo
# (and -Uninstall) restores every one of them, roots and children alike.
function Add-EmployerDeny([string]$Path, [string]$JobSid) {
  $script:denyN++
  $backup = Join-Path $secure "employer-acl-backup\$($script:denyN).acl"
  Invoke-Icacls @($Path, '/save', $backup, '/Q')
  $rec.employer += @{ root = $Path; backup = $backup }; Save-Record $rec
  Invoke-Icacls @($Path, '/deny', "*${JobSid}:(OI)(CI)F", '/Q')
}
$script:denyN = 0
function Write-NoBom([string]$Path, [string]$Text) { [IO.File]::WriteAllText($Path, $Text, (New-Object Text.UTF8Encoding $false)) }

function Undo-Setup($r) {
  $ok = $true
  $steps = @($r.steps); [array]::Reverse($steps)
  foreach ($s in $steps) {
    try {
      switch ($s) {
        'task' { if (-not $TestMode) { Unregister-ScheduledTask -TaskName $taskName -TaskPath '\' -Confirm:$false -ErrorAction SilentlyContinue } }
        'deny' {
          foreach ($e in @($r.employer)) {
            if ($TestMode) { continue }
            & (Join-Path $env:SystemRoot 'System32\icacls.exe') (Split-Path $e.root -Parent) /restore $e.backup | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "could not restore the ACL of $($e.root)" }
          }
        }
        'jobuser' { if (-not $TestMode) { $u = Get-LocalUser -Name $jobUser -ErrorAction SilentlyContinue; if ($u) { & (Join-Path $src 'pc2-worker\logon-right.ps1') -Sid $u.SID.Value -Remove; Remove-LocalUser -Name $jobUser } } }
        'data' {
          $keep = Join-Path (Split-Path $data -Parent) "Runner-removed-$(Get-Date -Format yyyyMMdd-HHmmss)"
          New-Item -ItemType Directory -Force -Path $keep | Out-Null
          foreach ($d in 'secure', 'outbox') { $p = Join-Path $data $d; if (Test-Path $p) { Move-Item -LiteralPath $p -Destination (Join-Path $keep $d) } }
          Remove-Item -LiteralPath $data -Recurse -Force -ErrorAction SilentlyContinue
          Write-Host "  Kept the journal and results in $keep"
        }
        'code' { Remove-Item -LiteralPath $prog -Recurse -Force -ErrorAction SilentlyContinue }
        'guards' { foreach ($g in @($r.guards)) { if ($g -and -not $TestMode -and -not (Get-ChildItem -LiteralPath $g -Force -ErrorAction SilentlyContinue)) { Remove-Item -LiteralPath $g -Force } } }
      }
      Write-Host "  undone: $s"
    } catch { $ok = $false; Write-Host "  COULD NOT UNDO $s : $($_.Exception.Message)" -ForegroundColor Red }
  }
  return $ok
}

if ($Uninstall) {
  if (-not $TestMode -and -not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { Done 'NOT REMOVED (run as Administrator)' Red 1 }
  if (-not (Test-Path $recordFile)) { Done 'NOTHING TO REMOVE (no setup record)' Yellow 0 }
  Step "Removing the maintenance runner from $Machine"
  if (Undo-Setup (Get-Content -LiteralPath $recordFile -Raw | ConvertFrom-Json)) { Done 'REMOVED' Green 0 } else { Done 'REMOVAL INCOMPLETE (see the lines above)' Red 2 }
}

# ---- 1 preflight (read-only) ----
Step '1 Preflight'
$bad = @()
if (-not $TestMode -and -not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { $bad += 'run as Administrator' }
if (-not (Test-Path -LiteralPath $NodeExe -PathType Leaf)) { $bad += "node.exe not found at $NodeExe" }
elseif (-not $TestMode) {
  # node.exe runs as SYSTEM: it must be a real file (no reparse point anywhere on its path) under Program Files\, owned by
  # Administrators/SYSTEM/TrustedInstaller, with no write right for anyone else.
  $full = [IO.Path]::GetFullPath($NodeExe)
  if (-not $full.StartsWith(($env:ProgramFiles.TrimEnd('\') + '\'), [StringComparison]::OrdinalIgnoreCase)) { $bad += 'node.exe must be the admin-owned install under Program Files' }
  $item = $full
  while ($item -and $item.Length -gt 3) {
    if ((Get-Item -LiteralPath $item -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { $bad += "reparse point on the node.exe path: $item" }
    $item = Split-Path $item -Parent
  }
  $trusted = 'S-1-5-32-544', 'S-1-5-18', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
  foreach ($x in $full, (Split-Path $full -Parent)) {
    $acl = Get-Acl -LiteralPath $x
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) { $bad += "$x is not owned by Administrators/SYSTEM" }
    foreach ($r in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      if ($r.AccessControlType -eq 'Allow' -and $r.IdentityReference.Value -notin $trusted -and ([int64]$r.FileSystemRights -band 0x500D0156)) { $bad += "$x is writable by $($r.IdentityReference.Value)" }
    }
  }
}
$keygen = Join-Path $env:SystemRoot 'System32\OpenSSH\ssh-keygen.exe'
if (-not (Test-Path -LiteralPath $keygen -PathType Leaf)) { $bad += 'Windows OpenSSH ssh-keygen.exe is missing (Settings > Optional features > OpenSSH Client)' }
# The owner's phone key is the trust root for every job: no key, no install.
$om = if ($OwnerPublicKey) { [regex]::Match($OwnerPublicKey.Trim(), $keyLine) } else { $null }
if (-not $om -or -not $om.Success) { $bad += '-OwnerPublicKey is required: the ssh-ed25519 public key line from the owner''s phone (ssh-keygen -t ed25519 -C museops-owner)' }
$keys = @{}
foreach ($k in $ReviewerKeys.Keys) {
  $m = [regex]::Match(([string]$ReviewerKeys[$k]).Trim(), $keyLine)
  if ([string]$k -cnotmatch '^reviewer-[a-z0-9][a-z0-9-]{0,39}$') { $bad += "reviewer name $k must look like reviewer-pc1" }
  elseif (-not $m.Success) { $bad += "reviewer key for $k is not an ssh-ed25519 public key line" }
  else { $keys[[string]$k] = $m.Groups[1].Value }
}
if ($keys.Count -lt ($ReviewersRequired + 1)) { $bad += "needs at least $($ReviewersRequired + 1) reviewer keys (an author plus $ReviewersRequired independent reviewer(s))" }
$all = @($keys.Values) + @(if ($om -and $om.Success) { $om.Groups[1].Value })
if (@($all | Select-Object -Unique).Count -ne $all.Count) { $bad += 'every key must be different: one key = one principal (and the owner key is never a reviewer key)' }
if (-not $TestMode -and (Test-Path $recordFile)) { $bad += "already installed ($recordFile); run -Uninstall first" }
# Node resolves bare require() names by walking up from the script folder. The folders above the data root that standard
# users could otherwise create (drive root, ProgramData, ProgramData\MuseOps) get admin-owned guards. A guard that ALREADY
# exists was not made by this setup and is never adopted (it could hold planted modules or foreign ACEs): setup stops.
$guardBase = if ($TestMode) { $TestRoot } else { Split-Path $data -Qualifier }
$guards = @((Join-Path $guardBase 'node_modules'), (Join-Path (Split-Path (Split-Path $data -Parent) -Parent) 'node_modules'), (Join-Path (Split-Path $data -Parent) 'node_modules'))
foreach ($g in $guards) { if (Test-Path -LiteralPath $g) { $bad += "$g already exists; it is not adopted (remove it, or check where it came from)" } }
if ($StandingPolicyFile -and -not ((Test-Path -LiteralPath $StandingPolicyFile -PathType Leaf) -and (Test-Path -LiteralPath "$StandingPolicyFile.sig" -PathType Leaf))) { $bad += 'standing policy file and its .sig must both exist' }
# Key protection (N5): every signing key on this host is bound to a pinned key and readable only by its own account.
# exact, case-SENSITIVE key text -> principal (base64 is case-sensitive; a PowerShell hashtable is not)
$pinned = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([StringComparer]::Ordinal)
foreach ($k in $keys.Keys) { $pinned[$keys[$k]] = $k }; if ($om -and $om.Success) { $pinned[$om.Groups[1].Value] = 'museops-owner' }
$bound = @()
foreach ($kf in $SigningKeys.Keys) {
  $pub = "$kf.pub"
  $pm = if (Test-Path -LiteralPath $pub -PathType Leaf) { [regex]::Match((Get-Content -LiteralPath $pub -Raw).Trim(), $keyLine) } else { $null }
  if (-not $pm -or -not $pm.Success) { $bad += "signing key $kf : no ssh-ed25519 $pub next to it"; continue }
  if (-not $pinned.ContainsKey($pm.Groups[1].Value)) { $bad += "signing key $kf : its public key is not one of the pinned keys"; continue }
  $principal = $pinned[$pm.Groups[1].Value]
  try { $acct = (New-Object Security.Principal.NTAccount([string]$SigningKeys[$kf])).Translate([Security.Principal.SecurityIdentifier]).Value } catch { $bad += "signing key $kf : account $($SigningKeys[$kf]) not found"; continue }
  # K5: ONE file object. The key is opened once with an exclusive lock (no other open, no swap while held); its ACL is read
  # from that handle; its bytes are copied into a private temp folder (this setup account + SYSTEM + Administrators only)
  # and ssh-keygen signs from that copy, with the agent unreachable; the copy is overwritten and deleted at the end.
  $cdir = Join-Path ([IO.Path]::GetTempPath()) ("museops-keyproof-" + [guid]::NewGuid().ToString('N'))
  $proved = $false; $aclBad = @(); $fsKey = $null; $copy = $null
  try {
    $fsKey = [IO.File]::Open([string]$kf, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
    $kacl = $fsKey.GetAccessControl()
    if ($kacl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $acct) { $aclBad += "owned by $($kacl.GetOwner([Security.Principal.SecurityIdentifier]).Value), not by its identity $acct" }
    foreach ($r in $kacl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) { if ($r.AccessControlType -eq 'Allow' -and $r.IdentityReference.Value -ne $acct) { $aclBad += "$($r.IdentityReference.Value) can access it" } }
    $bytes = New-Object byte[] $fsKey.Length; $off = 0; while ($off -lt $bytes.Length) { $n = $fsKey.Read($bytes, $off, $bytes.Length - $off); if ($n -le 0) { break }; $off += $n }
    $text = [Text.Encoding]::ASCII.GetString($bytes)
    if (-not $text.StartsWith(('-----BEGIN ' + 'OPENSSH PRIV' + 'ATE KEY-----'), [StringComparison]::Ordinal)) { throw 'not an OpenSSH private key file' }
    $ds = New-Object Security.AccessControl.DirectorySecurity
    $ds.SetAccessRuleProtection($true, $false)
    foreach ($who in @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', 'S-1-5-32-544')) { $ds.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier $who), 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))) }
    [void][IO.Directory]::CreateDirectory($cdir, $ds)
    $copy = Join-Path $cdir 'key'; [IO.File]::WriteAllBytes($copy, $bytes); [Array]::Clear($bytes, 0, $bytes.Length)
    $empty = Join-Path $cdir 'empty'; [IO.File]::WriteAllBytes($empty, @())
    # stdin from files: no passphrase prompt can hang setup, and the nonce bytes reach the verifier unchanged.
    # ($p.Handle is read at once: PowerShell 5.1 otherwise reports no ExitCode for a -PassThru process.)
    $run = { param($argv, $in) $p = Start-Process -FilePath $keygen -ArgumentList $argv -RedirectStandardInput $in -RedirectStandardOutput (Join-Path $cdir 'o') -RedirectStandardError (Join-Path $cdir 'e') -NoNewWindow -PassThru; $null = $p.Handle; if (-not $p.WaitForExit(30000)) { $p.Kill(); return 1 }; $p.ExitCode }
    $savedSock = $env:SSH_AUTH_SOCK; $env:SSH_AUTH_SOCK = Join-Path $cdir 'no-agent'
    # the public key is DERIVED from the private copy and must equal the pinned key exactly (case-sensitive)
    try { $sy = & $run @('-y', '-f', "`"$copy`"") $empty } finally { $env:SSH_AUTH_SOCK = $savedSock }
    $derived = if ($sy -eq 0) { [regex]::Match(([IO.File]::ReadAllText((Join-Path $cdir 'o'))).Trim(), $keyLine) } else { $null }
    if (-not $derived -or -not $derived.Success -or $derived.Groups[1].Value -cne $pm.Groups[1].Value) { throw 'the private key does not derive the pinned public key' }
    $nonce = Join-Path $cdir 'nonce'; $nb = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($nb); [IO.File]::WriteAllBytes($nonce, $nb)
    [IO.File]::WriteAllText((Join-Path $cdir 'signers'), "$principal namespaces=`"museops-keyproof`" ssh-ed25519 $($pm.Groups[1].Value)`n", (New-Object Text.UTF8Encoding $false))
    $savedSock = $env:SSH_AUTH_SOCK; $env:SSH_AUTH_SOCK = Join-Path $cdir 'no-agent'
    try { $s1 = & $run @('-Y', 'sign', '-f', "`"$copy`"", '-n', 'museops-keyproof', "`"$nonce`"") $empty } finally { $env:SSH_AUTH_SOCK = $savedSock }
    $s2 = if ($s1 -eq 0) { & $run @('-Y', 'verify', '-f', "`"$(Join-Path $cdir 'signers')`"", '-I', $principal, '-n', 'museops-keyproof', '-s', "`"$nonce.sig`"") $nonce } else { 1 }
    $proved = ($s1 -eq 0) -and ($s2 -eq 0)
  } catch { $proved = $false } finally {
    if ($fsKey) { $fsKey.Dispose() }
    # the private copy is overwritten, then the folder removed; EITHER failing fails setup (a copy must never survive)
    $wiped = $true
    if ($copy -and (Test-Path -LiteralPath $copy)) { try { $len = (Get-Item -LiteralPath $copy).Length; [IO.File]::WriteAllBytes($copy, (New-Object byte[] $len)) } catch { $wiped = $false } }
    try { if (Test-Path -LiteralPath $cdir) { Remove-Item -LiteralPath $cdir -Recurse -Force } } catch { }
    if (Test-Path -LiteralPath $cdir) { $wiped = $false }
  }
  if (-not $wiped) { $bad += "signing key $kf : the private temp copy could not be wiped and removed ($cdir); remove it by hand, then run setup again"; continue }
  if (-not $proved) { $bad += "signing key $kf : the private key does not prove possession of the pinned key for $principal (challenge failed)"; continue }
  $bound += $principal
  if ($aclBad.Count) { $bad += "signing key $kf : UNSAFE: $($aclBad -join '; ')" }
}
if ($StandingPolicyFile -and (Test-Path -LiteralPath $StandingPolicyFile -PathType Leaf)) {
  try {
    $sp = Get-Content -LiteralPath $StandingPolicyFile -Raw | ConvertFrom-Json
    foreach ($r in $sp.reviewers.PSObject.Properties) {
      if ([string]$r.Value.host -eq $Machine -and $keys.ContainsKey($r.Name) -and $r.Name -notin $bound) { $bad += "reviewer $($r.Name) signs on $($Machine): list its private key in -SigningKeys (path=account) so its protection is checked" }
    }
  } catch { $bad += 'standing policy file is not JSON' }
}
foreach ($p in $prog, $data) { if (Test-Path -LiteralPath $p) { $bad += "$p already exists (not made by this setup)" } }
if (-not $TestMode) {
  if (Get-LocalUser -Name $jobUser -ErrorAction SilentlyContinue) { $bad += "local user $jobUser already exists" }
  if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { $bad += "task $taskName already exists" }
}
$need = @('maint-runner\host.js', 'maint-runner\production.js', 'maint-runner\approvals.js', 'maint-runner\policy.js', 'maint-runner\postcheck.js', 'maint-runner\boundary.js', 'maint-runner\probe.ps1', 'maint-runner\trust.js', 'maint-runner\journal.js', 'maint-runner\outcomes.js', 'maint-runner\canon.js', 'maint-runner\executor.js', 'maint-runner\step-shim.js', 'maint-runner\employer-roots.js', 'maint-runner\verify-statement.ps1', 'maint-runner\verify-statement-cli.ps1', 'maint-runner\steptask.ps1', 'maint-runner\secrets.ps1', 'maint-runner\policy.template.json', 'pc2-worker\isolation.js', 'pc2-worker\logon-right.ps1')
foreach ($f in $need) { if (-not (Test-Path -LiteralPath (Join-Path $src $f))) { $bad += "missing source file tools\$f" } }
if (-not $DriftScript -or -not (Test-Path -LiteralPath $DriftScript -PathType Leaf)) { $bad += '-DriftScript is required: the permission drift checker the post-check runs after every job' }
if (-not $ClaudeSettingsFiles.Count -or @($ClaudeSettingsFiles | Where-Object { -not (Test-Path -LiteralPath $_ -PathType Leaf) }).Count) { $bad += '-ClaudeSettingsFiles is required: every settings file whose defaultMode the post-check holds' }
if (-not $ProtectedFiles.Count -or @($ProtectedFiles | Where-Object { -not [IO.Path]::IsPathRooted($_) }).Count) { $bad += '-ProtectedFiles is required: absolute paths the job account must never reach (e.g. the approval pin)' }
if ($bad.Count) { $bad | ForEach-Object { Write-Host "  FAIL $_" -ForegroundColor Red }; Done $NotInstalled Red 1 }
Write-Host '  PASS'

$rec = [ordered]@{ machine = $Machine; at = (Get-Date).ToUniversalTime().ToString('o'); test = [bool]$TestMode; steps = @(); hashes = @{}; employer = @(); guards = @() }
try {
  # ---- 2 code ----
  Step "2 Code -> $app"
  New-Item -ItemType Directory -Force -Path $prog | Out-Null
  $rec.steps += 'code'
  foreach ($f in $need) {
    $dst = Join-Path $app "tools\$f"
    New-Item -ItemType Directory -Force -Path (Split-Path $dst -Parent) | Out-Null
    Copy-Item -LiteralPath (Join-Path $src $f) -Destination $dst -Force
    $rec.hashes[$f] = (Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash.ToLower()
  }
  '{ "type": "module", "private": true }' | Set-Content -Encoding ascii (Join-Path $app 'package.json')
  $drift = Join-Path $app 'postcheck\drift.mjs'
  New-Item -ItemType Directory -Force -Path (Split-Path $drift -Parent) | Out-Null
  Copy-Item -LiteralPath $DriftScript -Destination $drift -Force
  $rec.hashes['postcheck\drift.mjs'] = (Get-FileHash -LiteralPath $drift -Algorithm SHA256).Hash.ToLower()
  Invoke-Icacls @($prog, '/setowner', '*S-1-5-32-544', '/T', '/Q')
  Invoke-Icacls @($prog, '/inheritance:r', '/grant:r', $A, $S, '*S-1-5-32-545:(OI)(CI)RX', '/T', '/Q')

  # ---- 3 job account ----
  Step "3 Job account $jobUser (standard user)"
  if ($TestMode) { $jobSid = 'S-1-5-21-1000000000-1000000000-1000000000-1999' } else {
    $bytes = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $pw = ConvertTo-SecureString ([Convert]::ToBase64String($bytes) + 'a1!') -AsPlainText -Force
    New-LocalUser -Name $jobUser -Password $pw -PasswordNeverExpires -UserMayNotChangePassword -AccountNeverExpires -Description 'MuseOps runner jobs (standard user; owner-signed scripts only)' | Out-Null
    $pw = $null; $bytes = $null
    $rec.steps += 'jobuser'; Save-Record $rec
    $jobSid = (Get-LocalUser -Name $jobUser).SID.Value
    if ((Get-LocalGroupMember -SID 'S-1-5-32-544' | ForEach-Object { [string]$_.SID }) -contains $jobSid) { throw "$jobUser is an administrator; refusing" }
    & (Join-Path $src 'pc2-worker\logon-right.ps1') -Sid $jobSid
  }

  # ---- 4 data + ACLs ----
  Step "4 Data folders $data"
  New-Item -ItemType Directory -Force -Path $secure | Out-Null # ACL'd before anything secret is written into it
  if (-not ($rec.steps -contains 'data')) { $rec.steps += 'data' }
  Invoke-Icacls @($data, '/inheritance:r', '/grant:r', $A, $S, "*${ownerSid}:(RX)")
  Invoke-Icacls @($secure, '/inheritance:r', '/grant:r', $A, $S)
  Save-Record $rec
  foreach ($d in 'trust', 'runs', 'inbox', 'outbox', 'secure\store-system', 'secure\employer-acl-backup') { New-Item -ItemType Directory -Force -Path (Join-Path $data $d) | Out-Null }
  # the owner may read the trust store; the job account (and every other standard user) gets nothing (OS boundary, N2)
  Invoke-Icacls @($trust, '/inheritance:r', '/grant:r', $A, $S, "*${ownerSid}:(OI)(CI)RX")
  Invoke-Icacls @((Join-Path $data 'runs'), '/inheritance:r', '/grant:r', $A, $S)
  Invoke-Icacls @((Join-Path $data 'inbox'), '/inheritance:r', '/grant:r', $A, $S, "*${ownerSid}:(OI)(CI)M")
  Invoke-Icacls @((Join-Path $data 'outbox'), '/inheritance:r', '/grant:r', $A, $S, "*${ownerSid}:(OI)(CI)RX")

  # ---- 5 trust roots ----
  Step '5 Trust: allowed_signers + policy'
  $lines = @("museops-owner namespaces=`"museops-job,museops-release,museops-credential,museops-policy`" ssh-ed25519 $($om.Groups[1].Value) museops-owner")
  foreach ($k in ($keys.Keys | Sort-Object)) { $lines += "$k namespaces=`"museops-review,museops-author`" ssh-ed25519 $($keys[$k]) $k" }
  $signers = Join-Path $trust 'allowed_signers'
  Write-NoBom $signers (($lines -join "`n") + "`n")
  # employer folders: the owner's SharePoint folder, every profile folder whose name the worker's guard flags, and -EmployerRoots
  $roots = @()
  $sp = Join-Path $profileDir 'SharePoint'; if (Test-Path -LiteralPath $sp -PathType Container) { $roots += $sp }
  $roots += @(& $NodeExe (Join-Path $app 'tools\maint-runner\employer-roots.js') $profileDir | Where-Object { $_ })
  $roots += @($EmployerRoots | Where-Object { Test-Path -LiteralPath $_ -PathType Container })
  $roots = @($roots | ForEach-Object { [IO.Path]::GetFullPath($_) } | Sort-Object -Unique)
  $esc = { param($s) $s.Replace('\', '\\') }
  $policyText = (Get-Content -LiteralPath (Join-Path $src 'maint-runner\policy.template.json') -Raw).Replace('__MACHINE__', $Machine).Replace('__DATA__', (& $esc $data)).Replace('__JOBUSER__', (& $esc "$env:COMPUTERNAME\$jobUser")).Replace('__JOBSID__', $jobSid).Replace('__NODE__', (& $esc $NodeExe))
  $policy = $policyText | ConvertFrom-Json
  $policy.reviewers_required = $ReviewersRequired
  $policy.employer_roots = @($roots)
  $policy | Add-Member -NotePropertyName post_check -NotePropertyValue ([ordered]@{ drift_script = $drift; drift_sha256 = $rec.hashes['postcheck\drift.mjs']; settings_files = @($ClaudeSettingsFiles | ForEach-Object { [IO.Path]::GetFullPath($_) }); protected_files = @($ProtectedFiles | ForEach-Object { [IO.Path]::GetFullPath($_) }); profile = $profileDir })
  if ($StandingPolicyFile) {
    Copy-Item -LiteralPath $StandingPolicyFile -Destination (Join-Path $trust 'standing-policy.json')
    Copy-Item -LiteralPath "$StandingPolicyFile.sig" -Destination (Join-Path $trust 'standing-policy.json.sig')
    $policy | Add-Member -NotePropertyName standing_policy -NotePropertyValue (Join-Path $trust 'standing-policy.json')
  }
  $policyFile = Join-Path $trust 'policy.json'
  Write-NoBom $policyFile ($policy | ConvertTo-Json -Depth 6)
  Invoke-Icacls @($trust, '/setowner', '*S-1-5-32-544', '/T', '/Q')

  # ---- 6 employer isolation (explicit DENY for the job account) ----
  Step "6 Employer isolation: DENY $jobUser on $($roots.Count) folder(s)"
  $rec.steps += 'deny'; Save-Record $rec
  foreach ($r in $roots) { Add-EmployerDeny $r $jobSid }

  foreach ($g in $guards) {
    if ($TestMode) { $plan.Add("guard $g"); continue }
    New-Item -ItemType Directory -Path $g | Out-Null; $rec.guards += $g; if ($rec.steps -notcontains 'guards') { $rec.steps += 'guards' }; Save-Record $rec
    Invoke-Icacls @($g, '/setowner', '*S-1-5-32-544', '/Q'); Invoke-Icacls @($g, '/inheritance:r', '/grant:r', $A, $S, '*S-1-5-32-545:(OI)(CI)RX')
  }

  # ---- 7 task ----
  Step "7 Task \$taskName as SYSTEM (at startup + every 5 min)"
  $hostJs = Join-Path $app 'tools\maint-runner\host.js'
  if ($TestMode) { $plan.Add("task $taskName SYSTEM: `"$NodeExe`" `"$hostJs`" --cycle --config `"$policyFile`"") } else {
    $action = New-ScheduledTaskAction -Execute $NodeExe -Argument "`"$hostJs`" --cycle --config `"$policyFile`"" -WorkingDirectory ([Environment]::SystemDirectory)
    $triggers = @((New-ScheduledTaskTrigger -AtStartup), (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)))
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 1)
    $principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest
    Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Action $action -Trigger $triggers -Settings $settings -Principal $principal -Description 'MuseOps maintenance runner: owner-signed jobs only' | Out-Null
    $rec.steps += 'task'; Save-Record $rec
  }

  # ---- 8 verify ----
  Step '8 Verify'
  if ($TestMode) {
    Write-NoBom (Join-Path $data 'setup-plan.json') (@{ plan = @($plan); employer_roots = @($roots); job_sid = $jobSid } | ConvertTo-Json -Depth 4)
  } else {
    $t = Get-ScheduledTask -TaskName $taskName -TaskPath '\'
    if ([string]$t.Principal.UserId -notin 'SYSTEM', 'S-1-5-18', 'NT AUTHORITY\SYSTEM') { throw "task principal is $($t.Principal.UserId), expected SYSTEM" }
    # The DENY must be in effect on the root AND on every first-level child (a child with protected inheritance would not get
    # it: such a child gets its own explicit DENY here).
    foreach ($r in $roots) {
      foreach ($x in @($r) + @(Get-ChildItem -LiteralPath $r -Force -ErrorAction SilentlyContinue | Where-Object { -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) } | ForEach-Object FullName)) {
        $acl = Get-Acl -LiteralPath $x
        $deny = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.AccessControlType -eq 'Deny' -and $_.IdentityReference.Value -eq $jobSid -and ([int64]$_.FileSystemRights -band 1) })
        if (-not $deny.Count) { Add-EmployerDeny $x $jobSid; $deny = @((Get-Acl -LiteralPath $x).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.AccessControlType -eq 'Deny' -and $_.IdentityReference.Value -eq $jobSid }) }
        if (-not $deny.Count) { throw "no DENY for $jobUser on $x" }
      }
    }
    # N2: PROVE the OS boundary with the job account's REAL token (a one-shot probe step, fail closed): it cannot read or
    # write the owner profile, the settings, the protected files, the trust store, the policy or the journal, and cannot
    # write the runner code. Otherwise the install fails.
    $proof = & $NodeExe (Join-Path $app 'tools\maint-runner\production.js') --check-boundary $policyFile
    if ($LASTEXITCODE -ne 0) { throw "OS boundary not proven: $proof" }
    Write-Host "  $proof"
    Start-ScheduledTask -TaskName $taskName -TaskPath '\'
    $audit = Join-Path $secure 'audit.jsonl'
    $deadline = (Get-Date).AddSeconds(120)
    do { Start-Sleep -Seconds 5; $ok = (Test-Path $audit) -and (Select-String -LiteralPath $audit -Pattern '"cycle-end"' -Quiet) } until ($ok -or (Get-Date) -gt $deadline)
    if (-not $ok) { throw 'no completed host cycle within 2 minutes (the host refuses to run when a trust file ACL is wrong; run node host.js --cycle by hand to see why)' }
  }
  $rec.verified = $true; Save-Record $rec
  Write-Host "Installed. Requests: $(Join-Path $data 'inbox')\<request_id>.json (node host.js --make-request ...). Results: $(Join-Path $data 'outbox')." -ForegroundColor Green
  Done 'INSTALLED' Green 0
} catch {
  Write-Host "FAILED: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host 'Undoing every step done so far:'
  if (Undo-Setup $rec) { Done 'NOT INSTALLED (rolled back)' Yellow 1 } else { Done 'ROLLBACK INCOMPLETE (see the lines above)' Red 2 }
}
