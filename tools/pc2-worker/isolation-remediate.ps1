# One reviewed, reversible permission remediation before the worker-identity install (owner 2026-12-07).
# Windows PowerShell 5.1, ADMIN, with the worker's scheduled task DISABLED. The item list is a reviewed JSON file kept ON THE
# MACHINE (%LOCALAPPDATA%\muse-ops-worker\remediation-<PC>.json, never committed: it names private folders). Each entry is
# one narrow change with its reason. Nothing is deleted.
#   -Plan (default)   read-only: a table of every item, its current state and the change. Changes nothing.
#   -Apply            1) checks everything first, 2) saves every ACL it will touch (icacls /save) and verifies each backup
#                     against the live ACL, 3) writes the rollback manifest BEFORE the first change, 4) applies the changes
#                     one by one (journaled), 5) verifies each. Any failure stops at once and prints the rollback command.
#   -Rollback <dir>   puts back every saved ACL and moves every archived file back. Works after a partial run: restoring an
#                     ACL that was never changed is a no-op. Each restored ACL must match the saved one exactly, except
#                     the auto-inherited (AI) flag that icacls cannot clear; that is reported as a note.
# Changes: an explicit DENY for the worker user (folders it must not read), a DENY for the Codex sandbox group (credentials,
# employer and private data), removal of the Everyone grant on public-key files, and moving stray files named "nul"
# (a reserved device name that Windows PowerShell cannot inspect) to an archive folder, hash-checked.
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\pc2-worker\isolation-remediate.ps1 -Machine PC1 [-Apply | -Rollback <dir>]
param(
  [Parameter(Mandatory)][ValidateSet('PC1', 'PC2')][string]$Machine,
  [switch]$Apply,
  [string]$Rollback,
  # Read-only: EFFECTIVE read access (DACL evaluated in order, deny first, with the groups such a logon carries) for the
  # worker and for each Codex sandbox account, on every item of the list. Exit 1 if anything that must be closed is open.
  [switch]$Verify,
  [string]$Config,
  # With -Verify: also write the worker's start-gate status here (owner v68, adr8hk B): OK/DRIFT, when, and the Intel cache
  # files + guard folders the worker must probe itself. The installer creates the folder (owner may write, worker may read).
  [string]$StatusFile,
  # Owner, NOT elevated (the driver grants every signed-in account Full control on its cache files, so the owner may add a
  # deny): add a worker-only DENY to every Intel shader-cache file that lacks one, then re-check it. Nothing else changes.
  # Undo for one file: icacls <file> /remove:d *<worker SID>
  [switch]$FixCache,
  # Tests only: every path in the config must be under this folder; admin and task checks are skipped.
  [string]$TestRoot
)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -ne 5) { throw 'Run this with Windows PowerShell (powershell.exe), not pwsh.' }
# The item list names private folders, so it lives on the machine, never in this (public) repository.
if (-not $Config) { $Config = Join-Path $env:LOCALAPPDATA "muse-ops-worker\remediation-$Machine.json" }

