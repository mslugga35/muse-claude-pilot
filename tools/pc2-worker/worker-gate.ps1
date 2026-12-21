# The worker's own start gate (owner v68, adr8hk option B). Dot-sourced by run-worker.ps1 BEFORE any key is decrypted or any
# Claude run starts. Windows PowerShell 5.1, no Add-Type, no network, nothing written.
# The owner-side daily check (isolation-remediate.ps1 -Verify -StatusFile) writes a status file the worker can read but not
# change. The worker starts only if that status is OK and fresh, AND its own probes confirm it cannot open any listed Intel
# shader-cache file (read or write) nor list LocalLow / LocalLow\Intel. It does not trust the status verdict alone.
# Anything unexpected blocks (fail closed). New cache files appear with their own protected DACL (nothing inherits), so a file
# the driver creates is closed by the next HOURLY owner check (-FixCache -Verify); a status older than $MaxAgeHours (3 h) blocks.
#
# One narrow exception (ORCH-1221): the owner's hourly check runs only while the owner is signed in (Interactive logon, no stored
# password), so after a reboot or power loss with nobody signed in the status goes stale and the worker blocked itself, although no
# owner process exists that could create a new cache file. A STALE status with verdict OK is accepted only when ALL hold: an owner
# SID is configured (-OwnerSid, from config.json "ownerSid"; empty = no exception); quser shows the owner has no session now; the
# System log has no Winlogon 7001 logon of the owner since checkedAt; and the status is at most $MaxAbsentHours (72 h) old. The
# probes below still run on that path. Why it is safe: no owner session means no owner process, so no new owner cache file can
# appear that the status does not list; the one window left is between the last hourly check and the shutdown, the same 1 h
# residual the hourly check already accepts. Assumptions: (1) no owner scheduled task runs as Password, S4U or Batch on this
# machine (those run with no session); (2) the worker account, a batch logon, can run quser.exe and read the System log (its ACL
# grants read to S-1-5-3 BATCH). The owner's registry hive must also be unloaded (HKEY_USERS\<sid>, <sid>_Classes). Anything unreadable, unparseable or unexpected is UNKNOWN, and UNKNOWN blocks.

# The two outside lookups of the exception. These are the real calls; tests replace the variables (no Add-Type, nothing written).
# quser runs as a child process, not "& quser 2>&1": under $ErrorActionPreference = 'Stop' (run-worker.ps1) PowerShell 5.1 throws on
# the first stderr line, and "No User exists" (exit 1, stderr) is exactly the answer this needs. Returns ExitCode + Output lines.
$script:GateQueryUser = {
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = Join-Path $env:WINDIR 'System32\quser.exe'
  $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
  $oem = [Text.Encoding]::GetEncoding([Globalization.CultureInfo]::CurrentCulture.TextInfo.OEMCodePage)
  $psi.StandardOutputEncoding = $oem; $psi.StandardErrorEncoding = $oem
  $p = [Diagnostics.Process]::Start($psi)
  try {
    $o = $p.StandardOutput.ReadToEndAsync(); $e = $p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit(20000)) { try { $p.Kill() } catch { }; throw 'quser timed out' }
    $p.WaitForExit()
    [pscustomobject]@{ ExitCode = $p.ExitCode; Output = @(("$($o.Result)`n$($e.Result)") -split '\r?\n' | Where-Object { $_.Trim() }) }
  } finally { $p.Dispose() }
}
# Winlogon 7001 (user logon) events since $Since: returns the logged-on user's SID of each (Properties[1]). Throws on any error,
# including NoMatchingEventsFound (the caller tells that one apart: it means no events).
$script:GateOwnerLogons = {
  param([datetime]$Since)
  foreach ($ev in @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Microsoft-Windows-Winlogon'; Id = 7001; StartTime = $Since } -ErrorAction Stop)) {
    if ($ev.Properties.Count -ge 2) { "$($ev.Properties[1].Value)" } else { '?' }
  }
}

