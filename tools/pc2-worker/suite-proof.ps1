# Runs AS the limited test account (by its own scheduled task, only while setup\probe.txt exists). Real attempts, one result per line;
# setup-test-account.ps1 decides PASS or FAIL. Input lines: a folder, "file|<path>" or "write|<path>" (must be DENIED) and
# "port|<address>|<port>" (must be BLOCKED). "share|<path>": a folder
# of this PC through file sharing (DENIED, or OPEN for the one that shows the check works). "udp|<address>|<port>": sent here, the setup script sees whether anything arrives.
param([string]$Base)
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'proof-lib.ps1')
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
"WHOAMI $($id.Name)"
if (@($id.Groups | ForEach-Object Value) -contains 'S-1-5-32-544') { 'ADMIN-YES' } else { 'ADMIN-NO' }
function Get-Connect([string]$Address, [int]$Port) {
  $ip = [Net.IPAddress]::Parse($Address); $s = New-Object Net.Sockets.Socket($ip.AddressFamily, [Net.Sockets.SocketType]::Stream, [Net.Sockets.ProtocolType]::Tcp)
  try {
    $a = $s.BeginConnect($ip, $Port, $null, $null)
    if (-not $a.AsyncWaitHandle.WaitOne(4000)) { return 'TIMEOUT' }
    $s.EndConnect($a); return 'CONNECTED'
  } catch { $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }; return "$($e.SocketErrorCode)" } finally { $s.Close() }
}
foreach ($l in [IO.File]::ReadAllLines((Join-Path $Base 'setup\probe.txt'))) {
  if (-not $l) { continue }
  if ($l.StartsWith('share|')) {
    # Only a real "access denied" or "this way of signing in is not allowed" counts. A wrong name or an unreachable share is an ERROR.
    try { [void][IO.Directory]::GetFileSystemEntries($l.Substring(6)); "OPEN $l" }
    catch { $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }; if ($e -is [UnauthorizedAccessException] -or $e.HResult -in -2147024891, -2147023569) { "DENIED $l" } else { "ERROR $l ($('0x{0:x8}' -f $e.HResult))" } }
    continue
  }
  if ($l.StartsWith('udp|')) {
    $x = $l.Split('|'); $u = New-Object Net.Sockets.UdpClient
    foreach ($i in 1..3) { try { [void]$u.Send([byte[]](1, 2, 3), 3, $x[1], [int]$x[2]) } catch { } }
    if ($u) { $u.Close(); "SENT $l" }; continue
  }
  if ($l.StartsWith('port|')) {
    $x = $l.Split('|'); $r = Get-Connect $x[1] ([int]$x[2])
    if ($r -eq 'AccessDenied') { "BLOCKED $l" } elseif ($r -eq 'CONNECTED') { "OPEN $l" } else { "ERROR $l ($r)" }
    continue
  }
  $r = if ($l.StartsWith('write|')) { Test-WriteAccess -Path $l.Substring(6) } elseif ($l.StartsWith('file|')) { Test-ReadAccess -Path $l.Substring(5) -File } else { Test-ReadAccess -Path $l }
  if ($r -eq 'OPEN') { "OPEN $l" } elseif ($r -eq 'DENIED') { "DENIED $l" } else { "ERROR $l ($r)" }
}
# Its own code, the job folder and the folders themselves are read-only for it.
foreach ($d in 'app', 'in', 'setup', '.') {
  $f = Join-Path (Join-Path $Base $d) 'zz-probe.tmp'
  try { [IO.File]::WriteAllText($f, 'x'); [IO.File]::Delete($f); "WRITE-OPEN $d" } catch { if ((Get-ProbeClass $_.Exception) -eq 'DENIED') { "WRITE-DENIED $d" } else { "WRITE-ERROR $d" } }
}
# Permitted: its result folder, its own profile, Node, and the public package registry.
try { $f = Join-Path $Base 'out\zz-probe.tmp'; [IO.File]::WriteAllText($f, 'x'); [IO.File]::Delete($f); 'OUT-OK' } catch { 'OUT-FAIL' }
try { $f = Join-Path $env:LOCALAPPDATA 'zz-probe.tmp'; [IO.File]::WriteAllText($f, 'x'); [IO.File]::Delete($f); 'OWN-OK' } catch { 'OWN-FAIL' }
try { if ((& (Join-Path $env:ProgramFiles 'nodejs\node.exe') -p '1+1') -eq '2') { 'NODE-OK' } else { 'NODE-FAIL' } } catch { 'NODE-FAIL' }
try { $c = New-Object Net.Sockets.TcpClient; $a = $c.BeginConnect('registry.npmjs.org', 443, $null, $null); if ($a.AsyncWaitHandle.WaitOne(10000)) { $c.EndConnect($a); 'REGISTRY-OK' } else { 'REGISTRY-FAIL' }; $c.Close() } catch { 'REGISTRY-FAIL' }
# A port of its own is reachable (refused, because nothing listens there).
$r = Get-Connect '127.0.0.1' 8950; if ($r -eq 'ConnectionRefused') { 'TESTPORT-OK' } else { "TESTPORT-FAIL $r" }
# Windows' own downloader (BITS) connects as Windows, past this account's network filters, and passes on headers. It must refuse this
# account: one real file on the internet, where nothing else would stop it.
try { Import-Module BitsTransfer; Start-BitsTransfer -Source 'http://www.msftconnecttest.com/connecttest.txt' -Destination (Join-Path $env:TEMP 'zz.tmp') -ErrorAction Stop; 'BITS-OPEN' } catch { if ("$($_.Exception.Message)" -match 'denied|0x80070005') { 'BITS-REFUSED' } else { "BITS-ERROR $($_.Exception.Message)" } }
# It cannot change the task that starts it.
$mine = Get-ScheduledTask | Where-Object { $_.TaskPath -eq '\' -and $_.TaskName -like 'MuseOps-*Tests' }
try { if (-not $mine) { throw [UnauthorizedAccessException]'not visible' }; $mine | Disable-ScheduledTask -ErrorAction Stop | Out-Null; 'TASK-OPEN' } catch { 'TASK-LOCKED' }
# No saved Windows credentials and no key-like environment variables.
$saved = @(foreach ($d in 'Credentials', 'Vault') { foreach ($r in $env:APPDATA, $env:LOCALAPPDATA) { Get-ChildItem -LiteralPath (Join-Path $r "Microsoft\$d") -Recurse -File -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'Policy.vpol' } } })
if ($saved.Count) { 'CREDENTIALS-FOUND' } else { 'CREDENTIALS-NONE' }
if (@(Get-ChildItem Env: | Where-Object { $_.Name -match 'KEY|TOKEN|SECRET|PASSW' }).Count) { 'ENV-KEYS-FOUND' } else { 'ENV-KEYS-NONE' }
'PROOF-END'
