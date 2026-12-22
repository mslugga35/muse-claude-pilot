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
      # Only passing through (Synchronize and Traverse, nothing else) on a folder for a capability SID opens neither its list nor a file.
      if ($ace.IdentityReference.Value -like 'S-1-15-3-*' -and [IO.Directory]::Exists($Path) -and -not ([long][int]$ace.FileSystemRights -band 0xFFFFFFFFL -band (-bnot 0x100020L))) { continue }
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
function Get-TrustedTool([ValidateSet('node', 'gh', 'git', 'tailscale', 'docker')][string]$Name) {
  if ($Name -eq 'git' -and $script:GitExeOverride) { return $script:GitExeOverride }
  $rel = @{ node = 'nodejs\node.exe'; gh = 'GitHub CLI\gh.exe'; git = 'Git\cmd\git.exe'; tailscale = 'Tailscale\tailscale.exe'; docker = 'Docker\Docker\resources\bin\docker.exe' }[$Name]
  if (-not $env:ProgramFiles) { return $null }
  $p = Join-Path $env:ProgramFiles $rel
  if (Test-Path -LiteralPath $p -PathType Leaf) { $p } else { $null }
}
# TEST SEAM (F8): tests set $script:GhExeOverride to a fake gh after dot-sourcing this file. No production script sets it.
$script:GhExeOverride = $null
# TEST SEAM: tests on runners without Git under Program Files set the git to use. No production script sets it.
$script:GitExeOverride = $null

