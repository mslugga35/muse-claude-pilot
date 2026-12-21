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
# SID is configured (-OwnerSid, from config.json "ownerSid"; empty = no exception); the owner's user hive is NOT loaded
# (HKEY_USERS\<sid>, <sid>_Classes); the System log has no Winlogon 7001 logon of the owner since checkedAt and reaches back to
# then; and the status is at most $MaxAbsentHours (72 h) old. The probes below still run on that path. Why it is safe: every owner
# logon that loads the profile (interactive, RDP, RunAs with profile) loads the hive, and the installer sets ownerSid only when no
# owner scheduled task uses an S4U or Password logon and no service runs as the owner (worker-identity.ps1), so with no hive loaded
# no owner process runs and no new owner cache file can appear that the status does not list; the one window left is between the owner's last check and the moment the
# owner's processes stop (the owner-side check also runs when the owner locks or disconnects, drift-task.ps1), and the 72 h cap
# bounds it. The hive is the presence signal because the worker, a batch logon, cannot enumerate other users' sessions: quser run
# as the worker did not list the owner's active RDP session (measured on PC1, 2026-12-21). So quser is only an extra block (it
# lists the owner = present); "not listed" or "No User exists" is no evidence of absence, and a quser error still blocks.
# Assumptions: (1) the worker account can read HKEY_USERS' key names and the System log (its ACL grants read to S-1-5-3 BATCH);
# verify-gate-lookups.ps1 and the installer's proof check this as the worker, with the owner signed in; (2) a lingering loaded
# hive only blocks more; (3) the owner does not start processes as himself without a profile (runas /noprofile, LogonUser +
# CreateProcessAsUser tools such as PsExec) while away: those load no hive and log no 7001, the same gap quser always had. Anything unreadable, unparseable or unexpected is UNKNOWN, and UNKNOWN blocks.

# The two outside lookups of the exception. These are the real calls; tests replace the variables (no Add-Type, nothing written).
# quser runs as a child process, not "& quser 2>&1": under $ErrorActionPreference = 'Stop' (run-worker.ps1) PowerShell 5.1 throws on
# the first stderr line, and "No User exists" (exit 1, stderr) is exactly the answer this needs. Returns ExitCode + Output lines.
$script:GateQueryUser = {
  $psi = New-Object Diagnostics.ProcessStartInfo
  # The system folder from .NET, not $env:WINDIR: the lookups must not depend on the worker's environment.
  $psi.FileName = Join-Path ([Environment]::GetFolderPath('System')) 'quser.exe'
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
# Winlogon 7001 (user logon) events since $Since: returns the logged-on user's SID of each (Properties[1]). EventLogReader with an
# XPath query, not Get-WinEvent: no module autoload (the worker's environment cannot redirect it). Throws on any error. An empty
# result is no events (the reader does not throw NoMatchingEventsFound; the caller still accepts that id from a replacement).
$script:GateOwnerLogons = {
  param([datetime]$Since)
  $t = $Since.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [Globalization.CultureInfo]::InvariantCulture)
  $xp = "*[System[Provider[@Name='Microsoft-Windows-Winlogon'] and (EventID=7001) and TimeCreated[@SystemTime>='$t']]]"
  $q = New-Object Diagnostics.Eventing.Reader.EventLogQuery -ArgumentList 'System', ([Diagnostics.Eventing.Reader.PathType]::LogName), $xp
  $rd = New-Object Diagnostics.Eventing.Reader.EventLogReader -ArgumentList $q
  try {
    while ($null -ne ($ev = $rd.ReadEvent())) {
      try { if ($ev.Properties.Count -ge 2) { "$($ev.Properties[1].Value)" } else { '?' } } finally { $ev.Dispose() }
    }
  } finally { $rd.Dispose() }
}
# Time (UTC) of the OLDEST record in the System log: if the log has wrapped past checkedAt, "no logon events" proves nothing.
$script:GateLogOldest = {
  $q = New-Object Diagnostics.Eventing.Reader.EventLogQuery -ArgumentList 'System', ([Diagnostics.Eventing.Reader.PathType]::LogName), '*'
  $rd = New-Object Diagnostics.Eventing.Reader.EventLogReader -ArgumentList $q
  try {
    $ev = $rd.ReadEvent()
    if ($null -eq $ev) { return $null }
    try { ([datetime]$ev.TimeCreated).ToUniversalTime() } finally { $ev.Dispose() }
  } finally { $rd.Dispose() }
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
  # (b) quser: only a positive answer counts. The worker cannot see other users' sessions, so "not listed" and "No User exists" are
  # no evidence of absence (the hive check below is); an error, an odd exit code or unreadable output still blocks.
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
  } else { return "owner presence unknown: quser exit $code" }
  # (b2) the owner's user hive is not loaded (HKEY_USERS\<sid> and <sid>_Classes): the presence signal that works for the worker.
  try { $hives = @(& $script:GateOwnerHive) } catch { return "owner presence unknown: HKEY_USERS could not be read ($($_.Exception.GetType().Name))" }
  foreach ($h in $hives) { if ("$h" -ieq $sid.Value -or "$h" -ieq "$($sid.Value)_Classes") { return 'the owner profile is loaded' } }
  # (c) no owner logon since checkedAt. 30 s of slack, not more: the owner's own logon-triggered check starts after its logon and
  # writes checkedAt at its end, so that logon is older than checkedAt - 30 s and is not counted against the status (one clock).
  $since = $CheckedAtUtc.ToLocalTime().AddSeconds(-30)
  # The log must reach back that far: a wrapped or cleared log has no events because it forgot them.
  try {
    $oldest = & $script:GateLogOldest
    if ($null -eq $oldest) { return 'owner presence unknown: the System log has no readable oldest record' }
    if (([datetime]$oldest).ToUniversalTime() -gt $since.ToUniversalTime()) { return 'the System log no longer reaches back to checkedAt' }
  } catch { return "owner presence unknown: the System log start could not be read ($($_.Exception.GetType().Name))" }
  $sids = @()
  try { $sids = @(& $script:GateOwnerLogons $since) }
  catch {
    if ("$($_.FullyQualifiedErrorId)" -notlike 'NoMatchingEventsFound*') { return "owner presence unknown: the logon-event query failed ($($_.Exception.GetType().Name))" }
  }
  foreach ($s in $sids) {
    if ("$s" -ieq $sid.Value) { return 'there was an owner logon since checkedAt' }
    if ("$s" -notmatch '^S-1-\d') { return 'owner presence unknown: a logon event has no readable SID' }
  }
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