function Long([string]$p) { if ($p.StartsWith('\\?\')) { $p } else { '\\?\' + $p } }
function Get-Sha([string]$p) {
  $bytes = [IO.File]::ReadAllBytes((Long $p)); $h = [Security.Cryptography.SHA256]::Create()
  -join ($h.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') })
}
function Get-DaclSddl([string]$p) { (Get-Acl -LiteralPath $p).GetSecurityDescriptorSddlForm('Access') }
# Compares the ACL read back after `icacls /restore` with the one saved before the change (both in Get-DaclSddl form).
# Owner, group, the DACL flags P (protected), AR and NO_ACCESS_CONTROL, any SACL section and the exact ordered list of
# ACEs (each ACE's own flags, the inherited flag ID included) must all be equal. Only the DACL auto-inherited flag (AI) may
# differ: icacls turns it on when it adds an ACE, and /restore puts the ACEs back but leaves it on (a profile folder saved
# as "D:P(...)" comes back as "D:PAI(...)"). AI records how the DACL was built; it changes no access check. Anything that
# does not parse counts as a difference (fail closed). Returns Same, AiOnly (Same, but the AI flag differs) and Detail.
function Compare-RestoredSddl([string]$Saved, [string]$Current) {
  $re = '^(?:O:(?<o>S-1-[0-9-]+|[A-Z]{2}))?(?:G:(?<g>S-1-[0-9-]+|[A-Z]{2}))?D:(?<df>(?:NO_ACCESS_CONTROL|AR|AI|P)*)(?<da>(?:\([^()]*\))*)(?<s>S:.*)?$'
  $parse = {
    param($t)
    $m = [regex]::Match("$t", $re)
    if (-not $m.Success) { return $null }
    $flags = @([regex]::Matches($m.Groups['df'].Value, 'NO_ACCESS_CONTROL|AR|AI|P') | ForEach-Object { $_.Value })
    [pscustomobject]@{
      O = $m.Groups['o'].Value; G = $m.Groups['g'].Value; S = $m.Groups['s'].Value
      Ai = $flags -contains 'AI'; Flags = (@($flags | Where-Object { $_ -ne 'AI' } | Sort-Object -Unique) -join ',')
      Aces = @([regex]::Matches($m.Groups['da'].Value, '\([^()]*\)') | ForEach-Object { $_.Value })
    }
  }
  $a = & $parse $Saved; $b = & $parse $Current
  $diff = if (-not $a -or -not $b) { "unreadable ACL (saved '$Saved', now '$Current')" }
  elseif ($a.O -cne $b.O) { "owner differs (saved '$($a.O)', now '$($b.O)')" }
  elseif ($a.G -cne $b.G) { "group differs (saved '$($a.G)', now '$($b.G)')" }
  elseif ($a.Flags -cne $b.Flags) { "DACL flags other than AI differ (saved '$($a.Flags)', now '$($b.Flags)'; P = protected from inheritance)" }
  elseif ($a.S -cne $b.S) { "SACL differs (saved '$($a.S)', now '$($b.S)')" }
  elseif ($a.Aces.Count -ne $b.Aces.Count) { "number of ACEs differs (saved $($a.Aces.Count), now $($b.Aces.Count))" }
  else {
    $k = 0; while ($k -lt $a.Aces.Count -and $a.Aces[$k] -ceq $b.Aces[$k]) { $k++ }
    if ($k -lt $a.Aces.Count) { "ACE $($k + 1) differs (saved $($a.Aces[$k]), now $($b.Aces[$k]))" }
  }
  if ($diff) { return [pscustomobject]@{ Same = $false; AiOnly = $false; Detail = $diff } }
  $aiOnly = $a.Ai -ne $b.Ai
  $detail = if ($aiOnly) { "only the auto-inherited (AI) flag differs (saved AI=$($a.Ai), now AI=$($b.Ai)); owner, group, protection and every ACE match, so access is as saved" } else { '' }
  [pscustomobject]@{ Same = $true; AiOnly = $aiOnly; Detail = $detail }
}
# The DACL from an `icacls /save` line in the same form Get-DaclSddl returns, or $null when the line is not exactly a DACL
# plus an optional ACE-free SACL control section. icacls writes ACEs in on-disk order and appends SACL control flags (e.g.
# C:\inetpub: "S:AINO_ACCESS_CONTROL"); Get-Acl returns the DACL only, in .NET's canonical order. Normalizing the saved
# DACL through the same .NET class makes the two comparable without loosening the check: every ACE, flag and the
# protected/auto-inherit bits must still match. The SACL section may hold only control flags and mandatory-label ACEs
# (ML, e.g. LocalLow's "S:AI(ML;OICIID;NW;;;LW)"); a SACL section that holds audit ACEs is not accepted (fail closed).
function ConvertTo-SavedDacl([string]$line, [string]$p) {
  $m = [regex]::Match($line.Trim(), '^(D:[A-Z]*(?:\([^)]*\))*)(S:(?:P|AI|AR)*(?:NO_ACCESS_CONTROL|(?:\(ML;[A-Z]*;[A-Z]*;;;(?:LW|ME|MP|HI|SI)\))*)?)?$')
  if (-not $m.Success) { return $null }
  $sec = if (Test-Path -LiteralPath $p -PathType Container) { New-Object Security.AccessControl.DirectorySecurity } else { New-Object Security.AccessControl.FileSecurity }
  try { $sec.SetSecurityDescriptorSddlForm($m.Groups[1].Value, 'Access') } catch { return $null }
  $sec.GetSecurityDescriptorSddlForm('Access')
}
function Resolve-Sid([string]$name) {
  if ($name -match '^S-1-') { return $name }
  ([Security.Principal.NTAccount]$name).Translate([Security.Principal.SecurityIdentifier]).Value
}
function Invoke-Icacls([string[]]$a) {
  $out = @(& icacls @a 2>&1 | ForEach-Object { "$_" })
  if ($LASTEXITCODE -ne 0) { throw "icacls $($a -join ' ') failed: $($out -join ' ')" }
  $out
}
function Test-Deny([string]$p, [string]$sid) {
  @((Get-Acl -LiteralPath $p).Access | Where-Object { $_.AccessControlType -eq 'Deny' -and $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -eq $sid }).Count -gt 0
}
function Test-ExplicitAllow([string]$p, [string]$sid) {
  @((Get-Acl -LiteralPath $p).Access | Where-Object { $_.AccessControlType -eq 'Allow' -and -not $_.IsInherited -and $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -eq $sid }).Count -gt 0
}

# Effective access comes from proof-lib.ps1 (Get-EffectiveAccess, fail-closed: errs towards OPEN), shared with the installer.
. (Join-Path $PSScriptRoot 'proof-lib.ps1')
# The owner whose grants are trusted: the account of the profile in the list (not whoever runs this elevated).
function Get-OwnerSid([string]$ProfilePath) {
  if ($ProfilePath) { $p = @(Get-CimInstance Win32_UserProfile -ErrorAction SilentlyContinue | Where-Object { $_.LocalPath -ieq $ProfilePath.TrimEnd('\') }); if ($p.Count -eq 1) { return $p[0].SID } }
  [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
}

# Codex config.toml: a project is trusted by a "[projects.'<path>']" table. Matched case-insensitively on the path.
function Get-CodexProjectHeader([string]$Line) { $m = [regex]::Match($Line, "^\s*\[projects\.'(.+)'\]\s*$"); if ($m.Success) { $m.Groups[1].Value } }
function Test-CodexTrusted([string]$Toml, [string]$Project) {
  if (-not (Test-Path -LiteralPath $Toml)) { return $false }
  foreach ($l in [IO.File]::ReadAllLines($Toml)) { if ((Get-CodexProjectHeader $l) -ieq $Project) { return $true } }
  $false
}
# Removes that table (its header and its key lines, up to the next table), keeping every other byte, line endings and
# no BOM (Codex reads plain UTF-8).
# Pure: the new file text without that table, and the removed table itself (computed BEFORE anything is written, so the
# rollback record can be saved first).
function Get-CodexTrustRemoval([string]$Toml, [string]$Project) {
  $text = [IO.File]::ReadAllText($Toml); $nl = if ($text.Contains("`r`n")) { "`r`n" } else { "`n" }
  $out = New-Object System.Collections.Generic.List[string]; $removed = New-Object System.Collections.Generic.List[string]; $skip = $false
  foreach ($l in ($text -split "`r?`n")) {
    if ($l -match '^\s*\[') { $skip = ((Get-CodexProjectHeader $l) -ieq $Project) }
    if ($skip) { $removed.Add($l) } else { $out.Add($l) }
  }
  [pscustomobject]@{ Text = ($out -join $nl); Block = ($removed -join $nl) }
}
# Puts a removed table back at the end of the file, unless its header line is already there.
function Restore-CodexBlock([string]$Toml, [string]$Block) {
  $text = [IO.File]::ReadAllText($Toml); $nl = if ($text.Contains("`r`n")) { "`r`n" } else { "`n" }
  $header = ($Block -split "`r?`n")[0]
  if (($text -split "`r?`n") -contains $header) { return $false }
  $sep = if ($text.EndsWith($nl) -or -not $text) { '' } else { $nl }
  Write-FileAtomic $Toml ($text + $sep + ($Block -replace "`r?`n", $nl) + $nl)
  $true
}
# Atomic replace: write a temp file next to the target, then swap it in with ReplaceFile (keeps the target's ACL and
# attributes). A crash leaves either the old or the new file, never a half-written one.
function Write-FileAtomic([string]$Path, [string]$Text) {
  $id = [guid]::NewGuid().ToString('N').Substring(0, 8); $tmp = "$Path.tmp-$id"; $old = "$Path.old-$id"
  [IO.File]::WriteAllText($tmp, $Text, (New-Object Text.UTF8Encoding($false)))
  # .NET Framework's Replace needs a backup name; it is removed once the swap succeeded.
  try { [IO.File]::Replace($tmp, $Path, $old); Remove-Item -LiteralPath $old -Force -ErrorAction SilentlyContinue }
  finally { if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force } }
}
function Get-TextSha([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash }

# ---------- Rollback ----------
if ($Rollback) {
  $manifest = Get-Content -Raw -Encoding UTF8 (Join-Path $Rollback 'manifest.json') | ConvertFrom-Json
  $journal = Join-Path $Rollback 'journal.txt'
  $fails = 0
  # MOVING lines are written before each move, MOVED after; one entry per file, so a crash mid-move is still undone.
  $moves = @(if (Test-Path $journal) { Get-Content -Encoding UTF8 $journal | Where-Object { $_ -like 'MOVING*' } })
  [array]::Reverse($moves)
  foreach ($m in $moves) {
    $f = $m.Split("`t"); $src = $f[1]; $dst = $f[2]
    try {
      if ([IO.File]::Exists((Long $dst)) -and -not [IO.File]::Exists((Long $src))) { [IO.File]::Move((Long $dst), (Long $src)); Write-Host "  moved back $src" }
      elseif ([IO.File]::Exists((Long $src))) { Write-Host "  already in place $src" }
      else { throw "neither $src nor $dst exists" }
    } catch { $fails++; Write-Host "  FAILED to move back ${src}: $($_.Exception.Message)" -ForegroundColor Red }
  }
  $jl = @(if (Test-Path $journal) { Get-Content -Encoding UTF8 $journal })
  foreach ($f in @($manifest.files | Where-Object { $_ })) {
    # Intent is journaled (FILEDOING + the removed table saved) BEFORE the write, FILEDONE + hash after. Conflict-aware:
    # unchanged since Apply = put the backup back; changed since Apply, or a crash between the two lines = keep the file and
    # re-add only the removed table if it is missing. No FILEDOING = never touched. A copy of the file is always kept first.
    try {
      if (Test-Path -LiteralPath $f.path) { Copy-Item -LiteralPath $f.path -Destination (Join-Path $Rollback "$($f.file).pre-rollback") -Force }
      $doing = @($jl | Where-Object { $_ -like 'FILEDOING*' -and $_.Split("`t")[1] -ieq $f.path })
      $done = @($jl | Where-Object { $_ -like 'FILEDONE*' -and $_.Split("`t")[1] -ieq $f.path }) | Select-Object -Last 1
      if (-not $doing.Count) { Write-Host "  unchanged (never applied): $($f.path)" }
      elseif ($done -and (Get-TextSha $f.path) -eq $done.Split("`t")[2]) {
        Copy-Item -LiteralPath (Join-Path $Rollback $f.file) -Destination $f.path -Force; Write-Host "  restored file $($f.path)"
      } else {
        $readded = 0
        foreach ($d in $doing) { if (Restore-CodexBlock $f.path ([IO.File]::ReadAllText((Join-Path $Rollback $d.Split("`t")[2])))) { $readded++ } }
        Write-Host "  $($f.path) changed after Apply (or the run stopped mid-write): kept the file, re-added $readded removed table(s)"
      }
    }
    catch { $fails++; Write-Host "  FAILED to restore file $($f.path): $($_.Exception.Message)" -ForegroundColor Red }
  }
  foreach ($e in @($manifest.acls)[($manifest.acls.Count - 1)..0]) {
    try {
      Invoke-Icacls @($e.parent, '/restore', (Join-Path $Rollback $e.file)) | Out-Null
      # Not a whole-string compare: icacls /restore cannot clear the AI flag, which changes no access (Compare-RestoredSddl).
      $cmp = Compare-RestoredSddl $e.sddl (Get-DaclSddl $e.path)
      if (-not $cmp.Same) { throw "ACL differs from the saved one after restore: $($cmp.Detail)" }
      if ($cmp.AiOnly) { Write-Host "  restored $($e.path) (note: $($cmp.Detail))" } else { Write-Host "  restored $($e.path)" }
    } catch { $fails++; Write-Host "  FAILED to restore $($e.path): $($_.Exception.Message)" -ForegroundColor Red }
  }
  if ($fails) { Write-Host "ROLLBACK INCOMPLETE: $fails item(s) failed (listed above). Backups stay in $Rollback." -ForegroundColor Red; exit 1 }
  Write-Host "ROLLBACK DONE. Every saved ACL is back and every archived file is in its old place." -ForegroundColor Green
  return
}

# ---------- Load and check the plan ----------
$cfg = Get-Content -Raw -Encoding UTF8 $Config | ConvertFrom-Json
$changes = New-Object System.Collections.Generic.List[object]
foreach ($i in @($cfg.denyWorker | Where-Object { $_ })) { $changes.Add([pscustomobject]@{ Action = 'deny-worker-read'; Path = $i.path; Why = $i.why; Kind = $i.kind }) }
foreach ($i in @($cfg.denyWorkerFull | Where-Object { $_ })) { $changes.Add([pscustomobject]@{ Action = 'deny-worker-all'; Path = $i.path; Why = $i.why; Kind = $i.kind }) }
foreach ($i in @($cfg.denyCodex | Where-Object { $_ })) { $changes.Add([pscustomobject]@{ Action = 'deny-codex-read'; Path = $i.path; Why = $i.why; Kind = $i.kind }) }
foreach ($i in @($cfg.removeEveryone | Where-Object { $_ })) { $changes.Add([pscustomobject]@{ Action = 'remove-everyone'; Path = $i.path; Why = $i.why; Kind = $i.kind }) }
foreach ($i in @($cfg.removeCodexGrant | Where-Object { $_ })) { $changes.Add([pscustomobject]@{ Action = 'remove-codex-grant'; Path = $i.path; Why = $i.why; Kind = $i.kind }) }
if ($cfg.codexConfig) { foreach ($u in @($cfg.codexConfig.untrust)) { $changes.Add([pscustomobject]@{ Action = 'untrust-codex-project'; Path = $cfg.codexConfig.path; Project = $u; Why = "Codex no longer treats $u as one trusted project"; Kind = 'codex-config' }) } }
foreach ($p in @($cfg.archiveNul | Where-Object { $_ })) { $changes.Add([pscustomobject]@{ Action = 'archive-file'; Path = $p; Why = 'stray command output in a file named nul'; Kind = 'artifact' }) }

$problems = New-Object System.Collections.Generic.List[string]
if ($TestRoot) {
  # Test mode cannot be used for a real run: it needs the test's environment flag and a fresh temp folder named remediate-*.
  $root = [IO.Path]::GetFullPath($TestRoot).TrimEnd('\') + '\'
  $tempRoot = [IO.Path]::GetFullPath($env:TEMP).TrimEnd('\') + '\'
  if ($env:MUSE_REMEDIATE_TEST -ne '1' -or -not $root.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -or (Split-Path $root.TrimEnd('\') -Leaf) -notlike 'remediate-*') {
    throw 'Test mode is only for the automated tests (a remediate-* folder under TEMP). Nothing changed.'
  }
  # Literal comparison: GetFullPath would turn a path ending in "nul" into the device \\.\nul.
  $inside = { param($p) "$p".StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -and "$p" -notmatch '(^|\\)\.\.(\\|$)' }
  foreach ($c in $changes) { if (-not (& $inside $c.Path)) { $problems.Add("test mode: $($c.Path) is outside $TestRoot") } }
  if (-not (& $inside $cfg.archiveDir)) { $problems.Add('test mode: archiveDir is outside the test root') }
} else {
  $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $admin) { $problems.Add('not running as Administrator') }
}
# Always, test mode included: the worker must stay off while permissions change.
# Both the isolated worker's task and the owner's own MuseOps-<PC>Worker (2026-12-11 naming).
$workerTaskNames = @("MuseOps-${Machine}Worker-Isolated", "MuseOps-${Machine}Worker")
# Tests only: the names can be replaced, and only inside the validated test mode ($TestRoot passed the checks above), so a real
# run always checks the real tasks. Tests use names that do not exist; the live worker is never touched.
if ($TestRoot -and $env:MUSE_REMEDIATE_TEST_TASKS) { $workerTaskNames = @($env:MUSE_REMEDIATE_TEST_TASKS -split ',' | Where-Object { $_ }) }
foreach ($tn in $workerTaskNames) {
  $t = Get-ScheduledTask -TaskName $tn -ErrorAction SilentlyContinue
  if ($t -and "$($t.State)" -ne 'Disabled') { $problems.Add("the worker task $tn is $($t.State); it must stay Disabled during this change") }
}
try { $workerSid = Resolve-Sid $cfg.worker } catch { $problems.Add("worker account $($cfg.worker) not found") }
try { $codexSid = Resolve-Sid $cfg.codexGroup } catch { $problems.Add("group $($cfg.codexGroup) not found") }
$everyone = 'S-1-1-0'
foreach ($c in $changes) {
  $exists = if ($c.Action -eq 'archive-file') { [IO.File]::Exists((Long $c.Path)) } else { Test-Path -LiteralPath $c.Path }
  if (-not $exists) { $problems.Add("missing: $($c.Path)"); continue }
  if ($c.Action -ne 'archive-file') {
    $item = Get-Item -LiteralPath $c.Path -Force
    # Junctions and symlinks are refused (a change would land on their target). Other reparse points, such as the OneDrive
    # cloud-files root, are real folders and are allowed.
    if ("$($item.LinkType)" -in 'Junction', 'SymbolicLink') { $problems.Add("link ($($item.LinkType)), not changed: $($c.Path)") }
    $c | Add-Member -NotePropertyName IsDir -NotePropertyValue ($item -is [IO.DirectoryInfo])
    # An Everyone grant that is only inherited would survive /remove:g; stop instead of reporting success.
    if ($c.Action -eq 'remove-everyone' -and @((Get-Acl -LiteralPath $c.Path).Access | Where-Object { $_.IsInherited -and $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -eq 'S-1-1-0' }).Count) {
      $problems.Add("inherited Everyone grant (fix the parent instead): $($c.Path)")
    }
    # Any other spelling of the project table (double quotes, escaped backslashes, sub-tables) would make the untrust a
    # silent no-op: stop instead.
    if ($c.Action -eq 'untrust-codex-project') {
      $want = $c.Project.ToLowerInvariant()
      # Every line, not only table headers: inline tables (projects = { 'c:\..' = {..} }) and dotted keys
      # (projects.'c:\..'.trust_level = ..) mention the path too. Anything but the exact header stops the plan.
      foreach ($l in [IO.File]::ReadAllLines($c.Path)) {
        $norm = $l.ToLowerInvariant().Replace('\\', '\').Replace('"', "'")
        # The path itself, not a longer path that starts with it (c:\users\me\repo is another project).
        $mentions = [regex]::IsMatch($norm, [regex]::Escape($want) + '(?![\\/\w.-])')
        if ($mentions -and (Get-CodexProjectHeader $l) -ine $c.Project) { $problems.Add("Codex config names $($c.Project) in a form this script does not edit: $l") }
      }
    }
    # A Codex deny must not cover Codex's own state or a git repository Codex may need to review.
    if ($c.Action -eq 'deny-codex-read' -and $c.IsDir) {
      # Codex's folder comes from the list (the owner's profile), not from whoever runs this elevated.
      $codexDir = if ($cfg.codexConfig) { Split-Path $cfg.codexConfig.path -Parent } else { Join-Path $env:USERPROFILE '.codex' }
      if ($c.Path.TrimEnd('\') -ieq $codexDir -or $codexDir.StartsWith($c.Path.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { $problems.Add("Codex deny would cover the Codex folder: $($c.Path)") }
      # Repositories at the top or up to two levels down (e.g. a repo inside Documents).
      $gits = @(@($c.Path) + @(Get-ChildItem -LiteralPath $c.Path -Directory -Force -Depth 1 -ErrorAction SilentlyContinue | Where-Object { -not $_.LinkType } | ForEach-Object FullName) |
        Where-Object { Test-Path -LiteralPath (Join-Path $_ '.git') })
      foreach ($g in $gits) { Write-Host "  WARNING: $g is a git repository; Codex will not be able to review it on this PC." -ForegroundColor Yellow }
    }
  }
}

# ---------- Plan (read-only) ----------
Write-Host "== $(if ($Apply) { 'APPLY' } else { 'PLAN (read-only, nothing changes)' }): $($changes.Count) changes from $Config"
foreach ($c in $changes) {
  $now = ''
  if ($c.Action -ne 'archive-file' -and (Test-Path -LiteralPath $c.Path)) {
    $now = switch ($c.Action) {
      'deny-worker-read' { if ($workerSid -and (Test-Deny $c.Path $workerSid)) { 'already denied' } else { 'worker can read' } }
      'deny-worker-all' { if ($workerSid -and (Test-Deny $c.Path $workerSid)) { 'already denied' } else { 'worker can read/write' } }
      'deny-codex-read' { if ($codexSid -and (Test-Deny $c.Path $codexSid)) { 'already denied' } else { 'Codex sandbox can read' } }
      'remove-everyone' { if (Test-ExplicitAllow $c.Path $everyone) { 'Everyone can read (explicit grant)' } else { 'no explicit Everyone grant' } }
      'remove-codex-grant' { if ($codexSid -and (Test-ExplicitAllow $c.Path $codexSid)) { 'explicit Codex grant' } else { 'no explicit Codex grant' } }
      'untrust-codex-project' { if (Test-CodexTrusted $c.Path $c.Project) { 'trusted project' } else { 'not trusted' } }
    }
  } elseif ($c.Action -eq 'archive-file') { $now = "$((New-Object IO.FileInfo (Long $c.Path)).Length) bytes" }
  Write-Host ('  {0,-17} {1,-13} {2}  [{3}] {4}' -f $c.Action, $c.Kind, $c.Path, $now, $c.Why)
}
# -FixCache (owner, unelevated: the driver grants Authenticated Users Full control, WRITE_DAC included) adds a worker-only deny
# to any Intel cache file that lacks one. With -Verify (the hourly owner task) it runs first and the Verify below is the strict
# re-check: a file still open makes it write DRIFT (the worker gate blocks at once) and exit 1 (Infra Monitor alerts).
$cacheTree = $null
if ($FixCache) {
  if (-not $workerSid) { Write-Host "STOPPED: worker account $($cfg.worker) not found." -ForegroundColor Red; exit 1 }
  if (-not $cfg.ownerProfile) { Write-Host 'STOPPED: the list has no ownerProfile.' -ForegroundColor Red; exit 1 }
  $trustedFix = @($TrustedSidsBase) + @(Get-OwnerSid $cfg.ownerProfile)
  # One walk of LocalLow\Intel per run: FixCache and Verify below use the same snapshot.
  $cacheTree = Get-IntelCacheTree $cfg.ownerProfile
  $added = 0; $bad = 0; $files = @(Get-ShaderCacheFiles $cfg.ownerProfile $cacheTree)
  # The worker, and the account that runs its tests (setup-test-account.ps1) where this PC has one.
  $testUser = Get-LocalUser "$($cfg.worker)t" -ErrorAction SilentlyContinue
  foreach ($denySid in @($workerSid) + @(if ($testUser) { $testUser.SID.Value })) {
    foreach ($f in $files) {
      if (-not (Test-WorkerDenied $f $denySid)) {
        Write-Host "  CHANGE: worker-only deny on $(Split-Path $f -Leaf) (undo: icacls `"$f`" /remove:d *$denySid)"
        # jfnsj1-F1: a failed deny must not end the run before Verify: count it, report it, and let Verify write DRIFT.
        try { Invoke-Icacls @($f, '/deny', "*${denySid}:(F)") | Out-Null; $added++ }
        catch { $bad++; Write-Host "  FAIL could not add the worker deny to $f ($($_.Exception.Message))" -ForegroundColor Red }
      }
      foreach ($r in 'Read', 'Write') { if ((Get-EffectiveAccessStrict $f $denySid $trustedFix $r) -ne 'DENIED') { $bad++; Write-Host "  FAIL worker can still $($r.ToLower()) $f" -ForegroundColor Red } }
    }
    # Folders under LocalLow\Intel (Intel included): an inheritable worker deny, so new files that DO inherit are closed at once.
    foreach ($d in $cacheTree.Dirs) {
      if (-not (Test-WorkerDenied $d $denySid)) {
        Write-Host "  CHANGE: worker-only deny on folder $d (undo: icacls `"$d`" /remove:d *$denySid)"
        try { Invoke-Icacls @($d, '/deny', "*${denySid}:(OI)(CI)(F)") | Out-Null; $added++ }
        catch { $bad++; Write-Host "  FAIL could not add the worker deny to $d ($($_.Exception.Message))" -ForegroundColor Red }
      }
      if ((Get-EffectiveAccessStrict $d $denySid $trustedFix 'Read') -ne 'DENIED') { $bad++; Write-Host "  FAIL worker can still list $d" -ForegroundColor Red }
    }
  }
  # Junctions/symlinks are never followed or changed; any one is a failure for the owner to look at.
  foreach ($p in $cacheTree.Problems) { $bad++; Write-Host "  FAIL Intel cache $p (left unchanged)" -ForegroundColor Red }
  Write-Host "FIXCACHE: $($files.Count) cache files, $added deny(s) added, $bad still open ($($cacheTree.Dirs.Count) folder(s) under LocalLow\Intel)." -ForegroundColor $(if ($bad) { 'Red' } else { 'Green' })
  if ($bad -and -not $Verify) { exit 1 }
  if (-not $Verify) { return }
}
if ($Verify) {
  # Effective access, read-only, fail-closed (Get-EffectiveAccess). Each account with its real local groups; the owner of
  # the listed profile, Administrators, SYSTEM and TrustedInstaller are the only trusted grantees.
  # Each account by its SID: Windows' own AuthzAccessCheck (real token groups) OR the conservative evaluator, plus
  # capability SIDs (Get-EffectiveAccessStrict). Errors count as OPEN.
  $trusted = @($TrustedSidsBase) + @(Get-OwnerSid $cfg.ownerProfile)
  $codexAccounts = @(Get-LocalGroupMember -SID $codexSid -ErrorAction SilentlyContinue | ForEach-Object { $_.SID.Value })
  if (-not $codexAccounts.Count) { $codexAccounts = @($codexSid) }
  $fail = 0; $ok = 0
  $check = {
    param($path, $who, $sidToCheck, $want, $right = 'Read')
    # Closed: the strict check (errors count as OPEN). Kept open: Windows' own check must say exactly OPEN, so an error
    # never passes as "access preserved".
    $got = if ($want -eq 'DENIED') { Get-EffectiveAccessStrict $path $sidToCheck $trusted $right } else { Get-AuthzAccess $path $sidToCheck $right }
    $pass = $got -eq $want
    if ($pass) { $script:ok++ } else { $script:fail++; Write-Host ('  FAIL {0} ({1}): {2} is {3}, must be {4}' -f $who, $right, $path, $got, $want) -ForegroundColor Red }
  }
  foreach ($c in $changes) {
    if (-not (Test-Path -LiteralPath $c.Path) -or $c.Action -in 'archive-file', 'untrust-codex-project') { continue }
    if ($c.Action -in 'deny-worker-read', 'deny-worker-all', 'remove-everyone') { & $check $c.Path 'worker' $workerSid 'DENIED' }
    if ($c.Action -eq 'deny-worker-all') { & $check $c.Path 'worker' $workerSid 'DENIED' 'Write' }
    if ($c.Action -in 'deny-codex-read', 'remove-codex-grant', 'remove-everyone') { foreach ($a in $codexAccounts) { & $check $c.Path "Codex $a" $a 'DENIED' } }
  }
  # A listed keep path is never skipped: missing counts as a failure (Test-Path also misses reserved names, so check the raw
  # path too).
  foreach ($k in @($cfg.codexKeep | Where-Object { $_ })) {
    if (-not ((Test-Path -LiteralPath $k) -or [IO.File]::Exists((Long $k)) -or [IO.Directory]::Exists((Long $k)))) { $fail++; Write-Host "  FAIL Codex must keep access to $k, but it does not exist" -ForegroundColor Red; continue }
    foreach ($a in $codexAccounts) { & $check $k "Codex $a (must keep access)" $a 'OPEN' }
  }
  foreach ($c in @($changes | Where-Object { $_.Action -eq 'untrust-codex-project' })) {
    if (Test-CodexTrusted $c.Path $c.Project) { $fail++; Write-Host "  FAIL Codex still trusts $($c.Project) in $($c.Path)" -ForegroundColor Red } else { $ok++ }
  }
  # Intel shader cache (adr8hk B): every cache file in the owner's LocalLow, including ones the driver created after the last
  # install (they inherit nothing), must be closed to the worker for read AND write; LocalLow and LocalLow\Intel too.
  $cacheFiles = @(); $guards = @(); $exposed = @()
  if ($workerSid -and $cfg.ownerProfile) {
    # Same snapshot and lists as FixCache (Get-ShaderCacheFiles / Get-ShaderCacheGuards walk LocalLow\Intel recursively).
    if (-not $cacheTree) { $cacheTree = Get-IntelCacheTree $cfg.ownerProfile }
    $cacheFiles = @(Get-ShaderCacheFiles $cfg.ownerProfile $cacheTree)
    $guards = @(Get-ShaderCacheGuards $cfg.ownerProfile $cacheTree)
    $before = $fail
    foreach ($f in $cacheFiles) {
      $f0 = $fail; & $check $f 'worker (cache file)' $workerSid 'DENIED'; & $check $f 'worker (cache file)' $workerSid 'DENIED' 'Write'
      if ($fail -gt $f0) { $exposed += (Split-Path $f -Leaf) }
    }
    foreach ($g in $guards) { & $check $g 'worker (cache guard)' $workerSid 'DENIED' }
    foreach ($p in $cacheTree.Problems) { $fail++; $exposed += $p; Write-Host "  FAIL Intel cache $p" -ForegroundColor Red }
    Write-Host "  Intel shader cache: $($cacheFiles.Count) files, $($exposed.Count) open to the worker$(if ($exposed.Count) { ' (fix: isolation-remediate.ps1 -Machine ' + $Machine + ' -FixCache, as the owner)' })"
  }
  if ($StatusFile) {
    $status = [ordered]@{ machine = $Machine; checkedAt = [datetime]::UtcNow.ToString('o'); verdict = $(if ($fail) { 'DRIFT' } else { 'OK' }); ok = $ok; fail = $fail; exposed = @($exposed); cacheFiles = @($cacheFiles); guards = @($guards) }
    $json = $status | ConvertTo-Json -Depth 3
    if (Test-Path -LiteralPath $StatusFile) { Write-FileAtomic $StatusFile $json } else { [IO.File]::WriteAllText($StatusFile, $json, (New-Object Text.UTF8Encoding($false))) }
    Write-Host "  worker gate status: $($status.verdict) -> $StatusFile"
  }
  Write-Host "VERIFY (effective access): $ok as required, $fail not." -ForegroundColor $(if ($fail) { 'Red' } else { 'Green' })
  if ($fail) { Write-Host "ALERT: access drift on $env:COMPUTERNAME: $fail item(s) no longer as remediated (e.g. Codex re-granted access). The worker install refuses until this is fixed." -ForegroundColor Red }
  if ($fail) { exit 1 }; return
}
if ($problems.Count) { Write-Host "STOPPED before any change:" -ForegroundColor Red; $problems | ForEach-Object { Write-Host "  $_" -ForegroundColor Red }; exit 1 }
if (-not $Apply) { Write-Host 'Nothing changed. Run again with -Apply to make these changes.'; return }

# ---------- Backups, verified, before any change ----------
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$bak = if ($TestRoot) { Join-Path $TestRoot "acl-backups\$stamp" } else { Join-Path $env:ProgramData "MuseOps\$Machine\acl-backups\$stamp" }
New-Item -ItemType Directory -Force -Path $bak | Out-Null
if (-not $TestRoot) { Invoke-Icacls @($bak, '/inheritance:r', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F') | Out-Null }
$acls = New-Object System.Collections.Generic.List[object]; $n = 0
$fileBaks = New-Object System.Collections.Generic.List[object]
foreach ($p in @($changes | Where-Object { $_.Action -eq 'untrust-codex-project' } | ForEach-Object { $_.Path } | Select-Object -Unique)) {
  $fb = "file-$($fileBaks.Count + 1).bak"
  Copy-Item -LiteralPath $p -Destination (Join-Path $bak $fb)
  if ((Get-FileHash -LiteralPath $p).Hash -ne (Get-FileHash -LiteralPath (Join-Path $bak $fb)).Hash) { Write-Host "STOPPED before any change: the copy of $p does not match. Backups: $bak" -ForegroundColor Red; exit 1 }
  $fileBaks.Add([pscustomobject]@{ path = $p; file = $fb })
}
foreach ($p in @($changes | Where-Object { $_.Action -notin 'archive-file', 'untrust-codex-project' } | ForEach-Object { $_.Path } | Select-Object -Unique)) {
  $n++; $file = "acl-$n.txt"
  Invoke-Icacls @($p, '/save', (Join-Path $bak $file)) | Out-Null
  $saved = @(Get-Content -Encoding Unicode (Join-Path $bak $file))
  $live = Get-DaclSddl $p
  if ($saved.Count -lt 2 -or $saved[0] -ine (Split-Path $p -Leaf) -or (ConvertTo-SavedDacl $saved[1] $p) -cne $live) {
    Write-Host "STOPPED before any change: the backup of $p does not match its live ACL. Backups: $bak" -ForegroundColor Red; exit 1
  }
  $parent = Split-Path $p -Parent; if (-not $parent) { $parent = [IO.Path]::GetPathRoot($p) }
  $acls.Add([pscustomobject]@{ path = $p; parent = $parent; file = $file; sddl = $live })
}
[pscustomobject]@{ machine = $Machine; created = (Get-Date -Format s); acls = $acls; files = $fileBaks } | ConvertTo-Json -Depth 4 | Set-Content -Encoding UTF8 (Join-Path $bak 'manifest.json')
$journal = Join-Path $bak 'journal.txt'; New-Item -ItemType File -Force -Path $journal | Out-Null
$undo = "powershell -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Machine $Machine -Rollback `"$bak`""
Write-Host "  $($acls.Count) ACLs saved and verified in $bak"
Write-Host "  UNDO at any time: $undo" -ForegroundColor Yellow

# ---------- Apply, one change at a time ----------
$step = ''
try {
  foreach ($c in $changes) {
    $step = "$($c.Action) $($c.Path)"
    $inh = if ($c.IsDir) { '(OI)(CI)' } else { '' }
    switch ($c.Action) {
      'deny-worker-read' { Invoke-Icacls @($c.Path, '/deny', "*${workerSid}:$inh(RX)") | Out-Null; if (-not (Test-Deny $c.Path $workerSid)) { throw 'deny not present after icacls' } }
      'deny-worker-all' { Invoke-Icacls @($c.Path, '/deny', "*${workerSid}:$inh(F)") | Out-Null; if (-not (Test-Deny $c.Path $workerSid)) { throw 'deny not present after icacls' } }
      'deny-codex-read' { Invoke-Icacls @($c.Path, '/deny', "*${codexSid}:$inh(RX)") | Out-Null; if (-not (Test-Deny $c.Path $codexSid)) { throw 'deny not present after icacls' } }
      'remove-everyone' { Invoke-Icacls @($c.Path, '/remove:g', "*$everyone") | Out-Null; if (Test-ExplicitAllow $c.Path $everyone) { throw 'Everyone grant still present' } }
      'remove-codex-grant' { Invoke-Icacls @($c.Path, '/remove:g', "*$codexSid") | Out-Null; if (Test-ExplicitAllow $c.Path $codexSid) { throw 'Codex grant still present' } }
      'untrust-codex-project' {
        # Intent first: save the table being removed and journal FILEDOING, then write, then FILEDONE.
        $r = Get-CodexTrustRemoval $c.Path $c.Project
        $rf = "removed-$([guid]::NewGuid().ToString('N').Substring(0, 8)).toml"
        [IO.File]::WriteAllText((Join-Path $bak $rf), $r.Block, (New-Object Text.UTF8Encoding($false)))
        Add-Content -Encoding UTF8 $journal "FILEDOING`t$($c.Path)`t$rf"
        Write-FileAtomic $c.Path $r.Text
        if (Test-CodexTrusted $c.Path $c.Project) { throw 'project still trusted' }
        Add-Content -Encoding UTF8 $journal "FILEDONE`t$($c.Path)`t$(Get-TextSha $c.Path)`t$rf"
      }
      'archive-file' {
        $before = Get-Sha $c.Path
        $name = ($c.Path -replace '^[A-Za-z]:\\', '' -replace '[\\:]', '__') + '.txt'
        New-Item -ItemType Directory -Force -Path $cfg.archiveDir | Out-Null
        $dst = Join-Path $cfg.archiveDir $name
        if ([IO.File]::Exists((Long $dst))) { throw "archive target already exists: $dst" }
        # Journal first, so a crash between the two lines still leaves a record rollback can act on.
        Add-Content -Encoding UTF8 $journal "MOVING`t$($c.Path)`t$dst"
        [IO.File]::Move((Long $c.Path), (Long $dst))
        Add-Content -Encoding UTF8 $journal "MOVED`t$($c.Path)`t$dst"
        if ((Get-Sha $dst) -ne $before) { throw 'hash differs after the move' }
        if ([IO.File]::Exists((Long $c.Path))) { throw 'original still present after the move' }
      }
    }
    if ($c.Action -ne 'archive-file') { Add-Content -Encoding UTF8 $journal "DONE`t$($c.Action)`t$($c.Path)" }
    Write-Host "  OK $step"
  }
} catch {
  Write-Host "FAILED at: $step -- $($_.Exception.Message)" -ForegroundColor Red
  Write-Host "Nothing after this step was changed. To undo the steps before it, run:" -ForegroundColor Red
  Write-Host "  $undo" -ForegroundColor Yellow
  exit 1
}
Write-Host "DONE. $($changes.Count) changes applied and verified. Undo: $undo" -ForegroundColor Green