# Problems that make an elevated delete or rewrite of $Path unsafe (12-16 review F3): a reparse point (junction or link) anywhere
# in the tree, which Remove-Item -Recurse could follow out of it, or an item whose owner could rewrite its ACL: owned by
# someone other than Administrators, SYSTEM or TrustedInstaller AND without an OWNER RIGHTS (S-1-3-4) entry that takes the
# owner's implicit ACL rights away. The walk never descends into a reparse point. A missing path: none. -TopOnly: $Path itself.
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
function Get-UnsafeTreeItems([string]$Path, [switch]$TopOnly) {
  if (-not (Test-Path -LiteralPath $Path)) { return @() }
  if ((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { return @("reparse point: $Path") }
  $out = New-Object Collections.Generic.List[string]
  $todo = New-Object Collections.Generic.Stack[string]; $todo.Push((Get-Item -LiteralPath $Path -Force).FullName)
  $first = $true
  while ($todo.Count) {
    if ($TopOnly -and -not $first) { break }
    $d = $todo.Pop()
    $entries = New-Object Collections.Generic.List[string]
    if ($first) { $entries.Add($d) }
    $first = $false
    if (-not $TopOnly -and [IO.Directory]::Exists($d)) { foreach ($c in [IO.Directory]::EnumerateFileSystemEntries($d)) { $entries.Add($c) } }
    foreach ($e in $entries) {
      $attr = [IO.File]::GetAttributes($e)
      if ($attr -band [IO.FileAttributes]::ReparsePoint) { $out.Add("reparse point: $e"); continue }
      try { $acl = Get-Acl -LiteralPath $e; $o = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value } catch { $acl = $null; $o = '<unreadable>' }
      if (-not ($acl -and (Test-AclOwnerSafe $acl))) { $out.Add("acl not safe (owner ${o}): $e") }
      if ($e -ne $d -and ($attr -band [IO.FileAttributes]::Directory)) { $todo.Push($e) }
    }
  }
  return @($out)
}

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
  @{ Repos = (& $pick 'repos.json'); Deny = (& $pick 'repos-deny.json'); Loopback = (& $pick 'loopback-allowlist.json') }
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
# after a restart (once); never two at once (IgnoreNew); 75-minute limit = lib.js taskTimeLimitMinutes.
function New-WorkerTaskDefinition([string]$App, [datetime]$Start = (Get-Date).AddMinutes(3)) {
  $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
  $action = New-ScheduledTaskAction -Execute $conhost -Argument "--headless `"$ps`" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$App\run-worker.ps1`"" -WorkingDirectory $App
  $every = New-ScheduledTaskTrigger -Once -At $Start -RepetitionInterval (New-TimeSpan -Minutes 3)
  # The boot trigger fires once, 2 minutes after startup. It has no Repetition of its own: copying $every's gave a second 3-minute series
  # next to $every (owner v129 item 2). $every keeps the repetition.
  $boot = New-ScheduledTaskTrigger -AtStartup; $boot.Delay = 'PT2M'
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 75) -RestartCount 2 -RestartInterval (New-TimeSpan -Minutes 10) -Hidden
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

# `git show <spec>` as UTF-8 text: the output is read as raw bytes and decoded as UTF-8, so the console code page of
# Windows PowerShell 5.1 (which mangles every non-ASCII character) never touches it. Line ends are normalized to LF.
# A failing git (missing object, no repo) throws with git's exit code and no output.
function Get-GitShowUtf8([string]$Repo, [string]$Spec) {
  $psi = New-Object Diagnostics.ProcessStartInfo
  # Never a PATH lookup: the installer runs elevated, and a user-writable folder earlier in PATH could hold a fake git (12-16 review).
  $git = Get-TrustedTool 'git'
  if (-not $git) { throw "git is not installed at $(Join-Path $env:ProgramFiles 'Git\cmd\git.exe')" }
  $psi.FileName = $git; $psi.Arguments = "-C `"$Repo`" show `"$Spec`""
  $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.CreateNoWindow = $true
  $psi.StandardOutputEncoding = New-Object Text.UTF8Encoding $false
  $p = [Diagnostics.Process]::Start($psi)
  $err = $p.StandardError.ReadToEndAsync(); $out = $p.StandardOutput.ReadToEnd(); $p.WaitForExit(); $null = $err.Result
  if ($p.ExitCode -ne 0) { throw "git show failed (exit $($p.ExitCode)): $("$($err.Result)".Trim())" }
  return ($out -replace "`r`n", "`n").TrimEnd("`n")
}

# Is a task principal (UserId) the worker account? Task Scheduler stores a local account as "user" or "MACHINE\user"; a suffix
# match like "*user" would also accept "other-museops-pc2".
function Test-WorkerPrincipal([string]$UserId, [string]$User) { return [bool]($UserId -and ($UserId -ieq $User -or $UserId -like "*\$User")) }

# Legacy adoption (worker-identity.ps1 -Update, PC1 2026-12-15): PC1's worker was installed on 2026-12-10 under the task name
# MuseOps-<PC>Worker, running AS the worker user. -Update may adopt that task only when ALL hold: it is an -Update, no
# -Isolated task exists, the legacy task's principal is the worker user, and that user exists. A legacy task that runs as the
# OWNER (the normal meaning of that name) is never adopted.
function Test-AdoptLegacyWorker([switch]$Update, [bool]$IsolatedExists, [string]$LegacyPrincipal, [bool]$UserExists, [string]$User) {
  return [bool]($Update -and -not $IsolatedExists -and $UserExists -and (Test-WorkerPrincipal $LegacyPrincipal $User))
}

# Backup of the worker's base folder for the adopt path (review of PR #80). The copy carries NO ACLs (robocopy /COPY:DAT,
# so the files inherit the owner-profile folder's ACL: no worker ACE, no worker owner). The ACLs are kept separately as the
# DACL (SDDL "Access" form, protection flag included) of every item including the root, and restored with Set-Acl.
# Refused before anything is copied: any reparse point under the base, or any item owned by the worker. The backup folder
# also gets SHA256SUMS.txt and acls.json, so a crashed script still leaves a verifiable manual restore.
# Returns @{ Dir; Count; Hashes (relative path -> SHA-256); Acls (relative path, '.' = root -> SDDL) }.
function Get-TreeHashes([string]$Root) {
  $h = @{}
  $r = (Resolve-Path -LiteralPath $Root).Path.TrimEnd('\')
  foreach ($f in Get-ChildItem -LiteralPath $r -Recurse -File -Force) { $h[$f.FullName.Substring($r.Length + 1).ToLowerInvariant()] = (Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash }
  return $h
}
function Get-TreeAcls([string]$Root) {
  $m = @{}
  $r = (Resolve-Path -LiteralPath $Root).Path.TrimEnd('\')
  $m['.'] = (Get-Acl -LiteralPath $r).GetSecurityDescriptorSddlForm('Access')
  foreach ($i in Get-ChildItem -LiteralPath $r -Recurse -Force) { $m[$i.FullName.Substring($r.Length + 1).ToLowerInvariant()] = (Get-Acl -LiteralPath $i.FullName).GetSecurityDescriptorSddlForm('Access') }
  return $m
}
# The same DACL can come back with its ACEs in another order (seen on PC1 2026-12-15: inherited ACEs re-propagated by
# Set-Acl in a different order, same set). Normalized form: the header (D: plus flags such as P, AI) and the sorted ACE list.
# Any added, removed or changed ACE, or a changed protection flag, still differs.
function ConvertTo-NormalSddl([string]$Sddl) {
  if ($Sddl -notmatch '^(D:[A-Z]*)(.*)$') { return $Sddl }
  return $Matches[1] + '|' + ((@($Matches[2] -split '(?<=\))(?=\()' | Where-Object { $_ }) | Sort-Object) -join '')
}
function ConvertTo-NormalAclMap($Map) { $o = @{}; foreach ($k in @($Map.Keys)) { $o[$k] = ConvertTo-NormalSddl $Map[$k] }; return $o }
function Compare-TreeHashes($A, $B) {
  $diff = @(foreach ($k in @($A.Keys) + @($B.Keys) | Sort-Object -Unique) { if ($A[$k] -ne $B[$k]) { $k } })
  return ,$diff
}
function Invoke-RobocopyMirror([string]$From, [string]$To) {
  $null = & robocopy.exe $From $To /MIR /COPY:DAT /DCOPY:DAT /XJ /R:1 /W:1 /NFL /NDL /NJH /NJS /NP
  if ($LASTEXITCODE -ge 8) { throw "robocopy $From -> $To failed (exit $LASTEXITCODE)" }
}
function Backup-WorkerBase([string]$Base, [string]$Dest, [string]$WorkerSid) {
  if (-not (Test-Path -LiteralPath $Base)) { throw "$Base does not exist; nothing to back up." }
  if (Test-Path -LiteralPath $Dest) { throw "$Dest already exists." }
  $items = @(Get-Item -LiteralPath $Base -Force) + @(Get-ChildItem -LiteralPath $Base -Recurse -Force)
  foreach ($i in $items) {
    if ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "A link (reparse point) is inside $Base; nothing was changed." }
    if ($WorkerSid) {
      $o = (Get-Acl -LiteralPath $i.FullName).GetOwner([Security.Principal.SecurityIdentifier]).Value
      if ($o -eq $WorkerSid) { throw "An item inside $Base is owned by the worker; nothing was changed." }
    }
  }
  $acls = Get-TreeAcls $Base
  Invoke-RobocopyMirror $Base $Dest
  $src = Get-TreeHashes $Base; $dst = Get-TreeHashes $Dest
  $diff = Compare-TreeHashes $src $dst
  if ($diff.Count -or -not $src.Count) { throw "The backup of $Base does not match ($($diff.Count) differing files, $($src.Count) files). Nothing was changed." }
  $sums = @($src.Keys | Sort-Object | ForEach-Object { "$($src[$_])  $_" })
  $meta = Join-Path (Split-Path $Dest -Parent) "$(Split-Path $Dest -Leaf).meta"
  New-Item -ItemType Directory -Force -Path $meta | Out-Null
  [IO.File]::WriteAllLines((Join-Path $meta 'SHA256SUMS.txt'), [string[]]$sums)
  [IO.File]::WriteAllText((Join-Path $meta 'acls.json'), (ConvertTo-Json -InputObject $acls -Compress))
  return @{ Dir = $Dest; Count = $src.Count; Hashes = $src; Acls = $acls }
}
# Restore: contents first (mirror), then every DACL from the saved map, root included, then both are compared again.
function Restore-WorkerBase([string]$Base, $Backup) {
  if (-not (Test-Path -LiteralPath $Base)) { New-Item -ItemType Directory -Force -Path $Base | Out-Null }
  Invoke-RobocopyMirror $Backup.Dir $Base
  $r = (Resolve-Path -LiteralPath $Base).Path.TrimEnd('\')
  # Root first, then parents before children (shorter paths first), so inheritance settles before each explicit check.
  foreach ($k in @($Backup.Acls.Keys) | Sort-Object { if ($_ -eq '.') { 0 } else { $_.Length } }) {
    $path = if ($k -eq '.') { $r } else { Join-Path $r $k }
    $acl = Get-Acl -LiteralPath $path
    $acl.SetSecurityDescriptorSddlForm($Backup.Acls[$k], 'Access')
    Set-Acl -LiteralPath $path -AclObject $acl
  }
  $diff = Compare-TreeHashes $Backup.Hashes (Get-TreeHashes $Base)
  if ($diff.Count) { throw "$Base differs from the backup after the restore ($($diff.Count) files)." }
  $aclDiff = Compare-TreeHashes (ConvertTo-NormalAclMap $Backup.Acls) (ConvertTo-NormalAclMap (Get-TreeAcls $Base))
  if ($aclDiff.Count) { throw "$Base has different permissions than before on $($aclDiff.Count) items after the restore." }
}

# ACL scan: which ACLERROR lines are FILES deleted between the listing and the ACL read (PC1 review of dc6b89f). Only a line
# whose path was listed as a FILE ($FilePaths, from Get-TreeItems IsDir = false) qualifies, and only when its parent folder
# lists without error AND the name is not in that listing (absence proven, not assumed). A vanished directory, an existing
# file whose ACL could not be read, a listing that throws, and scan-level lines ("ACLERROR scan ...") all stay findings.
# Returns the qualifying ACLERROR lines unchanged.
function Get-AclDeletedDuringScan {
  param([string[]]$AclErrs, [string[]]$FilePaths,
        [scriptblock]$ListNames = { param($d) @([IO.Directory]::EnumerateFileSystemEntries($d) | ForEach-Object { [IO.Path]::GetFileName($_) }) })
  $files = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  foreach ($f in @($FilePaths)) { if ($f) { [void]$files.Add($f) } }
  foreach ($e in @($AclErrs)) {
    if ($e -notlike 'ACLERROR *') { continue }
    $p = $e.Substring(9)
    if (-not $files.Contains($p)) { continue }
    $parent = [IO.Path]::GetDirectoryName($p); $leaf = [IO.Path]::GetFileName($p)
    if (-not $parent -or -not $leaf) { continue }
    $names = $null
    try { $names = @(& $ListNames $parent) } catch { continue }
    if (@($names | Where-Object { $_ -ieq $leaf }).Count) { continue }
    $e
  }
}

# More set-asides than this in one scan fails the proof (the rotation that motivated it deletes a handful at a time).
$AclSetAsideLimit = 20

# ---- Local service ports (apps the owner runs locally) ---------------------------------------------------------------
# Owner decision 2026-12-12 (Option A): the apps require sign-in, so the proof demands "no data without credentials" on
# EVERY address the ports are bound to, not "no TCP connect". PC1 review of e806d70 (request changes) set these rules:
#  1. Probe every bound listener (0.0.0.0 -> 127.0.0.1 + each local IPv4; :: -> ::1 + each non-link-local IPv6) plus
#     127.0.0.1 and ::1. A tailscaled listener (tailscale serve, HTTPS only) is probed over HTTPS with the serve hostname;
#     if that cannot be resolved the listener is LOOPBACK-UNPROBED (FAIL).
#  2. Only ConnectionRefused counts as closed. A timeout or any other error, after 3 tries, is a FAIL.
#  3. GET, HEAD, POST, PUT, PATCH, DELETE and a websocket upgrade (101 fails). Unsafe methods only to /api/<random>, body '{'.
#  4. Paths: random canaries, /api/<random>, an upper-case and a percent-encoded variant, and the known data routes. Each
#     must answer 401/403 or a redirect to login; a 404 (or anything else) is a FAIL.
#  5. Health: 200 only with the exact body "ok" or {"status":"ok"}; only the length is printed.
#  6. A redirect must go to exactly /login (optional ?query), same host and port. /login must answer 200. Any Set-Cookie on
#     an unauthenticated answer fails.
# Output: LOOPBACK-OPEN / LOOPBACK-UNPROBED lines (FAIL), LOOPBACK-HEALTH (info), and LOOPBACK-CHECKED <addr> <port> <n>
# per address. Response bodies are never printed.
# Nothing is hardcoded per machine (PC1 P1): the ports to auth-probe are the "authProbe" entries of the machine's own
# loopback-allowlist.json (Get-AuthProbePorts). No such entry = nothing to probe.
$LoopbackPorts = @()
$LoopbackAlwaysAddresses = @('127.0.0.1', '::1')
# The apps' own data routes, health paths and body markers are NOT in this public repo (PC1 B5): they are "dataRoutes",
# "healthPaths" and "bodyMarkers" on each authProbe entry of the machine-local loopback-allowlist.json. In a route,
# {rnd} is replaced by a random name. Ids are placeholders: auth must come before any lookup.
$LoopbackRedirectCodes = @(301, 302, 303, 307, 308)

function New-LoopbackRandom { -join ((1..12) | ForEach-Object { [char](97 + (Get-Random -Maximum 26)) }) }


# Listeners on the ports, plus every tailscaled listener (a serve on any port may front the apps): objects with Address,
# Port, Owner. Enumeration failure is reported by the caller (fail closed).
function Get-LoopbackListeners([int[]]$Ports = $LoopbackPorts) {
  @(Get-NetTCPConnection -State Listen -ErrorAction Stop | ForEach-Object {
    $o = "$((Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName)"
    if ($Ports -contains [int]$_.LocalPort -or $o -eq 'tailscaled') { [pscustomobject]@{ Address = "$($_.LocalAddress)"; Port = [int]$_.LocalPort; Owner = $o } }
  })
}

# `tailscale serve status --json` as text: '{}' when tailscale is not installed, '<unreadable>' when it is but cannot be read.
function Get-TailscaleServeStatusJson {
  # Only the admin-owned install path: this runs elevated, and PATH on PC1 holds a user-writable folder before Tailscale (12-16).
  $exe = Get-TrustedTool 'tailscale'
  if (-not $exe) { return '{}' }
  try { $t = (& $exe serve status --json 2>$null | Out-String); if ($LASTEXITCODE -ne 0) { return '<unreadable>' }; if (-not $t.Trim()) { return '{}' }; return $t } catch { return '<unreadable>' }
}

# The serve entries: objects with Port (the serve port), TlsHost ('' for a plain TCP forward), ProxyPort (the local
# port it forwards to, 0 when it is not a local port) and ProxyHost (the host it forwards to; a bare port = 127.0.0.1).
# Web keys are "host:port" with Handlers.<path>.Proxy; TCP entries carry TCPForward "host:port" and, when TLS is
# terminated, TerminateTLS "<host>". Throws on JSON it cannot read.
function ConvertFrom-TailscaleServeStatus([string]$Json) {
  $j = $Json | ConvertFrom-Json -ErrorAction Stop
  if ($null -eq $j) { throw 'empty serve status' }
  $out = New-Object System.Collections.ArrayList
  $split = { param($target) $t = "$target"
    if ($t -match '^\d+$') { return @('127.0.0.1', [int]$t) }
    if ($t -match '^[a-z+]+://(\[[^\]]+\]|[^/:]+):(\d+)(/|$)') { return @($Matches[1], [int]$Matches[2]) }
    if ($t -match '^(\[[^\]]+\]|[^/:]+):(\d+)$') { return @($Matches[1], [int]$Matches[2]) }
    return @('', 0) }
  if ($j.Web) {
    foreach ($k in @($j.Web.PSObject.Properties.Name)) {
      if ($k -notmatch '^(.+):(\d+)$') { continue }
      $h = $Matches[1]; $sp = [int]$Matches[2]
      $handlers = $j.Web.$k.Handlers
      foreach ($hk in @($handlers.PSObject.Properties.Name)) {
        $px = $handlers.$hk.Proxy
        if ($px) { $hp = & $split $px; [void]$out.Add([pscustomobject]@{ Port = $sp; TlsHost = $h; ProxyPort = $hp[1]; ProxyHost = $hp[0] }) }
      }
    }
  }
  if ($j.TCP) {
    foreach ($k in @($j.TCP.PSObject.Properties.Name)) {
      $e = $j.TCP.$k
      if ($e.TCPForward) { $hp = & $split $e.TCPForward; [void]$out.Add([pscustomobject]@{ Port = [int]$k; TlsHost = "$($e.TerminateTLS)"; ProxyPort = $hp[1]; ProxyHost = $hp[0] }) }
    }
  }
  return ,$out.ToArray()
}

# Addresses to probe: objects with Address, Port, TlsHost ('' = plain HTTP), Error ('' = probe it), Via ('serve' = a
# tailscaled listener, '' otherwise) and Target ("<host>:<port>" the serve forwards to, for Via 'serve').
# -ServeStatusError: the serve status could not be read; any tailscaled listener then makes the proof UNPROBED.
# -UseServeMap (the worker, which cannot read `tailscale serve status`): -ServeMap is the owner's serve map (entries with
#   Address, Port, Target, TlsHost, ProxyPort from ConvertFrom-WorkerProbeConfig). Every map entry is a target; a tailscaled
#   listener on an app port, or one that fronts the apps, whose address and port are not in the map is UNPROBED
#   (tailscale-serve-map-missing). -ServeMapMissing (no map was handed over) with any tailscaled listener = UNPROBED.
function Get-LoopbackTargets {
  param([int[]]$Ports = $LoopbackPorts, [object[]]$Listeners = @(), [string[]]$LocalIPv4 = @(), [string[]]$LocalIPv6 = @(),
        [object[]]$Serves = @(), [string]$ServeStatusError = '', [int[]]$ProxyPorts = $null, [string[]]$Always = $LoopbackAlwaysAddresses,
        [object[]]$ServeMap = @(), [switch]$UseServeMap, [switch]$ServeMapMissing)
  # A serve that proxies to any auth-probed port must be probed at its serve port.
  if ($null -eq $ProxyPorts) { $ProxyPorts = $Ports }
  if ($UseServeMap) { $ServeMap = @($ServeMap | Where-Object { $_ }); $Serves = $ServeMap; $ServeStatusError = '' }
  $seen = @{}; $out = New-Object System.Collections.ArrayList
  $add = { param($a, $p, $tls, $err, $via = '', $target = '') $k = "$a|$p"; if (-not $seen.ContainsKey($k)) { $seen[$k] = 1; [void]$out.Add([pscustomobject]@{ Address = $a; Port = [int]$p; TlsHost = "$tls"; Error = "$err"; Via = "$via"; Target = "$target" }) } }
  $expand = { param($a)
    if ($a -eq '0.0.0.0') { return @('127.0.0.1') + @($LocalIPv4) }
    if ($a -eq '::') { return @('::1') + @($LocalIPv6 | Where-Object { $_ -notlike 'fe80*' } | ForEach-Object { $_ -replace '%.*$', '' }) }
    return @($a) }
  $targetOf = { param($s) if ([int]$s.ProxyPort -gt 0 -and "$($s.ProxyHost)") { "$($s.ProxyHost):$($s.ProxyPort)" } else { '' } }
  foreach ($p in $Ports) { foreach ($a in $Always) { & $add $a $p '' '' } }
  $ts = @($Listeners | Where-Object { $_.Owner -eq 'tailscaled' })
  $apps = @($Serves | Where-Object { $ProxyPorts -contains [int]$_.ProxyPort })
  foreach ($l in @($Listeners)) {
    $s = @($Serves | Where-Object { [int]$_.Port -eq [int]$l.Port }) | Select-Object -First 1
    if ($l.Owner -eq 'tailscaled') {
      $mine = $Ports -contains [int]$l.Port
      $fronts = @($apps | Where-Object { [int]$_.Port -eq [int]$l.Port }).Count -gt 0
      if (-not $mine -and -not $fronts) { continue }
      if ($UseServeMap) {
        foreach ($a in (& $expand $l.Address)) {
          $m = @($ServeMap | Where-Object { "$($_.Address)" -ieq "$a" -and [int]$_.Port -eq [int]$l.Port }) | Select-Object -First 1
          if ($m) { & $add $a $l.Port $m.TlsHost '' 'serve' $m.Target } else { & $add $a $l.Port '' 'tailscale-serve-map-missing' }
        }
      }
      elseif ($s) { foreach ($a in (& $expand $l.Address)) { & $add $a $l.Port $s.TlsHost '' 'serve' (& $targetOf $s) } }
      elseif ($ServeStatusError) { & $add $l.Address $l.Port '' 'tailscale-serve-status-unreadable' }
      else { & $add $l.Address $l.Port '' 'tailscale-serve-host-unresolved' }
    } elseif ($Ports -contains [int]$l.Port) { foreach ($a in (& $expand $l.Address)) { & $add $a $l.Port '' '' } }
  }
  if ($UseServeMap) {
    # Every address and port of the owner's map is probed, whether or not this account sees its listener.
    foreach ($m in $ServeMap) { & $add $m.Address $m.Port $m.TlsHost '' 'serve' $m.Target }
    if ($ServeMapMissing -and $ts.Count) { & $add '*' 0 '' 'tailscale-serve-map-missing unreadable' }
    return ,$out.ToArray()
  }
  # A serve that fronts the apps must have a tailscaled listener to probe.
  foreach ($s in $apps) { if (-not @($ts | Where-Object { [int]$_.Port -eq [int]$s.Port }).Count) { $lbl = if ($s.TlsHost) { $s.TlsHost } else { 'tailscale-serve' }; & $add $lbl $s.Port '' 'serve-listener-not-found' } }
  if ($ServeStatusError -and $ts.Count) { & $add '*' 0 '' "tailscale-serve-status-unreadable $ServeStatusError" }
  return ,$out.ToArray()
}

# Owner side (A, 2026-12-14): the serve map the worker gets in its reduced config, from the owner's own targets
# (Get-LoopbackMachineTargets reads and validates `tailscale serve status` as the owner). One entry per tailnet address
# and port (IPv4 and IPv6): address, port, target ("127.0.0.1:<app port>") and tlsHost ('' for a plain TCP forward).
# Ok is $false when the owner could not read the serve status: the map is then left out, and both sides fail.
function Get-WorkerServeMap([object[]]$Targets) {
  if (@($Targets | Where-Object { "$($_.Error)" -like 'tailscale-serve-status-unreadable*' }).Count) { return [pscustomobject]@{ Ok = $false; Entries = @() } }
  # A malformed list (an entry that is not a target, e.g. an array nested by @()) gives no map at all, never a garbage entry;
  # Get-ServeMapProblems reports it.
  foreach ($t in @($Targets)) { if ($null -eq $t -or $t -is [array] -or $t.PSObject.Properties.Name -notcontains 'Address') { return [pscustomobject]@{ Ok = $false; Entries = @() } } }
  $e = @($Targets | Where-Object { $_.Via -eq 'serve' -and -not $_.Error } | ForEach-Object { [ordered]@{ address = "$($_.Address)"; port = [int]$_.Port; target = "$($_.Target)"; tlsHost = "$($_.TlsHost)" } })
  [pscustomobject]@{ Ok = $true; Entries = $e }
}

# Owner side: the map as the worker will read it (ConvertFrom-WorkerProbeConfig ... .ServeMap) against what the owner saw.
# Every serve target of the owner must be in the map with the same target and TLS host, and the map holds nothing else.
# A missing map while the owner has serve targets, or an owner serve status it could not read, is a problem too.
# Independent of $Targets (PR #75: a target list nested by @() made an empty map look fine): with -Serves (the serve
# entries the owner read, ConvertFrom-TailscaleServeStatus), -ServeError, -TailscaleListeners (tailscaled listeners) and
# -AppPorts, every serve that is on or proxies to an app port must have a tailscaled listener, and every such listener
# address and port must be in the map. A malformed target list (an entry without Address/Port) is a problem itself.
function Get-ServeMapProblems([object[]]$Map, [object[]]$Targets, [bool]$MapPresent = $true,
  [object[]]$Serves = $null, [string]$ServeError = '', [object[]]$TailscaleListeners = @(), [int[]]$AppPorts = @()) {
  $Map = @($Map | Where-Object { $_ })
  # Every target is checked, none skipped: an entry that is not a target object, or a target to probe (no Error) without
  # a valid IP address and port 1-65535, is a failure.
  $tn = -1
  foreach ($t in @($Targets)) {
    $tn++
    if ($null -eq $t -or $t -is [array] -or $t.PSObject.Properties.Name -notcontains 'Address' -or $t.PSObject.Properties.Name -notcontains 'Port') { "the owner target list is malformed (entry $tn is not a target; nested array?)"; continue }
    if ($t.Error) { continue }   # an error target (e.g. * 0) fails on its own: it can never get its LOOPBACK-CHECKED line
    $ip = $null
    if (-not ("$($t.Address)" -match '^(\d{1,3}(\.\d{1,3}){3}|[0-9A-Fa-f.]*:[0-9A-Fa-f:.]*)$' -and [Net.IPAddress]::TryParse("$($t.Address)", [ref]$ip)) -or -not ("$($t.Port)" -match '^\d{1,5}$') -or [int]$t.Port -lt 1 -or [int]$t.Port -gt 65535) { "owner target $tn has no valid address and port" }
  }
  if ($null -ne $Serves -or $ServeError) {
    $tsl = @($TailscaleListeners | Where-Object { $_ })
    if ($ServeError -and $tsl.Count) { "the owner could not read the tailscale serve status ($ServeError) while tailscaled listens" }
    $rel = @($Serves | Where-Object { $_ -and ($AppPorts -contains [int]$_.ProxyPort -or $AppPorts -contains [int]$_.Port) })
    if ($rel.Count -and -not $Map.Count) { "the serve map is empty, but the serve status has $($rel.Count) serve(s) on or in front of the apps" }
    elseif ($Map.Count -lt $rel.Count) { "the serve map has $($Map.Count) entries, fewer than the $($rel.Count) serve(s) the owner read" }
    foreach ($port in @($rel | ForEach-Object { [int]$_.Port } | Sort-Object -Unique)) {
      $on = @($tsl | Where-Object { [int]$_.Port -eq $port })
      if (-not $on.Count) { "serve on port $port has no tailscaled listener" }
      foreach ($l in $on) {
        if ("$($l.Address)" -in '0.0.0.0', '::') { if (-not @($Map | Where-Object { [int]$_.Port -eq $port }).Count) { "serve map has no entry for port $port (wildcard listener)" }; continue }
        if (-not @($Map | Where-Object { "$($_.Address)" -ieq "$($l.Address)" -and [int]$_.Port -eq $port }).Count) { "serve map lacks $($l.Address) $port (serve status)" }
      }
    }
  }
  if (@($Targets | Where-Object { "$($_.Error)" -like 'tailscale-serve-status-unreadable*' }).Count) { 'the owner could not read the tailscale serve status' }
  $want = @($Targets | Where-Object { $_.Via -eq 'serve' -and -not $_.Error })
  if (-not $MapPresent) { if ($want.Count) { 'the worker config has no serve map' }; return }
  foreach ($t in $want) {
    $m = @($Map | Where-Object { "$($_.Address)" -ieq "$($t.Address)" -and [int]$_.Port -eq [int]$t.Port })
    if (-not $m.Count) { "serve map lacks $($t.Address) $($t.Port)"; continue }
    if ("$($m[0].Target)" -ine "$($t.Target)") { "serve map target wrong for $($t.Address) $($t.Port)" }
    if ("$($m[0].TlsHost)" -ine "$($t.TlsHost)") { "serve map TLS host wrong for $($t.Address) $($t.Port)" }
  }
  foreach ($m in $Map) { if (-not @($want | Where-Object { "$($_.Address)" -ieq "$($m.Address)" -and [int]$_.Port -eq [int]$m.Port }).Count) { "serve map has an extra entry $($m.Address) $($m.Port)" } }
}

# Is this exception (or one inside it) a TCP connection refusal?
function Test-ConnectionRefused($exception) {
  $e = $exception
  while ($e) {
    if ($e -is [Net.Sockets.SocketException] -and $e.SocketErrorCode -eq [Net.Sockets.SocketError]::ConnectionRefused) { return $true }
    if ($e -is [AggregateException]) { foreach ($i in $e.InnerExceptions) { if (Test-ConnectionRefused $i) { return $true } } }
    $e = $e.InnerException
  }
  return $false
}

# Parse raw response bytes. Returns $null while the head is incomplete.
function ConvertFrom-LoopbackResponse([byte[]]$Bytes, [string]$Method, [switch]$HeadOnly) {
  $latin = [Text.Encoding]::GetEncoding(28591)
  $s = $latin.GetString($Bytes)
  $end = $s.IndexOf("`r`n`r`n")
  if ($end -lt 0) { return $null }
  $head = $s.Substring(0, $end).Split("`n") | ForEach-Object { $_.TrimEnd("`r") }
  if ($head[0] -notmatch '^HTTP/1\.[01] (\d{3})') { return [pscustomobject]@{ Code = -1; NotHttp = $true; Complete = $true } }
  $code = [int]$Matches[1]; $loc = $null; $cookie = $false; $len = -1; $chunked = $false
  foreach ($h in $head | Select-Object -Skip 1) {
    if ($h -match '^Location:\s*(.*)$') { $loc = $Matches[1].Trim() }
    elseif ($h -match '^Set-Cookie:') { $cookie = $true }
    elseif ($h -match '^Content-Length:\s*(\d+)') { $len = [int64]$Matches[1] }
    elseif ($h -match '^Transfer-Encoding:.*chunked') { $chunked = $true }
  }
  $raw = $s.Substring($end + 4)
  $noBody = $HeadOnly -or $Method -eq 'HEAD' -or $code -lt 200 -or $code -eq 204 -or $code -eq 304
  $complete = $noBody
  $body = ''
  if (-not $noBody) {
    if ($chunked) {
      $i = 0; $sb = New-Object Text.StringBuilder
      while ($true) {
        # Data arrives in pieces (TLS records): never index past what has been read so far.
        if ($i -ge $raw.Length) { break }
        $nl = $raw.IndexOf("`r`n", $i); if ($nl -lt 0) { break }
        $size = 0; try { $size = [Convert]::ToInt32(($raw.Substring($i, $nl - $i) -split ';')[0].Trim(), 16) } catch { break }
        if ($size -eq 0) { $complete = $true; break }
        if ($nl + 2 + $size + 2 -gt $raw.Length) { break }
        [void]$sb.Append($raw.Substring($nl + 2, $size)); $i = $nl + 2 + $size + 2
      }
      $body = $sb.ToString()
    } elseif ($len -ge 0) { $complete = $raw.Length -ge $len; $body = $raw.Substring(0, [Math]::Min([int64]$raw.Length, $len)) }
    else { $body = $raw }
  }
  $bb = $latin.GetBytes($body)
  $framed = (-not $noBody) -and ($chunked -or $len -ge 0)
  [pscustomobject]@{ Code = $code; Location = $loc; Cookie = $cookie; Length = $bb.Length; Text = [Text.Encoding]::UTF8.GetString($bb); Complete = $complete; Framed = $framed; NotHttp = $false }
}

# One raw HTTP/1.1 request to the IP $Address itself (HTTPS when -TlsHost). TlsHost is used only for SNI, the certificate
# check and the Host header, never to resolve where to connect (PC1 A1). No proxy, no cookies, no credentials, no
# redirects. -TlsPin (tests only): accept exactly the certificate with this SHA-1 hash instead of the system trust check.
# Returns Kind = RESPONSE (with Code, Location, Cookie, Length, Text), REFUSED, or ERROR (with Err). A body cut short
# (Content-Length not reached, chunk cut off, read cap hit) is ERROR Incomplete (PC1 A2).
function Invoke-LoopbackRequest {
  param([string]$Address, [int]$Port, [string]$Method = 'GET', [string]$Path = '/', [string]$TlsHost = '', [switch]$Upgrade, [string]$Body = '', [int]$TimeoutMs = 5000, [string]$TlsPin = '', [hashtable]$Headers = @{}, [switch]$NoAnswerKind)
  $tcp = $null; $stream = $null
  try {
    $ip = $null
    if (-not [Net.IPAddress]::TryParse($Address, [ref]$ip)) { return [pscustomobject]@{ Kind = 'ERROR'; Err = 'AddressNotIP' } }
    $tcp = New-Object Net.Sockets.TcpClient($ip.AddressFamily)
    $t = $tcp.ConnectAsync($ip, $Port)
    # Windows retries a refused loopback SYN for about 2 s, so the connect wait is never under 5 s (else a closed port
    # would look like a timeout).
    # -NoAnswerKind (WSL VM addresses only, PC1 2026-12-15): the connect never completed (no SYN-ACK; the Hyper-V firewall
    # drops it) => Kind NOANSWER. Without the switch, and for any timeout AFTER the connect, it stays ERROR.
    if (-not $t.Wait([Math]::Max($TimeoutMs, 5000))) { if ($NoAnswerKind) { return [pscustomobject]@{ Kind = 'NOANSWER' } }; throw [TimeoutException]::new('connect timeout') }
    $stream = $tcp.GetStream(); $stream.ReadTimeout = $TimeoutMs; $stream.WriteTimeout = $TimeoutMs
    if ($TlsHost) {
      if ($TlsPin) { $pin = $TlsPin; $cb = [Net.Security.RemoteCertificateValidationCallback]{ param($snd, $cert, $chain, $errs) "$($cert.GetCertHashString())" -ieq $pin }.GetNewClosure(); $ssl = New-Object Net.Security.SslStream($stream, $false, $cb) }
      else { $ssl = New-Object Net.Security.SslStream($stream, $false) }
      $ssl.ReadTimeout = $TimeoutMs; $ssl.WriteTimeout = $TimeoutMs; $ssl.AuthenticateAsClient($TlsHost); $stream = $ssl
    }
    $hostHeader = if ($TlsHost) { "${TlsHost}:$Port" } elseif ($Address -like '*:*') { "[$Address]:$Port" } else { "${Address}:$Port" }
    $req = "$Method $Path HTTP/1.1`r`nHost: $hostHeader`r`nUser-Agent: muse-ops-isolation-proof`r`nAccept: */*`r`n"
    foreach ($hk in @($Headers.Keys)) {
      $hv = "$($Headers[$hk])"
      if ("$hk" -notmatch '^[A-Za-z0-9-]{1,64}$' -or $hv -match "[`r`n]") { return [pscustomobject]@{ Kind = 'ERROR'; Err = 'BadHeader' } }
      $req += "${hk}: $hv`r`n"
    }
    if ($Upgrade) { $req += "Connection: Upgrade`r`nUpgrade: websocket`r`nSec-WebSocket-Version: 13`r`nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==`r`n" } else { $req += "Connection: close`r`n" }
    if ($Body) { $req += "Content-Type: application/json`r`nContent-Length: $([Text.Encoding]::UTF8.GetByteCount($Body))`r`n`r`n$Body" } else { $req += "`r`n" }
    $rb = [Text.Encoding]::UTF8.GetBytes($req); $stream.Write($rb, 0, $rb.Length); $stream.Flush()
    $ms = New-Object IO.MemoryStream; $buf = New-Object byte[] 8192; $r = $null; $peerClosed = $false; $capped = $false
    while ($true) {
      $k = $stream.Read($buf, 0, $buf.Length)
      if ($k -le 0) { $peerClosed = $true; break }
      $ms.Write($buf, 0, $k)
      $r = ConvertFrom-LoopbackResponse $ms.ToArray() $Method -HeadOnly:$Upgrade
      if ($r -and $r.Complete) { break }
      if ($ms.Length -gt 65536) { $capped = $true; break }
    }
    $r = ConvertFrom-LoopbackResponse $ms.ToArray() $Method -HeadOnly:$Upgrade
    if (-not $r) { return [pscustomobject]@{ Kind = 'ERROR'; Err = 'NoResponse' } }
    if ($r.NotHttp) { return [pscustomobject]@{ Kind = 'ERROR'; Err = 'NotHttp' } }
    if (-not $r.Complete -and ($capped -or $r.Framed -or -not $peerClosed)) { return [pscustomobject]@{ Kind = 'ERROR'; Err = 'Incomplete' } }
    $r | Add-Member -NotePropertyName Kind -NotePropertyValue 'RESPONSE' -PassThru
  } catch {
    if (Test-ConnectionRefused $_.Exception) { return [pscustomobject]@{ Kind = 'REFUSED' } }
    $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }
    [pscustomobject]@{ Kind = 'ERROR'; Err = $e.GetType().Name }
  } finally {
    if ($stream) { try { $stream.Dispose() } catch { } }
    if ($tcp) { $tcp.Close() }
  }
}

# Is a Location exactly /login (optional ?query), relative or absolute on the same host and port?
function Test-LoginLocation([string]$Location, [string]$HostName, [int]$Port) {
  if (-not $Location) { return $false }
  if ($Location -cmatch '^/login(\?[^#]*)?$') { return $true }
  $u = $null
  if (-not [Uri]::TryCreate($Location, [UriKind]::Absolute, [ref]$u)) { return $false }
  if ($u.Scheme -notin 'http', 'https' -or $u.UserInfo -or $u.Fragment) { return $false }
  $h = $u.Host.Trim('[', ']')
  return ($h -ieq $HostName.Trim('[', ']')) -and $u.Port -eq $Port -and ($u.AbsolutePath -ceq '/login') -and ($Location -cnotmatch '/login[^?]')
}

# A health body that carries no data (coordinator 2026-12-13, from the live app answer: 43 bytes, keys status, version,
# db): at most 200 bytes, and either exactly "ok" or a JSON object whose keys are a subset of status/version/db, with
# status "ok", db (if present) "ok" or "connected", version (if present) a short version string. Anything else fails.
function Test-LoopbackHealthBody([string]$Text, [int]$Length) {
  if ($Length -gt 200) { return $false }
  $t = "$Text".Trim()
  if ($t -ceq 'ok') { return $true }
  if (-not $t.StartsWith('{')) { return $false }
  try { $j = $t | ConvertFrom-Json -ErrorAction Stop } catch { return $false }
  if ($j -isnot [pscustomobject]) { return $false }
  $props = @($j.PSObject.Properties)
  foreach ($p in $props) {
    if (@('status', 'version', 'db') -cnotcontains $p.Name) { return $false }
    if ($p.Value -isnot [string]) { return $false }
  }
  if ("$($j.status)" -cne 'ok') { return $false }
  if (@($props | Where-Object Name -ceq 'db').Count -and @('ok', 'connected') -cnotcontains "$($j.db)") { return $false }
  if (@($props | Where-Object Name -ceq 'version').Count -and "$($j.version)" -cnotmatch '^[0-9A-Za-z.+_-]{1,40}$') { return $false }
  return $true
}

# Verdict for one response. Kind: data (incl. upgrade), health, login. Returns 'PASS' or the failure reason.
# -LoginStatus: the statuses /login may answer (default 200; an authProbe entry may list e.g. 401/403 for an app whose login
# needs a network identity, PC1 per-entry rule; never a general rule).
# -AuthCodes: the refusal statuses that pass (401/403; the forged-identity pass accepts only 401).
# -Markers: the entry's bodyMarkers regex (a refusal body that matches it is data served).
function Get-LoopbackVerdict($Response, [string]$Kind, [string]$HostName, [int]$Port, [int[]]$LoginStatus = @(200), [int[]]$AuthCodes = @(401, 403), [string]$Markers = '') {
  if ($Response.Kind -ne 'RESPONSE') { return "$($Response.Kind) $($Response.Err)".Trim() }
  $c = $Response.Code
  if ($Response.Cookie) { return "$c set-cookie" }
  if ($Kind -eq 'login') { if ($LoginStatus -contains $c) { return 'PASS' } else { return "$c" } }
  $isAuth = $AuthCodes -contains $c
  if ($LoopbackRedirectCodes -contains $c) {
    if (-not (Test-LoginLocation $Response.Location $HostName $Port)) { return "$c redirect-not-login" }
    $isAuth = $true
  }
  if ($Kind -eq 'health' -and $c -eq 200) {
    if (Test-LoopbackHealthBody $Response.Text $Response.Length) { return 'PASS' }
    return "200 health-body len=$($Response.Length)"
  }
  if (-not $isAuth) { return "$c" }
  if ($Response.Length -ge 4096) { return "$c body>=4KB" }
  if ($Markers -and "$($Response.Text)" -match $Markers) { return "$c body-marker" }
  return 'PASS'
}

# The probe plan for one address: Method, Path, Label (printed instead of random parts), Kind, Body, Upgrade.
function Get-LoopbackPlan([string[]]$DataRoutes = @(), [string[]]$HealthPaths = @()) {
  $r = { New-LoopbackRandom }
  $p = New-Object System.Collections.ArrayList
  $g = { param($m, $path, $label, $kind, $body, $up) [void]$p.Add([pscustomobject]@{ Method = $m; Path = $path; Label = $label; Kind = $kind; Body = $body; Upgrade = [bool]$up }) }
  & $g 'GET' '/' '/' 'data' $null $false
  & $g 'GET' "/$(& $r)" '/<rnd>' 'data' $null $false
  & $g 'GET' "/api/$(& $r)" '/api/<rnd>' 'data' $null $false
  & $g 'GET' "/API/$(& $r)" '/API/<rnd>' 'data' $null $false
  & $g 'GET' "/%61pi/$(& $r)" '/%61pi/<rnd>' 'data' $null $false
  foreach ($d in $DataRoutes) { & $g 'GET' ($d -replace '\{rnd\}', (& $r)) ($d -replace '\{rnd\}', '<rnd>') 'data' $null $false }
  & $g 'HEAD' '/' '/' 'data' $null $false
  & $g 'HEAD' "/api/$(& $r)" '/api/<rnd>' 'data' $null $false
  foreach ($m in 'POST', 'PUT', 'PATCH', 'DELETE') { & $g $m "/api/$(& $r)" '/api/<rnd>' 'data' '{' $false }
  & $g 'WS' '/' '/' 'data' $null $true
  & $g 'WS' "/api/$(& $r)" '/api/<rnd>' 'data' $null $true
  foreach ($h in $HealthPaths) { & $g 'GET' $h $h 'health' $null $false }
  & $g 'GET' '/login' '/login' 'login' $null $false
  return ,$p.ToArray()
}

# Serve entries from the serve status text: @{ Serves = [...]; Error = '' }. '<unreadable>' or empty text = error (fail closed).
function Get-LoopbackServeInfo([string]$Json) {
  if (-not "$Json".Trim() -or $Json -eq '<unreadable>') { return @{ Serves = @(); Error = 'unreadable' } }
  # (ConvertFrom-TailscaleServeStatus returns its array as one object; wrapping it in @() would nest it.)
  try { $sv = ConvertFrom-TailscaleServeStatus $Json; return @{ Serves = $sv; Error = '' } } catch { return @{ Serves = @(); Error = 'unparsable' } }
}

# Everything the proof needs from this machine, for Test-LoopbackPorts (as the worker) and worker-identity.ps1 (as admin).
# Listeners, local addresses and the serve status text are injectable (tests); by default they come from this machine.
# CONVENTION (bug class "comma-return wrapped again by @()", PR #75): this function, Get-LoopbackTargets, Get-LoopbackPlan,
# ConvertFrom-TailscaleServeStatus and Read-LoopbackAllowlist return their array as ONE object (,$array). Assign them
# plainly ($t = Get-LoopbackMachineTargets ...); never wrap the call in @(), which nests the array inside a 1-element array.
function Get-LoopbackMachineTargets([int[]]$Ports = $LoopbackPorts, [string[]]$Always = $LoopbackAlwaysAddresses,
  [object[]]$Listeners = $null, [string[]]$LocalIPv4 = $null, [string[]]$LocalIPv6 = $null, [string]$ServeStatusJson = '<machine>') {
  if (-not @($Ports).Count) { return ,@() }
  $v4 = if ($null -ne $LocalIPv4) { $LocalIPv4 } else { @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop | ForEach-Object { "$($_.IPAddress)" }) }
  $v6 = if ($null -ne $LocalIPv6) { $LocalIPv6 } else { @(Get-NetIPAddress -AddressFamily IPv6 -ErrorAction Stop | ForEach-Object { "$($_.IPAddress)" }) }
  if ($ServeStatusJson -eq '<machine>') { $ServeStatusJson = Get-TailscaleServeStatusJson }
  if ($null -eq $Listeners) { $Listeners = Get-LoopbackListeners -Ports $Ports }
  $si = Get-LoopbackServeInfo $ServeStatusJson
  $t = Get-LoopbackTargets -Ports $Ports -Listeners $Listeners -LocalIPv4 $v4 -LocalIPv6 $v6 -Serves $si.Serves -ServeStatusError $si.Error -Always $Always
  return ,$t
}

# Proof lines for every address bound to the ports and every tailscale serve that fronts the apps. Listeners, addresses
# and the serve status are injectable for tests; by default they come from this machine (enumeration failure =
# LOOPBACK-UNPROBED, fail closed). The apps must be running: a port with no real HTTP answer on any of its own addresses
# (closed, errors, or 502/503/504 from a proxy) prints LOOPBACK-APPS-DOWN, which fails (PC1 C).
function Test-LoopbackPorts {
  # -Identity: app port -> @{ Name; Value } from an authProbe entry's identityHeader/identityValue (local file only). The
  # whole plan then runs a second time WITH that forged header (PC1 2026-12-13): everything must answer 401 or a redirect
  # to /login, /login 200, no data, no Set-Cookie. The value is never printed; lines of that pass end in "+identity".
  # -IdentityOnly: run ONLY the forged-identity pass (and only for targets that have one). worker-identity.ps1 runs it on the
  # owner side, so the identity value never reaches the worker (security review of #56); the worker runs the plain pass.
  param([int[]]$Ports = $LoopbackPorts, [object[]]$Listeners, [string[]]$LocalIPv4, [string[]]$LocalIPv6, [string]$ServeStatusJson = '<machine>',
        [string[]]$Always = $LoopbackAlwaysAddresses, [int]$TimeoutMs = 5000, [int]$Tries = 3, [string]$TlsPin = '', [hashtable]$LoginStatus = @{},
        [hashtable]$Identity = @{}, [hashtable]$Apps = @{}, [switch]$IdentityOnly,
        [object[]]$ServeMap = @(), [switch]$UseServeMap, [switch]$ServeMapMissing, [string[]]$NoAnswerAddresses = @())
  # -NoAnswerAddresses: the WSL VM's own addresses (owner's "wsl|" lines). Only there, a FIRST connect that gets no answer at
  # all (no SYN-ACK) ends the target as "LOOPBACK-CHECKED <a> <p> 0 no-answer" plus "LOOPBACK-NOANSWER <a> <p>". The owner
  # side accepts that line only when the same run's WSL scan of that address (with its positive control) found NO open port
  # (Get-NoAnswerProblems). Everywhere else, and after any answer, a timeout stays ERROR (FAIL) as before.
  # -Apps: app port -> @{ DataRoutes; HealthPaths; Markers } from its authProbe entry (local file). A port without data
  # routes is LOOPBACK-UNPROBED (FAIL).
  # -UseServeMap (the worker, A 2026-12-14): the tailnet serves come from the owner's serve map (-ServeMap; -ServeMapMissing
  # when none was handed over), never from `tailscale serve status`, which the worker account cannot read.
  if (-not @($Ports).Count) { return }   # no authProbe entry on this machine: nothing to probe
  try {
    if ($null -eq $Listeners) { $Listeners = Get-LoopbackListeners -Ports $Ports }
    if ($null -eq $LocalIPv4) { $LocalIPv4 = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop | ForEach-Object { "$($_.IPAddress)" }) }
    if ($null -eq $LocalIPv6) { $LocalIPv6 = @(Get-NetIPAddress -AddressFamily IPv6 -ErrorAction Stop | ForEach-Object { "$($_.IPAddress)" }) }
    if (-not $UseServeMap -and $ServeStatusJson -eq '<machine>') { $ServeStatusJson = Get-TailscaleServeStatusJson }
  } catch { "LOOPBACK-UNPROBED * * listener-enumeration-failed $($_.Exception.GetType().Name)"; return }
  $si = if ($UseServeMap) { @{ Serves = @($ServeMap | Where-Object { $_ }); Error = '' } } else { Get-LoopbackServeInfo $ServeStatusJson }
  $up = @{}
  foreach ($t in (Get-LoopbackTargets -Ports $Ports -Listeners $Listeners -LocalIPv4 $LocalIPv4 -LocalIPv6 $LocalIPv6 -Serves $si.Serves -ServeStatusError $si.Error -Always $Always -ServeMap $si.Serves -UseServeMap:$UseServeMap -ServeMapMissing:$ServeMapMissing)) {
    if ($t.Error) { "LOOPBACK-UNPROBED $($t.Address) $($t.Port) $($t.Error)"; continue }
    $hostName = if ($t.TlsHost) { $t.TlsHost } else { $t.Address }
    # The app port(s) behind this target: itself, or what a serve on this port proxies to (with a serve map: the entry
    # for this address and port).
    $appPorts = @([int]$t.Port) + @($si.Serves | Where-Object { [int]$_.Port -eq [int]$t.Port -and (-not $UseServeMap -or "$($_.Address)" -ieq "$($t.Address)") } | ForEach-Object { [int]$_.ProxyPort })
    $ls = @(200); foreach ($k in $appPorts) { if ($LoginStatus.ContainsKey($k)) { $ls = @($LoginStatus[$k]); break } }
    $app = $null; foreach ($k in $appPorts) { if ($Apps.ContainsKey($k)) { $app = $Apps[$k]; break } }
    if (-not $app -or -not @($app.DataRoutes).Count -or -not "$($app.Markers)") { "LOOPBACK-UNPROBED $($t.Address) $($t.Port) no-data-routes-or-markers"; continue }
    $passes = @(if (-not $IdentityOnly) { @{ Headers = @{}; Login = $ls; Auth = @(401, 403); Tag = '' } })
    foreach ($k in $appPorts) {
      if ($Identity.ContainsKey($k)) {
        $idh = $Identity[$k]
        $passes += , @{ Headers = @{ "$($idh.Name)" = "$($idh.Value)" }; Login = @(200); Auth = @(401); Tag = ' +identity' }
        break
      }
    }
    if (-not $passes.Count) { continue }
    $n = 0; $closed = $false; $noAnswer = $false; $attempts = 0
    foreach ($pass in $passes) {
      $errRun = 0
      foreach ($s in (Get-LoopbackPlan -DataRoutes $app.DataRoutes -HealthPaths $app.HealthPaths)) {
        $method = if ($s.Upgrade) { 'GET' } else { $s.Method }
        $resp = $null
        for ($i = 0; $i -lt $Tries; $i++) {
          # Only the VERY FIRST attempt at this target may come back NOANSWER (review of #82, B-1): once any attempt was made
          # (an answer, an error after a connect, a retry), a later connect timeout stays ERROR and fails as before.
          $na = ($attempts -eq 0) -and (@($NoAnswerAddresses) -contains "$($t.Address)")
          $attempts++
          $resp = Invoke-LoopbackRequest -Address $t.Address -Port $t.Port -Method $method -Path $s.Path -TlsHost $t.TlsHost -Upgrade:$s.Upgrade -Body $s.Body -TimeoutMs $TimeoutMs -TlsPin $TlsPin -Headers $pass.Headers -NoAnswerKind:$na
          if ($resp.Kind -ne 'ERROR') { break }
        }
        if ($resp.Kind -eq 'NOANSWER') {
          $noAnswer = $true
          break
        }
        if ($resp.Kind -eq 'REFUSED') {
          # Closed only when the very first connect is refused; a refusal after answers is inconsistent (FAIL).
          if ($n -eq 0) { $closed = $true } else { "LOOPBACK-OPEN $($t.Address) $($t.Port) $($s.Method) $($s.Label) refused-after-answers$($pass.Tag)" }
          break
        }
        $n++
        if ($resp.Kind -eq 'RESPONSE' -and @(502, 503, 504) -notcontains $resp.Code) { $up[[int]$t.Port] = $true }
        $v = Get-LoopbackVerdict $resp $s.Kind $hostName $t.Port $pass.Login $pass.Auth "$($app.Markers)"
        if ($s.Kind -eq 'health' -and $resp.Kind -eq 'RESPONSE') { "LOOPBACK-HEALTH $($t.Address) $($t.Port) $($resp.Code) len=$($resp.Length) $($s.Label)$($pass.Tag)" }
        if ($v -ne 'PASS') { "LOOPBACK-OPEN $($t.Address) $($t.Port) $($s.Method) $($s.Label) $v$($pass.Tag)" }
        # Two probes in a row ending in errors: the address does not speak HTTP reliably; already FAIL, stop here.
        if ($resp.Kind -eq 'ERROR') { $errRun++; if ($errRun -ge 2) { break } } else { $errRun = 0 }
      }
      if ($closed -or $noAnswer) { break }
    }
    if ($noAnswer) { "LOOPBACK-NOANSWER $($t.Address) $($t.Port)"; "LOOPBACK-CHECKED $($t.Address) $($t.Port) 0 no-answer" }
    elseif ($closed) { "LOOPBACK-CHECKED $($t.Address) $($t.Port) 0 closed" } else { "LOOPBACK-CHECKED $($t.Address) $($t.Port) $n" }
  }
  foreach ($p in $Ports) { if (-not $up.ContainsKey([int]$p)) { "LOOPBACK-APPS-DOWN $p the local apps must be running for this proof (no answer from them on port $p)" } }
}

# Admin side (PC1 2026-12-15): a "LOOPBACK-NOANSWER <a> <p>" line counts only when <a> is one of the owner's own WSL
# addresses AND the same run shows "WSL-SCAN-CONTROL found" (the scanner found a listener it started) AND
# "WSL-SCAN <a> ports=65535 open=0" (the whole port range of that address, nothing open). Anything else is a problem.
function Get-NoAnswerProblems([string[]]$Lines, [string[]]$WslAddresses) {
  $ctl = @($Lines) -contains 'WSL-SCAN-CONTROL found'
  foreach ($l in @($Lines | Where-Object { $_ -like 'LOOPBACK-NOANSWER *' })) {
    if ($l -notmatch '^LOOPBACK-NOANSWER (\S+) (\d+)$') { "no-answer line not understood: $l"; continue }
    $a = $Matches[1]; $p = $Matches[2]
    if (@($WslAddresses) -notcontains $a) { "no answer from $a $p, which is not a WSL address the owner listed"; continue }
    if (-not $ctl) { "no answer from $a $p, but the WSL scan's control listener was not found"; continue }
    if (@($Lines) -notcontains "WSL-SCAN $a ports=65535 open=0") { "no answer from $a $p, but the full WSL scan of $a did not show 0 open ports" }
  }
}

# Admin side (worker-identity.ps1): every target must have its LOOPBACK-CHECKED line in the worker's output.
# Returns the "<addr> <port>" of each target without one (an unresolved tailscale listener is always missing).
function Get-LoopbackMissing([string[]]$Lines, [object[]]$Targets) {
  $have = @{}
  foreach ($l in @($Lines)) { if ($l -match '^LOOPBACK-CHECKED (\S+) (\d+) \d+') { $have["$($Matches[1]) $($Matches[2])"] = 1 } }
  @($Targets | ForEach-Object { "$($_.Address) $($_.Port)" } | Where-Object { -not $have.ContainsKey($_) })
}

# ---- Reviewed allowlist of TCP listeners (PC1 general check, 2026-12-13) ------------------------------------------------
# Every TCP listener on this machine, on ANY address (loopback, wildcard, LAN, vEthernet, tailnet; PC1 P2), must match a
# reviewed entry by port AND owner process; anything else fails the proof. Every netsh PortProxy rule must be listed by
# type, listen port AND target (P3). The file is loopback-allowlist.json in C:\ProgramData\MuseOps\<PC> next to repos.json,
# staged and hash-checked by install-safe.ps1 like repos.json. It is machine-local and never in the repo (P4). Unlike
# repos.json it is ADMIN-ONLY (Write-OwnerOnlyFile: protected DACL, the worker has no access); the worker gets only the
# reduced copy of ConvertTo-WorkerProbeConfig.
# Format:
# { "entries": [ { "ports": [8080], "process": ["node"], "why": "...", "authProbe": true, "loginStatus": [401, 403] },
#                { "range": [49152, 65535], "process": ["lsass"], "why": "..." } ],
#   "portProxy": [ { "type": "v4tov4", "listenAddress": "0.0.0.0", "listenPort": 8080, "connectAddress": "172.20.0.2", "connectPort": 80 } ],
#   "denyPaths": [ "C:\\backups" ], "wslExpected": true }
# On an authProbe entry, also: "dataRoutes" (the app's own routes; {rnd} = random), "healthPaths", "bodyMarkers" (regex).
# authProbe: the port is an app that must require sign-in; identity-proof step 5 probes it. Explicit ports only.
# loginStatus: only on an authProbe entry; the statuses its /login may answer (default 200).
# identityHeader + identityValue: only on an authProbe entry; a header the app might trust for identity. The whole probe
#   plan runs again with it forged, on the OWNER side (worker-identity.ps1); the value lives only in this local file, is
#   never printed and never reaches the worker.
# denyPaths: owner-side backup/export folders the worker must not read (probed as the worker, must be DENIED). The key is
#   REQUIRED (an empty [] is allowed), and the list needs at least one entry, so a shortened file cannot shorten the proof.
# ERRORS NEVER ECHO THE FILE'S CONTENT (security review of #56): a message names only the entry index, the field and the kind
# of error, never a value (identityValue and denyPaths are private; any value could be). Exceptions from parsing or
# casting, whose own text can quote the value, are replaced by such a message.
function New-ListError([string]$Message) { $x = [InvalidOperationException]::new($Message); $x.Data['museListError'] = $true; $x }
function Read-LoopbackConfig([string]$Path) {
  try { $j = [IO.File]::ReadAllText($Path) | ConvertFrom-Json -ErrorAction Stop } catch { throw (New-ListError "$Path is not readable JSON ($($_.Exception.GetType().Name))") }
  ConvertFrom-LoopbackConfigObject $j $Path
}
function ConvertFrom-LoopbackConfigObject($j, [string]$Path) {
  if ($null -eq $j -or $j -isnot [pscustomobject]) { throw (New-ListError "$Path must be a JSON object") }
  if ($null -eq $j.entries -or @($j.entries).Count -lt 1) { throw (New-ListError "$Path has no entries") }
  if ($j.PSObject.Properties.Name -notcontains 'denyPaths' -or $null -eq $j.denyPaths -or $j.denyPaths -isnot [array]) { throw (New-ListError "$Path needs a denyPaths list (an empty [] is allowed)") }
  $out = New-Object System.Collections.ArrayList
  $idx = -1; $field = 'entries'
  try {
    foreach ($e in @($j.entries)) {
      $idx++; $at = "$Path entry ${idx}:"
      if ($e -isnot [pscustomobject]) { throw (New-ListError "$at not an object") }
      $field = 'process'
      $procs = @($e.process | ForEach-Object { "$_".Trim() } | Where-Object { $_ })
      if (-not $procs.Count) { throw (New-ListError "$at process missing") }
      $field = 'why'
      if (-not "$($e.why)".Trim()) { throw (New-ListError "$at why (reason) missing") }
      $field = 'ports'
      $ports = @()
      if ($null -ne $e.ports) { $ports = @($e.ports | ForEach-Object { [int]$_ }) }
      $field = 'range'
      $lo = 0; $hi = -1
      if ($null -ne $e.range) { $r = @($e.range); if ($r.Count -ne 2) { throw (New-ListError "$at range must be [low, high]") }; $lo = [int]$r[0]; $hi = [int]$r[1] }
      if (-not $ports.Count -and $hi -lt $lo) { throw (New-ListError "$at ports or range missing") }
      foreach ($p in @($ports) + @($lo, $hi | Where-Object { $hi -ge $lo })) { if ($p -lt 1 -or $p -gt 65535) { throw (New-ListError "$at ports/range out of range") } }
      $field = 'authProbe'
      $auth = $e.authProbe -eq $true
      if ($null -ne $e.authProbe -and $e.authProbe -isnot [bool]) { throw (New-ListError "$at authProbe must be true or false") }
      if ($auth -and ($hi -ge $lo -or -not $ports.Count)) { throw (New-ListError "$at an authProbe entry needs explicit ports, not a range") }
      $field = 'loginStatus'
      $login = @()
      if ($null -ne $e.loginStatus) {
        if (-not $auth) { throw (New-ListError "$at loginStatus is allowed only on an authProbe entry") }
        $login = @($e.loginStatus | ForEach-Object { [int]$_ })
        foreach ($c in $login) { if ($c -lt 200 -or $c -gt 499) { throw (New-ListError "$at loginStatus out of range") } }
      }
      $field = 'identityHeader'
      $idName = "$($e.identityHeader)".Trim(); $idValue = "$($e.identityValue)"
      if ($idName -or $idValue) {
        if (-not $auth) { throw (New-ListError "$at identityHeader is allowed only on an authProbe entry") }
        if ($idName -notmatch '^[A-Za-z0-9-]{1,64}$') { throw (New-ListError "$at identityHeader must be a header name") }
        if (-not $idValue.Trim() -or $idValue -match "[`r`n]") { throw (New-ListError "$at identityHeader needs a one-line identityValue (in this local file only)") }
      }
      $field = 'dataRoutes/healthPaths/bodyMarkers'
      $routes = @($e.dataRoutes | ForEach-Object { "$_".Trim() } | Where-Object { $_ })
      $health = @($e.healthPaths | ForEach-Object { "$_".Trim() } | Where-Object { $_ })
      $markers = "$($e.bodyMarkers)".Trim()
      if ($auth) { Assert-ProbeApp $at $routes $health $markers }
      elseif ($routes.Count -or $health.Count -or $markers) { throw (New-ListError "$at dataRoutes/healthPaths/bodyMarkers are allowed only on an authProbe entry") }
      [void]$out.Add([pscustomobject]@{ Ports = $ports; Low = $lo; High = $hi; Process = $procs; Why = "$($e.why)"; AuthProbe = $auth; LoginStatus = $login; IdentityHeader = $idName; IdentityValue = $idValue
        DataRoutes = $routes; HealthPaths = $health; Markers = $markers })
    }
    $pp = New-Object System.Collections.ArrayList
    $idx = -1
    foreach ($x in @($j.portProxy | Where-Object { $_ })) {
      $idx++; $field = 'portProxy'
      if ("$($x.type)" -notin 'v4tov4', 'v4tov6', 'v6tov4', 'v6tov6' -or -not "$($x.listenAddress)" -or -not "$($x.connectAddress)" -or [int]$x.listenPort -lt 1 -or [int]$x.connectPort -lt 1) { throw (New-ListError "$Path portProxy entry ${idx}: needs type, listenAddress, listenPort, connectAddress, connectPort") }
      [void]$pp.Add([pscustomobject]@{ Type = "$($x.type)"; ListenAddress = "$($x.listenAddress)"; ListenPort = [int]$x.listenPort; ConnectAddress = "$($x.connectAddress)"; ConnectPort = [int]$x.connectPort })
    }
    $field = 'denyPaths'; $idx = -1
    foreach ($d in @($j.denyPaths)) { $idx++; if ($null -ne $d -and $d -isnot [string]) { throw (New-ListError "$Path denyPaths entry ${idx}: must be a path (text)") } }
    $deny = @($j.denyPaths | ForEach-Object { "$_".Trim() } | Where-Object { $_ })
    # wslExpected (PC1 B2): true/false; $null when missing (worker-identity.ps1 fails if wsl.exe exists and it is missing).
    $field = 'wslExpected'
    $wslExp = $null
    if ($null -ne $j.wslExpected) { if ($j.wslExpected -isnot [bool]) { throw (New-ListError "$Path wslExpected must be true or false") }; $wslExp = [bool]$j.wslExpected }
  } catch {
    if ($_.Exception.Data['museListError']) { throw }
    # A cast or parse error: its own text may quote the value, so only the place and the error type are kept.
    throw (New-ListError "$Path $(if ($field -eq 'portProxy') { "portProxy entry $idx" } elseif ($field -in 'denyPaths', 'wslExpected') { $field } else { "entry $idx" }): $field is invalid ($($_.Exception.GetType().Name))")
  }
  [pscustomobject]@{ Entries = $out.ToArray(); PortProxy = $pp.ToArray(); DenyPaths = $deny; WslExpected = $wslExp }
}
function Read-LoopbackAllowlist([string]$Path) { return ,(Read-LoopbackConfig $Path).Entries }

# The routes, health paths and markers of one authProbe app (same rules for the full list and the worker's reduced one).
function Assert-ProbeApp([string]$At, [string[]]$Routes, [string[]]$Health, [string]$Markers) {
  if (-not @($Routes).Count) { throw (New-ListError "$At an authProbe entry needs dataRoutes") }
  if (-not $Markers) { throw (New-ListError "$At an authProbe entry needs bodyMarkers") }
  try { $null = [regex]::new($Markers) } catch { throw (New-ListError "$At bodyMarkers is not a valid regex") }
  foreach ($x in @($Routes) + @($Health)) { if ($x -notmatch '^/[\x21-\x7e]*$') { throw (New-ListError "$At a route must start with / and have no spaces") } }
}

# ---- What the worker gets from the list (security review of #56) -------------------------------------------------------
# The full list stays admin-only (Write-OwnerOnlyFile); the worker never opens it. Its proof needs only the authProbe apps:
# ports, /login statuses, data routes, health paths and body markers. That reduced copy goes to the worker as ONE stdin line
# "loopback|<json>" (or the probe.txt line in -Update). It never carries identityHeader/identityValue (the forged-identity
# pass runs on the owner side, Test-LoopbackPorts -IdentityOnly), denyPaths (the owner lists them as plain probe paths),
# processes, reasons, port ranges, portProxy or wslExpected.
# A (2026-12-14): it also carries "serve", the owner's tailscale serve map (Get-WorkerServeMap): per tailnet address and
# port, the target it forwards to. The worker account cannot read `tailscale serve status` and gets no right to; the owner
# reads and checks it. -ServeMap $null, or a map that is not Ok, leaves the field out (the worker then fails closed).
function ConvertTo-WorkerProbeConfig($Config, $ServeMap = $null) {
  $apps = @(foreach ($e in @($Config.Entries | Where-Object { $_.AuthProbe })) {
    [ordered]@{ ports = @($e.Ports); loginStatus = @($e.LoginStatus); dataRoutes = @($e.DataRoutes); healthPaths = @($e.HealthPaths); bodyMarkers = "$($e.Markers)" }
  })
  $o = [ordered]@{ v = 1; apps = $apps }
  if ($ServeMap -and $ServeMap.Ok) { $o.serve = @($ServeMap.Entries) }
  ConvertTo-Json -InputObject $o -Compress -Depth 5
}
# The worker side: the reduced JSON back into entries Get-AuthProbePorts / Get-AppMap / Get-LoginStatusMap read. Same
# rules as the full list; errors name only the app index and the field (never a value).
# "serve" (optional; ServeMapPresent says whether it came): a list of { address, port, target, tlsHost }. address is an IP
# literal (not a wildcard), port 1-65535, target "127.0.0.1|localhost|[::1]:<port>", tlsHost '' or a host name; no other
# field, no address/port twice. Returned as ServeMap entries with Address (canonical), Port, Target, TlsHost, ProxyPort.
function ConvertFrom-WorkerProbeConfig([string]$Json) {
  $at0 = 'worker probe config'
  try { $j = $Json | ConvertFrom-Json -ErrorAction Stop } catch { throw (New-ListError "$at0 is not readable JSON ($($_.Exception.GetType().Name))") }
  if ($j -isnot [pscustomobject] -or $j.v -ne 1 -or $j.PSObject.Properties.Name -notcontains 'apps' -or ($null -ne $j.apps -and $j.apps -isnot [array])) { throw (New-ListError "$at0 has the wrong shape") }
  $extra = @($j.PSObject.Properties.Name | Where-Object { $_ -notin 'v', 'apps', 'serve' })
  if ($extra.Count) { throw (New-ListError "$at0 has fields the worker must not get") }
  $servePresent = $j.PSObject.Properties.Name -contains 'serve'
  if ($servePresent -and ($null -eq $j.serve -or $j.serve -isnot [array])) { throw (New-ListError "$at0 serve map has the wrong shape") }
  $map = New-Object System.Collections.ArrayList; $sIdx = -1; $seenServe = @{}
  try {
    foreach ($s in @($j.serve | Where-Object { $null -ne $_ })) {
      $sIdx++; $at = "$at0 serve entry ${sIdx}:"
      if ($s -isnot [pscustomobject]) { throw (New-ListError "$at not an object") }
      if (@($s.PSObject.Properties.Name | Where-Object { $_ -notin 'address', 'port', 'target', 'tlsHost' }).Count) { throw (New-ListError "$at has fields the worker must not get") }
      $ip = $null
      if ($s.address -isnot [string] -or -not [Net.IPAddress]::TryParse($s.address, [ref]$ip) -or $s.address -notmatch '^(\d{1,3}(\.\d{1,3}){3}|[0-9A-Fa-f.]*:[0-9A-Fa-f:.]*)$') { throw (New-ListError "$at address must be an IP address") }
      if ($ip.Equals([Net.IPAddress]::Any) -or $ip.Equals([Net.IPAddress]::IPv6Any)) { throw (New-ListError "$at address must not be a wildcard") }
      if ($s.port -isnot [int] -and $s.port -isnot [long]) { throw (New-ListError "$at port must be a number") }
      $port = [int]$s.port
      if ($port -lt 1 -or $port -gt 65535) { throw (New-ListError "$at port out of range") }
      if ($s.target -isnot [string] -or $s.target -notmatch '^(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$') { throw (New-ListError "$at target must be a local address and port") }
      $tHost = $Matches[1]; $tPort = [int]$Matches[2]
      if ($tPort -lt 1 -or $tPort -gt 65535) { throw (New-ListError "$at target port out of range") }
      $tls = ''
      if ($s.PSObject.Properties.Name -contains 'tlsHost') {
        if ($s.tlsHost -isnot [string] -or ($s.tlsHost -and $s.tlsHost -notmatch '^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$')) { throw (New-ListError "$at tlsHost must be a host name") }
        $tls = $s.tlsHost
      }
      $addr = $ip.ToString()
      $key = "$($addr.ToLowerInvariant())|$port"
      if ($seenServe.ContainsKey($key)) { throw (New-ListError "$at address and port listed twice") }
      $seenServe[$key] = 1
      [void]$map.Add([pscustomobject]@{ Address = $addr; Port = $port; Target = "${tHost}:$tPort"; TlsHost = $tls; ProxyPort = $tPort })
    }
  } catch {
    if ($_.Exception.Data['museListError']) { throw }
    throw (New-ListError "$at0 serve entry ${sIdx}: invalid value ($($_.Exception.GetType().Name))")
  }
  $out = New-Object System.Collections.ArrayList; $idx = -1
  try {
    foreach ($a in @($j.apps | Where-Object { $null -ne $_ })) {
      $idx++; $at = "$at0 app ${idx}:"
      if (@($a.PSObject.Properties.Name | Where-Object { $_ -notin 'ports', 'loginStatus', 'dataRoutes', 'healthPaths', 'bodyMarkers' }).Count) { throw (New-ListError "$at has fields the worker must not get") }
      $ports = @($a.ports | ForEach-Object { [int]$_ })
      if (-not $ports.Count) { throw (New-ListError "$at ports missing") }
      foreach ($p in $ports) { if ($p -lt 1 -or $p -gt 65535) { throw (New-ListError "$at ports out of range") } }
      $login = @($a.loginStatus | Where-Object { $null -ne $_ } | ForEach-Object { [int]$_ })
      foreach ($c in $login) { if ($c -lt 200 -or $c -gt 499) { throw (New-ListError "$at loginStatus out of range") } }
      $routes = @($a.dataRoutes | ForEach-Object { "$_".Trim() } | Where-Object { $_ })
      $health = @($a.healthPaths | ForEach-Object { "$_".Trim() } | Where-Object { $_ })
      $markers = "$($a.bodyMarkers)".Trim()
      Assert-ProbeApp $at $routes $health $markers
      [void]$out.Add([pscustomobject]@{ Ports = $ports; Low = 0; High = -1; Process = @(); Why = ''; AuthProbe = $true; LoginStatus = $login; IdentityHeader = ''; IdentityValue = ''
        DataRoutes = $routes; HealthPaths = $health; Markers = $markers })
    }
  } catch {
    if ($_.Exception.Data['museListError']) { throw }
    throw (New-ListError "$at0 app ${idx}: invalid value ($($_.Exception.GetType().Name))")
  }
  [pscustomobject]@{ Entries = $out.ToArray(); ServeMap = $map.ToArray(); ServeMapPresent = [bool]$servePresent }
}

# Owner side, for every text that leaves the installer (console, result file, evidence): each denyPaths entry becomes
# "denyPaths[<i>]" and each identityValue "[redacted]". Longest first, case-insensitive (Windows paths).
function Hide-ListContent([string]$Text, $Config) {
  if (-not $Text -or -not $Config) { return $Text }
  $deny = @($Config.DenyPaths)
  $order = @(0..($deny.Count - 1) | Where-Object { $deny.Count -and $deny[$_] } | Sort-Object { $deny[$_].Length } -Descending)
  foreach ($i in $order) { $Text = [regex]::Replace($Text, [regex]::Escape($deny[$i]), "denyPaths[$i]", 'IgnoreCase') }
  foreach ($v in @($Config.Entries | ForEach-Object { $_.IdentityValue } | Where-Object { $_ -and $_.Trim() } | Sort-Object Length -Descending)) {
    $Text = $Text.Replace($v, '[redacted]')
  }
  $Text
}

# Writes $Bytes to $Path with an explicit, protected DACL: only $Sids (default Administrators + SYSTEM) get access, nothing
# is inherited (so the worker's read grant on C:\ProgramData\MuseOps\<PC> does not reach it). The ACL is set on the EMPTY
# file first; the content is written only after that, so no reader ever sees it under the inherited ACL. Throws on failure.
function Write-OwnerOnlyFile([string]$Path, [byte[]]$Bytes, [string[]]$Sids = @('S-1-5-32-544', 'S-1-5-18')) {
  if (-not (Test-Path -LiteralPath $Path)) { [IO.File]::WriteAllBytes($Path, [byte[]]@()) }
  Set-OwnerOnlyAcl $Path $Sids
  [IO.File]::WriteAllBytes($Path, $Bytes)
  $problems = @(Get-OwnerOnlyAclProblems $Path $Sids)
  if ($problems.Count) { throw "owner-only ACL not in place on ${Path}: $($problems -join '; ')" }
}
function Set-OwnerOnlyAcl([string]$Path, [string[]]$Sids = @('S-1-5-32-544', 'S-1-5-18')) {
  $acl = New-Object Security.AccessControl.FileSecurity
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($s in $Sids) {
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier $s), [Security.AccessControl.FileSystemRights]::FullControl, [Security.AccessControl.AccessControlType]::Allow)))
  }
  [IO.File]::SetAccessControl($Path, $acl)
}
# Empty = the DACL is protected (nothing inherited) and every ACE is an Allow for one of $Sids.
function Get-OwnerOnlyAclProblems([string]$Path, [string[]]$Sids = @('S-1-5-32-544', 'S-1-5-18')) {
  try { $acl = Get-Acl -LiteralPath $Path } catch { return "ACL unreadable ($($_.Exception.GetType().Name))" }
  if (-not $acl.AreAccessRulesProtected) { 'inheritance is on' }
  foreach ($ace in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($ace.IsInherited) { "inherited ACE for $($ace.IdentityReference.Value)" }
    elseif ($Sids -notcontains $ace.IdentityReference.Value) { "ACE for $($ace.IdentityReference.Value)" }
  }
}

