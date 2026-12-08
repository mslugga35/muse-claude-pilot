# The worker's own start gate (owner v68, adr8hk option B). Dot-sourced by run-worker.ps1 BEFORE any key is decrypted or any
# Claude run starts. Windows PowerShell 5.1, no Add-Type, no network, nothing written.
# The owner-side daily check (isolation-remediate.ps1 -Verify -StatusFile) writes a status file the worker can read but not
# change. The worker starts only if that status is OK and fresh, AND its own probes confirm it cannot open any listed Intel
# shader-cache file (read or write) nor list LocalLow / LocalLow\Intel. It does not trust the status verdict alone.
# Anything unexpected blocks (fail closed). New cache files appear with their own protected DACL (nothing inherits), so a file
# the driver creates is closed by the next HOURLY owner check (-FixCache -Verify); a status older than $MaxAgeHours (3 h) blocks.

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

# Returns 'OK' or 'BLOCKED <reason>'.
function Get-WorkerGateVerdict([string]$StatusPath, [datetime]$NowUtc = [datetime]::UtcNow, [double]$MaxAgeHours = 3) {
  if (-not $StatusPath) { return 'BLOCKED no status path configured' }
  try { $raw = [IO.File]::ReadAllText($StatusPath) } catch { return 'BLOCKED status file missing or unreadable' }
  try { $st = $raw | ConvertFrom-Json } catch { return 'BLOCKED status file is not valid JSON' }
  if ("$($st.verdict)" -cne 'OK') { return "BLOCKED owner check verdict $($st.verdict) ($(@($st.exposed).Count) exposed)" }
  $when = [datetime]::MinValue
  if (-not [datetime]::TryParse("$($st.checkedAt)", [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal -bor [Globalization.DateTimeStyles]::AssumeUniversal, [ref]$when)) { return 'BLOCKED status has no valid checkedAt' }
  if ($when -gt $NowUtc.AddMinutes(10)) { return "BLOCKED status is dated in the future ($($st.checkedAt))" }
  if (($NowUtc - $when).TotalHours -gt $MaxAgeHours) { return "BLOCKED status is stale (checked $($st.checkedAt), limit $MaxAgeHours h)" }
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
