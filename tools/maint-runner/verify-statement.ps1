# MuseOps maintenance runner: verify an owner-signed statement (design v6, files/engineering-notes/maintenance-runner-v6.md).
# PURE: dot-source it and call Test-RunnerStatement. It reads only the paths it is given, writes nothing, runs nothing but
# System32 ssh-keygen -Y verify. Every check fails CLOSED: the result is @{ Ok = $false; Reason = '...' } on anything unexpected.
#
# Trust root (v5 section 1): ONLY the owner's signature. Agents act as the owner on GitHub and on the board, so a statement is
# authorized solely by an SSH signature (ssh-keygen -Y sign) from a key in the admin-only pinned allowed_signers file, principal
# "museops-owner", namespace "museops-<kind>". The signed bytes are exactly the statement file's bytes.
#
# Kinds:
#   release    {kind, seq, repo, commit, files, rollout, soak_minutes, not_before, expires}                         (v5)
#   job        {kind, id, seq, pcs, repo, commit, entry, args, preflight, verify, rollback, files, timeout_min,
#               max_runs, period_days, not_before, expires, run_as, secrets}                                       (v6 E2)
#              run_as  = "job" (standard user museops-job-<pc>) | "system"          (runner v2, DESIGN-v2.md 4.1)
#              secrets = [NAME, ...] secret names only, values never in a statement   (runner v2, DESIGN-v2.md 4.1)
#   credential {kind, seq, name, pcs, not_before, expires}  (the VALUE is typed locally by the owner, never in a statement)
# files = { "<repo-relative path>": "<sha256 hex>" } and must cover every path the statement names; the runner fetches each file by
# commit and refuses any byte that does not match.

Set-StrictMode -Version 2

$script:RunnerKinds = @{
  release    = @('kind', 'seq', 'repo', 'commit', 'files', 'rollout', 'soak_minutes', 'not_before', 'expires')
  job        = @('kind', 'id', 'seq', 'pcs', 'repo', 'commit', 'entry', 'args', 'preflight', 'verify', 'rollback', 'files', 'timeout_min', 'max_runs', 'period_days', 'not_before', 'expires', 'run_as', 'secrets')
  credential = @('kind', 'seq', 'name', 'pcs', 'not_before', 'expires')
}
$script:RunnerMaxBytes = 65536

function New-RunnerResult([bool]$Ok, [string]$Reason, $Statement = $null) { @{ Ok = $Ok; Reason = $Reason; Statement = $Statement } }

# A repo-relative path inside a commit: forward slashes, no '..', no absolute or drive paths, no control or shell-special characters.
function Test-RunnerRelPath([string]$P) {
  if (-not $P -or $P.Length -gt 260) { return $false }
  if ($P -notmatch '^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$') { return $false }
  foreach ($seg in $P.Split('/')) { if ($seg -eq '.' -or $seg -eq '..' -or $seg.EndsWith('.')) { return $false } }
  return $true
}

