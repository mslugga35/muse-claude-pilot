# ONE-TIME owner setup of the maintenance runner on one PC. ADMIN Windows PowerShell 5.1. The only step that needs the owner
# at the PC. Afterwards jobs and approvals are remote: agents approve routine jobs, the owner taps privileged ones on the phone.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\maint-runner\setup-maint.ps1 -Machine PC2
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\maint-runner\setup-maint.ps1 -Machine PC2 -Uninstall
#
# What it does (each step is recorded in secure\setup-record.json; a failure undoes every recorded step, -Uninstall too):
#   1 Preflight (admin, PS 5.1, admin-owned node.exe, WinRM + JEA cmdlets present). Nothing changes if it fails.
#   2 Code: tools/maint-runner + the worker's isolation.js + wake-poller client -> %ProgramFiles%\MuseOps\Maint\app
#     (admin-only write). Their SHA-256 are recorded.
#   3 Identity: local STANDARD user museops-maint-<pc> (random 32-char password generated here, never shown, held only by
#     Task Scheduler), "Log on as a batch job" right (pc2-worker/logon-right.ps1).
#   4 Data: %ProgramData%\MuseOps\Maint\ with ACLs: state (broker modify), jobs + verdicts (owner modify, broker read),
#     store\broker (broker read), secure\ (Administrators + SYSTEM only: endpoint state, staging, system secret store,
#     JEA transcripts), policy.json (admins write; broker + owner read).
#   5 Trust root: ONE hidden prompt for the runner's READ-ONLY board key (crosswalk.to/keys, room museclaudepilot, read only),
#     DPAPI LocalMachine into store\broker and secure\store-system. Optional -OwnerPublicKeyFile pins an ed25519 owner key.
#   6 JEA endpoint "MuseOps.Maint": module + role capability (named functions only), RestrictedRemoteServer, NoLanguage,
#     virtual account, transcripts in secure\transcripts, role granted ONLY to museops-maint-<pc>. WinRM is enabled if it
#     was off (recorded; -Uninstall turns it off again).
#   7 Broker task \MuseOps-Maint-<PC>: runs as museops-maint-<pc> whether anyone is logged on or not, at startup and every
#     5 minutes, one instance at a time.
#   8 Verify: task principal by SID, JEA endpoint visible commands = exactly the named functions, one broker cycle completes.
# Worker keys for Install-WorkerRelease (WORKER_CROSSWALK_KEY, WORKER_CLAUDE_TOKEN, WORKER_GITHUB_TOKEN): -WithWorkerKeys asks for them in this same visit; otherwise they are
# added later, only if wanted, with secrets.ps1 -Action Set -Store <Data>\secure\store-system -Name <name> (admin).
param(
  [Parameter(Mandatory)][ValidateSet('PC1', 'PC2')][string]$Machine,
  [switch]$Uninstall,
  [string]$NodeExe = (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
  [string]$OwnerPublicKeyFile,
  # Also prompt (hidden) for the worker's 3 keys, so Install-WorkerRelease can run later without another visit.
  [switch]$WithWorkerKeys,
  # Tests only: everything under -TestRoot (must be under %TEMP%); no user, no JEA registration, no scheduled task.
  [switch]$TestMode, [string]$TestRoot, [string]$TestBoardKeyFile
)
$ErrorActionPreference = 'Stop'
function Step($t) { Write-Host "== $t" -ForegroundColor Cyan }
function Done([string]$Word, [string]$Color, [int]$Code) { Write-Host "RESULT: $Word" -ForegroundColor $Color; exit $Code }

if ($PSVersionTable.PSVersion.Major -ne 5) { Write-Host 'Run this with Windows PowerShell 5.1 (powershell.exe).' -ForegroundColor Red; Done 'NOT INSTALLED (nothing was changed)' Red 1 }
$pc = $Machine.ToLower()
$user = "museops-maint-$pc"
$jobUser = "museops-job-$pc" # script jobs run as this separate standard user (S4U one-shot task, no stored password)
$taskName = "MuseOps-Maint-$Machine"
$jeaName = 'MuseOps.Maint'
$src = Split-Path $PSScriptRoot -Parent # tools\
if ($TestMode) {
  $tmp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
  if (-not $TestRoot -or -not ([IO.Path]::GetFullPath($TestRoot)).StartsWith($tmp, [StringComparison]::OrdinalIgnoreCase)) { Write-Host "TestMode needs -TestRoot under $tmp" -ForegroundColor Red; Done 'NOT INSTALLED (nothing was changed)' Red 1 }
  $prog = Join-Path $TestRoot 'ProgramFiles\MuseOps\Maint'; $data = Join-Path $TestRoot 'ProgramData\MuseOps\Maint'; $modRoot = Join-Path $TestRoot 'Modules'
  $taskName = "MuseOps-ZZTEST-Maint-$Machine"
  Write-Host "TEST MODE under $TestRoot (no user, no JEA registration, no scheduled task)" -ForegroundColor Yellow
} else {
  if ($TestBoardKeyFile -or $TestRoot) { Write-Host '-TestRoot / -TestBoardKeyFile need -TestMode.' -ForegroundColor Red; Done 'NOT INSTALLED (nothing was changed)' Red 1 }
  $prog = Join-Path $env:ProgramFiles 'MuseOps\Maint'; $data = Join-Path $env:ProgramData 'MuseOps\Maint'; $modRoot = Join-Path $env:ProgramFiles 'WindowsPowerShell\Modules'
}
$app = Join-Path $prog 'app'
$secure = Join-Path $data 'secure'
$recordFile = Join-Path $secure 'setup-record.json'
$modDir = Join-Path $modRoot 'MuseOpsMaint'
$ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value

function Save-Record($r) { New-Item -ItemType Directory -Force -Path $secure | Out-Null; $r | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $recordFile -Encoding UTF8 }
function Set-Acl2([string]$Path, [string[]]$Grants) {
  # No /T: set the top folder; files inherit (icacls /T leaves files with explicit, sometimes empty, ACLs).
  if ($TestMode) { return }
  & (Join-Path $env:SystemRoot 'System32\icacls.exe') $Path /inheritance:r /grant:r @Grants /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls exit $LASTEXITCODE on $Path" }
}
function Protect-Into([string]$Store, [string]$Name, [string]$Plain) {
  Add-Type -AssemblyName System.Security
  New-Item -ItemType Directory -Force -Path $Store | Out-Null
  $enc = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($Plain), [Text.Encoding]::UTF8.GetBytes("museops.maint/1:$Name"), 'LocalMachine')
  [IO.File]::WriteAllBytes((Join-Path $Store "$Name.bin"), $enc)
}