# The owner-presence lookups as the CALLING account sees them, for verify-gate-lookups.ps1 and the installer's proof (run as the
# worker while the owner is signed in): returns 'OWNER_SEEN_BY_QUSER=yes|no', 'SYSTEM_LOG_READABLE=...', 'HKU_READABLE=...'.
# Positive control: PASS needs SYSTEM_LOG_READABLE=yes and HKU_READABLE=yes (the owner's hive is seen by this account while the owner
# is signed in); a "no" means the gate could read "absent" while the owner is present. OWNER_SEEN_BY_QUSER is informational: as a
# batch logon the worker does not see other users' sessions (measured 2026-12-21).
function Get-GateLookupCheck([string]$OwnerSid) {
  $seen = 'no'; $log = 'no'; $hku = 'no'
  try {
    $full = [Security.Principal.SecurityIdentifier]::new($OwnerSid.Trim()).Translate([Security.Principal.NTAccount]).Value
    $name = $full.Substring($full.LastIndexOf('\') + 1)
    $q = & $script:GateQueryUser
    if ($q.ExitCode -eq 0 -and @(@($q.Output) | Where-Object { Get-GateLineNamesOwner "$_" $name }).Count) { $seen = 'yes' }
  } catch { }
  try {
    $o = & $script:GateLogOldest
    try { [void]@(& $script:GateOwnerLogons ([datetime]::Now.AddMinutes(-1))) } catch { if ("$($_.FullyQualifiedErrorId)" -notlike 'NoMatchingEventsFound*') { throw } }
    if ($null -ne $o) { $log = 'yes' }
  } catch { }
  try { if (@(& $script:GateOwnerHive) -contains $OwnerSid.Trim()) { $hku = 'yes' } } catch { }
  "OWNER_SEEN_BY_QUSER=$seen"; "SYSTEM_LOG_READABLE=$log"; "HKU_READABLE=$hku"
}
