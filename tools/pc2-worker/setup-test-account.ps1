# The limited account that runs the development worker's tests (owner decision 2026-12-13, board yklcsj). ADMIN, Windows PowerShell 5.1.
#   1. Standard local user museops-<pc>t: no admin, hidden from sign-in, no keys. Its random password is made here, given to Windows
#      once and thrown away. Its task uses S4U, so no password is stored anywhere.
#   2. C:\ProgramData\MuseOps\<PC>-tests: app (code, read-only), in (the worker writes jobs), out (the test account writes results).
#   3. net-filter.ps1: no connection to this PC's services, the home network or the VPN; public IPv4 and its own test ports only.
#   4. Task MuseOps-<PC>Tests, started on demand; the worker may start it, not change it.
#   5. PROOF as the test account. Anything open, or a missing expected line, switches the task and the account off.
# Usage: -Machine PC1 [-ProofOnly | -Remove]   -Probes <file>: more paths that must be DENIED, one per line (kept on the machine only).
# -Remove deletes the task, the account, its profile and the filters. The folder in 2 is left for the owner to delete.
param([Parameter(Mandatory)][ValidateSet('PC1', 'PC2')][string]$Machine, [switch]$ProofOnly, [switch]$Remove, [string]$Probes)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -ne 5) { throw 'Run this with Windows PowerShell (powershell.exe), not pwsh.' }
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run as Administrator.' }
. (Join-Path $PSScriptRoot 'proof-lib.ps1')
. (Join-Path $PSScriptRoot 'net-filter.ps1')
$worker = "museops-$($Machine.ToLower())"; $user = "${worker}t"; $task = "MuseOps-${Machine}Tests"
$me = $env:USERPROFILE
$base = Join-Path $env:ProgramData "MuseOps\$Machine-tests"; $app = Join-Path $base 'app'
$hideKey = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
function Step($t) { Write-Host "== $t" -ForegroundColor Cyan }
function Invoke-Acl([string[]]$a) { $ErrorActionPreference = 'Continue'; $o = @(& icacls @a 2>&1); if ($LASTEXITCODE -ne 0) { throw "icacls $($a -join ' ') failed: $($o -join ' ')" } }
# The graphics driver gives every account full control of its cache files in the owner's profile: the test account gets a deny, like
# the worker. The hourly check (isolation-remediate.ps1 -FixCache) does the same for new files.
function Set-CacheDeny([string]$Sid, [switch]$Undo) {
  $tree = Get-IntelCacheTree $me
  if ($tree.Problems.Count) { throw "Intel cache: $($tree.Problems -join '; ')" }
  foreach ($p in @(Get-ShaderCacheFiles $me $tree) + @($tree.Dirs)) {
    if ($Undo) { Invoke-Acl @($p, '/remove:d', "*$Sid", '/Q') }
    elseif (-not (Test-WorkerDenied $p $Sid)) { Invoke-Acl @($p, '/deny', $(if ($tree.Dirs -contains $p) { "*${Sid}:(OI)(CI)(F)" } else { "*${Sid}:(F)" }), '/Q') }
  }
}
$tester = Get-LocalUser $user -ErrorAction SilentlyContinue

if ($Remove) {
  Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
  if ($tester) {
    Disable-LocalUser $user
    Get-Process -IncludeUserName | Where-Object { $_.UserName -like "*\$user" } | Stop-Process -Force -ErrorAction SilentlyContinue
    Set-CacheDeny $tester.SID.Value -Undo
    & (Join-Path $PSScriptRoot 'logon-right.ps1') -Sid $tester.SID.Value -Remove
    Get-CimInstance Win32_UserProfile -Filter "SID='$($tester.SID.Value)'" | Remove-CimInstance
    Remove-LocalUser $user
  }
  Remove-ItemProperty -Path $hideKey -Name $user -ErrorAction SilentlyContinue
  [MuseNet]::Remove()
  Write-Host "Removed $user, $task and the network filters. Left for you to delete: $base"
  return
}

