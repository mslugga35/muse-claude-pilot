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
function Find-PermissiveAcl([string[]]$Paths) {
  foreach ($p in $Paths) {
    try { $acl = Get-Acl -LiteralPath $p -ErrorAction Stop } catch { continue }
    foreach ($ace in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      if (Test-PermissiveAce $ace.IdentityReference.Value ([long][int]$ace.FileSystemRights -band 0xFFFFFFFFL) "$($ace.AccessControlType)") { "$p ($($ace.IdentityReference.Value))"; break }
    }
  }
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
