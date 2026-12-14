# The limited account that runs the development worker's tests (owner decision 2026-12-13, board yklcsj). ADMIN, Windows PowerShell 5.1.
#   1. Standard local user museops-<pc>t: no admin, hidden from sign-in, no keys. Its random password is made here, given to Windows
#      once and thrown away. Its task uses S4U, so no password is stored anywhere.
#   2. C:\ProgramData\MuseOps\<PC>-tests: app (code, read-only), in (the worker writes jobs), out (the test account writes results).
#   3. net-filter.ps1: no connection to this PC's services, the home network or the VPN; public IPv4 and its own test ports only.
#   4. Task MuseOps-<PC>Tests, started on demand; the worker may start it, not change it.
#   5. PROOF as the test account. Account and task are off until it passes, and off again after any failure or interruption.
# The folders this PC leaves open to every account come from the owner's local list (remediation-<PC>.json, never in this repo): the
# test account is denied each of them, like the worker, and the proof tries them all.
# Usage: -Machine PC1 [-ProofOnly | -Remove]   -Probes <file>: more paths that must be DENIED, one per line (kept on the machine only).
# -Remove deletes the task, the account and the filters. Folders (2, and the account's old profiles) are left for the owner to delete.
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
$listFile = Join-Path $env:LOCALAPPDATA "muse-ops-worker\remediation-$Machine.json"
$known = $null; try { $known = Get-Content -LiteralPath $listFile -Raw | ConvertFrom-Json } catch { }
if (-not $known) {
  if (-not $Remove) { throw "The local folder list is missing or unreadable: $listFile" }
  Write-Host "  no readable list at ${listFile}: the denies on its folders stay behind (harmless, they name an account that is gone)" -ForegroundColor Yellow
}
$closed = @(@($known.denyWorker) + @($known.denyWorkerFull) | Where-Object { $_ -and $_.path } | ForEach-Object path | Select-Object -Unique)
function Set-KnownDeny([string]$Sid, [switch]$Undo) {
  foreach ($p in $closed) {
    if (-not (Test-Path -LiteralPath $p)) { continue }
    if ($Undo) { Invoke-Acl @($p, '/remove:d', "*$Sid", '/Q') }
    elseif (-not (Test-WorkerDenied $p $Sid)) { Invoke-Acl @($p, '/deny', $(if (Test-Path -LiteralPath $p -PathType Container) { "*${Sid}:(OI)(CI)(F)" } else { "*${Sid}:(F)" }), '/Q') }
  }
}
# Nothing of this account may be running, and no task, profile or earlier pass may be left, when the proof starts: its output must come
# from our code. (An empty profile is made again at the next start.)
function Stop-Tester {
  if (-not (Get-LocalUser $user -ErrorAction SilentlyContinue)) { return }
  Disable-LocalUser $user
  if (Get-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction SilentlyContinue) { Disable-ScheduledTask -TaskName $task | Out-Null; Stop-ScheduledTask -TaskName $task }
  foreach ($t in Get-ScheduledTask | Where-Object { $_.Principal.UserId -and (Split-Path $_.Principal.UserId -Leaf) -in $user, $tester.SID.Value -and -not ($_.TaskName -eq $task -and $_.TaskPath -eq '\') }) { Unregister-ScheduledTask -InputObject $t -Confirm:$false; Write-Host "  removed a task the test account had made: $($t.TaskName)" }
  $left = { @(Get-Process -IncludeUserName | Where-Object { $_.UserName -like "*\$user" }) }
  for ($i = 0; $i -lt 5 -and (& $left).Count; $i++) { & $left | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 1 }
  if ((& $left).Count) { throw 'a process of the test account could not be stopped' }
  $mark = Join-Path $base 'setup\passed.txt'; if (Test-Path -LiteralPath $mark) { [IO.File]::Delete($mark) }
  Move-TesterProfile
}
# Sets the account's old profile aside by renaming its folder; Windows makes a new one at the next start. It is never deleted here: project
# code can plant a link in it, and a delete with administrator rights might follow that link into the owner's files.
function Move-TesterProfile {
  $sid = $tester.SID.Value
  $get = { Get-CimInstance Win32_UserProfile -Filter "SID='$sid'" }
  for ($i = 0; $i -lt 15 -and (& $get).Loaded; $i++) { Start-Sleep -Seconds 2 }
  $prof = & $get; if (-not $prof) { return }
  if ($prof.Loaded) { throw 'the profile of the test account is still in use' }
  $users = Join-Path $env:SystemDrive 'Users'; $path = "$($prof.LocalPath)"
  if ($path -notin (Join-Path $users $user), (Join-Path $users "$user.$env:COMPUTERNAME")) { throw "unexpected profile folder of the test account: $path" }
  if ([IO.Directory]::Exists($path)) {
    if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) { throw 'the profile folder of the test account is a link' }
    $aside = Join-Path $users "$user.old-$(Get-Date -Format yyyyMMdd-HHmmss)"; [IO.Directory]::Move($path, $aside)
    Write-Host "  old profile set aside, left for the owner to delete: $aside"
  }
  Remove-Item -LiteralPath "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$sid" -ErrorAction Stop
}
$tester = Get-LocalUser $user -ErrorAction SilentlyContinue

if ($Remove) {
  # Every step runs on its own; the network filters go last, and only when the account is gone.
  $errs = New-Object System.Collections.Generic.List[string]
  function Undo([string]$What, [scriptblock]$Do) { try { & $Do } catch { $errs.Add($What); Write-Host "  FAILED ${What}: $($_.Exception.Message)" -ForegroundColor Red } }
  Undo 'stop the test account' { Stop-Tester }
  Undo 'remove the task' { if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $task -Confirm:$false } }
  if ($tester) {
    $sid = $tester.SID.Value
    Undo 'remove the cache denies' { Set-CacheDeny $sid -Undo }
    Undo 'remove the folder denies' { Set-KnownDeny $sid -Undo }
    Undo 'remove the logon right' { & (Join-Path $PSScriptRoot 'logon-right.ps1') -Sid $sid -Remove }
    Undo 'remove the account' { Remove-LocalUser $user }
  }
  Undo 'remove the sign-in setting' { Remove-ItemProperty -Path $hideKey -Name $user -ErrorAction SilentlyContinue }
  if (-not (Get-LocalUser $user -ErrorAction SilentlyContinue)) { Undo 'remove the network filters' { [MuseNet]::Remove() } }
  if ($errs.Count) { Write-Host "NOT fully removed: $($errs -join '; '). Run -Remove again." -ForegroundColor Red; exit 1 }
  Write-Host "Removed $user, $task and the network filters. Left for you to delete: $base and $env:SystemDrive\Users\$user.old-*"
  return
}

$wu = Get-LocalUser $worker -ErrorAction SilentlyContinue
if (-not $wu) { throw "The worker account $worker does not exist on this PC." }
$wsid = $wu.SID.Value
$passed = $false
try {
  Stop-Tester
  if (-not $ProofOnly) {
    Step "Account $user"
    if (-not $tester) {
      $b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
      $pw = New-Object Security.SecureString; foreach ($c in ([Convert]::ToBase64String($b) + 'aA1!').ToCharArray()) { $pw.AppendChar($c) }
      [Array]::Clear($b, 0, $b.Length)
      $tester = New-LocalUser -Name $user -Password $pw -Disabled -PasswordNeverExpires -UserMayNotChangePassword -AccountNeverExpires -Description 'Runs the worker tests (no keys)'
      $pw.Dispose()
    }
    $sid = $tester.SID.Value
    # The network is closed before anything can run as this account.
    Step 'Network filters'
    [MuseNet]::Install($sid)
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user -ErrorAction SilentlyContinue
    if (-not (Test-Path $hideKey)) { New-Item -Path $hideKey -Force | Out-Null }
    New-ItemProperty -Path $hideKey -Name $user -Value 0 -PropertyType DWord -Force | Out-Null
    & (Join-Path $PSScriptRoot 'logon-right.ps1') -Sid $sid
    Set-CacheDeny $sid
    Set-KnownDeny $sid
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
    Disable-ScheduledTask -TaskName $task | Out-Null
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
  # The folders known to be open to every account on this PC, read and write.
  foreach ($p in @($closed) + @(@($known.removeEveryone) | Where-Object { $_ -and $_.path } | ForEach-Object path)) {
    if (Test-Path -LiteralPath $p -PathType Leaf) { $list.Add("file|$p"); $list.Add("write|$p") }
    elseif (Test-Path -LiteralPath $p) { $list.Add($p); $e = New-Object System.Collections.Generic.List[string]; foreach ($f in Select-SampleFiles @(Get-TreeItems $p 3 $e) 3) { $list.Add("file|$f"); $list.Add("write|$f") } }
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
  # Closed whether or not anything listens there: routers, the VPN's and cloud machines' service addresses, the public IPv6 internet.
  foreach ($g in @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | ForEach-Object NextHop | Where-Object { $_ -ne '0.0.0.0' }) + '10.1.2.3', '172.16.1.1', '192.168.0.1', '100.100.100.100', '169.254.169.254') { $list.Add("port|$g|80") }
  if (Get-NetRoute -DestinationPrefix '::/0' -ErrorAction SilentlyContinue) { $list.Add('port|2606:4700:4700::1111|443') } # without an IPv6 route Windows never gets as far as the filter
  $list.Add('port|127.0.0.1|8899'); $list.Add('port|127.0.0.1|9000')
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
    @(foreach ($w in "WHOAMI $env:COMPUTERNAME\$user", 'ADMIN-NO', 'WRITE-DENIED app', 'WRITE-DENIED in', 'WRITE-DENIED setup', 'WRITE-DENIED .', 'OUT-OK', 'OWN-OK', 'NODE-OK', 'REGISTRY-OK', 'TESTPORT-OK', 'UDP-BLOCKED', 'TASK-LOCKED', 'CREDENTIALS-NONE', 'ENV-KEYS-NONE', 'PROOF-END') { if (-not $got.Contains($w)) { "missing: $w" } })
  if ([MuseNet]::Installed() -ne [MuseNet]::Count) { $bad += 'network filters missing' }
  $evDir = Join-Path $env:LOCALAPPDATA 'muse-ops-worker'; New-Item -ItemType Directory -Force -Path $evDir | Out-Null
  $ev = Join-Path $evDir "test-account-proof-$(Get-Date -Format yyyyMMdd-HHmmss).txt"; Copy-Item -LiteralPath $out $ev
  # What the task itself allows, read back from Windows: the worker may start it, nobody but administrators may change it.
  $svc2 = New-Object -ComObject Schedule.Service; $svc2.Connect(); $sd = New-Object Security.AccessControl.RawSecurityDescriptor ($svc2.GetFolder('\').GetTask($task).GetSecurityDescriptor(4))
  foreach ($ace in $sd.DiscretionaryAcl) { $s = $ace.SecurityIdentifier.Value; if ($s -notin 'S-1-5-32-544', 'S-1-5-18' -and ($ace.AccessMask -band 0x500D0116)) { $bad += "the task can be changed by $s" } }
  Write-Host "  $(@($want -notlike 'port|*').Count) paths and $(@($want -like 'port|*').Count) ports requested, $($bad.Count) problem(s). Evidence: $ev"
  if ($bad.Count) { $bad | Select-Object -First 25 | ForEach-Object { Write-Host "  FAIL $_" -ForegroundColor Red }; throw 'the proof FAILED' }
  # The runner starts no project without this file. Only administrators can write it.
  [IO.File]::WriteAllText((Join-Path $base 'setup\passed.txt'), (Get-Date -Format o))
  $passed = $true
  Write-Host 'PROOF PASSED' -ForegroundColor Green
} catch {
  Write-Host "STOPPED: $($_.Exception.Message). The test account and its task are switched off; the worker is unchanged." -ForegroundColor Red
} finally {
  # Also after Ctrl+C. The proof output names private folders: it stays only in the owner's own folder.
  if (-not $passed) { Disable-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue | Out-Null; Disable-LocalUser $user -ErrorAction SilentlyContinue }
  foreach ($f in 'out\proof.txt', 'out\proof.txt.tmp', 'setup\probe.txt') { $p = Join-Path $base $f; if (Test-Path -LiteralPath $p) { [IO.File]::Delete($p) } }
}
if (-not $passed) { exit 1 }