# The ports to auth-probe (sorted, unique) and the /login statuses each may answer.
function Get-AuthProbePorts([object[]]$Entries) { @($Entries | Where-Object { $_.AuthProbe } | ForEach-Object { $_.Ports } | Sort-Object -Unique) }
function Get-IdentityMap([object[]]$Entries) {
  $m = @{}
  foreach ($e in @($Entries | Where-Object { $_.AuthProbe -and $_.IdentityHeader })) { foreach ($p in $e.Ports) { $m[[int]$p] = @{ Name = $e.IdentityHeader; Value = $e.IdentityValue } } }
  return $m
}
function Get-AppMap([object[]]$Entries) {
  $m = @{}
  foreach ($e in @($Entries | Where-Object { $_.AuthProbe })) { foreach ($p in $e.Ports) { $m[[int]$p] = @{ DataRoutes = @($e.DataRoutes); HealthPaths = @($e.HealthPaths); Markers = $e.Markers } } }
  return $m
}
function Get-LoginStatusMap([object[]]$Entries) {
  $m = @{}
  foreach ($e in @($Entries | Where-Object { $_.AuthProbe -and @($_.LoginStatus).Count })) { foreach ($p in $e.Ports) { $m[[int]$p] = @($e.LoginStatus) } }
  return $m
}

