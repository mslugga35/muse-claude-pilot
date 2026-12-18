# The limited account that runs the development worker's tests (owner decision 2026-12-13, board yklcsj). ADMIN, Windows PowerShell 5.1.
#   1. Standard local user museops-<pc>t: no admin, hidden from sign-in, no keys. Every setup removes the old
#      account and makes a new one, so nothing an earlier project left can carry over. Its random password is used once, to register its
#      task, and then dropped. The task uses S4U: Windows checks the password there but does not store it.
#   2. C:\ProgramData\MuseOps\<PC>-tests: app (code, read-only), in (the worker writes jobs), out (the test account writes results).
#   3. net-filter.ps1: no connection to this PC's services, the home network or the VPN; public IPv4 and its own test ports only.
#   4. Task MuseOps-<PC>Tests, started on demand; the worker may start it, not change it.
#   5. PROOF as the test account. Account and task are off until it passes, and off again after any failure or interruption.
# The folders this PC leaves open to every account come from the owner's local list (remediation-<PC>.json, never in this repo): the
# test account is denied each of them, like the worker, and the proof tries them all.
# Usage: -Machine PC1 [-Remove]   -Probes <file>: more paths that must be DENIED, one per line (kept on the machine only).
# -Remove deletes the task, the account and the filters. Folders (2, and the account's old profiles) are left for the owner to delete.
param([Parameter(Mandatory)][ValidateSet('PC1', 'PC2')][string]$Machine, [switch]$Remove, [string]$Probes)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -ne 5) { throw 'Run this with Windows PowerShell (powershell.exe), not pwsh.' }
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run as Administrator.' }
. (Join-Path $PSScriptRoot 'proof-lib.ps1')
. (Join-Path $PSScriptRoot 'net-filter-lib.ps1') # the [MuseNet] type and helpers; the library has no parameters (net-filter.ps1 does: never dot-source that one)
$worker = "museops-$($Machine.ToLower())"; $user = "${worker}t"; $task = "MuseOps-${Machine}Tests"
$me = $env:USERPROFILE
$base = Join-Path $env:ProgramData "MuseOps\$Machine-tests"; $app = Join-Path $base 'app'
# No other way of signing in: not over the network, at the screen or through Remote Desktop.
$denied = 'SeDenyNetworkLogonRight', 'SeDenyInteractiveLogonRight', 'SeDenyRemoteInteractiveLogonRight'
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
# Windows lets every account read a folder someone makes at the top of a drive. All of them, except Windows' own, are closed too.
function Get-OpenRoots {
  foreach ($v in [IO.DriveInfo]::GetDrives() | Where-Object { "$($_.DriveType)" -in 'Fixed', 'Removable', 'Ram' -and $_.IsReady }) {
    $root = $v.RootDirectory.FullName
    Get-ChildItem -LiteralPath $root -Directory -Force -ErrorAction SilentlyContinue | Where-Object { -not (Test-RootAllowed $_.Name $root) } | ForEach-Object FullName
  }
}
function Set-KnownDeny([string]$Sid, [switch]$Undo) {
  $trusted = @($TrustedSidsBase) + @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
  $roots = @(Get-OpenRoots | Where-Object { $(if ($Undo) { Test-WorkerDenied $_ $Sid } else { (Get-EffectiveAccessStrict $_ $Sid $trusted 'Read') -ne 'DENIED' }) })
  foreach ($p in @($closed + $roots | Select-Object -Unique)) {
    if (-not (Test-Path -LiteralPath $p)) { continue }
    if ($Undo) { Invoke-Acl @($p, '/remove:d', "*$Sid", '/Q') }
    # No deny on the owner's profile folder itself when it is closed already, for reading AND writing: the deny would be written onto
    # every file below it. Any other answer, or an error, writes the deny.
    # The proof below still has to find it closed.
    elseif ($p.TrimEnd('\') -eq $me.TrimEnd('\') -and -not @('Read', 'Write' | Where-Object { $(try { Get-EffectiveAccessStrict $p $Sid $trusted $_ } catch { 'ERROR' }) -ne 'DENIED' }).Count) { Write-Host '  profile folder: closed already, no deny written' }
    elseif (-not (Test-WorkerDenied $p $Sid)) { Invoke-Acl @($p, '/deny', $(if (Test-Path -LiteralPath $p -PathType Container) { "*${Sid}:(OI)(CI)(F)" } else { "*${Sid}:(F)" }), '/Q') }
  }
}
# Ends everything of the account: its tasks, its processes and the record of an earlier pass.
function Stop-Tester {
  if (-not (Get-LocalUser $user -ErrorAction SilentlyContinue)) { return }
  Disable-LocalUser $user
  if (Get-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction SilentlyContinue) { Disable-ScheduledTask -TaskName $task | Out-Null; Stop-ScheduledTask -TaskName $task }
  foreach ($t in Get-ScheduledTask | Where-Object { $_.Principal.UserId -and (Split-Path $_.Principal.UserId -Leaf) -in $user, $tester.SID.Value -and -not ($_.TaskName -eq $task -and $_.TaskPath -eq '\') }) { Unregister-ScheduledTask -InputObject $t -Confirm:$false; Write-Host "  removed a task the test account had made: $($t.TaskName)" }
  $left = { @(Get-Process -IncludeUserName | Where-Object { $_.UserName -like "*\$user" }) }
  for ($i = 0; $i -lt 5 -and (& $left).Count; $i++) { & $left | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 1 }
  if ((& $left).Count) { throw 'a process of the test account could not be stopped' }
  $mark = Join-Path $base 'setup\passed.txt'; if (Test-Path -LiteralPath $mark) { [IO.File]::Delete($mark) }
}
# Takes the account away with its denies and its logon right. Its old profile folder stays, for the owner to delete: project code can plant a
# link in it, and a delete with administrator rights might follow that link into the owner's files.
function Remove-Tester {
  $sid = $tester.SID.Value
  Stop-Tester
  if (Get-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $task -TaskPath '\' -Confirm:$false }
  Set-CacheDeny $sid -Undo
  Set-KnownDeny $sid -Undo
  foreach ($r in @('SeBatchLogonRight') + $denied) { try { & (Join-Path $PSScriptRoot 'logon-right.ps1') -Sid $sid -Right $r -Remove } catch { } } # throws for a right it never had
  Remove-LocalUser $user
}
$tester = Get-LocalUser $user -ErrorAction SilentlyContinue
# The filters are named by the account's SID. The SID is kept in a file so a -Remove after the account is gone still finds them.
# The file lives in an administrators-only folder: the test account can write nowhere near it (M2).
$nfDir = Join-Path $env:ProgramData "MuseOps\$Machine-netfilter"
$sidFile = Join-Path $nfDir "$user.sid"

if ($Remove) {
  # The network filters go last, and only when the account is gone.
  $errs = New-Object System.Collections.Generic.List[string]
  function Undo([string]$What, [scriptblock]$Do) { try { & $Do } catch { $errs.Add($What); Write-Host "  FAILED ${What}: $($_.Exception.Message)" -ForegroundColor Red } }
  $fsid = if ($tester) { $tester.SID.Value } elseif (Test-Path -LiteralPath $sidFile) { ([IO.File]::ReadAllText($sidFile)).Trim() } else { $null }
  if ($tester) { Undo 'remove the account' { Remove-Tester } }
  Undo 'remove the sign-in setting' { Remove-ItemProperty -Path $hideKey -Name $user -ErrorAction SilentlyContinue }
  if (-not (Get-LocalUser $user -ErrorAction SilentlyContinue)) {
    # A recorded SID that now belongs to some OTHER account is not ours to unfilter (M2).
    if ($fsid -and -not $tester -and -not (Test-MuseNetRecordedSid $fsid $user)) { $errs.Add('the saved SID belongs to another account'); Write-Host "  REFUSED: the saved SID $fsid now belongs to another account, its filters stay" -ForegroundColor Red }
    elseif ($fsid) { Undo 'remove the network filters' { [MuseNet]::Remove($fsid); if (Test-Path -LiteralPath $sidFile) { [IO.File]::Delete($sidFile) } } }
    else { Write-Host "  no account and no saved SID: its network filters cannot be named. Look with: net-filter.ps1 -Status -Account <SID>" -ForegroundColor Yellow }
  }
  if ($errs.Count) { Write-Host "NOT fully removed: $($errs -join '; '). Run -Remove again." -ForegroundColor Red; exit 1 }
  Write-Host "Removed $user, $task and the network filters. Left for you to delete: $base and its folders in $env:SystemDrive\Users"
  return
}

$wu = Get-LocalUser $worker -ErrorAction SilentlyContinue
if (-not $wu) { throw "The worker account $worker does not exist on this PC." }
$wsid = $wu.SID.Value
$passed = $false
try {
  Step "Account $user"
  if ($tester) { $oldSid = $tester.SID.Value; Remove-Tester; [MuseNet]::Remove($oldSid) } # the old account's own filters only
  $b =New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  $once = [Convert]::ToBase64String($b) + 'aA1!'; [Array]::Clear($b, 0, $b.Length)
  $pw = New-Object Security.SecureString; foreach ($c in $once.ToCharArray()) { $pw.AppendChar($c) }
  $tester = New-LocalUser -Name $user -Password $pw -Disabled -PasswordNeverExpires -UserMayNotChangePassword -AccountNeverExpires -Description 'Runs the worker tests (no keys)'
  $pw.Dispose()
  $sid = $tester.SID.Value
  # The network is closed before anything can run as this account.
  Step 'Network filters'
  Assert-MuseNetRecordDir $nfDir # refuses a reparse point, or a folder that already exists and is not owned by Administrators/SYSTEM/TrustedInstaller
  New-Item -ItemType Directory -Force -Path $nfDir | Out-Null
  Invoke-Acl @($nfDir, '/setowner', '*S-1-5-32-544', '/Q')
  Invoke-Acl @($nfDir, '/inheritance:r', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '/Q') # Administrators and SYSTEM only
  Assert-MuseNetRecordDir $nfDir -MustExist
  [IO.File]::WriteAllText($sidFile, $sid)
  Install-MuseNetAccount $sid 8900 8999 # test ports 8900-8999 (the execution account uses its own window), SMTP blocked, then read back (Verify)
  Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user -ErrorAction SilentlyContinue
  if (-not (Test-Path $hideKey)) { New-Item -Path $hideKey -Force | Out-Null }
  New-ItemProperty -Path $hideKey -Name $user -Value 0 -PropertyType DWord -Force | Out-Null
  & (Join-Path $PSScriptRoot 'logon-right.ps1') -Sid $sid
  foreach ($r in $denied) { & (Join-Path $PSScriptRoot 'logon-right.ps1') -Sid $sid -Right $r }
  Set-CacheDeny $sid
  Set-KnownDeny $sid
  Step "Folders in $base"
  foreach ($d in $base, $app, "$base\in", "$base\out", "$base\setup") { New-Item -ItemType Directory -Force -Path $d | Out-Null }
  Invoke-Acl @($base, '/inheritance:r', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', "*${sid}:(OI)(CI)RX", "*${wsid}:(RX)", '/Q')
  # Each side may fill its own folder, but not delete or replace the folder itself.
  Invoke-Acl @("$base\in", '/grant', "*${wsid}:(RX,WD,AD)", "*${wsid}:(OI)(CI)(IO)(M)", '/Q')
  Invoke-Acl @("$base\out", '/grant', "*${sid}:(RX,WD,AD)", "*${sid}:(OI)(CI)(IO)(M)", "*${wsid}:(OI)(CI)RX", '/Q')
  foreach ($f in 'run-suite.ps1', 'suite-runner.js', 'suite-job.ps1', 'suite-ports.cjs', 'suite-proof.ps1', 'proof-lib.ps1') { Copy-Item -Force (Join-Path $PSScriptRoot $f) $app }
  [IO.File]::WriteAllText((Join-Path $app 'package.json'), '{"type":"module"}')
  Step "Task $task"
  $sys = Join-Path $env:SystemRoot 'System32'
  $act = New-ScheduledTaskAction -Execute "$sys\conhost.exe" -Argument "--headless `"$sys\WindowsPowerShell\v1.0\powershell.exe`" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$app\run-suite.ps1`"" -WorkingDirectory $app
  $set = New-ScheduledTaskSettingsSet -Disable -MultipleInstances Queue -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 60) -Hidden
  $who = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$user" -LogonType S4U -RunLevel Limited
  $xml = New-ScheduledTask -Action $act -Settings $set -Principal $who -Description 'Runs the development worker tests. No keys, no AI.' | Export-ScheduledTask
  $svc = New-Object -ComObject Schedule.Service; $svc.Connect()
  # Windows refuses to register an S4U task for another account without its password, and for a disabled account (measured 2026-12-13).
  # The account is on for this one call, with nothing to run: the task itself is registered switched off.
  Enable-LocalUser $user
  try { $svc.GetFolder('\').RegisterTask($task, $xml, 6, "$env:COMPUTERNAME\$user", $once, 2) | Out-Null } finally { $once = $null; Disable-LocalUser $user }
  $svc.GetFolder('\').GetTask($task).SetSecurityDescriptor("D:P(A;;FA;;;BA)(A;;FA;;;SY)(A;;GRGX;;;$wsid)(A;;GR;;;$sid)", 0x10)

  Step 'Proof (as the test account)'
  $list = New-Object System.Collections.Generic.List[string]
  $dirs = { param($p) Get-ChildItem -LiteralPath $p -Directory -Force -ErrorAction SilentlyContinue | ForEach-Object FullName }
  foreach ($d in @($me) + @(& $dirs $me) + @(& $dirs "$me\AppData\Local") + @(& $dirs "$me\AppData\Roaming")) { $list.Add($d) }
  foreach ($d in & $dirs (Join-Path $env:SystemDrive 'Users')) { $n = Split-Path $d -Leaf; if ($n -notin $SharedProfileNames -and $d -ine $me -and $n -notmatch "^$user(\.|$)") { $list.Add($d) } }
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
  foreach ($f in $files) { if ($f -and (Test-Path -LiteralPath $f -PathType Leaf)) { $list.Add("file|$f"); $list.Add("write|$f") } }
  foreach ($f in @(Get-ShaderCacheFiles $me | Select-Object -First 5)) { $list.Add("file|$f"); $list.Add("write|$f") }
  if ($Probes) { foreach ($l in [IO.File]::ReadAllLines($Probes)) { if ($l) { if (-not (Test-Path -LiteralPath ($l -replace '^(file|write)\|', ''))) { throw 'a path in -Probes does not exist' }; $list.Add($l) } } }
  # Every port anything listens on right now, at every address of this PC it answers on.
  $own = @(Get-NetIPAddress | Where-Object { "$($_.AddressState)" -eq 'Preferred' } | ForEach-Object IPAddress)
  foreach ($c in Get-NetTCPConnection -State Listen) {
    $addr = if ($c.LocalAddress -eq '0.0.0.0') { $own | Where-Object { $_ -notmatch ':' } } elseif ($c.LocalAddress -eq '::') { $own } else { $c.LocalAddress }
    foreach ($a in $addr) { $list.Add("port|$a|$($c.LocalPort)") }
  }
  # Closed whether or not anything listens there: routers, the VPN's and cloud machines' service addresses, the public IPv6 internet.
  foreach ($g in @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | ForEach-Object NextHop | Where-Object { $_ -ne '0.0.0.0' }) + '10.1.2.3', '172.16.1.1', '192.168.0.1', '100.100.100.100') { $list.Add("port|$g|80") }
  if (Get-NetRoute -DestinationPrefix '::/0' -ErrorAction SilentlyContinue) { $list.Add('port|2606:4700:4700::1111|443') } # without an IPv6 route Windows never gets as far as the filter
  $list.Add('port|127.0.0.1|8899'); $list.Add('port|127.0.0.1|9000')
  # UDP has no connection to refuse, so what counts is whether anything arrives: a listener here, first tried from this side.
  $udp = New-Object Net.Sockets.UdpClient (New-Object Net.IPEndPoint ([Net.IPAddress]::Loopback, 0)); $udpPort = $udp.Client.LocalEndPoint.Port
  $try = New-Object Net.Sockets.UdpClient; [void]$try.Send([byte[]](1), 1, '127.0.0.1', $udpPort); $try.Close(); Start-Sleep -Milliseconds 300
  $from = New-Object Net.IPEndPoint ([Net.IPAddress]::Any, 0); if ($udp.Available) { [void]$udp.Receive([ref]$from) } else { throw 'the UDP check does not work on this PC' }
  $list.Add("udp|127.0.0.1|$udpPort")
  # The same messages to one of its own test ports must arrive: without that, silence would prove nothing.
  $udpOwn = New-Object Net.Sockets.UdpClient (New-Object Net.IPEndPoint ([Net.IPAddress]::Loopback, 8950)); $list.Add('udp|127.0.0.1|8950')
  # Likewise one folder it may read, through file sharing.
  $shareOpen = "share|\\127.0.0.1\$($app.Substring(0, 1))`$$($app.Substring(2))"; $list.Add($shareOpen)
  # Windows opens its own drive shares (C$...) to every local account, but with that account's own rights: private folders must stay closed
  # through them. Any share the owner made must be closed as a whole.
  foreach ($h in '127.0.0.1', 'localhost', $env:COMPUTERNAME) {
    foreach ($s in Get-SmbShare | Where-Object { $_.Path }) {
      if (-not $s.Special) { $list.Add("share|\\$h\$($s.Name)") }
      elseif ($s.Name -match '^[A-Z]\$$') { foreach ($p in @($me, "$me\.ssh", "$env:ProgramData\MuseOps\$Machine") + $closed + @(Get-OpenRoots)) { if ($p -like "$($s.Path)*" -and (Test-Path -LiteralPath $p -PathType Container)) { $list.Add("share|\\$h\$($s.Name)\$($p.Substring($s.Path.Length))") } } }
    }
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
  $bad = @(foreach ($w in $want) { if (-not $got.Contains($(if ($w.StartsWith('udp|')) { "SENT $w" } elseif ($w.StartsWith('port|')) { "BLOCKED $w" } elseif ($w -eq $shareOpen) { "OPEN $w" } else { "DENIED $w" }))) { "not closed: $w" } }) +
    @(if (-not @($got | Where-Object { $_ -ieq "WHOAMI $env:COMPUTERNAME\$user" }).Count) { "missing: WHOAMI $env:COMPUTERNAME\$user" }) +  # Windows may spell the PC name in other case than COMPUTERNAME
    @(foreach ($w in 'ADMIN-NO', 'WRITE-DENIED app', 'WRITE-DENIED in', 'WRITE-DENIED setup', 'WRITE-DENIED .', 'OUT-OK', 'OWN-OK', 'NODE-OK', 'REGISTRY-OK', 'TESTPORT-OK', 'TASK-LOCKED', 'BITS-REFUSED', 'CREDENTIALS-NONE', 'ENV-KEYS-NONE', 'PROOF-END') { if (-not $got.Contains($w)) { "missing: $w" } })
  if ($udp.Available) { $bad += 'UDP from the test account reached a service on this PC' }; $udp.Close()
  if (-not $udpOwn.Available) { $bad += 'the UDP check proved nothing: its control message did not arrive' }; $udpOwn.Close()
  foreach ($pv in [MuseNet]::Verify($sid, [MuseNet]::Plan(8900, 8999, $null, $null))) { $bad += "network filters: $pv" }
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