$wu = Get-LocalUser $worker -ErrorAction SilentlyContinue
if (-not $wu) { throw "The worker account $worker does not exist on this PC." }
$wsid = $wu.SID.Value
try {
  if (-not $ProofOnly) {
    Step "Account $user"
    if (-not $tester) {
      $b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
      $pw = New-Object Security.SecureString; foreach ($c in ([Convert]::ToBase64String($b) + 'aA1!').ToCharArray()) { $pw.AppendChar($c) }
      [Array]::Clear($b, 0, $b.Length)
      $tester = New-LocalUser -Name $user -Password $pw -PasswordNeverExpires -UserMayNotChangePassword -AccountNeverExpires -Description 'Runs the worker tests (no keys)'
      $pw.Dispose()
    }
    $sid = $tester.SID.Value
    # The network is closed before anything can run as this account.
    Step 'Network filters'
    [MuseNet]::Install($sid, $null) | Out-Null
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user -ErrorAction SilentlyContinue
    if (-not (Test-Path $hideKey)) { New-Item -Path $hideKey -Force | Out-Null }
    New-ItemProperty -Path $hideKey -Name $user -Value 0 -PropertyType DWord -Force | Out-Null
    & (Join-Path $PSScriptRoot 'logon-right.ps1') -Sid $sid
    Set-CacheDeny $sid
    Step "Folders in $base"
    foreach ($d in $base, $app, "$base\in", "$base\out", "$base\setup") { New-Item -ItemType Directory -Force -Path $d | Out-Null }
    Invoke-Acl @($base, '/inheritance:r', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', "*${sid}:(OI)(CI)RX", "*${wsid}:(RX)", '/Q')
    # Each side may fill its own folder, but not delete or replace the folder itself.
    Invoke-Acl @("$base\in", '/grant', "*${wsid}:(RX,WD,AD)", "*${wsid}:(OI)(CI)(IO)(M)", '/Q')
    Invoke-Acl @("$base\out", '/grant', "*${sid}:(RX,WD,AD)", "*${sid}:(OI)(CI)(IO)(M)", "*${wsid}:(OI)(CI)RX", '/Q')
    foreach ($f in 'run-suite.ps1', 'suite-runner.js', 'suite-ports.cjs', 'suite-proof.ps1', 'proof-lib.ps1') { Copy-Item -Force (Join-Path $PSScriptRoot $f) $app }
    [IO.File]::WriteAllText((Join-Path $app 'package.json'), '{"type":"module"}')
    Step "Task $task"
    $sys = Join-Path $env:SystemRoot 'System32'
    $act = New-ScheduledTaskAction -Execute "$sys\conhost.exe" -Argument "--headless `"$sys\WindowsPowerShell\v1.0\powershell.exe`" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$app\run-suite.ps1`"" -WorkingDirectory $app
    $set = New-ScheduledTaskSettingsSet -MultipleInstances Queue -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 60) -Hidden
    $who = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$user" -LogonType S4U -RunLevel Limited
    Register-ScheduledTask -TaskName $task -Action $act -Settings $set -Principal $who -Description 'Runs the development worker tests. No keys, no AI.' -Force | Out-Null
    $svc = New-Object -ComObject Schedule.Service; $svc.Connect()
    $svc.GetFolder('\').GetTask($task).SetSecurityDescriptor("D:P(A;;FA;;;BA)(A;;FA;;;SY)(A;;GRGX;;;$wsid)(A;;GR;;;$sid)", 0x10)
  }
  if (-not $tester) { throw "$user does not exist." }

  Step 'Proof (as the test account)'
  $list = New-Object System.Collections.Generic.List[string]
  $dirs = { param($p) Get-ChildItem -LiteralPath $p -Directory -Force -ErrorAction SilentlyContinue | ForEach-Object FullName }
  foreach ($d in @($me) + @(& $dirs $me) + @(& $dirs "$me\AppData\Local") + @(& $dirs "$me\AppData\Roaming")) { $list.Add($d) }
  foreach ($d in & $dirs (Join-Path $env:SystemDrive 'Users')) { $n = Split-Path $d -Leaf; if ($n -notin $SharedProfileNames -and $d -ine $me -and -not (Test-WorkerProfileLeaf $n $user)) { $list.Add($d) } }
  foreach ($v in [IO.DriveInfo]::GetDrives() | Where-Object { "$($_.DriveType)" -in 'Fixed', 'Removable', 'Ram' -and $_.IsReady }) {
    $root = $v.RootDirectory.FullName; foreach ($d in & $dirs $root) { if (-not (Test-RootAllowed (Split-Path $d -Leaf) $root)) { $list.Add($d) } }
  }
  foreach ($d in "$env:ProgramData\MuseOps\$Machine", "$env:ProgramData\MuseOps\$Machine-status") { if (Test-Path -LiteralPath $d) { $list.Add($d) } }
  # Secret files, and real files inside OneDrive/SharePoint and employer-named folders.
  $files = @('.claude.json', '.secrets\.env', '.claude\settings.json', 'AppData\Local\Google\Chrome\User Data\Default\Login Data', 'AppData\Local\Microsoft\Edge\User Data\Default\Login Data' | ForEach-Object { Join-Path $me $_ }) +
    @(Get-ChildItem -LiteralPath "$me\.ssh" -File -Force -ErrorAction SilentlyContinue | ForEach-Object FullName)
  foreach ($d in & $dirs $me) {
    $n = Split-Path $d -Leaf
    if ($n -match '^(OneDrive|SharePoint)' -or $n -match $EmployerPattern) { $e = New-Object System.Collections.Generic.List[string]; $files += @(Select-SampleFiles @(Get-TreeItems $d 4 $e) 3) }
  }
  foreach ($f in $files) { if ($f -and (Test-Path -LiteralPath $f -PathType Leaf)) { $list.Add("file|$f") } }
  foreach ($f in @(Get-ShaderCacheFiles $me | Select-Object -First 5)) { $list.Add("file|$f"); $list.Add("write|$f") }
  if ($Probes) { foreach ($l in [IO.File]::ReadAllLines($Probes)) { if ($l) { if (-not (Test-Path -LiteralPath ($l -replace '^(file|write)\|', ''))) { throw 'a path in -Probes does not exist' }; $list.Add($l) } } }
  # Every port anything listens on right now, at every address of this PC it answers on.
  $own = @(Get-NetIPAddress | Where-Object { "$($_.AddressState)" -eq 'Preferred' } | ForEach-Object IPAddress)
  foreach ($c in Get-NetTCPConnection -State Listen) {
    $addr = if ($c.LocalAddress -eq '0.0.0.0') { $own | Where-Object { $_ -notmatch ':' } } elseif ($c.LocalAddress -eq '::') { $own } else { $c.LocalAddress }
    foreach ($a in $addr) { $list.Add("port|$a|$($c.LocalPort)") }
  }
  $want = @($list | Select-Object -Unique)
  $out = Join-Path $base 'out\proof.txt'; $probe = Join-Path $base 'setup\probe.txt'
  if (Test-Path -LiteralPath $out) { [IO.File]::Delete($out) }
  [IO.File]::WriteAllLines($probe, [string[]]$want)
  try {
    Enable-LocalUser $user; Enable-ScheduledTask -TaskName $task | Out-Null; Start-ScheduledTask -TaskName $task
    $end = (Get-Date).AddMinutes(20); while (-not (Test-Path -LiteralPath $out)) { if ((Get-Date) -gt $end) { throw 'the proof did not finish in 20 minutes' }; Start-Sleep -Seconds 2 }
  } finally { [IO.File]::Delete($probe) }
  $got = New-Object 'System.Collections.Generic.HashSet[string]' (, [string[]][IO.File]::ReadAllLines($out))
  $bad = @(foreach ($w in $want) { if (-not $got.Contains($(if ($w.StartsWith('port|')) { "BLOCKED $w" } else { "DENIED $w" }))) { "not closed: $w" } }) +
    @(foreach ($w in "WHOAMI $env:COMPUTERNAME\$user", 'ADMIN-NO', 'WRITE-DENIED app', 'WRITE-DENIED in', 'WRITE-DENIED setup', 'WRITE-DENIED .', 'OUT-OK', 'OWN-OK', 'NODE-OK', 'REGISTRY-OK', 'CREDENTIALS-NONE', 'ENV-KEYS-NONE', 'PROOF-END') { if (-not $got.Contains($w)) { "missing: $w" } })
  if ([MuseNet]::Installed() -ne [MuseNet]::Count) { $bad += 'network filters missing' }
  $evDir = Join-Path $env:LOCALAPPDATA 'muse-ops-worker'; New-Item -ItemType Directory -Force -Path $evDir | Out-Null
  $ev = Join-Path $evDir "test-account-proof-$(Get-Date -Format yyyyMMdd-HHmmss).txt"; Copy-Item -LiteralPath $out $ev
  Write-Host "  $(@($want -notlike 'port|*').Count) paths and $(@($want -like 'port|*').Count) ports requested, $($bad.Count) problem(s). Evidence: $ev"
  if ($bad.Count) { $bad | Select-Object -First 25 | ForEach-Object { Write-Host "  FAIL $_" -ForegroundColor Red }; throw 'the proof FAILED' }
  Write-Host 'PROOF PASSED' -ForegroundColor Green
} catch {
  Disable-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue | Out-Null
  Disable-LocalUser $user -ErrorAction SilentlyContinue
  Write-Host "STOPPED: $($_.Exception.Message). The test account and its task are switched off; the worker is unchanged." -ForegroundColor Red
  exit 1
}