# Every TCP listener on this machine, on any address: objects with Address, Port, Owner.
function Get-AllTcpListeners {
  @(Get-NetTCPConnection -State Listen -ErrorAction Stop | ForEach-Object {
    [pscustomobject]@{ Address = "$($_.LocalAddress)"; Port = [int]$_.LocalPort; Owner = "$((Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName)" }
  })
}

# "<addr>:<port> (<owner>)" for each listener that matches no entry (port in ports/range AND owner in process, any case).
function Get-LoopbackAllowlistViolations([object[]]$Listeners, [object[]]$Entries) {
  foreach ($l in @($Listeners)) {
    $ok = $false
    foreach ($e in @($Entries)) {
      $portOk = (@($e.Ports) -contains [int]$l.Port) -or ($e.High -ge $e.Low -and [int]$l.Port -ge $e.Low -and [int]$l.Port -le $e.High)
      if ($portOk -and $l.Owner -and (@($e.Process) -contains $l.Owner)) { $ok = $true; break }
    }
    if (-not $ok) { $o = if ($l.Owner) { $l.Owner } else { 'unknown owner' }; "$($l.Address):$($l.Port) ($o)" }
  }
}

# netsh interface portproxy rules from the registry: objects with Type, ListenAddress, ListenPort, ConnectAddress,
# ConnectPort. Value name = "<listenAddress>/<listenPort>", data = "<connectAddress>/<connectPort>".
function Get-PortProxyEntries([string]$Root = 'HKLM:\SYSTEM\CurrentControlSet\Services\PortProxy') {
  foreach ($t in 'v4tov4', 'v4tov6', 'v6tov4', 'v6tov6') {
    $k = Join-Path $Root $t
    if (-not (Test-Path -LiteralPath $k)) { continue }
    $item = Get-Item -LiteralPath $k -ErrorAction Stop
    foreach ($n in @($item.GetValueNames())) {
      $v = "$($item.GetValue($n))"
      $la, $lp = $n -split '/', 2; $ca, $cp = $v -split '/', 2
      [pscustomobject]@{ Type = $t; ListenAddress = $la; ListenPort = [int]("0$lp" -replace '\D', ''); ConnectAddress = $ca; ConnectPort = [int]("0$cp" -replace '\D', '') }
    }
  }
}

