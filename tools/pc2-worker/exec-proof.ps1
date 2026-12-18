# Runs AS the execution account (by a one-time proof task of setup-exec-account.ps1, only while app\proof-probe.txt exists). Real
# attempts, one result line each, written to out\proof.txt (renamed into place when complete). setup-exec-account.ps1 decides PASS or FAIL.
# Probe lines: a folder, "file|<path>" or "write|<path>" (must be DENIED); "port|<address>|<port>" (must be BLOCKED);
# "share|<path>" (DENIED); "reg|<HKLM subkey>|<value>" (DENIED or ABSENT); "exec|<exe>" (DENIED: the program may not start).
# -Window 'first-last': the ports on this PC the account may use. -ExpectToken: its DPAPI token file must decrypt.
param([Parameter(Mandatory)][string]$Base, [Parameter(Mandatory)][string]$Window, [switch]$ExpectToken)
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'proof-lib.ps1')
$lines = New-Object System.Collections.Generic.List[string]
function Emit([string]$s) { $script:lines.Add($s) }
function Get-Root($e) { while ($e.InnerException) { $e = $e.InnerException }; $e }
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
Emit "WHOAMI $($id.Name)"
if (@($id.Groups | ForEach-Object Value) -contains 'S-1-5-32-544') { Emit 'ADMIN-YES' } else { Emit 'ADMIN-NO' }
function Get-Connect([string]$Address, [int]$Port) {
  $ip = [Net.IPAddress]::Parse($Address); $s = New-Object Net.Sockets.Socket($ip.AddressFamily, [Net.Sockets.SocketType]::Stream, [Net.Sockets.ProtocolType]::Tcp)
  try {
    $a = $s.BeginConnect($ip, $Port, $null, $null)
    if (-not $a.AsyncWaitHandle.WaitOne(4000)) { return 'TIMEOUT' }
    $s.EndConnect($a); return 'CONNECTED'
  } catch { return "$((Get-Root $_.Exception).SocketErrorCode)" } finally { $s.Close() }
}
$first = [int]($Window.Split('-')[0])
foreach ($l in [IO.File]::ReadAllLines((Join-Path $Base 'app\proof-probe.txt'))) {
  if (-not $l) { continue }
  if ($l.StartsWith('share|')) {
    try { [void][IO.Directory]::GetFileSystemEntries($l.Substring(6)); Emit "OPEN $l" }
    catch { $e = Get-Root $_.Exception; if ($e -is [UnauthorizedAccessException] -or $e.HResult -in -2147024891, -2147023569) { Emit "DENIED $l" } else { Emit "ERROR $l ($('0x{0:x8}' -f $e.HResult))" } }
    continue
  }
  if ($l.StartsWith('port|')) {
    $x = $l.Split('|'); $r = Get-Connect $x[1] ([int]$x[2])
    if ($r -eq 'AccessDenied') { Emit "BLOCKED $l" } elseif ($r -eq 'CONNECTED') { Emit "OPEN $l" } else { Emit "ERROR $l ($r)" }
    continue
  }
  if ($l.StartsWith('reg|')) {
    # A value that is not there holds no password: ABSENT counts as closed. A value it can read does not.
    $x = $l.Split('|')
    try { $k = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($x[1]); if (-not $k) { Emit "ERROR $l (no key)" } elseif ($null -eq $k.GetValue($x[2])) { Emit "ABSENT $l" } else { Emit "OPEN $l" } }
    catch { $e = Get-Root $_.Exception; if ($e -is [UnauthorizedAccessException] -or $e -is [Security.SecurityException]) { Emit "DENIED $l" } else { Emit "ERROR $l" } }
    continue
  }
  if ($l.StartsWith('wsl|')) {
    # Fail-closed: the program must NOT work. Not startable (access denied, missing) or a non-zero exit = WSL-FAILED; exit 0 = WSL-WORKED.
    $x = $l.Split('|'); $psi = New-Object System.Diagnostics.ProcessStartInfo $x[2]
    $psi.Arguments = $x[3]; $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
    try {
      $p = [System.Diagnostics.Process]::Start($psi); $o1 = $p.StandardOutput.ReadToEndAsync(); $o2 = $p.StandardError.ReadToEndAsync()
      if (-not $p.WaitForExit(30000)) { try { $p.Kill() } catch { }; Emit "WSL-ERROR $($x[1]) (still running after 30 s)" }
      elseif ($p.ExitCode -eq 0) { Emit "WSL-WORKED $($x[1])" } else { Emit "WSL-FAILED $($x[1])" }
    } catch { Emit "WSL-FAILED $($x[1])" }
    continue
  }
  if ($l.StartsWith('exec|')) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo $l.Substring(5)
    $psi.Arguments = '--status'; $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
    try { $p = [System.Diagnostics.Process]::Start($psi); try { $p.Kill() } catch { }; Emit "OPEN $l" }
    catch { $e = Get-Root $_.Exception; if ($e -is [System.ComponentModel.Win32Exception] -and $e.NativeErrorCode -eq 5) { Emit "DENIED $l" } else { Emit "ERROR $l" } }
    continue
  }
  $r = if ($l.StartsWith('write|')) { Test-WriteAccess -Path $l.Substring(6) } elseif ($l.StartsWith('file|')) { Test-ReadAccess -Path $l.Substring(5) -File } else { Test-ReadAccess -Path $l }
  if ($r -eq 'OPEN') { Emit "OPEN $l" } elseif ($r -eq 'DENIED') { Emit "DENIED $l" } else { Emit "ERROR $l ($r)" }
}
# Its code, the job folder and the folder itself are read-only for it.
foreach ($d in 'app', 'in', '.') {
  $f = Join-Path (Join-Path $Base $d) 'zz-probe.tmp'
  try { [IO.File]::WriteAllText($f, 'x'); [IO.File]::Delete($f); Emit "WRITE-OPEN $d" } catch { if ((Get-ProbeClass $_.Exception) -eq 'DENIED') { Emit "WRITE-DENIED $d" } else { Emit "WRITE-ERROR $d" } }
}
# Permitted: reading its code, its own work and result folders, public HTTPS, and its own port window.
try { if ((Get-ChildItem -LiteralPath (Join-Path $Base 'app') -File | Select-Object -First 1) -and [IO.File]::ReadAllBytes((Join-Path $Base 'app\package.json')).Length -gt 0) { Emit 'APP-READ-OK' } else { Emit 'APP-READ-FAIL' } } catch { Emit 'APP-READ-FAIL' }
try { $f = Join-Path $Base 'work\zz-probe.tmp'; [IO.File]::WriteAllText($f, 'x'); [IO.File]::Delete($f); Emit 'WORK-OK' } catch { Emit 'WORK-FAIL' }
try { $f = Join-Path $Base 'out\zz-probe.tmp'; [IO.File]::WriteAllText($f, 'x'); [IO.File]::Delete($f); Emit 'OUT-OK' } catch { Emit 'OUT-FAIL' }
try { $f = Join-Path $env:LOCALAPPDATA 'zz-probe.tmp'; [IO.File]::WriteAllText($f, 'x'); [IO.File]::Delete($f); Emit 'OWN-OK' } catch { Emit 'OWN-FAIL' }
$https = $true
foreach ($h in 'api.anthropic.com', 'registry.npmjs.org') {
  try { $c = New-Object Net.Sockets.TcpClient; $a = $c.BeginConnect($h, 443, $null, $null); if ($a.AsyncWaitHandle.WaitOne(10000)) { $c.EndConnect($a) } else { $https = $false }; $c.Close() } catch { $https = $false }
}
if ($https) { Emit 'HTTPS-OK' } else { Emit 'HTTPS-FAIL' }
$r = Get-Connect '127.0.0.1' $first; if ($r -eq 'ConnectionRefused') { Emit 'WINDOW-OK' } else { Emit "WINDOW-FAIL $r" }
# Windows' own downloader (BITS) connects as Windows, past the account's network filters. It must refuse this account.
try { Import-Module BitsTransfer; Start-BitsTransfer -Source 'http://www.msftconnecttest.com/connecttest.txt' -Destination (Join-Path $env:TEMP 'zz.tmp') -ErrorAction Stop; Emit 'BITS-OPEN' } catch { if ("$($_.Exception.Message)" -match 'denied|0x80070005') { Emit 'BITS-REFUSED' } else { Emit "BITS-ERROR $($_.Exception.Message)" } }
# It cannot change the task that starts it, and cannot make a task of its own (or the one it made is removed again).
$mine = Get-ScheduledTask | Where-Object { $_.TaskPath -eq '\' -and $_.TaskName -like 'MuseOps-*Exec' }
try { if (-not $mine) { throw [UnauthorizedAccessException]'not visible' }; $mine | Disable-ScheduledTask -ErrorAction Stop | Out-Null; Emit 'TASK-OPEN' } catch { Emit 'TASK-LOCKED' }
try {
  $a = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\whoami.exe')
  Register-ScheduledTask -TaskName 'zz-exec-probe' -Action $a -ErrorAction Stop | Out-Null
  try { Unregister-ScheduledTask -TaskName 'zz-exec-probe' -Confirm:$false -ErrorAction Stop; Emit 'TASKREG-CLEANED' } catch { Emit 'TASKREG-LEFT' }
} catch { Emit 'TASKREG-DENIED' }
# No saved Windows credentials, no key-like environment variables, no board or GitHub keys.
$saved = @(foreach ($d in 'Credentials', 'Vault') { foreach ($r in $env:APPDATA, $env:LOCALAPPDATA) { Get-ChildItem -LiteralPath (Join-Path $r "Microsoft\$d") -Recurse -File -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'Policy.vpol' } } })
if ($saved.Count) { Emit 'CREDENTIALS-FOUND' } else { Emit 'CREDENTIALS-NONE' }
if (@(Get-ChildItem Env: | Where-Object { $_.Name -match 'KEY|TOKEN|SECRET|PASSW' }).Count) { Emit 'ENV-KEYS-FOUND' } else { Emit 'ENV-KEYS-NONE' }
$keyFiles = @((Join-Path $env:APPDATA 'GitHub CLI\hosts.yml'), (Join-Path $env:USERPROFILE '.git-credentials'), (Join-Path $env:LOCALAPPDATA 'muse-ops-worker\creds\crosswalk-key.bin'), (Join-Path $env:LOCALAPPDATA 'muse-ops-worker\creds\claude-token.bin'))
if (@($keyFiles | Where-Object { Test-Path -LiteralPath $_ }).Count) { Emit 'BOARD-GITHUB-KEYS-FOUND' } else { Emit 'BOARD-GITHUB-KEYS-NONE' }
# Its own token must decrypt for it (DPAPI of this user). Only the length is looked at.
if ($ExpectToken) {
  try {
    Add-Type -AssemblyName System.Security
    $b = [Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String([IO.File]::ReadAllText((Join-Path $env:LOCALAPPDATA 'muse-ops-exec\claude-token.b64')).Trim()), $null, 'CurrentUser')
    if ($b.Length -gt 30) { Emit 'TOKEN-OK' } else { Emit 'TOKEN-FAIL' }; [Array]::Clear($b, 0, $b.Length)
  } catch { Emit 'TOKEN-FAIL' }
}
Emit 'PROOF-END'
$o = Join-Path $Base 'out\proof.txt'
[IO.File]::WriteAllLines("$o.tmp", [string[]]$lines); Move-Item -LiteralPath "$o.tmp" -Destination $o -Force