# ISO-8601 UTC with a trailing Z, e.g. 2026-12-12T00:00:00Z. Returns [datetime] (UTC) or $null.
function ConvertFrom-RunnerTime([object]$V) {
  if ($V -isnot [string] -or $V -notmatch '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$') { return $null }
  $d = [datetime]::MinValue
  if ([datetime]::TryParseExact($V, "yyyy-MM-dd'T'HH:mm:ss'Z'", [Globalization.CultureInfo]::InvariantCulture,
      [Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal, [ref]$d)) { return $d }
  return $null
}

function Test-RunnerInt([object]$V, [long]$Min, [long]$Max) {
  return (($V -is [int] -or $V -is [long]) -and [long]$V -ge $Min -and [long]$V -le $Max)
}

# Top-level keys of a JSON object text, in order, so duplicates and unknown keys are caught (ConvertFrom-Json keeps the last
# duplicate silently in some cases). Only the TOP level is scanned; nested objects are checked by type below.
function Get-RunnerTopKeys([string]$Json) {
  $keys = New-Object System.Collections.Generic.List[string]
  $depth = 0; $inStr = $false; $esc = $false; $sb = $null; $expectKey = $false
  for ($i = 0; $i -lt $Json.Length; $i++) {
    $c = $Json[$i]
    if ($inStr) {
      if ($esc) { $esc = $false; if ($sb) { [void]$sb.Append($c) }; continue }
      if ($c -eq '\') { $esc = $true; if ($sb) { [void]$sb.Append($c) }; continue }
      if ($c -eq '"') { $inStr = $false; if ($sb) { $keys.Add($sb.ToString()); $sb = $null }; continue }
      if ($sb) { [void]$sb.Append($c) }
      continue
    }
    switch ($c) {
      '"' { $inStr = $true; if ($depth -eq 1 -and $expectKey) { $sb = New-Object System.Text.StringBuilder; $expectKey = $false } }
      '{' { $depth++; if ($depth -eq 1) { $expectKey = $true } }
      '[' { $depth++ }
      '}' { $depth-- }
      ']' { $depth-- }
      ',' { if ($depth -eq 1) { $expectKey = $true } }
    }
  }
  return , $keys
}

# ssh-keygen -Y verify: exit 0 only for a valid signature by principal museops-owner in AllowedSigners, in namespace $Ns, over
# exactly the bytes of $StatementPath (fed on stdin by the process API, never through a shell).
function Test-RunnerSignature([string]$StatementPath, [string]$SignaturePath, [string]$AllowedSigners, [string]$Ns, [string]$SshKeygen) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $SshKeygen
  $psi.Arguments = "-Y verify -f `"$AllowedSigners`" -I museops-owner -n $Ns -s `"$SignaturePath`""
  $psi.UseShellExecute = $false; $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
  $psi.WorkingDirectory = [Environment]::SystemDirectory
  $p = [Diagnostics.Process]::Start($psi)
  $o = $p.StandardOutput.ReadToEndAsync(); $e = $p.StandardError.ReadToEndAsync()
  $bytes = [IO.File]::ReadAllBytes($StatementPath)
  $p.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length); $p.StandardInput.Close()
  # runner v2: a verifier that did not finish is NOT a verdict; it surfaces as "refused: TimeoutException" (retryable upstream)
  if (-not $p.WaitForExit(30000)) { try { $p.Kill() } catch { }; throw (New-Object TimeoutException 'ssh-keygen did not finish') }
  return ($p.ExitCode -eq 0)
}

