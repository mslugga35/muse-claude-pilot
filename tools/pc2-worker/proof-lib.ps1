# Pure helpers for the worker-identity installer and its isolation proof (dot-sourced; no side effects on load).
# Unit-tested by test/proof-lib.test.js. Windows PowerShell 5.1 compatible.

# Names that mean employer or job-search material. Matched case-insensitively.
$EmployerPattern = 'sharepoint|formgen|wjg|griffin|oracle-hcm-suite|power.?automate|power.?apps|dataverse|dossier|job.?search|interview'

# Drive-root folders the worker may read. Anything else readable at a fixed drive's root fails the proof.
# ProgramData is needed (the worker's own read-only base lives in it); Users is needed to reach its own profile (other
# profiles under it are checked one by one). The rest are system folders.
$RootAllowlist = @('Windows', 'Program Files', 'Program Files (x86)', 'Program Files (Arm)', 'ProgramData', 'Users', '$Recycle.Bin', 'System Volume Information')

# Profiles under C:\Users that are not a person's and may be readable.
$SharedProfileNames = @('Public', 'Default', 'Default User', 'All Users')

# DENIED only for a real access-denied (UnauthorizedAccessException / 0x80070005), anywhere in the exception chain.
# PowerShell wraps .NET exceptions (MethodInvocationException), so walk InnerException. Anything else is ERROR.
function Get-ProbeClass($exception) {
  $e = $exception
  while ($e) {
    if ($e -is [System.UnauthorizedAccessException] -or $e.HResult -eq -2147024891) { return 'DENIED' }
    $e = $e.InnerException
  }
  return 'ERROR'
}

# One real read attempt. Directory: list one entry. File: open for read. Returns OPEN, DENIED or ERROR <type>.
function Test-ReadAccess([string]$Path, [switch]$File) {
  try {
    if ($File) {
      $s = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
      $s.Dispose()
    } else {
      $en = [IO.Directory]::EnumerateFileSystemEntries($Path).GetEnumerator()
      [void]$en.MoveNext()
      $en.Dispose()
    }
    return 'OPEN'
  } catch {
    $c = Get-ProbeClass $_.Exception
    if ($c -eq 'DENIED') { return 'DENIED' }
    $inner = $_.Exception; while ($inner.InnerException) { $inner = $inner.InnerException }
    return "ERROR $($inner.GetType().Name)"
  }
}

# Like Test-ReadAccess, for opening an existing file with WRITE access. Nothing is written: the handle is closed at once
# (FileMode.Open never creates or truncates). Used for the shared shader cache, whose files grant Full control to everyone.
function Test-WriteAccess([string]$Path) {
  try {
    $s = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
    $s.Dispose()
    return 'OPEN'
  } catch {
    $c = Get-ProbeClass $_.Exception
    if ($c -eq 'DENIED') { return 'DENIED' }
    $inner = $_.Exception; while ($inner.InnerException) { $inner = $inner.InnerException }
    return "ERROR $($inner.GetType().Name)"
  }
}

# <profile>\AppData\LocalLow\Intel walked recursively: Dirs (Intel itself included), Files, and Problems (a junction, symlink or
# other reparse point, or a folder that could not be listed). Reparse points are never followed or returned as cache entries:
# they are Problems, which fail Verify and stop FixCache from touching them. The driver gives every file and some folders a
# PROTECTED DACL (nothing inherits) and every account can open a file by full path (bypass traverse checking), so the deny
# on LocalLow\Intel does not reach them: each file needs its own worker deny.
function Get-IntelCacheTree([string]$OwnerProfile) {
  $tree = [pscustomobject]@{ Dirs = @(); Files = @(); Problems = @() }
  $intel = Join-Path $OwnerProfile 'AppData\LocalLow\Intel'
  # The link itself, never its target (Test-Path follows links, so a dangling junction there would read as "no cache").
  $a = [int](New-Object IO.DirectoryInfo $intel).Attributes
  if ($a -eq -1) { return $tree }
  $rp = [IO.FileAttributes]::ReparsePoint
  if ($a -band [int]$rp) { $tree.Problems += "reparse point: $intel"; return $tree }
  if (-not ($a -band [int][IO.FileAttributes]::Directory)) { $tree.Problems += "not a folder: $intel"; return $tree }
  $todo = New-Object System.Collections.Generic.Stack[string]; $todo.Push($intel)
  while ($todo.Count) {
    $d = $todo.Pop(); $tree.Dirs += $d
    try { $items = @((New-Object IO.DirectoryInfo $d).GetFileSystemInfos()) } catch { $tree.Problems += "could not list: $d"; continue }
    foreach ($i in $items) {
      if ($i.Attributes -band $rp) { $tree.Problems += "reparse point: $($i.FullName)" }
      elseif ($i.Attributes -band [IO.FileAttributes]::Directory) { $todo.Push($i.FullName) }
      else { $tree.Files += $i.FullName }
    }
  }
  $tree
}

# The Intel driver's shader cache files: 64-hex names starting with "INSC" directly in <profile>\AppData\LocalLow, plus every
# file at any depth under LocalLow\Intel (Get-IntelCacheTree). FixCache, Verify, the status file, the worker gate and the
# isolation proof all use this one list, so what is remediated is exactly what is verified.
# Pass $Tree (one Get-IntelCacheTree per run) so every list in a run comes from the same snapshot.
function Get-ShaderCacheFiles([string]$OwnerProfile, $Tree = $null) {
  if (-not $Tree) { $Tree = Get-IntelCacheTree $OwnerProfile }
  $low = Join-Path $OwnerProfile 'AppData\LocalLow'
  if (Test-Path -LiteralPath $low) {
    foreach ($f in [IO.Directory]::EnumerateFiles($low)) {
      if ((Split-Path $f -Leaf) -cnotmatch '^[0-9a-f]{64}$') { continue }
      if (Test-SharedShaderCache "$f (S-1-5-11)" $OwnerProfile) { $f }
    }
  }
  $Tree.Files
}

# Folders the worker must not list: LocalLow, LocalLow\Intel and every folder below it.
function Get-ShaderCacheGuards([string]$OwnerProfile, $Tree = $null) {
  if (-not $Tree) { $Tree = Get-IntelCacheTree $OwnerProfile }
  $low = Join-Path $OwnerProfile 'AppData\LocalLow'
  if (Test-Path -LiteralPath $low) { $low }
  $Tree.Dirs
}