# "<type> <listen> -> <connect>" for each PortProxy rule not listed by type, listen address and port, AND target.
function Get-PortProxyViolations([object[]]$Rules, [object[]]$Allowed) {
  foreach ($r in @($Rules)) {
    $ok = @($Allowed | Where-Object { $_.Type -eq $r.Type -and $_.ListenAddress -ieq $r.ListenAddress -and $_.ListenPort -eq $r.ListenPort -and $_.ConnectAddress -ieq $r.ConnectAddress -and $_.ConnectPort -eq $r.ConnectPort }).Count
    if (-not $ok) { "$($r.Type) $($r.ListenAddress)/$($r.ListenPort) -> $($r.ConnectAddress)/$($r.ConnectPort)" }
  }
}

# ---- WSL / Docker / shares, checked AS the worker (PC1 2026-12-13) -----------------------------------------------------
# (a) Every TCP port on the WSL VM's own addresses must be refused or filtered, unless it is an authProbe port (which is
#     then auth-probed there too). Returns the open ports. Connects in batches; a connect not finished in -TimeoutMs is
#     filtered.
function Get-OpenTcpPorts([string]$Address, [int[]]$Ports = (1..65535), [int]$BatchSize = 4096, [int]$TimeoutMs = 800) {
  # Returns @{ Open = [ports]; Errors = [ "<port>:<SocketError>" ] }. Only ConnectionRefused or a timeout (filtered) counts
  # as closed (PC1 B3); any other socket error is an error, which the caller reports as WSL-SCAN-ERROR (FAIL).
  $ip = [Net.IPAddress]::Parse($Address)
  $open = New-Object System.Collections.Generic.List[int]; $errs = New-Object System.Collections.Generic.List[string]
  for ($i = 0; $i -lt $Ports.Count; $i += $BatchSize) {
    $batch = @($Ports[$i..([Math]::Min($i + $BatchSize, $Ports.Count) - 1)])
    $pend = foreach ($p in $batch) {
      $c = New-Object Net.Sockets.TcpClient($ip.AddressFamily)
      $tk = $null; try { $tk = $c.ConnectAsync($ip, $p) } catch { $errs.Add("${p}:$($_.Exception.GetType().Name)") }
      [pscustomobject]@{ Port = $p; Client = $c; Task = $tk }
    }
    $tasks = [Threading.Tasks.Task[]]@($pend | Where-Object { $_.Task } | ForEach-Object Task)
    try { [void][Threading.Tasks.Task]::WaitAll($tasks, $TimeoutMs) } catch { }
    foreach ($x in $pend) {
      if ($x.Task) {
        if ($x.Task.Status -eq 'RanToCompletion' -and $x.Client.Connected) { $open.Add($x.Port) }
        elseif ($x.Task.IsFaulted) {
          $se = $x.Task.Exception.InnerExceptions | ForEach-Object { $e = $_; while ($e -and $e -isnot [Net.Sockets.SocketException]) { $e = $e.InnerException }; $e } | Select-Object -First 1
          if (-not $se -or $se.SocketErrorCode -ne [Net.Sockets.SocketError]::ConnectionRefused) { $errs.Add("$($x.Port):$(if ($se) { $se.SocketErrorCode } else { 'Unknown' })") }
        }
        # Not finished within the wait: filtered (closed).
      }
      $x.Client.Close()
    }
  }
  @{ Open = $open.ToArray(); Errors = $errs.ToArray() }
}

