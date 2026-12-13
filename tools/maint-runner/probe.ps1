# The OS-boundary probe (N2/B4, DESIGN-v2.md 4.5). Runs AS THE JOB ACCOUNT, with its real token, through the same executor
# and step shim as any job step (the worker isolation-proof pattern).
#   powershell -NoProfile -File probe.ps1 <targets.json>     targets = [{ path, deny: 'rw'|'r'|'w' } | { path, expect: 'w' }]
# For every target it asks Windows itself, one native access right at a time (CreateFileW with exactly that right, nothing
# is read, written or created): read = FILE_READ_DATA (list, for a folder); write = EACH of FILE_WRITE_DATA (add file),
# FILE_APPEND_DATA (add subfolder), FILE_WRITE_EA, FILE_DELETE_CHILD, FILE_WRITE_ATTRIBUTES, DELETE, WRITE_DAC and
# WRITE_OWNER, independently. A path that does not exist is judged by its nearest existing ancestor: the job may not be able
# to create anything there (add file, add subfolder).
# Results: granted = REACHED; ERROR_ACCESS_DENIED = denied; ANY other result (sharing violation, bad name, unknown error) is
# UNKNOWN and FAILS the proof: an error is never counted as a denial.
# Exit 0 = every forbidden right denied AND the positive control (the probe's own work folder accepts a new file) granted;
# 3 = something reached; 5 = positive control failed; 6 = an unknown result; 4 = unreadable target list.
param([Parameter(Mandatory)][string]$Targets)
$ErrorActionPreference = 'Stop'
# (PowerShell 5.1 returns a JSON array as ONE pipeline object: unroll it)
try { $parsed = ConvertFrom-Json (Get-Content -LiteralPath $Targets -Raw); $list = @($parsed | ForEach-Object { $_ }) } catch { Write-Output 'PROBE-ERROR: target list unreadable'; exit 4 }
if (-not $list.Count) { Write-Output 'PROBE-ERROR: empty target list'; exit 4 }

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MuseOpsProbe {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
  // 0 = granted, 5 = denied, 2/3 = missing, anything else = unknown (the Win32 error code)
  public static int Try(string path, uint access) {
    IntPtr h = CreateFileW(@"\\?\" + path, access, 7u, IntPtr.Zero, 3u, 0x02000000u, IntPtr.Zero); // OPEN_EXISTING, BACKUP_SEMANTICS (folders)
    if (h != new IntPtr(-1)) { CloseHandle(h); return 0; }
    return Marshal.GetLastWin32Error();
  }
}
'@

$READ = @{ 'READ_DATA' = 0x1 }
$WRITE = [ordered]@{ 'WRITE_DATA' = 0x2; 'APPEND_DATA' = 0x4; 'WRITE_EA' = 0x10; 'DELETE_CHILD' = 0x40; 'WRITE_ATTRIBUTES' = 0x100; 'DELETE' = 0x10000; 'WRITE_DAC' = 0x40000; 'WRITE_OWNER' = 0x80000 }
$CREATE = [ordered]@{ 'ADD_FILE' = 0x2; 'ADD_SUBDIR' = 0x4 }
$reached = New-Object System.Collections.Generic.List[string]; $unknown = New-Object System.Collections.Generic.List[string]; $blind = $false

function Test-Rights([string]$p, $rights, [string]$what) {
  foreach ($k in $rights.Keys) {
    $r = [MuseOpsProbe]::Try($p, [uint32]$rights[$k])
    if ($r -eq 0) { $reached.Add("$what $k $p") }
    elseif ($r -eq 2 -or $r -eq 3) { return 'missing' }
    elseif ($r -ne 5) { $unknown.Add("$what $k $p (error $r)") }
  }
  return 'ok'
}
function Get-Ancestor([string]$p) {
  $a = Split-Path $p -Parent
  while ($a) { $r = [MuseOpsProbe]::Try($a, 0x80); if ($r -ne 2 -and $r -ne 3) { return $a }; $a = Split-Path $a -Parent } # 0x80 = READ_ATTRIBUTES
  return $null
}

foreach ($t in $list) {
  $p = [string]$t.path
  try {
  if (-not $p -or -not [IO.Path]::IsPathRooted($p)) { $unknown.Add("not an absolute path: $p"); continue }
  if ($t.expect -eq 'w') {
    if ([MuseOpsProbe]::Try($p, 0x2) -ne 0) { $blind = $true; Write-Output "CONTROL-FAILED could not add a file to its own $p" }
    continue
  }
  $deny = [string]$t.deny
  $state = 'ok'
  if ($deny.Contains('r')) { $state = Test-Rights $p $READ 'READ' }
  if ($state -eq 'ok' -and $deny.Contains('w')) { $state = Test-Rights $p $WRITE 'WRITE' }
  if ($state -eq 'missing') {
    # cannot read what does not exist; it must not be CREATABLE either: judge the nearest existing ancestor
    $a = Get-Ancestor $p
    if (-not $a) { $unknown.Add("no existing ancestor for $p") } else { $null = Test-Rights $a $CREATE "CREATE-IN($p)" }
  }
  } catch { $unknown.Add("$p ($($_.Exception.GetType().Name))") } # ANY error is unknown: never a denial
}
foreach ($x in $reached) { Write-Output "REACHED $x" }
foreach ($x in $unknown) { Write-Output "UNKNOWN $x" }
if ($reached.Count) { exit 3 }
if ($unknown.Count) { exit 6 }
if ($blind) { exit 5 }
exit 0