<#
Test-RunnerStatement -StatementPath s.json -SignaturePath s.json.sig -AllowedSigners <admin-only file> -Machine PC2 -State $state
State (from the runner's admin-only state file; all optional):
  max_seq   = @{ release = N; credential = N; job = N }   (a statement's seq must be greater; jobs: greater for a NEW id)
  job_seq   = @{ <id> = seq }                             (a known job id keeps its seq: same id + same seq = the same grant)
  job_runs  = @{ <id> = count }                           (runs already done; must stay below max_runs)
  failed    = @( 'release:12', ... )                      (a failed or rolled-back release seq is never retried)
  last_seen = 'yyyy-MM-ddTHH:mm:ssZ'                      (the clock may not go backwards)
-NowUtc is for tests; real runs use the clock (the runner also cross-checks the GitHub Date header, v5 3.3).
#>
function Test-RunnerStatement {
  param(
    [Parameter(Mandatory)][string]$StatementPath, [Parameter(Mandatory)][string]$SignaturePath, [Parameter(Mandatory)][string]$AllowedSigners,
    [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9][A-Za-z0-9-]{1,31}$')][string]$Machine,
    [hashtable]$State = @{}, [Nullable[datetime]]$NowUtc = $null,
    [string]$SshKeygen = (Join-Path ([Environment]::SystemDirectory) 'OpenSSH\ssh-keygen.exe')
  )
  try {
    foreach ($f in $StatementPath, $SignaturePath, $AllowedSigners) {
      if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { return New-RunnerResult $false "missing file: $(Split-Path $f -Leaf)" }
      if ((Get-Item -LiteralPath $f -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { return New-RunnerResult $false "reparse point: $(Split-Path $f -Leaf)" }
    }
    if (-not (Test-Path -LiteralPath $SshKeygen -PathType Leaf)) { return New-RunnerResult $false 'ssh-keygen not found' }
    $bytes = [IO.File]::ReadAllBytes($StatementPath)
    if ($bytes.Length -eq 0 -or $bytes.Length -gt $script:RunnerMaxBytes) { return New-RunnerResult $false 'statement size out of range' }
    if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) { return New-RunnerResult $false 'statement has a BOM' }
    $text = (New-Object Text.UTF8Encoding($false, $true)).GetString($bytes)   # throws on invalid UTF-8

    # Kind first (it selects the namespace), then the signature, then everything else.
    $keys = Get-RunnerTopKeys $text
    $dup = @($keys | Group-Object | Where-Object { $_.Count -gt 1 } | ForEach-Object Name)
    if ($dup.Count) { return New-RunnerResult $false "duplicate key: $($dup -join ', ')" }
    $o = ConvertFrom-Json $text
    if ($null -eq $o -or $o -isnot [psobject] -or $o -is [array]) { return New-RunnerResult $false 'statement is not a JSON object' }
    $kind = $o.PSObject.Properties['kind']
    if (-not $kind -or $kind.Value -isnot [string] -or -not $script:RunnerKinds.ContainsKey($kind.Value)) { return New-RunnerResult $false 'unknown kind' }
    $kind = $kind.Value
    $want = $script:RunnerKinds[$kind]
    $have = @($o.PSObject.Properties | ForEach-Object Name)
    $extra = @($have | Where-Object { $want -cnotcontains $_ }); $missing = @($want | Where-Object { $have -cnotcontains $_ })
    if ($extra.Count) { return New-RunnerResult $false "unknown field: $($extra -join ', ')" }
    if ($missing.Count) { return New-RunnerResult $false "missing field: $($missing -join ', ')" }

    if (-not (Test-RunnerSignature $StatementPath $SignaturePath $AllowedSigners "museops-$kind" $SshKeygen)) { return New-RunnerResult $false "signature not valid for museops-$kind" }

    # Common fields
    if (-not (Test-RunnerInt $o.seq 1 2147483647)) { return New-RunnerResult $false 'seq must be a positive integer' }
    $nb = ConvertFrom-RunnerTime $o.not_before; $ex = ConvertFrom-RunnerTime $o.expires
    if (-not $nb -or -not $ex -or $ex -le $nb) { return New-RunnerResult $false 'not_before/expires invalid' }
    $now = if ($null -ne $NowUtc) { ([datetime]$NowUtc).ToUniversalTime() } else { (Get-Date).ToUniversalTime() }
    if ($State['last_seen']) {
      $ls = ConvertFrom-RunnerTime $State['last_seen']
      if (-not $ls) { return New-RunnerResult $false 'state last_seen invalid' }
      if ($now -lt $ls.AddMinutes(-5)) { return New-RunnerResult $false 'clock moved backwards' }
    }
    if ($now -lt $nb) { return New-RunnerResult $false 'not yet valid (not_before)' }
    if ($now -ge $ex) { return New-RunnerResult $false 'expired' }
    $maxSeq = if ($State['max_seq'] -and $State['max_seq'][$kind]) { [long]$State['max_seq'][$kind] } else { 0 }

    if ($kind -eq 'credential') {
      if ($o.name -isnot [string] -or $o.name -notmatch '^[a-z][a-z0-9-]{1,47}$') { return New-RunnerResult $false 'credential name invalid' }
    } else {
      if ($o.repo -isnot [string] -or $o.repo -notmatch '^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$') { return New-RunnerResult $false 'repo invalid' }
      if ($o.commit -isnot [string] -or $o.commit -cnotmatch '^[0-9a-f]{40}$') { return New-RunnerResult $false 'commit must be a full 40-hex sha' }
      if ($null -eq $o.files -or $o.files -isnot [psobject] -or $o.files -is [array]) { return New-RunnerResult $false 'files must be an object' }
      $fileMap = @{}
      foreach ($pr in $o.files.PSObject.Properties) {
        if (-not (Test-RunnerRelPath $pr.Name)) { return New-RunnerResult $false "bad path in files: $($pr.Name)" }
        if ($pr.Value -isnot [string] -or $pr.Value -cnotmatch '^[0-9a-f]{64}$') { return New-RunnerResult $false "bad sha256 for $($pr.Name)" }
        if ($fileMap.ContainsKey($pr.Name.ToLowerInvariant())) { return New-RunnerResult $false "duplicate path (case) in files: $($pr.Name)" }
        $fileMap[$pr.Name.ToLowerInvariant()] = $pr.Value
      }
      if ($fileMap.Count -lt 1 -or $fileMap.Count -gt 200) { return New-RunnerResult $false 'files must list 1-200 paths' }
    }
    if ($kind -ne 'release') {
      $pcs = @($o.pcs)
      if ($o.pcs -isnot [array] -or $pcs.Count -lt 1 -or @($pcs | Where-Object { $_ -isnot [string] -or $_ -cnotmatch '^[A-Za-z0-9][A-Za-z0-9-]{1,31}$' }).Count) { return New-RunnerResult $false 'pcs must be a list of host names' }
      if ($pcs -notcontains $Machine) { return New-RunnerResult $false "not for $Machine" }
    } else {
      $ro = @($o.rollout)
      if ($o.rollout -isnot [array] -or $ro.Count -lt 1 -or @($ro | Where-Object { $_ -isnot [string] -or $_ -cnotmatch '^[A-Za-z0-9][A-Za-z0-9-]{1,31}$' }).Count -or @($ro | Select-Object -Unique).Count -ne $ro.Count) { return New-RunnerResult $false 'rollout invalid' }
      if ($ro -notcontains $Machine) { return New-RunnerResult $false "not for $Machine" }
      if (-not (Test-RunnerInt $o.soak_minutes 0 10080)) { return New-RunnerResult $false 'soak_minutes invalid' }
      if (@($State['failed']) -contains "release:$($o.seq)") { return New-RunnerResult $false 'this release seq failed before; never retried' }
    }

    if ($kind -eq 'job') {
      if ($o.id -isnot [string] -or $o.id -notmatch '^[a-z][a-z0-9-]{2,63}$') { return New-RunnerResult $false 'job id invalid' }
      foreach ($n in 'entry', 'preflight', 'verify', 'rollback') {
        $v = $o.$n
        if ($n -ne 'entry' -and $null -eq $v) { continue }   # preflight/verify/rollback may be null (explicitly)
        if ($v -isnot [string] -or -not (Test-RunnerRelPath $v)) { return New-RunnerResult $false "$n path invalid" }
        if (-not $fileMap.ContainsKey($v.ToLowerInvariant())) { return New-RunnerResult $false "$n is not listed in files" }
        if ([IO.Path]::GetExtension($v).ToLowerInvariant() -notin '.ps1', '.py', '.js', '.mjs', '.cjs', '.sh') { return New-RunnerResult $false "$n has no supported interpreter" }
      }
      if ($null -eq $o.verify) { return New-RunnerResult $false 'a privileged job must have a verify script' }
      $args_ = @($o.args)
      if ($o.args -isnot [array] -and $null -ne $o.args) { return New-RunnerResult $false 'args must be a list' }
      if ($args_.Count -gt 32) { return New-RunnerResult $false 'too many args' }
      foreach ($a in $args_) { if ($a -isnot [string] -or $a.Length -gt 1024 -or $a -match '[\x00-\x1f]') { return New-RunnerResult $false 'args must be plain strings' } }
      if (-not (Test-RunnerInt $o.timeout_min 1 240)) { return New-RunnerResult $false 'timeout_min must be 1-240' }
      # runner v2 (owner 12-12): max_runs 0 = unlimited within the expiry; period_days N = max_runs per rolling N days
      if (-not (Test-RunnerInt $o.max_runs 0 100000)) { return New-RunnerResult $false 'max_runs must be 0-100000 (0 = unlimited)' }
      if (-not (Test-RunnerInt $o.period_days 0 366)) { return New-RunnerResult $false 'period_days must be 0-366 (0 = whole validity)' }
      # runner v2: who the steps run as, and which secret NAMES they may receive (both visible to the owner when signing)
      if ($o.run_as -isnot [string] -or $o.run_as -cnotin 'job', 'system') { return New-RunnerResult $false 'run_as must be "job" or "system"' }
      if ($o.secrets -isnot [array] -and $null -ne $o.secrets) { return New-RunnerResult $false 'secrets must be a list' }
      $sec = @($o.secrets | Where-Object { $null -ne $_ })
      if ($sec.Count -gt 16) { return New-RunnerResult $false 'too many secrets' }
      foreach ($n in $sec) { if ($n -isnot [string] -or $n -cnotmatch '^[A-Z][A-Z0-9_]{1,63}$' -or $n.StartsWith('MAINT_')) { return New-RunnerResult $false 'secret names must be UPPER_CASE and not MAINT_*' } }
      if (@($sec | Select-Object -Unique).Count -ne $sec.Count) { return New-RunnerResult $false 'duplicate secret name' }
      $known = if ($State['job_seq']) { $State['job_seq'][$o.id] } else { $null }
      if ($null -ne $known) {
        if ([long]$o.seq -ne [long]$known) { if ([long]$o.seq -le $maxSeq) { return New-RunnerResult $false 'stale seq for this job id' } }
      } elseif ([long]$o.seq -le $maxSeq) { return New-RunnerResult $false 'seq not newer than the last one seen' }
      $runs = if ($State['job_runs'] -and $State['job_runs'][$o.id]) { [long]$State['job_runs'][$o.id] } else { 0 }
      if ($null -ne $known -and [long]$o.seq -eq [long]$known -and [long]$o.max_runs -gt 0 -and $runs -ge [long]$o.max_runs) { return New-RunnerResult $false 'max_runs reached' }
    } elseif ([long]$o.seq -le $maxSeq) { return New-RunnerResult $false 'seq not newer than the last one seen (replay or downgrade)' }

    return New-RunnerResult $true 'ok' $o
  } catch {
    return New-RunnerResult $false "refused: $($_.Exception.GetType().Name)"
  }
}