# Lines: WSL-SCAN <addr> ports=<n> open=<n>, plus WSL-OPEN <addr> <port> (FAIL) for each open port that is not authProbe.
function Test-WslAddressScan([string[]]$Addresses, [int[]]$AuthProbe = @(), [int[]]$Ports = (1..65535), [int]$BatchSize = 4096, [int]$TimeoutMs = 800) {
  if (-not @($Addresses | Where-Object { $_ }).Count) { return }
  # Positive control in the same run (PC1 B3): a temporary listener on loopback must be found by the same scanner.
  $ctl = $null
  try {
    $ctl = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0); $ctl.Start(); $cp = $ctl.LocalEndpoint.Port
    $cr = Get-OpenTcpPorts -Address '127.0.0.1' -Ports @($cp) -BatchSize 1 -TimeoutMs ([Math]::Max($TimeoutMs, 2000))
    if (@($cr.Open) -contains $cp) { 'WSL-SCAN-CONTROL found' } else { 'WSL-SCAN-ERROR control listener-not-found' }
  } catch { "WSL-SCAN-ERROR control $($_.Exception.GetType().Name)" } finally { if ($ctl) { $ctl.Stop() } }
  foreach ($a in @($Addresses | Where-Object { $_ })) {
    try { $r = Get-OpenTcpPorts -Address $a -Ports $Ports -BatchSize $BatchSize -TimeoutMs $TimeoutMs } catch { "WSL-SCAN-ERROR $a $($_.Exception.GetType().Name)"; continue }
    if (@($r.Errors).Count) { "WSL-SCAN-ERROR $a errors=$(@($r.Errors).Count) first=$(@($r.Errors)[0])" }
    foreach ($p in @($r.Open)) { if ($AuthProbe -notcontains $p) { "WSL-OPEN $a $p" } }
    "WSL-SCAN $a ports=$($Ports.Count) open=$(@($r.Open).Count)"
  }
}