# Names of the loaded registry hives under HKEY_USERS (a user's hive is loaded while that user has a session or a process running
# with a loaded profile). Throws on any error.
$script:GateOwnerHive = { [Microsoft.Win32.Registry]::Users.GetSubKeyNames() }
# Set by Get-WorkerGateVerdict for the caller's log: 'fresh' (status within the age limit) or 'owner-absent' (the exception was used).
$script:GateLastPath = ''

# Does one line of quser output belong to the account $Name? Yes when the line (after an optional leading '>') starts with the name
# followed by whitespace or the end (case-insensitive; this also covers names with spaces), or when its first token is a long name
# that quser cut at its column width. Both only ADD matches to "first token equals the name", so they can only block more.
function Get-GateLineNamesOwner([string]$Line, [string]$Name) {
  $t = $Line.TrimStart(); if ($t.StartsWith('>')) { $t = $t.Substring(1).TrimStart() }
  if ($t.StartsWith($Name, [StringComparison]::OrdinalIgnoreCase) -and ($t.Length -eq $Name.Length -or [char]::IsWhiteSpace($t[$Name.Length]))) { return $true }
  $tok = ($t -split '\s+')[0]
  return ($tok.Length -ge 19 -and $Name.Length -gt $tok.Length -and $Name.StartsWith($tok, [StringComparison]::OrdinalIgnoreCase))
}