function Undo-Setup($r) {
  $ok = $true
  $steps = @($r.steps); [array]::Reverse($steps)
  foreach ($s in $steps) {
    try {
      switch ($s) {
        'task' { if (-not $TestMode) { Unregister-ScheduledTask -TaskName $taskName -TaskPath '\' -Confirm:$false -ErrorAction SilentlyContinue } }
        'jea' { if (-not $TestMode) { Unregister-PSSessionConfiguration -Name $jeaName -Force -ErrorAction SilentlyContinue }; Remove-Item -LiteralPath $modDir -Recurse -Force -ErrorAction SilentlyContinue }
        'winrm' { if (-not $TestMode) { Disable-PSRemoting -Force -ErrorAction SilentlyContinue; Stop-Service WinRM -ErrorAction SilentlyContinue; Set-Service WinRM -StartupType ([string]$r.winrm_prior_start) -ErrorAction SilentlyContinue; if ((Get-Service WinRM).StartType -ne [string]$r.winrm_prior_start) { throw 'WinRM start type not restored' } } }
        'jobuser' { if (-not $TestMode) { $u = Get-LocalUser -Name $jobUser -ErrorAction SilentlyContinue; if ($u) { & (Join-Path $src 'pc2-worker\logon-right.ps1') -Sid $u.SID.Value -Remove; Remove-LocalUser -Name $jobUser } } }
        'user' { if (-not $TestMode) { $u = Get-LocalUser -Name $user -ErrorAction SilentlyContinue; if ($u) { & (Join-Path $src 'pc2-worker\logon-right.ps1') -Sid $u.SID.Value -Remove; Remove-LocalUser -Name $user } } }
        'data' {
          $keep = Join-Path (Split-Path $data -Parent) "Maint-removed-$(Get-Date -Format yyyyMMdd-HHmmss)"
          foreach ($d in 'state', 'jobs', 'verdicts', 'runs') { $p = Join-Path $data $d; if (Test-Path $p) { New-Item -ItemType Directory -Force -Path $keep | Out-Null; Move-Item -LiteralPath $p -Destination (Join-Path $keep $d) } }
          Remove-Item -LiteralPath $data -Recurse -Force -ErrorAction SilentlyContinue
          if (Test-Path $keep) { Write-Host "  Kept the job state and audit log in $keep" }
        }
        'code' { Remove-Item -LiteralPath $prog -Recurse -Force -ErrorAction SilentlyContinue }
      }
      Write-Host "  undone: $s"
    } catch { $ok = $false; Write-Host "  COULD NOT UNDO $s : $($_.Exception.Message)" -ForegroundColor Red }
  }
  return $ok
}

if ($Uninstall) {
  if (-not $TestMode -and -not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { Done 'NOT REMOVED (run as Administrator)' Red 1 }
  if (-not (Test-Path $recordFile)) { Done 'NOTHING TO REMOVE (no setup record)' Yellow 0 }
  $r = Get-Content -LiteralPath $recordFile -Raw | ConvertFrom-Json
  Step "Removing the maintenance runner from $Machine"
  if (Undo-Setup $r) { Done 'REMOVED' Green 0 } else { Done 'REMOVAL INCOMPLETE (see the lines above)' Red 2 }
}

# ---- 1 preflight (read-only) ----
Step '1 Preflight'
$bad = @()
if (-not $TestMode -and -not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { $bad += 'run as Administrator' }
if (-not (Test-Path -LiteralPath $NodeExe -PathType Leaf)) { $bad += "node.exe not found at $NodeExe" }
elseif (-not $TestMode -and -not ([IO.Path]::GetFullPath($NodeExe)).StartsWith($env:ProgramFiles, [StringComparison]::OrdinalIgnoreCase)) { $bad += 'node.exe must be the admin-owned install under Program Files' }
if (-not (Get-Command Register-PSSessionConfiguration -ErrorAction SilentlyContinue)) { $bad += 'JEA cmdlets missing' }
if (-not $TestMode -and -not (Get-Service WinRM -ErrorAction SilentlyContinue)) { $bad += 'WinRM service missing (JEA needs it)' }
if (-not $TestMode -and (Test-Path $recordFile)) { $bad += "already installed ($recordFile); run -Uninstall first" }
# Nothing pre-existing is trusted: a folder, module or account that is already there was not made by this setup.
foreach ($p in $prog, $data, $modDir) { if (Test-Path -LiteralPath $p) { $bad += "$p already exists (not made by this setup); remove it or run -Uninstall" } }
if (-not $TestMode) { foreach ($u in $user, $jobUser) { if (Get-LocalUser -Name $u -ErrorAction SilentlyContinue) { $bad += "local user $u already exists" } } }
if (-not $TestMode -and (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue)) { $bad += "task $taskName already exists" }
$need = @('maint-runner\broker.js', 'maint-runner\job-host.js', 'maint-runner\gate.js', 'maint-runner\gate-cli.js', 'maint-runner\canon.js', 'maint-runner\manifest.js', 'maint-runner\journal.js', 'maint-runner\runner.js', 'maint-runner\board.js', 'maint-runner\secrets.ps1', 'maint-runner\policy.template.json', 'maint-runner\jea\MuseOpsMaint\MuseOpsMaint.psm1', 'maint-runner\jea\MuseOpsMaint\MuseOpsMaint.psd1', 'maint-runner\jea\MuseOpsMaint\RoleCapabilities\MuseOpsMaint.psrc', 'pc2-worker\isolation.js', 'pc2-worker\logon-right.ps1', 'wake-poller\poller.js', 'wake-poller\lib.js')
foreach ($f in $need) { if (-not (Test-Path -LiteralPath (Join-Path $src $f))) { $bad += "missing source file tools\$f" } }
if ($OwnerPublicKeyFile -and -not ((Get-Content -LiteralPath $OwnerPublicKeyFile -Raw) -match 'BEGIN PUBLIC KEY')) { $bad += 'owner public key must be a PEM (BEGIN PUBLIC KEY)' }
if ($bad.Count) { $bad | ForEach-Object { Write-Host "  FAIL $_" -ForegroundColor Red }; Done 'NOT INSTALLED (nothing was changed)' Red 1 }
Write-Host '  PASS'

$rec = [ordered]@{ machine = $Machine; at = (Get-Date).ToUniversalTime().ToString('o'); test = [bool]$TestMode; steps = @(); hashes = @{} }
try {
  # ---- 2 code ----
  Step "2 Code -> $app"
  foreach ($f in $need) {
    $dst = Join-Path $app "tools\$f"
    New-Item -ItemType Directory -Force -Path (Split-Path $dst -Parent) | Out-Null
    Copy-Item -LiteralPath (Join-Path $src $f) -Destination $dst -Force
    $rec.hashes[$f] = (Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash.ToLower()
  }
  '{ "type": "module", "private": true }' | Set-Content -Encoding ascii (Join-Path $app 'package.json')
  $rec.steps += 'code'; Save-Record $rec

  # ---- 3 identity ----
  Step "3 Identity $user (standard user)"
  if ($TestMode) { $brokerSid = $ownerSid; $pwPlain = $null } else {
    $bytes = New-Object byte[] 24; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $pwPlain = [Convert]::ToBase64String($bytes) + 'a1!'
    New-LocalUser -Name $user -Password (ConvertTo-SecureString $pwPlain -AsPlainText -Force) -PasswordNeverExpires -UserMayNotChangePassword -AccountNeverExpires -Description 'MuseOps maintenance broker (standard automation user)' | Out-Null
    $rec.steps += 'user'; Save-Record $rec
    $brokerSid = (Get-LocalUser -Name $user).SID.Value
    $admins = Get-LocalGroupMember -SID 'S-1-5-32-544' | ForEach-Object { [string]$_.SID }
    if ($admins -contains $brokerSid) { throw "$user is an administrator; refusing" }
    & (Join-Path $src 'pc2-worker\logon-right.ps1') -Sid $brokerSid
    $pwPlain2 = [Convert]::ToBase64String($bytes[0..11]) + [guid]::NewGuid().ToString('N') + 'b2#' # never stored: the job task uses S4U
    New-LocalUser -Name $jobUser -Password (ConvertTo-SecureString $pwPlain2 -AsPlainText -Force) -PasswordNeverExpires -UserMayNotChangePassword -AccountNeverExpires -Description 'MuseOps maintenance jobs (standard user; runs approved scripts only)' | Out-Null
    $pwPlain2 = $null
    $rec.steps += 'jobuser'; Save-Record $rec
    $jobSid = (Get-LocalUser -Name $jobUser).SID.Value
    if ($admins -contains $jobSid) { throw "$jobUser is an administrator; refusing" }
    & (Join-Path $src 'pc2-worker\logon-right.ps1') -Sid $jobSid
  }

  # ---- 4 data + ACLs ----
  Step "4 Data folders $data"
  $A = '*S-1-5-32-544:(OI)(CI)F'; $S = '*S-1-5-18:(OI)(CI)F'
  # The root and secure\ get their ACL before anything is written inside them.
  New-Item -ItemType Directory -Force -Path $data | Out-Null
  if (-not ($rec.steps -contains 'data')) { $rec.steps += 'data' }
  Set-Acl2 $data @($A, $S, "*${brokerSid}:(RX)", "*${ownerSid}:(RX)")
  New-Item -ItemType Directory -Force -Path $secure | Out-Null
  Set-Acl2 $secure @($A, $S)
  Save-Record $rec
  foreach ($d in 'state', 'state\inbox', 'jobs', 'verdicts', 'runs', 'store\broker', 'secure\state', 'secure\staging', 'secure\store-system', 'secure\store-jobs', 'secure\transcripts') { New-Item -ItemType Directory -Force -Path (Join-Path $data $d) | Out-Null }
  Set-Acl2 (Join-Path $data 'state') @($A, $S, "*${brokerSid}:(OI)(CI)M", "*${ownerSid}:(OI)(CI)RX")
  Set-Acl2 (Join-Path $data 'jobs') @($A, $S, "*${ownerSid}:(OI)(CI)M", "*${brokerSid}:(OI)(CI)RX")
  Set-Acl2 (Join-Path $data 'verdicts') @($A, $S, "*${ownerSid}:(OI)(CI)M", "*${brokerSid}:(OI)(CI)RX")
  Set-Acl2 (Join-Path $data 'store') @($A, $S, "*${brokerSid}:(OI)(CI)RX")
  Set-Acl2 (Join-Path $data 'runs') @($A, $S, "*${brokerSid}:(OI)(CI)RX") # the endpoint grants the job user access per run
  $policy = (Get-Content -LiteralPath (Join-Path $src 'maint-runner\policy.template.json') -Raw).Replace('__MACHINE__', $Machine).Replace('__DATA__', $data.Replace('\', '\\')) | ConvertFrom-Json
  if ($OwnerPublicKeyFile) { $policy.owner.keys | Add-Member -NotePropertyName 'owner-1' -NotePropertyValue (Get-Content -LiteralPath $OwnerPublicKeyFile -Raw) }
  $policyFile = Join-Path $data 'policy.json'
  [IO.File]::WriteAllText($policyFile, ($policy | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding $false))
  if (-not $TestMode) { & (Join-Path $env:SystemRoot 'System32\icacls.exe') $policyFile /inheritance:r /grant:r '*S-1-5-32-544:F' '*S-1-5-18:F' "*${brokerSid}:R" "*${ownerSid}:R" /Q | Out-Null }

  # ---- 5 trust root: the runner's read-only board key ----
  Step '5 Read-only board key (one hidden prompt)'
  if ($TestMode) { $key = (Get-Content -LiteralPath $TestBoardKeyFile -Raw).Trim() } else {
    Write-Host '  Create it at https://crosswalk.to/keys: name "Maintenance Runner (' -NoNewline; Write-Host "$Machine)" -NoNewline; Write-Host '", room museclaudepilot, READ only.'
    $s = Read-Host -AsSecureString '  Paste the read-only board key (hidden)'
    $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
    try { $key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
  }
  if (-not $key -or $key.Length -lt 16) { throw 'no board key given' }
  Protect-Into (Join-Path $data 'store\broker') 'MAINT_BOARD_READ_KEY' $key
  Protect-Into (Join-Path $secure 'store-system') 'MAINT_BOARD_READ_KEY' $key
  $key = $null
  if ($WithWorkerKeys -and -not $TestMode) {
    # Same visit: the 3 keys Install-WorkerRelease hands to the worker installer (system store, admin-only). Skipped => add later.
    foreach ($n in 'WORKER_CROSSWALK_KEY', 'WORKER_CLAUDE_TOKEN', 'WORKER_GITHUB_TOKEN') {
      $s = Read-Host -AsSecureString "  Paste $n (hidden; Enter to skip)"
      $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
      try { $v = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
      if ($v) { Protect-Into (Join-Path $secure 'store-system') $n $v; Write-Host "  stored $n" } else { Write-Host "  skipped $n" }
      $v = $null
    }
  }

  # ---- 6 JEA endpoint ----
  Step "6 JEA endpoint $jeaName (named functions only)"
  New-Item -ItemType Directory -Force -Path $modDir | Out-Null
  Copy-Item -Path (Join-Path $src 'maint-runner\jea\MuseOpsMaint\*') -Destination $modDir -Recurse -Force
  $rec.steps += 'jea'; Save-Record $rec
  @{ machine = $Machine; node = $NodeExe; gate_cli = (Join-Path $app 'tools\maint-runner\gate-cli.js'); policy = $policyFile; data_dir = (Join-Path $data 'state'); secure_dir = $secure; jobs_dir = (Join-Path $prog 'jobs'); worker_base = (Join-Path $env:ProgramData "MuseOps\$Machine"); system_store = (Join-Path $secure 'store-system'); job_store = (Join-Path $secure 'store-jobs'); runs_dir = (Join-Path $data 'runs'); broker_user = "$env:COMPUTERNAME\$user"; job_user = "$env:COMPUTERNAME\$jobUser"; host_js = (Join-Path $app 'tools\maint-runner\job-host.js'); secrets_ps1 = (Join-Path $app 'tools\maint-runner\secrets.ps1'); powershell = (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') } |
    ConvertTo-Json | Set-Content -LiteralPath (Join-Path $modDir 'endpoint.json') -Encoding UTF8
  $pssc = Join-Path $secure 'MuseOps.Maint.pssc'
  $roleUser = if ($TestMode) { "$env:USERDOMAIN\$env:USERNAME" } else { "$env:COMPUTERNAME\$user" }
  New-PSSessionConfigurationFile -Path $pssc -SessionType RestrictedRemoteServer -RunAsVirtualAccount -LanguageMode NoLanguage `
    -TranscriptDirectory (Join-Path $secure 'transcripts') -RoleDefinitions @{ $roleUser = @{ RoleCapabilities = 'MuseOpsMaint' } } `
    -Description 'MuseOps maintenance: named, owner-approved maintenance functions only'
  if (-not (Test-PSSessionConfigurationFile -Path $pssc)) { throw 'session configuration file is not valid' }
  if (-not $TestMode) {
    $winrm = Get-Service WinRM
    if ($winrm.Status -ne 'Running' -or -not (Get-ChildItem WSMan:\localhost\Listener -ErrorAction SilentlyContinue)) {
      $rec.winrm_prior_start = [string]$winrm.StartType; Save-Record $rec # recorded BEFORE the change, so undo restores it
      Enable-PSRemoting -Force -SkipNetworkProfileCheck | Out-Null
      $rec.steps += 'winrm'; Save-Record $rec
    }
    Register-PSSessionConfiguration -Name $jeaName -Path $pssc -Force | Out-Null
  }

  # ---- 7 broker task ----
  Step "7 Task \$taskName as $user (logged on or not, at startup + every 5 min)"
  $broker = Join-Path $app 'tools\maint-runner\broker.js'
  $action = New-ScheduledTaskAction -Execute $NodeExe -Argument "`"$broker`" --cycle --config `"$policyFile`"" -WorkingDirectory $app
  $triggers = @((New-ScheduledTaskTrigger -AtStartup), (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)))
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 12) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
  if (-not $TestMode) {
    Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Action $action -Trigger $triggers -Settings $settings -User "$env:COMPUTERNAME\$user" -Password $pwPlain -RunLevel Limited -Description 'MuseOps maintenance broker: runs approved jobs only' -Force | Out-Null
    $pwPlain = $null
    $rec.steps += 'task'; Save-Record $rec
  }

  # ---- 8 verify ----
  Step '8 Verify'
  if (-not $TestMode) {
    $t = Get-ScheduledTask -TaskName $taskName -TaskPath '\'
    $sid = (New-Object Security.Principal.NTAccount($t.Principal.UserId)).Translate([Security.Principal.SecurityIdentifier]).Value
    if ($sid -ne $brokerSid) { throw "task principal is $sid, expected $brokerSid" }
    $visible = @(Get-PSSessionCapability -ConfigurationName $jeaName -Username "$env:COMPUTERNAME\$user" | ForEach-Object { $_.Name })
    $named = 'Start-ApprovedJob', 'Stop-ApprovedJob', 'Install-WorkerRelease', 'Restart-WorkerTask', 'Register-ApprovedTask', 'Get-MaintEndpointStatus'
    $defaults = 'Clear-Host', 'Exit-PSSession', 'Get-Command', 'Get-FormatData', 'Get-Help', 'Measure-Object', 'Out-Default', 'Select-Object'
    $extra = @($visible | Where-Object { $_ -notin ($named + $defaults) })
    foreach ($n in $named) { if ($visible -notcontains $n) { throw "JEA endpoint does not expose $n" } }
    if ($extra.Count) { throw "JEA endpoint exposes more than the named functions: $($extra -join ', ')" }
    Write-Host "  JEA visible commands: $($visible -join ', ')"
    $audit = Join-Path $data 'state\logs\audit.jsonl'
    Start-ScheduledTask -TaskName $taskName -TaskPath '\'
    $deadline = (Get-Date).AddSeconds(120)
    do { Start-Sleep -Seconds 5; $ok = (Test-Path $audit) -and (Select-String -LiteralPath $audit -Pattern '"cycle-end"' -Quiet) } until ($ok -or (Get-Date) -gt $deadline)
    if (-not $ok) { throw "no completed broker cycle within 2 minutes (see $audit and the task history)" }
  }
  $rec.verified = $true; Save-Record $rec
  Write-Host ''
  Write-Host "Installed. Jobs: drop manifests into $(Join-Path $data 'jobs') or board files maint/$Machine/<id>.json." -ForegroundColor Green
  Write-Host "Acceptance: powershell -NoProfile -ExecutionPolicy Bypass -File tools\maint-runner\acceptance.ps1 -Machine $Machine -Phase Prepare"
  Done 'INSTALLED' Green 0
} catch {
  Write-Host "FAILED: $($_.Exception.Message)" -ForegroundColor Red
  $pwPlain = $null; $key = $null
  Write-Host 'Undoing every step done so far:'
  if (Undo-Setup $rec) { Done 'NOT INSTALLED (rolled back)' Yellow 1 } else { Done 'ROLLBACK INCOMPLETE (see the lines above)' Red 2 }
}