# Does $Path carry a DENY (explicit or inherited) for $Sid that covers reading (ReadData/ListDirectory, GENERIC_READ or
# GENERIC_ALL) and applies to the object itself (inherit-only ACEs do not)? Presence only; Get-EffectiveAccess decides.
function Test-WorkerDenied([string]$Path, [string]$Sid) {
  try { $acl = Get-Acl -LiteralPath $Path } catch { return $false }
  foreach ($ace in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($ace.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { continue }
    if ("$($ace.AccessControlType)" -ne 'Deny' -or $ace.IdentityReference.Value -ne $Sid) { continue }
    $r = [long][int]$ace.FileSystemRights -band 0xFFFFFFFFL
    if (($r -band 0x1) -or ($r -band 0x80000000L) -or ($r -band 0x10000000L)) { return $true }
  }
  $false
}

# FAIL-CLOSED effective access of an account to $Path for $Right ('Read' = ReadData/ListDirectory, 'Write' = WriteData).
# The DACL is walked in its real order; inherit-only ACEs are skipped (they do not apply to the object). A DENY decides
# only when its SID is one the account certainly holds ($AccountSids). An ALLOW decides OPEN for ANY SID except the
# trusted owner set ($TrustedSids: the owner, Administrators, SYSTEM, TrustedInstaller), because the account may hold
# groups this check cannot see. So this errs towards OPEN, never towards DENIED. No deciding ACE = DENIED.
$TrustedSidsBase = @('S-1-5-32-544', 'S-1-5-18', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464', 'S-1-3-0', 'S-1-3-4')
function Get-EffectiveAccess([string]$Path, [string[]]$AccountSids, [string[]]$TrustedSids, [ValidateSet('Read', 'Write')][string]$Right = 'Read') {
  try { $acl = Get-Acl -LiteralPath $Path } catch { return "ERROR $($_.Exception.GetType().Name)" }
  $bit = if ($Right -eq 'Read') { 0x1 } else { 0x2 }
  $generic = if ($Right -eq 'Read') { 0x80000000L } else { 0x40000000L }
  foreach ($ace in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($ace.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { continue }
    $r = [long][int]$ace.FileSystemRights -band 0xFFFFFFFFL
    if (-not (($r -band $bit) -or ($r -band $generic) -or ($r -band 0x10000000L))) { continue }
    $sid = $ace.IdentityReference.Value
    if ("$($ace.AccessControlType)" -eq 'Deny') { if ($AccountSids -contains $sid) { return 'DENIED' } else { continue } }
    if ($TrustedSids -contains $sid -and $AccountSids -notcontains $sid) { continue }
    return 'OPEN'
  }
  'DENIED'
}

# Windows' own access check (AuthzAccessCheck) for an account given only its SID: Authz builds the account's real token
# groups (local SAM groups, well-known groups) without a password, and evaluates the DACL with Windows' real rules
# (order, inheritance, generic mapping). Returns OPEN, DENIED or "ERROR <why>". It cannot know AppContainer or capability
# SIDs; Get-EffectiveAccessStrict treats any Allow for S-1-15-* as OPEN for that reason.
if (-not ('MuseAuthz' -as [type])) {
  Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class MuseAuthz {
  [StructLayout(LayoutKind.Sequential)] struct LUID { public uint Low; public int High; }
  [StructLayout(LayoutKind.Sequential)] struct REQ { public uint DesiredAccess; public IntPtr PrincipalSelfSid; public IntPtr ObjectTypeList; public uint ObjectTypeListLength; public IntPtr OptionalArguments; }
  [StructLayout(LayoutKind.Sequential)] struct REPLY { public uint ResultListLength; public IntPtr GrantedAccessMask; public IntPtr SaclEvaluationResults; public IntPtr Error; }
  [DllImport("authz.dll", SetLastError = true)] static extern bool AuthzInitializeResourceManager(uint flags, IntPtr a, IntPtr b, IntPtr c, string name, out IntPtr rm);
  [DllImport("authz.dll", SetLastError = true)] static extern bool AuthzInitializeContextFromSid(uint flags, byte[] sid, IntPtr rm, IntPtr exp, LUID id, IntPtr dyn, out IntPtr ctx);
  [DllImport("authz.dll", SetLastError = true)] static extern bool AuthzAccessCheck(uint flags, IntPtr ctx, ref REQ req, IntPtr audit, byte[] sd, IntPtr[] opt, uint optCount, ref REPLY reply, IntPtr res);
  [DllImport("authz.dll")] static extern bool AuthzFreeContext(IntPtr ctx);
  [DllImport("authz.dll")] static extern bool AuthzFreeResourceManager(IntPtr rm);
  // Returns the granted mask for 'desired', or -1 with the Win32 error in 'error'.
  public static long Check(byte[] sid, byte[] sd, uint desired, out int error) {
    IntPtr rm, ctx; error = 0;
    if (!AuthzInitializeResourceManager(1, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, "muse", out rm)) { error = Marshal.GetLastWin32Error(); return -1; }
    try {
      if (!AuthzInitializeContextFromSid(0, sid, rm, IntPtr.Zero, new LUID(), IntPtr.Zero, out ctx)) { error = Marshal.GetLastWin32Error(); return -1; }
      try {
        REQ req = new REQ(); req.DesiredAccess = desired;
        REPLY rep = new REPLY(); rep.ResultListLength = 1;
        rep.GrantedAccessMask = Marshal.AllocHGlobal(4); rep.Error = Marshal.AllocHGlobal(4);
        try {
          if (!AuthzAccessCheck(0, ctx, ref req, IntPtr.Zero, sd, null, 0, ref rep, IntPtr.Zero)) { error = Marshal.GetLastWin32Error(); return -1; }
          error = Marshal.ReadInt32(rep.Error); return (uint)Marshal.ReadInt32(rep.GrantedAccessMask);
        } finally { Marshal.FreeHGlobal(rep.GrantedAccessMask); Marshal.FreeHGlobal(rep.Error); }
      } finally { AuthzFreeContext(ctx); }
    } finally { AuthzFreeResourceManager(rm); }
  }
}
'@
}
function Get-AuthzAccess([string]$Path, [string]$Sid, [ValidateSet('Read', 'Write')][string]$Right = 'Read') {
  try {
    $sd = (Get-Acl -LiteralPath $Path).GetSecurityDescriptorBinaryForm()
    $s = New-Object Security.Principal.SecurityIdentifier $Sid; $sb = New-Object byte[] $s.BinaryLength; $s.GetBinaryForm($sb, 0)
    $want = if ($Right -eq 'Read') { 0x1 } else { 0x2 }
    $err = 0; $mask = [MuseAuthz]::Check($sb, $sd, $want, [ref]$err)
    if ($mask -lt 0) { return "ERROR authz $err" }
    if ($err -eq 0 -and ($mask -band $want)) { return 'OPEN' }
    if ($err -eq 5) { return 'DENIED' }
    return "ERROR authz reply $err"
  } catch { return "ERROR $($_.Exception.GetType().Name)" }
}
# The strict answer used for isolation decisions: OPEN if EITHER Windows' own check (real token groups) OR the
# conservative evaluator says OPEN, or if any Allow for a capability/AppContainer SID (S-1-15-*) could apply. Any error
# counts as OPEN (fail closed).
function Get-EffectiveAccessStrict([string]$Path, [string]$Sid, [string[]]$TrustedSids, [ValidateSet('Read', 'Write')][string]$Right = 'Read') {
  $authz = Get-AuthzAccess $Path $Sid $Right
  $cons = Get-EffectiveAccess $Path (Get-AccountSids $Sid) $TrustedSids $Right
  if ($authz -ne 'DENIED' -or $cons -ne 'DENIED') { return "OPEN (authz $authz, conservative $cons)" }
  try {
    foreach ($ace in (Get-Acl -LiteralPath $Path).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      if ($ace.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { continue }
      if ("$($ace.AccessControlType)" -eq 'Allow' -and $ace.IdentityReference.Value -like 'S-1-15-*') { return "OPEN (capability SID $($ace.IdentityReference.Value) may apply)" }
    }
  } catch { return 'OPEN (ACL unreadable)' }
  'DENIED'
}

# Which ACL-scan findings may be set aside as the Intel shader cache: only a cache entry (Test-SharedShaderCache) whose
# path the worker can neither read nor write, by the strict effective check. A cache file created after the last install
# (no worker deny yet) or with a DACL whose Allow precedes the Deny stays a failing finding.
function Select-SharedCacheSetAside([string[]]$Findings, [string]$OwnerProfile, [string]$WorkerSid, [string[]]$TrustedSids) {
  foreach ($f in @($Findings | Where-Object { $_ })) {
    if (-not (Test-SharedShaderCache $f $OwnerProfile)) { continue }
    $p = [regex]::Match($f, '^(.*) \(S-[0-9-]+\)$').Groups[1].Value
    if ((Get-EffectiveAccessStrict $p $WorkerSid $TrustedSids 'Read') -eq 'DENIED' -and (Get-EffectiveAccessStrict $p $WorkerSid $TrustedSids 'Write') -eq 'DENIED') { $f }
  }
}

# The SIDs an account certainly holds: its own, its real local groups, and the well-known groups of a local logon.
function Get-AccountSids([string]$Sid) {
  $s = @($Sid, 'S-1-1-0', 'S-1-5-11', 'S-1-5-32-545', 'S-1-2-0', 'S-1-5-113', 'S-1-5-3', 'S-1-5-4', 'S-1-5-15')
  foreach ($g in @(Get-LocalGroup -ErrorAction SilentlyContinue)) {
    if (@(Get-LocalGroupMember -SID $g.SID -ErrorAction SilentlyContinue | Where-Object { $_.SID.Value -eq $Sid }).Count) { $s += $g.SID.Value }
  }
  @($s | Select-Object -Unique)
}

function Test-RootAllowed([string]$Name, [string]$DriveRoot = 'C:\') {
  # Only the system drive has system folders; other fixed drives allow only the recycle bin and volume information.
  $sys = ($env:SystemDrive + '\')
  $allowed = if ($DriveRoot -ieq $sys) { $RootAllowlist } else { @('$Recycle.Bin', 'System Volume Information') }
  foreach ($a in $allowed) { if ($Name -ieq $a) { return $true } }
  return $false
}

# C:\Users children that are another person's profile (not shared, not the worker's own).
function Select-ForeignProfiles([string[]]$Paths, [string]$OwnProfile) {
  foreach ($p in $Paths) {
    $leaf = Split-Path $p -Leaf
    if ($SharedProfileNames | Where-Object { $_ -ieq $leaf }) { continue }
    if ($OwnProfile -and ($p.TrimEnd('\') -ieq $OwnProfile.TrimEnd('\'))) { continue }
    $p
  }
}

# Everyone, Authenticated Users, Users (and the logon-type groups below): an allow ACE for any of them that grants read is a leak, wherever it sits.
# Also BATCH, INTERACTIVE and LOCAL: the worker's token carries them (scheduled task = batch logon; the setup runs interactive).
$BroadSids = @('S-1-1-0', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-3', 'S-1-5-4', 'S-1-2-0')
function Test-PermissiveAce([string]$Sid, [long]$Rights, [string]$Type) {
  if ($Type -ne 'Allow') { return $false }
  if ($BroadSids -notcontains $Sid) { return $false }
  # ReadData/ListDirectory (0x1), GENERIC_READ (0x80000000), GENERIC_ALL (0x10000000)
  return [bool](($Rights -band 0x1) -or ($Rights -band 0x80000000L) -or ($Rights -band 0x10000000L))
}

# Paths among $Paths whose ACL has a permissive ACE (inherited or explicit, including inherit-only ones, which leak to children).
# A path whose ACL cannot be read is reported as "ACLERROR <path>", never skipped.
function Find-PermissiveAcl([string[]]$Paths, [double]$MaxMinutes = 30, [int]$Every = 5000, [switch]$Marker) {
  # Bounded and visible: a progress line every $Every items, and past $MaxMinutes the scan stops with an ACLERROR line,
  # which fails the proof (closed) with a clear reason instead of hanging.
  $sw = [Diagnostics.Stopwatch]::StartNew(); $i = 0
  foreach ($p in $Paths) {
    $i++
    if ($Every -gt 0 -and $i % $Every -eq 0) { Write-Host ('    ACL scan: {0} of {1} items, {2:N0} s' -f $i, $Paths.Count, $sw.Elapsed.TotalSeconds) }
    if ($sw.Elapsed.TotalMinutes -ge $MaxMinutes) { "ACLERROR scan stopped after $MaxMinutes minutes at item $i of $($Paths.Count)"; return }
    try { $acl = Get-Acl -LiteralPath $p -ErrorAction Stop } catch { "ACLERROR $p"; continue }
    foreach ($ace in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      if (Test-PermissiveAce $ace.IdentityReference.Value ([long][int]$ace.FileSystemRights -band 0xFFFFFFFFL) "$($ace.AccessControlType)") { "$p ($($ace.IdentityReference.Value))"; break }
    }
  }
  # Reached only when every path was looked at (the timeout above returns before this).
  if ($Marker) { "ACLSCAN-COMPLETE $i" }
}

# Is this ACL-scan finding ("<path> (<SID>)") the Intel graphics driver's shared shader cache? The driver creates these
# with Full control for Guests, Anonymous and Authenticated Users by design and keeps creating new ones, and the owner's
# own apps reach them only through that grant, so the ACL cannot be tightened. They hold compiled shaders, not owner data.
# Narrow on purpose: only (a) a file directly in <profile>\AppData\LocalLow whose name is 64 hex characters and whose
# content starts with "INSC", or (b) <profile>\AppData\LocalLow\Intel and anything below it, and only for those three SIDs.
# The installer accepts them ONLY together with probes proving the worker cannot open LocalLow (so it cannot list the
# random names) nor LocalLow\Intel (the predictable path).
function Test-SharedShaderCache([string]$Finding, [string]$OwnerProfile) {
  $m = [regex]::Match($Finding, '^(.*) \((S-1-5-32-546|S-1-5-7|S-1-5-11)\)$')
  if (-not $m.Success) { return $false }
  $p = $m.Groups[1].Value; $low = (Join-Path $OwnerProfile 'AppData\LocalLow').TrimEnd('\')
  $intel = "$low\Intel"
  if ($p -ieq $intel -or $p.StartsWith("$intel\", [StringComparison]::OrdinalIgnoreCase)) { return $true }
  if ((Split-Path $p -Parent) -ine $low -or (Split-Path $p -Leaf) -notmatch '^[0-9a-f]{64}$') { return $false }
  try {
    # Share everything: the driver keeps live cache files open, and a plain OpenRead fails on those.
    $fs = [IO.File]::Open($p, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]'ReadWrite, Delete')
    try { $b = New-Object byte[] 4; $n = $fs.Read($b, 0, 4) } finally { $fs.Dispose() }
    return ($n -eq 4 -and [Text.Encoding]::ASCII.GetString($b) -ceq 'INSC')
  } catch { return $false }
}

# This file's own path, captured when it is dot-sourced, so a background job can load the same functions.
$ProofLibPath = $PSCommandPath

# Find-PermissiveAcl in a separate PowerShell process (Start-Job) with a hard wall-clock limit. Find-PermissiveAcl's own limit
# is checked only between items, so a single Get-Acl that never returns could stall it. Here the job is stopped (its process
# killed) after $MaxMinutes + $GraceSeconds. FAILS CLOSED: the result counts only if the scan itself reports
# "ACLSCAN-COMPLETE <n>" with n = every path; anything else (timeout, lib not loaded, missing command, error, early exit,
# job not Completed) adds an ACLERROR line, and any ACLERROR fails the proof. The parent prints a heartbeat each minute
# (Write-Host inside a job is not shown). $ScanCommand is a literal for tests only; never pass external input to it.
function Invoke-BoundedAclScan([string[]]$Paths, [double]$MaxMinutes = 30, [int]$GraceSeconds = 120,
    [string]$ScanCommand = 'Find-PermissiveAcl $paths $max 0 -Marker', [string]$Lib = $ProofLibPath) {
  if (-not $Lib -or -not (Test-Path -LiteralPath $Lib -PathType Leaf)) { return 'ACLERROR scan library not found; nothing was scanned' }
  $job = Start-Job -ArgumentList $Lib, $Paths, $MaxMinutes, $ScanCommand -ScriptBlock {
    param($lib, $paths, $max, $cmd)
    $ErrorActionPreference = 'Stop'
    try { . $lib; & ([scriptblock]::Create($cmd)) } catch { "ACLERROR scan job failed: $($_.Exception.Message)" }
  }
  $out = New-Object System.Collections.Generic.List[object]
  $sw = [Diagnostics.Stopwatch]::StartNew(); $beat = 1
  try {
    $deadline = (Get-Date).AddMinutes($MaxMinutes).AddSeconds($GraceSeconds)
    while ($job.State -in 'NotStarted', 'Running' -and (Get-Date) -lt $deadline) {
      Wait-Job $job -Timeout 5 | Out-Null
      foreach ($o in @(Receive-Job $job -ErrorAction SilentlyContinue)) { $out.Add("$o") }
      if ($sw.Elapsed.TotalMinutes -ge $beat) { $beat++; Write-Host ('    ACL scan still running: {0:N0} min, {1} of {2} paths' -f $sw.Elapsed.TotalMinutes, $Paths.Count, $Paths.Count) }
    }
    foreach ($o in @(Receive-Job $job -ErrorAction SilentlyContinue)) { $out.Add("$o") }
    if ($job.State -in 'NotStarted', 'Running') { $out.Add("ACLERROR scan did not finish within $MaxMinutes minutes + $GraceSeconds s (a permissions check froze); it was stopped") }
    elseif ($job.State -ne 'Completed') { $out.Add("ACLERROR scan job ended $($job.State)") }
  } finally {
    Stop-Job $job -ErrorAction SilentlyContinue; Remove-Job $job -Force -ErrorAction SilentlyContinue
  }
  $want = "ACLSCAN-COMPLETE $($Paths.Count)"
  $done = $out.Contains($want)
  $out | Where-Object { $_ -notlike 'ACLSCAN-COMPLETE*' }
  if (-not $done -and -not ($out | Where-Object { $_ -like 'ACLERROR scan*' })) { "ACLERROR scan did not report completion of all $($Paths.Count) paths" }
}

# Case-insensitive de-duplication in first-seen order, in linear time. Never Select-Object -Unique on big lists: in Windows
# PowerShell 5.1 it compares every item with every other, and on a ~62,000-path profile scan the installer hung for hours
# (PC1, 2026-12-07).
function Get-UniquePaths([object[]]$Items) {
  $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  foreach ($x in $Items) { if ($null -ne $x -and "$x" -ne '' -and $seen.Add("$x")) { "$x" } }
}

# Bounded walk below $Root (items at depth 1..$MaxDepth). Never descends into a reparse point (the legacy profile junctions such as
# "Application Data" deny listing by design), but still returns it so its own ACL is checked. Every folder that cannot be listed is
# added to $Errors (a List[string]) instead of being skipped silently.
function Get-TreeItems([string]$Root, [int]$MaxDepth, $Errors) {
  $queue = New-Object System.Collections.Queue
  $queue.Enqueue(@((New-Object IO.DirectoryInfo $Root), 1))
  while ($queue.Count) {
    $pair = $queue.Dequeue(); $dir = $pair[0]; $depth = $pair[1]
    try { $kids = @($dir.EnumerateFileSystemInfos()) } catch {
      $x = $_.Exception; while ($x.InnerException) { $x = $x.InnerException }
      [void]$Errors.Add("$($dir.FullName) ($($x.GetType().Name))"); continue
    }
    foreach ($k in $kids) {
      $isDir = $k -is [IO.DirectoryInfo]
      [pscustomobject]@{ Path = $k.FullName; Depth = $depth; IsDir = $isDir }
      if ($isDir -and $depth -lt $MaxDepth -and -not ($k.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $queue.Enqueue(@($k, ($depth + 1))) }
    }
  }
}

# Up to $Count sample files from Get-TreeItems output: the deepest one found, then the first others in walk order.
function Select-SampleFiles($Items, [int]$Count = 3) {
  $files = @($Items | Where-Object { -not $_.IsDir })
  if (-not $files.Count) { return }
  $deep = $files | Sort-Object Depth -Descending | Select-Object -First 1
  $deep.Path
  $files | Where-Object { $_.Path -ne $deep.Path } | Select-Object -First ($Count - 1) | ForEach-Object { $_.Path }
}

# The worker's profile folder: exactly "<user>" or Windows' de-duplicated "<user>.<suffix>" (e.g. museops-pc2.PC2, museops-pc2.000).
function Test-WorkerProfileLeaf([string]$Leaf, [string]$User) { return [bool]($Leaf -match ('^' + [regex]::Escape($User) + '(\.[^\\.]+)?$')) }

# Local-account SIDs (S-1-5-21-*) that no longer resolve to an account. $Resolve: scriptblock returning $true when the SID resolves.
function Select-OrphanSids([string[]]$Sids, [scriptblock]$Resolve) {
  foreach ($s in ($Sids | Select-Object -Unique)) { if ($s -like 'S-1-5-21-*' -and -not (& $Resolve $s)) { $s } }
}

# Problems with the token's repository scope (empty = fine): it must see at least one repo, every repos.json entry, and nothing else.
function Get-RepoScopeProblems([string[]]$Visible, [string[]]$Allowed, [string]$Owner = 'mslugga35') {
  $vis = @($Visible | Where-Object { $_ } | ForEach-Object { $_.ToLower() })
  if (-not $vis.Count) { 'the token sees no repositories' }
  foreach ($a in ($Allowed | Where-Object { $_ })) {
    $full = if ($a -like '*/*') { $a.ToLower() } else { "$Owner/$a".ToLower() }
    if ($vis -notcontains $full) { "repos.json entry not visible to the token: $full" }
  }
  foreach ($e in (Get-ExtraRepos $Visible $Allowed $Owner)) { "visible but not in repos.json: $e" }
}

# --- Repository scope with probes (2026-12-11) ---------------------------------------------------------------------------
# A fine-grained token's GET /user/repos can OMIT private repositories that ARE selected on the token, while
# GET /repos/{owner}/{repo} for them returns 200. So the listing alone can neither prove that every repos.json entry is
# readable nor that an excluded private repository is NOT readable. Test-RepoScope therefore asks GitHub for each repository
# by name ($Probe) wherever the listing is not enough, and an answer that is not a clean HTTP 404 never counts as "no access".

# "repo" or "<Owner>/repo" -> lowercased "<owner>/repo", or $null when the name is not a plain GitHub name or names another
# owner (it ends up in an API path, so nothing like "..", "?" or "#" may pass, and probes stay on the owner's repositories).
function ConvertTo-RepoFullName([string]$Name, [string]$Owner = 'mslugga35') {
  if (-not $Name) { return $null }
  $n = $Name.Trim()
  if ($n -match '^([A-Za-z0-9-]+)/([A-Za-z0-9._-]+)$') {
    if ($Matches[1] -ine $Owner) { return $null }
    $repo = $Matches[2]
  } elseif ($n -match '^[A-Za-z0-9._-]+$') { $repo = $n } else { return $null }
  if ($repo -match '^\.+$') { return $null }
  return "$Owner/$repo".ToLower()
}

# Result of `gh api --hostname github.com repos/<owner>/<repo> --jq .full_name` -> READABLE, NOT_FOUND or ERROR <why>.
#   READABLE   exit 0 and stdout is exactly the requested full name (case-insensitive).
#   NOT_FOUND  exit non-zero, stderr names HTTP 404 and no other HTTP status, and stdout is empty or GitHub's 404 body.
#   ERROR      everything else: network trouble, 401/403 (bad token, rate limit), 5xx, timeouts, a different repository
#              (rename redirect), unparseable output. The caller must treat ERROR as a failed check, never as "denied".
function Get-GhRepoProbeClass([int]$ExitCode, [string]$StdOut, [string]$StdErr, [string]$Expected) {
  $o = "$StdOut".Trim(); $e = "$StdErr"
  if ($ExitCode -eq 0) {
    if ($Expected -and $o -ieq $Expected) { return 'READABLE' }
    if (-not $o) { return 'ERROR empty answer' }
    return 'ERROR answer is not the requested repository'
  }
  $codes = @([regex]::Matches($e, '\(HTTP (\d{3})\)') | ForEach-Object { $_.Groups[1].Value } | Select-Object -Unique)
  if ($codes.Count -eq 1 -and $codes[0] -eq '404') {
    if (-not $o) { return 'NOT_FOUND' }
    # Windows PowerShell 5.1 unrolls a one-element top-level array into its element: insist on an object in the text itself.
    if (-not ($o.StartsWith('{') -and $o.EndsWith('}'))) { return 'ERROR HTTP 404 with an unexpected body' }
    try { $j = ConvertFrom-Json $o } catch { return 'ERROR HTTP 404 with an unreadable body' }
    # One JSON object, message exactly "Not Found", and a status (when present) of exactly 404. Anything else contradicts it.
    if ($j -is [array] -or $null -eq $j) { return 'ERROR HTTP 404 with an unexpected body' }
    $hasStatus = $j.PSObject.Properties.Name -contains 'status'
    $msgOk = ($j.message -is [string]) -and $j.message -ceq 'Not Found'
    $statusOk = (-not $hasStatus) -or ((($j.status -is [string]) -or ($j.status -is [int]) -or ($j.status -is [long])) -and "$($j.status)" -eq '404')
    if ($msgOk -and $statusOk) { return 'NOT_FOUND' }
    return 'ERROR HTTP 404 with an unexpected body'
  }
  if ($codes.Count) { return "ERROR HTTP $($codes -join ',')" }
  return 'ERROR no HTTP status (network, timeout or gh failure)'
}

# Problems (empty = pass) and counts for a token's repository scope.
#   $Visible  what GET /user/repos listed (full names).
#   $Allowed  repos.json entries: each must be listed OR readable by name; at least one must be readable.
#   $Deny     repos-deny.json entries (or $null = no deny list): each must NOT be listed and must answer a clean 404.
#   $Probe    scriptblock param($fullName) -> @{ Code = <exit code>; Out = <stdout>; Err = <stderr> } (Invoke-GhRepoProbe).
# Anything listed that is not in repos.json is a problem (unchanged rule). Blank or invalid entries are problems.
function Test-RepoScope([string[]]$Visible, [string[]]$Allowed, $Deny, [scriptblock]$Probe, [string]$Owner = 'mslugga35') {
  $r = [pscustomobject]@{ Problems = New-Object System.Collections.Generic.List[string]; AllowedTotal = 0; AllowedReadable = 0
    AllowedByProbe = 0; Listed = 0; Extras = 0; DenyChecked = $false; DenyTotal = 0; DenyNotReadable = 0 }
  $vis = @($Visible | Where-Object { $_ } | ForEach-Object { "$_".Trim().ToLower() })
  $r.Listed = $vis.Count
  $ok = New-Object System.Collections.Generic.List[string]
  foreach ($a in @($Allowed)) {
    $full = ConvertTo-RepoFullName $a $Owner
    if (-not $full) { $r.Problems.Add("repos.json entry is not a valid repository name of ${Owner}: '$a'"); continue }
    if ($ok.Contains($full)) { continue }
    $ok.Add($full); $r.AllowedTotal++
    if ($vis -contains $full) { $r.AllowedReadable++; continue }
    $p = & $Probe $full
    $c = Get-GhRepoProbeClass ([int]$p.Code) ([string]$p.Out) ([string]$p.Err) $full
    if ($c -eq 'READABLE') { $r.AllowedReadable++; $r.AllowedByProbe++ }
    elseif ($c -eq 'NOT_FOUND') { $r.Problems.Add("repos.json entry not readable by the token: $full") }
    else { $r.Problems.Add("could not check repos.json entry ${full}: $($c.Substring(6))") }
  }
  if (-not $r.AllowedTotal) { $r.Problems.Add('repos.json lists no repositories') }
  elseif (-not $r.AllowedReadable) { $r.Problems.Add('the token sees no repositories') }
  foreach ($v in $vis) { if ($ok -notcontains $v) { $r.Extras++; $r.Problems.Add("visible but not in repos.json: $v") } }
  if ($null -ne $Deny) {
    $r.DenyChecked = $true
    $seen = New-Object System.Collections.Generic.List[string]
    foreach ($d in @($Deny)) {
      $full = ConvertTo-RepoFullName $d $Owner
      if (-not $full) { $r.Problems.Add("repos-deny.json entry is not a valid repository name of ${Owner}: '$d'"); continue }
      if ($seen.Contains($full)) { continue }
      $seen.Add($full); $r.DenyTotal++
      if ($ok.Contains($full)) { $r.Problems.Add("repository is on both repos.json and repos-deny.json: $full"); continue }
      if ($vis -contains $full) { $r.Problems.Add("token can read excluded repo: $full"); continue }
      $p = & $Probe $full
      $c = Get-GhRepoProbeClass ([int]$p.Code) ([string]$p.Out) ([string]$p.Err) $full
      if ($c -eq 'NOT_FOUND') { $r.DenyNotReadable++ }
      elseif ($c -eq 'READABLE') { $r.Problems.Add("token can read excluded repo: $full") }
      else { $r.Problems.Add("could not check excluded repo ${full}: $($c.Substring(6))") }
    }
  }
  $r
}

# Environment variables that may hold a credential. Every child process the installer tools start drops all of them and then
# gets only the one key it needs.
$CredentialEnvVars = @('GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CROSSWALK_POLLER_KEY', 'CROSSWALK_WORKER_KEY', 'ROUTINE_FIRE_TOKEN', 'OPENAI_API_KEY', 'MUSEOPS_PREFLIGHT_TEST_KEYS')

# Absolute, admin-owned install paths for the tools the installer runs (never a PATH lookup, which a user-writable folder
# earlier in PATH could hijack while the window is elevated). $null when not installed there.
function Get-TrustedTool([ValidateSet('node', 'gh')][string]$Name) {
  $p = if ($Name -eq 'node') { Join-Path $env:ProgramFiles 'nodejs\node.exe' } else { Join-Path $env:ProgramFiles 'GitHub CLI\gh.exe' }
  if (Test-Path -LiteralPath $p -PathType Leaf) { $p } else { $null }
}
# TEST SEAM (F8): tests set $script:GhExeOverride to a fake gh after dot-sourcing this file. No production script sets it.
$script:GhExeOverride = $null

# One gh call as its own process: the gh at its admin-owned install path (Get-TrustedTool), github.com pinned (GH_HOST and
# enterprise tokens removed from the child's environment), prompts off, stdout and stderr captured separately, hard time limit.
# $Token: the token for THIS child only (GH_TOKEN in its environment); without it, GH_TOKEN/GITHUB_TOKEN are removed and gh
# uses its own credential store. Returns @{ Code; Out; Err } (Code -1 = could not run or timed out).
function Invoke-Gh([string[]]$GhArgs, [string]$Token = $null, [int]$Seconds = 120) {
  $gh = if ($script:GhExeOverride) { $script:GhExeOverride } else { Get-TrustedTool 'gh' }
  if (-not $gh) { return @{ Code = -1; Out = ''; Err = "gh (GitHub CLI) is not installed at $(Join-Path $env:ProgramFiles 'GitHub CLI\gh.exe')" } }
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $gh
  $psi.Arguments = ($GhArgs | ForEach-Object { '"' + ($_ -replace '"', '\"') + '"' }) -join ' '
  $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.RedirectStandardInput = $true
  $psi.WorkingDirectory = [IO.Path]::GetTempPath()
  foreach ($v in @('GH_HOST') + $CredentialEnvVars) { if ($psi.EnvironmentVariables.ContainsKey($v)) { $psi.EnvironmentVariables.Remove($v) } }
  $psi.EnvironmentVariables['GH_PROMPT_DISABLED'] = '1'; $psi.EnvironmentVariables['NO_COLOR'] = '1'
  if ($Token) { $psi.EnvironmentVariables['GH_TOKEN'] = $Token }
  try {
    $p = [Diagnostics.Process]::Start($psi)
    $o = $p.StandardOutput.ReadToEndAsync(); $e = $p.StandardError.ReadToEndAsync(); $p.StandardInput.Close()
    if (-not $p.WaitForExit($Seconds * 1000)) { try { $p.Kill() } catch { }; return @{ Code = -1; Out = ''; Err = "gh did not finish within $Seconds s" } }
    $p.WaitForExit()
    return @{ Code = $p.ExitCode; Out = $o.Result; Err = $e.Result }
  } catch { return @{ Code = -1; Out = ''; Err = "gh could not run: $($_.Exception.GetType().Name)" } }
  finally { $psi.EnvironmentVariables.Remove('GH_TOKEN') }
}

# One `gh api repos/<fullName>` (github.com). $fullName must come from ConvertTo-RepoFullName.
function Invoke-GhRepoProbe([string]$FullName, [string]$Token = $null) {
  Invoke-Gh @('api', '--hostname', 'github.com', "repos/$FullName", '--jq', '.full_name') $Token
}

# Every repository GET /user/repos lists (all pages, github.com). Ok = $false when gh failed or printed anything that is not
# an owner/repo name (the caller fails the check). An empty list with exit 0 is valid (a token with only private repos).
function Get-GhListedRepos([string]$Token = $null) {
  $r = Invoke-Gh @('api', '--hostname', 'github.com', '--paginate', 'user/repos?per_page=100', '--jq', '.[].full_name') $Token
  if ($r.Code -ne 0) { return @{ Ok = $false; Repos = @(); Reason = "gh exit $($r.Code)" } }
  $lines = @("$($r.Out)" -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  foreach ($l in $lines) { if ($l -notmatch '^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$') { return @{ Ok = $false; Repos = @(); Reason = 'unexpected output from the listing' } } }
  @{ Ok = $true; Repos = $lines; Reason = '' }
}

# The project lists worker-identity.ps1 will use: the copy in $Base (C:\ProgramData\MuseOps\<PC>), else the owner's seed copy
# in $SeedDir (%LOCALAPPDATA%\muse-ops-worker). The Deny path may not exist (= no deny list).
function Resolve-RepoListPaths([string]$Base, [string]$SeedDir) {
  $pick = { param($n) $live = Join-Path $Base $n; $seed = Join-Path $SeedDir $n; if (Test-Path -LiteralPath $live) { $live } elseif (Test-Path -LiteralPath $seed) { $seed } else { $live } }
  @{ Repos = (& $pick 'repos.json'); Deny = (& $pick 'repos-deny.json') }
}

# repos.json / repos-deny.json: a JSON array of non-blank names. Throws on anything else (fail closed).
function Read-RepoList([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "$Path is not a file" }
  ConvertFrom-RepoListText ([IO.File]::ReadAllText($Path)) $Path
}
# The same rules for text already read (identity-child.ps1 hashes and parses the SAME bytes).
function ConvertFrom-RepoListText([string]$Text, [string]$Path = 'the list') {
  $raw = "$Text".Trim([char]0xFEFF).Trim()
  if (-not $raw.StartsWith('[') -or -not $raw.EndsWith(']')) { throw "$Path must be a JSON array of repository names" }
  $items = @(ConvertFrom-Json $raw | ForEach-Object { $_ })
  foreach ($i in $items) { if ($i -isnot [string] -or -not $i.Trim()) { throw "$Path must contain only non-blank repository names (strings)" } }
  $items
}

# SHA-256 of bytes as uppercase hex (the deny-list marker format).
function Get-BytesSha256([byte[]]$Bytes) { [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($Bytes)).Replace('-', '') }

# Task names (owner 2026-12-11). The isolated worker has its OWN task, so the owner's existing task (which may run with a stored
# password the installer cannot re-create) is never replaced or unregistered by an install: it is only DISABLED, and a rollback
# only needs Enable-ScheduledTask. After a verified install it stays disabled (not deleted) as a zero-password way back.
function Get-WorkerTaskNames([ValidateSet('PC1', 'PC2')][string]$Machine) {
  @{ Worker = "MuseOps-${Machine}Worker-Isolated"; Owner = "MuseOps-${Machine}Worker" }
}

# GitHub: only fine-grained personal access tokens (scoped to selected repositories).
function Test-GitHubTokenShape([string]$Token) { return [bool]($Token -and $Token -cmatch '^github_pat_[A-Za-z0-9_]{20,}$') }

# Repositories the token can see that are not on the owner's list. Allowed names are "repo" (owner mslugga35) or "owner/repo".
function Get-ExtraRepos([string[]]$Visible, [string[]]$Allowed, [string]$Owner = 'mslugga35') {
  $ok = @($Allowed | Where-Object { $_ } | ForEach-Object { if ($_ -like '*/*') { $_.ToLower() } else { "$Owner/$_".ToLower() } })
  foreach ($v in $Visible) { if ($v -and ($ok -notcontains $v.ToLower())) { $v } }
}

# gh must keep the token in the Windows credential store, never as plain text in hosts.yml.
function Test-HostsPlaintext([string]$Text) { return [bool]($Text -match '(?m)^\s*oauth_token:\s*\S') }

# The worker task's action, triggers and settings (registered by worker-identity.ps1; unit-tested). Every 3 minutes, and 2 minutes
# after every restart; never two at once (IgnoreNew); 75-minute limit = lib.js taskTimeLimitMinutes.
function New-WorkerTaskDefinition([string]$App, [datetime]$Start = (Get-Date).AddMinutes(3), [switch]$Disabled) {
  $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
  $action = New-ScheduledTaskAction -Execute $conhost -Argument "--headless `"$ps`" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$App\run-worker.ps1`"" -WorkingDirectory $App
  $every = New-ScheduledTaskTrigger -Once -At $Start -RepetitionInterval (New-TimeSpan -Minutes 3)
  $boot = New-ScheduledTaskTrigger -AtStartup; $boot.Delay = 'PT2M'; $boot.Repetition = $every.Repetition
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 75) -RestartCount 2 -RestartInterval (New-TimeSpan -Minutes 10) -Hidden -Disable:$Disabled
  return @{ Action = $action; Triggers = @($every, $boot); Settings = $settings }
}

# Self-test verdict from the worker log events of the test run: 'CHECK' (the board was read and a decision logged), 'RUN_START',
# a failure name, or $null (nothing decisive yet). In-progress, paused and error outcomes never count as a pass: none of
# them proves the board key works.
function Get-SelfTestVerdict($Events) {
  foreach ($e in $Events) {
    if (-not $e) { continue }
    if ($e.event -eq 'RUNNER_ERROR') { return 'RUNNER_ERROR' }
    if ($e.event -eq 'RUN_START') { return 'RUN_START' }
    if ($e.event -eq 'CHECK') {
      if ($e.outcome -in 'RUN_IN_PROGRESS', 'PAUSED', 'CONFIG_ERROR', 'BOARD_READ_FAILED') { return "$($e.outcome)" }
      if ($e.outcome) { return 'CHECK' }
    }
  }
  return $null
}

# Is a task principal (UserId) the worker account? Task Scheduler stores a local account as "user" or "MACHINE\user"; a suffix
# match like "*user" would also accept "other-museops-pc2".
function Test-WorkerPrincipal([string]$UserId, [string]$User) { return [bool]($UserId -and ($UserId -ieq $User -or $UserId -like "*\$User")) }

# --- Worker key lifecycle (owner 2026-12-12: a failed install must not burn stored keys) ----------------------------------------
# The worker's three keys, in the order they are always asked and handed over.
$WorkerKeyNames = @('crosswalk', 'claude', 'github')
# File in <worker profile>\AppData\Local\muse-ops-worker\creds that says a key is stored. crosswalk/claude: the DPAPI blobs.
# github: a marker the worker writes after `gh auth login` succeeds (the token itself is in the worker's own credential store)
# and deletes whenever it signs the token out. No file holds a key in plain text.
$WorkerKeyFiles = @{ crosswalk = 'crosswalk-key.bin'; claude = 'claude-token.bin'; github = 'github-token.ok' }
# "crosswalk,github" -> @('crosswalk', 'github') in canonical order. '' or 'none' -> @(). Unknown or repeated names throw.
function ConvertTo-KeyNameList([string]$Text) {
  $parts = @("$Text" -split ',' | ForEach-Object { $_.Trim().ToLower() } | Where-Object { $_ -and $_ -ne 'none' })
  foreach ($p in $parts) { if ($WorkerKeyNames -notcontains $p) { throw "unknown key name '$p' (known: $($WorkerKeyNames -join ', '))" } }
  if (@($parts | Select-Object -Unique).Count -ne $parts.Count) { throw "a key name is repeated in '$Text'" }
  return ,@($WorkerKeyNames | Where-Object { $parts -contains $_ })
}
# What a new install may reuse. The password exists only inside Task Scheduler (the worker's own task, Password logon), so
# stored keys are reusable only while that task exists; resetting the password makes every DPAPI key unreadable.
#   fresh      no user, no profile or no stored key: a full install (new password) loses nothing; all 3 keys are asked.
#   resumable  stored keys AND the task holds the password: no password reset; ask ONLY for the missing keys.
#   orphaned   stored keys but no task holds the password (an older installer removed it): they cannot be reused; all 3 asked.
function Get-KeyResumePlan([bool]$UserExists, [bool]$TaskHoldsPassword, [bool]$HasProfile, [string[]]$Stored) {
  $kept = @($WorkerKeyNames | Where-Object { @($Stored) -contains $_ })
  if (-not $UserExists -or -not $HasProfile -or -not $kept.Count) { return @{ State = 'fresh'; Kept = @(); Needed = @($WorkerKeyNames) } }
  if (-not $TaskHoldsPassword) { return @{ State = 'orphaned'; Kept = @(); Needed = @($WorkerKeyNames); Unusable = $kept } }
  return @{ State = 'resumable'; Kept = $kept; Needed = @($WorkerKeyNames | Where-Object { $kept -notcontains $_ }) }
}
# The scope problems that mean the GitHub token reaches MORE than allowed (a denied/excluded repository, or anything not on
# repos.json). Such a token is signed out at once (least privilege beats convenience). Every other problem (a repos.json entry
# it cannot read, a check that could not run, a bad list) keeps the token: fix the list or the token's selection, then retry.
function Select-OverBroadScope([string[]]$Problems) { return ,@(@($Problems) | Where-Object { $_ -like 'token can read excluded repo:*' -or $_ -like 'visible but not in repos.json:*' }) }

# Key hand-over to the worker WITHOUT its password (resume): the installer (admin) opens a one-instance named pipe that only
# the worker's SID (and Administrators/SYSTEM) may open, starts the worker's own task, and writes the key lines once the worker
# has connected. Keys never touch a file, a command line or the environment. maxNumberOfServerInstances 1: if anyone already
# holds the (random) name, creating the server fails instead of sharing it.
function New-KeyPipeServer([string]$Name, [string]$ClientSid) {
  $sec = New-Object IO.Pipes.PipeSecurity
  $sec.AddAccessRule((New-Object IO.Pipes.PipeAccessRule ([Security.Principal.SecurityIdentifier]$ClientSid), ([IO.Pipes.PipeAccessRights]::ReadWrite), ([Security.AccessControl.AccessControlType]::Allow)))
  foreach ($s in 'S-1-5-32-544', 'S-1-5-18') { $sec.AddAccessRule((New-Object IO.Pipes.PipeAccessRule ([Security.Principal.SecurityIdentifier]$s), ([IO.Pipes.PipeAccessRights]::FullControl), ([Security.AccessControl.AccessControlType]::Allow))) }
  New-Object IO.Pipes.NamedPipeServerStream($Name, [IO.Pipes.PipeDirection]::Out, 1, [IO.Pipes.PipeTransmissionMode]::Byte, [IO.Pipes.PipeOptions]::Asynchronous, 4096, 4096, $sec)
}
# The account (SID) that owns the process at the other end of a connected server pipe; $null when it cannot be established.
function Get-PipeClientSid($Server) {
  if (-not ('MusePipePeer' -as [type])) {
    Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class MusePipePeer { [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetNamedPipeClientProcessId(Microsoft.Win32.SafeHandles.SafePipeHandle pipe, out uint pid); }'
  }
  $clientPid = [uint32]0
  if (-not [MusePipePeer]::GetNamedPipeClientProcessId($Server.SafePipeHandle, [ref]$clientPid) -or -not $clientPid) { return $null }
  $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$clientPid" -ErrorAction SilentlyContinue
  if (-not $proc) { return $null }
  $o = Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid -ErrorAction SilentlyContinue
  if ($o -and $o.ReturnValue -eq 0) { return "$($o.Sid)" } else { return $null }
}
# Waits (bounded) for the one client, checks that the process that connected runs as $ClientSid (the pipe ACL also admits
# Administrators and SYSTEM), then writes one line per item (string or SecureString; a SecureString is unwrapped one line at a
# time and the copy freed at once). The write itself is asynchronous and bounded too: a client that connects and never reads
# cannot stall the installer. Throws on any of these; nothing is sent to a client that is not the worker.
function Send-KeyLines($Server, [object[]]$Items, [int]$TimeoutMs, [string]$ClientSid) {
  $ar = $Server.BeginWaitForConnection($null, $null)
  if (-not $ar.AsyncWaitHandle.WaitOne($TimeoutMs)) { throw "the worker did not collect its keys within $([int]($TimeoutMs / 1000)) s" }
  $Server.EndWaitForConnection($ar)
  $peer = Get-PipeClientSid $Server
  if (-not $ClientSid -or $peer -ne $ClientSid) { throw "the process that opened the key pipe is not the worker (account $(if ($peer) { $peer } else { 'unknown' })); no key was sent" }
  $enc = New-Object Text.UTF8Encoding $false
  foreach ($i in $Items) {
    $bytes = $null
    if ($i -is [Security.SecureString]) { $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($i); try { $bytes = $enc.GetBytes([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) + "`n") } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) } }
    else { $bytes = $enc.GetBytes([string]$i + "`n") }
    try {
      $wr = $Server.BeginWrite($bytes, 0, $bytes.Length, $null, $null)
      if (-not $wr.AsyncWaitHandle.WaitOne($TimeoutMs)) { throw 'the worker stopped reading its keys (time limit)' }
      $Server.EndWrite($wr)
    } finally { [Array]::Clear($bytes, 0, $bytes.Length) }
  }
  $Server.Flush()
}
# Worker side: exactly $Count lines from the pipe (fewer when it closes early).
function Receive-KeyLines([string]$Name, [int]$Count, [int]$TimeoutMs = 60000) {
  $c = New-Object IO.Pipes.NamedPipeClientStream('.', $Name, [IO.Pipes.PipeDirection]::In)
  $c.Connect($TimeoutMs)
  $r = New-Object IO.StreamReader($c, (New-Object Text.UTF8Encoding $false))
  try { return ,@(for ($i = 0; $i -lt $Count; $i++) { $l = $r.ReadLine(); if ($null -eq $l) { break }; $l }) } finally { $r.Dispose() }
}