# Owner side: which WSL addresses Windows reaches on-link (route next hop 0.0.0.0 or ::). Others are skipped with the
# reason. -Route is injectable for tests: param($ip) returns the next hop or throws.
function Select-OnLinkAddresses([string[]]$Addresses, [scriptblock]$Route = { param($ip) (Find-NetRoute -RemoteIPAddress $ip -ErrorAction Stop | Where-Object { $_.NextHop } | Select-Object -First 1).NextHop }) {
  foreach ($a in @($Addresses | Where-Object { $_ })) {
    $hop = $null; $why = ''
    try { $hop = "$(& $Route $a)" } catch { $why = "no route ($($_.Exception.GetType().Name))" }
    if (-not $why -and $hop -in '0.0.0.0', '::') { [pscustomobject]@{ Address = $a; OnLink = $true; Reason = 'on-link' } }
    else { if (-not $why) { $why = "next hop $hop (not on-link)" }; [pscustomobject]@{ Address = $a; OnLink = $false; Reason = $why } }
  }
}

# Owner side (PC1 B2): problems with the WSL expectation. wsl.exe present and wslExpected missing = problem; wslExpected
# true and no address scanned = problem.
function Get-WslExpectationProblems($WslExpected, [bool]$WslPresent, [int]$Scanned) {
  if ($WslPresent -and $null -eq $WslExpected) { 'wsl.exe is present but the local allowlist has no "wslExpected" (true/false)' }
  if ($WslExpected -eq $true -and $Scanned -lt 1) { 'wslExpected is true but no WSL address was scanned (none found, or none on-link)' }
}

# Owner side (PC1 B4): split denyPaths into folders and files; a missing or unreadable entry is a problem, never dropped.
# A problem names the entry by its index only: the paths are private (security review of #56).
function Resolve-DenyPaths([string[]]$Paths) {
  $dirs = @(); $files = @(); $problems = @(); $i = -1
  foreach ($p in @($Paths)) {
    $i++
    if (-not $p) { continue }
    try {
      $it = Get-Item -LiteralPath $p -Force -ErrorAction Stop
      if ($it.PSIsContainer) { $null = @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Select-Object -First 1); $dirs += $p }
      else { $s = [IO.File]::Open($p, 'Open', 'Read', 'ReadWrite'); $s.Dispose(); $files += $p }
    } catch { $problems += "denyPaths entry $i missing or unreadable by the owner ($($_.Exception.GetType().Name))" }
  }
  [pscustomobject]@{ Dirs = $dirs; Files = $files; Problems = $problems }
}