# '' = the owner has no session now and none since $CheckedAtUtc (the exception may apply). Otherwise the reason it must not.
function Get-GateOwnerBlock([string]$OwnerSid, [datetime]$CheckedAtUtc) {
  try { $sid = [Security.Principal.SecurityIdentifier]::new($OwnerSid.Trim()) } catch { return 'the configured owner SID is not valid' }
  try {
    $full = $sid.Translate([Security.Principal.NTAccount]).Value
    $name = $full.Substring($full.LastIndexOf('\') + 1)
    if (-not $name) { throw 'empty account name' }
  } catch { return "owner presence unknown: the owner SID does not resolve to an account ($($_.Exception.GetType().Name))" }
  # (b) no session now. Absent = quser exit 1 with "No User exists" (no session at all), or exit 0 and no line names the owner.
  try {
    $q = & $script:GateQueryUser
    $code = $q.ExitCode
    $lines = @($q.Output | ForEach-Object { "$_" } | Where-Object { $_.Trim() })
  } catch { return "owner presence unknown: quser failed ($($_.Exception.GetType().Name))" }
  if ($code -isnot [int]) { return 'owner presence unknown: quser gave no exit code' }
  if ($code -eq 1) {
    if (@($lines | Where-Object { $_ -match 'No User exists' }).Count -eq 0) { return 'owner presence unknown: quser exit 1 without "No User exists"' }
  } elseif ($code -eq 0) {
    if ($lines.Count -eq 0) { return 'owner presence unknown: quser printed nothing' }
    foreach ($l in $lines) { if (Get-GateLineNamesOwner $l $name) { return 'the owner is signed in' } }
    # quser prints in the OEM code page; a name outside ASCII could be misread, so "not listed" proves nothing here.
    if ($name -match '[^\x00-\x7F]') { return 'owner presence unknown: the account name is not plain ASCII' }
  } else { return "owner presence unknown: quser exit $code" }
  # (c) no owner logon since checkedAt (2 minutes of slack for clock and write order).
  $sids = @()
  try { $sids = @(& $script:GateOwnerLogons $CheckedAtUtc.ToLocalTime().AddMinutes(-2)) }
  catch {
    if ("$($_.FullyQualifiedErrorId)" -notlike 'NoMatchingEventsFound*') { return "owner presence unknown: the logon-event query failed ($($_.Exception.GetType().Name))" }
  }
  foreach ($s in $sids) {
    if ("$s" -ieq $sid.Value) { return 'there was an owner logon since checkedAt' }
    if ("$s" -notmatch '^S-1-\d') { return 'owner presence unknown: a logon event has no readable SID' }
  }
  # (d) the owner's user hive is not loaded (HKEY_USERS\<sid> and <sid>_Classes): a second, independent "no owner process" signal.
  try { $hives = @(& $script:GateOwnerHive) } catch { return "owner presence unknown: HKEY_USERS could not be read ($($_.Exception.GetType().Name))" }
  foreach ($h in $hives) { if ("$h" -ieq $sid.Value -or "$h" -ieq "$($sid.Value)_Classes") { return 'the owner profile is loaded' } }
  return ''
}

function Get-GateProbe([string]$Path, [ValidateSet('Read', 'Write', 'List')][string]$Mode) {
  try {
    switch ($Mode) {
      'List' { $en = [IO.Directory]::EnumerateFileSystemEntries($Path).GetEnumerator(); [void]$en.MoveNext(); $en.Dispose() }
      default {
        $acc = if ($Mode -eq 'Read') { [IO.FileAccess]::Read } else { [IO.FileAccess]::Write }
        $s = [IO.File]::Open($Path, [IO.FileMode]::Open, $acc, [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete); $s.Dispose()
      }
    }
    return 'OPEN'
  } catch {
    $e = $_.Exception
    while ($e) {
      if ($e -is [UnauthorizedAccessException] -or $e.HResult -eq -2147024891) { return 'DENIED' }
      if ($e -is [IO.FileNotFoundException] -or $e -is [IO.DirectoryNotFoundException]) { return 'GONE' }
      $e = $e.InnerException
    }
    return 'ERROR'
  }
}

# Returns 'OK' or 'BLOCKED <reason>'. -OwnerSid switches on the owner-absent exception for a stale status (see the header).
function Get-WorkerGateVerdict([string]$StatusPath, [datetime]$NowUtc = [datetime]::UtcNow, [double]$MaxAgeHours = 3, [string]$OwnerSid = '', [double]$MaxAbsentHours = 72) {
  $script:GateLastPath = ''
  if (-not $StatusPath) { return 'BLOCKED no status path configured' }
  try { $raw = [IO.File]::ReadAllText($StatusPath) } catch { return 'BLOCKED status file missing or unreadable' }
  try { $st = $raw | ConvertFrom-Json } catch { return 'BLOCKED status file is not valid JSON' }
  if ("$($st.verdict)" -cne 'OK') { return "BLOCKED owner check verdict $($st.verdict) ($(@($st.exposed).Count) exposed)" }
  $when = [datetime]::MinValue
  if (-not [datetime]::TryParse("$($st.checkedAt)", [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal -bor [Globalization.DateTimeStyles]::AssumeUniversal, [ref]$when)) { return 'BLOCKED status has no valid checkedAt' }
  if ($when -gt $NowUtc.AddMinutes(10)) { return "BLOCKED status is dated in the future ($($st.checkedAt))" }
  $ageHours = ($NowUtc - $when).TotalHours
  if ($ageHours -gt $MaxAgeHours) {
    $detail = "(checked $($st.checkedAt), limit $MaxAgeHours h)"
    if (-not "$OwnerSid".Trim()) { return "BLOCKED status is stale $detail" }
    if ($ageHours -gt $MaxAbsentHours) { return "BLOCKED status is stale and older than the $MaxAbsentHours h owner-absent limit $detail" }
    $why = Get-GateOwnerBlock $OwnerSid $when
    if ($why) { return "BLOCKED status is stale and $why $detail" }
    $script:GateLastPath = 'owner-absent'
    # No owner session, none since checkedAt, not too old: fall through to the same structure checks and worker probes as a fresh status.
  }
  if (-not $script:GateLastPath) { $script:GateLastPath = 'fresh' }
  if ($null -eq $st.cacheFiles -or $null -eq $st.guards) { return 'BLOCKED status lists no cacheFiles/guards' }
  foreach ($g in @($st.guards)) {
    $r = Get-GateProbe "$g" 'List'
    if ($r -notin 'DENIED', 'GONE') { return "BLOCKED worker can list $g ($r)" }
  }
  foreach ($f in @($st.cacheFiles)) {
    foreach ($m in 'Read', 'Write') {
      $r = Get-GateProbe "$f" $m
      if ($r -notin 'DENIED', 'GONE') { return "BLOCKED worker can $($m.ToLower()) cache file $(Split-Path "$f" -Leaf) ($r)" }
    }
  }
  return 'OK'
}