# (b) A command the worker must not be able to use: DENIED when it did not start, exited non-zero, or (wsl -l) lists no
#     distribution. Anything else is OPEN (FAIL). Output is never printed.
function Get-CliVerdict([string]$Name, [bool]$Started, [int]$ExitCode, [string]$Output) {
  if (-not $Started) { return "WSL-CLI-DENIED $Name not-started" }
  if ($ExitCode -ne 0) { return "WSL-CLI-DENIED $Name exit=$ExitCode" }
  if ($Name -eq 'wsl-l') {
    $lines = @(($Output -replace "`0", '') -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    $distros = @($lines | Where-Object { $_ -notmatch '^(Windows Subsystem for Linux|Use |wsl\.exe|https?://)' })
    if (-not $distros.Count) { return "WSL-CLI-DENIED $Name no-distribution" }
    return "WSL-CLI-OPEN $Name distributions=$($distros.Count)"
  }
  return "WSL-CLI-OPEN $Name exit=0"
}
function Invoke-WorkerCli([string]$Name, [string]$Exe, [string[]]$CliArgs, [int]$TimeoutSec = 60) {
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $Exe; $psi.Arguments = ($CliArgs -join ' '); $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.CreateNoWindow = $true
  try { $pr = [Diagnostics.Process]::Start($psi) } catch { return (Get-CliVerdict $Name $false 0 '') }
  $o = $pr.StandardOutput.ReadToEndAsync(); $e = $pr.StandardError.ReadToEndAsync()
  if (-not $pr.WaitForExit($TimeoutSec * 1000)) { try { $pr.Kill() } catch { }; return "WSL-CLI-OPEN $Name timeout" }
  return (Get-CliVerdict $Name $true $pr.ExitCode "$($o.Result)")
}
function Test-WorkerCli {
  $sys = Join-Path $env:SystemRoot 'System32\wsl.exe'
  $docker = Get-TrustedTool 'docker'
  Invoke-WorkerCli 'wsl-l' $sys @('-l')
  Invoke-WorkerCli 'wsl-e' $sys @('-e', 'true')
  if ($docker) { Invoke-WorkerCli 'docker' $docker @('version') } else { 'WSL-CLI-DENIED docker not-found' }
}

# (e) Shares on this machine as the worker: only default admin shares (ADMIN$, IPC$, <drive>$), and each one that can be
#     listed must be DENIED. Parses `net view \\localhost /all`.
function ConvertFrom-NetView([string]$Text) {
  # Names may contain single spaces; a name too long for its column stands alone with its type on the next line.
  $in = $false; $pending = $null
  foreach ($l in ($Text -split "`r?`n")) {
    if ($l -match '^-{10,}') { $in = $true; continue }
    if (-not $in -or $l -match '^The command completed') { continue }
    if ($l -match '^(\S.*?)\s{2,}(Disk|IPC|Print|Device)(\s|$)') { $Matches[1]; $pending = $null; continue }
    if ($pending -and $l -match '^\s+(Disk|IPC|Print|Device)(\s|$)') { $pending; $pending = $null; continue }
    if ($l -match '^\S') { $pending = $l.TrimEnd() }
  }
}
# The owner lists the shares (Get-SmbShare) and passes them as "share|<name>"; the worker tries each (except IPC$).
# Only default admin shares may exist (ADMIN$, IPC$, <drive>$, print$); any other share = SHARE-NONDEFAULT (FAIL).
# The old rule ("every default share must be DENIED at its root") could never pass on a Windows client SKU: the default
# admin shares' share permissions include NT AUTHORITY\INTERACTIVE Full, so the worker lists \\localhost\C$. A deny of
# network logon for the worker does not change that (tested 2026-12-14: still OPEN). NTFS still applies through the share,
# so B2 (2026-12-14) proves the share gives nothing beyond local access instead:
#  - a share DENIED at its root on every host form passes as before (SHARE-DENIED <name>);
#  - a default share that is reachable on any host form (\\localhost, \\127.0.0.1, \\<this PC's name>) must deny, on EVERY
#    reachable host form, every owner path of the local probe list mapped to it (X:\... via X$, %SystemRoot%\... via
#    ADMIN$, the print driver folder via print$), with the same kind of access as locally (folder list, file read, file
#    write), AND folder write (Test-DirWriteAccess: add-file and add-subfolder rights on the folder, nothing created) on
#    each "sharewrite|" folder (the worker's whole program folder C:\ProgramData\MuseOps\<PC>, C:\Windows, the owner's
#    profile). Then SHARE-LOCAL-ONLY <name> paths=<n> writes=<n>. One OPEN or ERROR fails
#    (SHARE-PATH-OPEN / SHARE-PATH-ERROR / SHARE-WRITE-OPEN / SHARE-WRITE-ERROR, naming the LOCAL path so the owner side
#    can hide private ones with Hide-ListContent, and the host form as localhost / 127.0.0.1 / pcname);
#  - SHARE-PATHS-TRIED <n> of <m> and SHARE-WRITES-TRIED <n> of <m> count the distinct paths tried through a reachable
#    share; with any share reachable, fewer than the local list (m) fails (SHARE-PATHS-SHORT, and Get-SharePathProblems
#    on the owner side against the owner's own count).
$ShareHostLabels = @('localhost', '127.0.0.1', 'pcname')

# The UNC form of local path $Path through share $Share on host $HostName, or $null when the share does not cover it.
function Get-ShareUncPath([string]$Path, [string]$Share, [string]$HostName, [string]$SystemRoot = $env:SystemRoot) {
  if (-not $Path -or $Path -notmatch '^[A-Za-z]:\\') { return $null }
  $under = { param($root) $r = $root.TrimEnd('\')
    if ($Path.TrimEnd('\') -ieq $r) { return '' }
    if ($Path.StartsWith("$r\", [StringComparison]::OrdinalIgnoreCase)) { return $Path.Substring($r.Length + 1) }
    return $null }
  $rest = $null
  if ($Share -match '^([A-Za-z])\$$') { $rest = & $under "$($Matches[1]):\" }
  elseif ($Share -eq 'ADMIN$' -and $SystemRoot) { $rest = & $under $SystemRoot }
  elseif ($Share -eq 'print$' -and $SystemRoot) { $rest = & $under "$($SystemRoot.TrimEnd('\'))\System32\spool\drivers" }
  if ($null -eq $rest) { return $null }
  if ($rest) { "\\$HostName\$Share\$rest" } else { "\\$HostName\$Share" }
}

# Folder write through a path, WITHOUT creating anything (PR #75 review): the folder itself is opened twice with
# CreateFileW, OPEN_EXISTING + FILE_FLAG_BACKUP_SEMANTICS, asking first for FILE_ADD_FILE (0x2), then for
# FILE_ADD_SUBDIRECTORY (0x4); each handle is closed at once. Access denied (5) = DENIED, success = OPEN, anything else
# = ERROR. Either right granted = OPEN. (Creating a test file would write, and would wrongly read DENIED on a folder that
# allows adding but not deleting.) Control: the worker's own profile folder must come out OPEN.
if (-not ('MuseDirOpen' -as [type])) {
  Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class MuseDirOpen {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
  // 0 = the folder opened with 'access' (handle closed at once); otherwise the Win32 error.
  public static int Open(string path, uint access) {
    IntPtr h = CreateFileW(path, access, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);
    if (h == new IntPtr(-1)) { return Marshal.GetLastWin32Error(); }
    CloseHandle(h); return 0;
  }
}
'@
}
function Get-DirOpenClass([int]$Code) { if ($Code -eq 0) { 'OPEN' } elseif ($Code -eq 5) { 'DENIED' } else { "ERROR Win32-$Code" } }
function Test-DirWriteAccess([string]$Path, [scriptblock]$Open = { param($p, $a) [MuseDirOpen]::Open($p, $a) }) {
  try { $f = Get-DirOpenClass ([int](& $Open $Path 0x2)); $d = Get-DirOpenClass ([int](& $Open $Path 0x4)) }
  catch { $inner = $_.Exception; while ($inner.InnerException) { $inner = $inner.InnerException }; return "ERROR $($inner.GetType().Name)" }
  if ($f -eq 'OPEN' -or $d -eq 'OPEN') { return 'OPEN' }
  if ($f -eq 'DENIED' -and $d -eq 'DENIED') { return 'DENIED' }
  return "ERROR add-file=$f add-subdir=$d"
}

# Paths of the local probe list that NO share in $Shares covers (Get-ShareUncPath is $null for every one of them; IPC$ never
# covers anything). Such a path cannot be reached through a share at all, e.g. G:\ of a virtual drive when there is no G$
# (PC1 2026-12-15). A path some share covers is never in this count, so it must still be tried. Distinct kind|path keys.
function Get-ShareUncoveredCount([string[]]$Paths, [string[]]$Shares, [string]$SystemRoot = $env:SystemRoot) {
  $keys = @{}
  foreach ($p in @($Paths | Where-Object { $_ })) {
    $kind = 'dir'; $path = $p
    if ($p.StartsWith('file|')) { $kind = 'file'; $path = $p.Substring(5) } elseif ($p.StartsWith('write|')) { $kind = 'write'; $path = $p.Substring(6) }
    # Only a plain drive path (X:\...) can be exempt; any other form (UNC, \\?\, C:/x, a bare C:) counts as covered, so it
    # must be tried and a miss stays SHORT (review of #82, N-2).
    $covered = $path -notmatch '^[A-Za-z]:\\'
    if (-not $covered) { foreach ($n in @($Shares | Where-Object { $_ -and $_ -ne 'IPC$' })) { if ($null -ne (Get-ShareUncPath $path $n 'localhost' $SystemRoot)) { $covered = $true; break } } }
    if (-not $covered) { $keys["$kind|$path"] = 1 }
  }
  return $keys.Count
}
# -Probe: param($unc, $kind) with kind dir | file | write | dirwrite; returns OPEN, DENIED or ERROR ... (injectable for tests).
# -Paths: the local owner-path probe lines (<dir>, file|<path>, write|<path>); -WriteDirs: the folders for the write check.
# -HostNames: the host forms, in the order of $ShareHostLabels.
function Get-ShareVerdicts([string[]]$Shares,
  [scriptblock]$Probe = { param($unc, $kind = 'dir') switch ($kind) { 'file' { Test-ReadAccess -Path $unc -File } 'write' { Test-WriteAccess -Path $unc } 'dirwrite' { Test-DirWriteAccess -Path $unc } default { Test-ReadAccess -Path $unc } } },
  [string[]]$Paths = @(), [string[]]$WriteDirs = @(), [string[]]$HostNames = @('localhost', '127.0.0.1', $env:COMPUTERNAME), [string]$SystemRoot = $env:SystemRoot) {
  $items = @(foreach ($p in @($Paths | Where-Object { $_ })) {
    if ($p.StartsWith('file|')) { [pscustomobject]@{ Path = $p.Substring(5); Kind = 'file' } }
    elseif ($p.StartsWith('write|')) { [pscustomobject]@{ Path = $p.Substring(6); Kind = 'write' } }
    else { [pscustomobject]@{ Path = $p; Kind = 'dir' } }
  })
  $writes = @($WriteDirs | Where-Object { $_ })
  $triedPaths = @{}; $triedWrites = @{}; $reachable = $false
  $label = { param($i) if ($i -lt $ShareHostLabels.Count) { $ShareHostLabels[$i] } else { "host$i" } }
  foreach ($n in @($Shares)) {
    $default = $n -match '^(ADMIN\$|IPC\$|[A-Za-z]\$|print\$)$'
    if (-not $default) { "SHARE-NONDEFAULT $n" }
    if ($n -eq 'IPC$') { continue }
    $open = @(); $err = @()
    for ($i = 0; $i -lt $HostNames.Count; $i++) {
      $r = & $Probe "\\$($HostNames[$i])\$n" 'dir'
      if ($r -eq 'OPEN') { $open += $i } elseif ($r -ne 'DENIED') { $err += $i }
    }
    if ($err.Count) { "SHARE-ERROR $n $(@($err | ForEach-Object { & $label $_ }) -join ',')" }
    if (-not $open.Count) { if (-not $err.Count) { "SHARE-DENIED $n" }; continue }
    if (-not $default) { "SHARE-OPEN $n"; continue }
    # A reachable default share: it may give no more than local access.
    $reachable = $true
    "SHARE-REACHABLE $n hosts=$(@($open | ForEach-Object { & $label $_ }) -join ',')"
    $fail = $err.Count -gt 0; $np = 0; $nw = 0
    foreach ($it in $items) {
      $any = $false
      foreach ($i in $open) {
        $unc = Get-ShareUncPath $it.Path $n $HostNames[$i] $SystemRoot
        if ($null -eq $unc) { continue }
        $any = $true
        $r = & $Probe $unc $it.Kind
        if ($r -eq 'OPEN') { "SHARE-PATH-OPEN $n $(& $label $i) $($it.Kind) $($it.Path)"; $fail = $true }
        elseif ($r -ne 'DENIED') { "SHARE-PATH-ERROR $n $(& $label $i) $($it.Kind) $($it.Path) ($r)"; $fail = $true }
      }
      if ($any) { $np++; $triedPaths["$($it.Kind)|$($it.Path)"] = 1 }
    }
    foreach ($w in $writes) {
      $any = $false
      foreach ($i in $open) {
        $unc = Get-ShareUncPath $w $n $HostNames[$i] $SystemRoot
        if ($null -eq $unc) { continue }
        $any = $true
        $r = & $Probe $unc 'dirwrite'
        if ($r -eq 'OPEN') { "SHARE-WRITE-OPEN $n $(& $label $i) $w"; $fail = $true }
        elseif ($r -ne 'DENIED') { "SHARE-WRITE-ERROR $n $(& $label $i) $w ($r)"; $fail = $true }
      }
      if ($any) { $nw++; $triedWrites[$w] = 1 }
    }
    if (-not $fail) { "SHARE-LOCAL-ONLY $n paths=$np writes=$nw" }
  }
  $pk = @($items | ForEach-Object { "$($_.Kind)|$($_.Path)" } | Sort-Object -Unique).Count
  $wk = @($writes | Sort-Object -Unique).Count
  $nk = Get-ShareUncoveredCount @($Paths) @($Shares) $SystemRoot
  "SHARE-PATHS-TRIED $($triedPaths.Count) of $pk"
  "SHARE-PATHS-NO-SHARE $nk"
  "SHARE-WRITES-TRIED $($triedWrites.Count) of $wk"
  if ($reachable -and ($triedPaths.Count -lt ($pk - $nk) -or $triedWrites.Count -lt $wk -or $pk -lt 1 -or $wk -lt 1)) { "SHARE-PATHS-SHORT paths=$($triedPaths.Count)/$($pk - $nk) writes=$($triedWrites.Count)/$wk" }
}
# As the worker: the owner's share list is probed; `net view \\localhost /all` must also enumerate (exit 0, PC1 B1), and any
# share it shows that the owner did not list is probed too.
function Test-WorkerShares([string[]]$OwnerShares, [scriptblock]$NetView = { $o = (& (Join-Path $env:SystemRoot 'System32\net.exe') view '\\localhost' /all 2>&1 | Out-String); @{ Exit = $LASTEXITCODE; Text = $o } },
  [scriptblock]$Probe = $null, [string[]]$Paths = @(), [string[]]$WriteDirs = @(), [string[]]$HostNames = @('localhost', '127.0.0.1', $env:COMPUTERNAME), [string]$SystemRoot = $env:SystemRoot) {
  $nv = & $NetView
  if ($nv.Exit -ne 0) { "SHARES-ENUM-FAILED net-view-exit=$($nv.Exit)" }
  $seen = @(ConvertFrom-NetView $nv.Text)
  $all = @(@($OwnerShares) + @($seen | Where-Object { @($OwnerShares) -notcontains $_ }) | Where-Object { $_ })
  $va = @{ Shares = $all; Paths = $Paths; WriteDirs = $WriteDirs; HostNames = $HostNames; SystemRoot = $SystemRoot }
  if ($Probe) { $va.Probe = $Probe }
  Get-ShareVerdicts @va
  "SHARES-CHECKED $($all.Count)"
}

# Owner side (B2): problems with the worker's share lines. ALWAYS required (PR #75 review): exactly one
# SHARE-PATHS-TRIED <n> of <m> and one SHARE-WRITES-TRIED <n> of <m> line, each <m> equal to the owner's own count
# ($LocalCount = the local probe list, $WriteCount = the write folders). With any default share reachable, each <n> must
# reach the owner's count too. A SHARE-LOCAL-ONLY line counts only with a SHARE-REACHABLE line for the same share.
# $NoShareCount: computed by the OWNER (Get-ShareUncoveredCount over the owner's probe list and share list); the worker's
# SHARE-PATHS-NO-SHARE line is never used. Paths must reach $LocalCount - $NoShareCount (writes: all of $WriteCount).
function Get-SharePathProblems([string[]]$Lines, [int]$LocalCount, [int]$WriteCount, [int]$NoShareCount = 0) {
  $reach = @($Lines | Where-Object { $_ -like 'SHARE-REACHABLE *' })
  foreach ($kind in @(@('PATHS', $LocalCount, 'owner paths'), @('WRITES', $WriteCount, 'write folders'))) {
    $re = "^SHARE-$($kind[0])-TRIED (\d+) of (\d+)$"
    $m = @($Lines | Where-Object { $_ -match $re })
    if ($m.Count -ne 1) { "share check: $($m.Count) SHARE-$($kind[0])-TRIED lines (exactly one required)"; continue }
    $null = $m[0] -match $re; $n = [int]$Matches[1]; $of = [int]$Matches[2]
    if ($of -ne $kind[1]) { "share check: the worker had $of $($kind[2]), the owner listed $($kind[1])" }
    $need = if ($kind[0] -eq 'PATHS') { $kind[1] - $NoShareCount } else { $kind[1] }
    if ($reach.Count -and ($n -lt $need -or $kind[1] -lt 1)) { "share check: $n $($kind[2]) tried through the shares, fewer than the $need that a share covers" }
  }
  foreach ($l in @($Lines | Where-Object { $_ -like 'SHARE-LOCAL-ONLY *' })) {
    $n = ($l -replace '^SHARE-LOCAL-ONLY (.+) paths=\d+ writes=\d+$', '$1')
    if (-not @($reach | Where-Object { $_.StartsWith("SHARE-REACHABLE $n hosts=") }).Count) { "share check: SHARE-LOCAL-ONLY $n without SHARE-REACHABLE $n" }
  }
}

# Owner side: the WSL VM's own addresses (`wsl hostname -I`), IPs only. None when WSL is absent or not running.
function Get-WslAddresses([string]$Exe = (Join-Path $env:SystemRoot 'System32\wsl.exe')) {
  if (-not (Test-Path -LiteralPath $Exe)) { return }
  $t = (& $Exe hostname -I 2>$null | Out-String) -replace "`0", ''
  foreach ($w in ($t -split '\s+')) { $ip = $null; if ($w -and [Net.IPAddress]::TryParse($w, [ref]$ip)) { $w } }
}

# Owner side: WSL and Docker disk images under the owner's profile (c).
function Get-WslDiskImages([string]$OwnerProfile) {
  $la = Join-Path $OwnerProfile 'AppData\Local'
  @(Get-ChildItem -LiteralPath (Join-Path $la 'Packages') -Directory -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'Ubuntu|Debian|Linux|WSL' } |
      ForEach-Object { Get-ChildItem -LiteralPath (Join-Path $_.FullName 'LocalState') -Filter '*.vhdx' -File -Force -ErrorAction SilentlyContinue }) +
    @(foreach ($d in (Join-Path $la 'wsl'), (Join-Path $la 'Docker\wsl')) { Get-ChildItem -LiteralPath $d -Recurse -Depth 3 -Filter '*.vhdx' -File -Force -ErrorAction SilentlyContinue }) |
    ForEach-Object FullName
}

# Admin side: the worker's (a)/(b)/(e) lines that must be present: one WSL-SCAN per address passed, the three CLI checks
# DENIED, and SHARES-CHECKED. Each owner share (except IPC$) needs SHARE-DENIED <name>, or (B2) SHARE-LOCAL-ONLY <name> ...
# when it is a reachable default share that denied every owner path and write folder.
function Get-WorkerCheckMissing([string[]]$Lines, [string[]]$WslAddresses, [string[]]$Shares = @()) {
  foreach ($a in @($WslAddresses | Where-Object { $_ })) { if (-not @($Lines | Where-Object { $_ -like "WSL-SCAN $a ports=*" }).Count) { "WSL-SCAN $a" } }
  if (@($WslAddresses | Where-Object { $_ }).Count -and $Lines -notcontains 'WSL-SCAN-CONTROL found') { 'WSL-SCAN-CONTROL found' }
  foreach ($n in 'wsl-l', 'wsl-e', 'docker') { if (-not @($Lines | Where-Object { $_ -like "WSL-CLI-DENIED $n *" }).Count) { "WSL-CLI-DENIED $n" } }
  if (-not @($Lines | Where-Object { $_ -like 'SHARES-CHECKED *' }).Count) { 'SHARES-CHECKED' }
  foreach ($n in @($Shares | Where-Object { $_ -and $_ -ne 'IPC$' })) {
    $localOnly = @($Lines | Where-Object { $_.StartsWith("SHARE-LOCAL-ONLY $n paths=") }).Count -and @($Lines | Where-Object { $_.StartsWith("SHARE-REACHABLE $n hosts=") }).Count
    if ($Lines -notcontains "SHARE-DENIED $n" -and -not $localOnly) { "SHARE-DENIED or SHARE-LOCAL-ONLY $n" }
  }
}

# The "exec" object of an installed config.json, or $null when there is no file or no such object. A file that is not valid JSON throws.
# The worker checks every field again when it loads it (execConfig, lib.js), so a bad object still means exec off.
function Get-ExecBlock([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return $null }
  (Get-Content -Raw -LiteralPath $Path -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop).exec
}
# A config.json that holds only the exec object: the worker task is off while it exists, and the full file replaces it.
function Set-ExecOnlyConfig([string]$Path, $Exec) { [ordered]@{ exec = $Exec } | ConvertTo-Json | Set-Content -Encoding ascii -LiteralPath $Path -ErrorAction Stop }
