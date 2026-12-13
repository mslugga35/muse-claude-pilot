# READ-ONLY preflight for the worker install (2026-12-11). Run it as the OWNER in a NORMAL (non-admin) Windows PowerShell 5.1
# BEFORE anything is switched off; install-safe.ps1 runs it first too. It changes nothing: no gh login, no task, no user, no file
# outside a temp folder it deletes again.
#   1. GitHub token: fine-grained shape, then the SAME scope checks as the installer (proof-lib.ps1 Test-RepoScope): every
#      repos.json entry readable (listed by /user/repos OR readable by name), nothing else listed, and every repos-deny.json
#      entry answers a clean 404 (any other answer is a FAIL, never "denied").
#   2. Crosswalk key: one read-only board read through the worker's own code path (preflight-board.js -> readOpenTasks).
#   3. Claude token: `claude -p` from an empty temp folder with user settings, hooks and MCP servers NOT loaded.
# The three keys are typed into hidden prompts (same wording and order as worker-identity.ps1), passed ONLY in the
# environment of the child process that needs each one, and never printed, stored or logged. Last line: PREFLIGHT PASS or
# PREFLIGHT FAIL; exit 0 only on a full pass.
# Tools: node and gh only from their admin-owned install folders (%ProgramFiles%\nodejs, %ProgramFiles%\GitHub CLI). claude has
# only a per-user install; when this runs ELEVATED (install-safe.ps1) the claude binary is hashed, copied into an admin-only
# folder, re-hashed and that copy is run (accepted residual risk: the per-user binary itself could already be tampered with).
# A missing repos-deny.json is a FAIL unless -NoDenyList says the owner accepts having no exclusion check.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File tools\pc2-worker\preflight.ps1 -Machine PC2 [-Repos <path>] [-Deny <path>] [-NoDenyList]
param(
  [Parameter(Mandatory)][ValidateSet('PC1', 'PC2')][string]$Machine,
  [string]$Repos,
  [string]$Deny,
  [switch]$NoDenyList,
  # install-safe.ps1: the 3 keys arrive as 3 lines on stdin (a private pipe; the owner types them once), never as arguments.
  [switch]$KeysFromStdin,
  # Only these keys are given and checked (install-safe.ps1 on a resume: the stored keys are kept and re-checked as the worker by
  # worker-identity.ps1). Order crosswalk,claude,github; 'none' = no key.
  [string]$KeyNames = 'crosswalk,claude,github',
  # Test only (rejected unless -TestMode): fake claude, gh and board script. Fake keys come from the environment variable
  # MUSEOPS_PREFLIGHT_TEST_KEYS (3 comma-separated values; TestMode only, removed at once), never from the command line.
  [switch]$TestMode,
  [string]$ClaudeExe,
  [string]$GhExe,
  [string]$BoardScript
)
$ErrorActionPreference = 'Stop'
$failed = New-Object System.Collections.Generic.List[string]
function Fail([string]$Why) { $failed.Add($Why); Write-Host "  FAIL $Why" -ForegroundColor Red }
function Pass([string]$What) { Write-Host "  PASS $What" -ForegroundColor Green }
$secrets = @()
# -KeysFromStdin: read the 3 keys before anything else runs, so no native program inherits the pipe with keys still in it.
$given = @(@('crosswalk', 'claude', 'github') | Where-Object { @("$KeyNames" -split ',' | ForEach-Object { $_.Trim().ToLower() }) -contains $_ })
$stdinKeys = if ($KeysFromStdin) { @(foreach ($i in 1..3) { if ($i -gt $given.Count) { break }; $line = [Console]::In.ReadLine(); if ($null -eq $line) { break }; $line.Trim() }) } else { $null }
$line = $null
try {
  if ($PSVersionTable.PSVersion.Major -ne 5) { throw 'Run this with Windows PowerShell 5.1 (powershell.exe), not pwsh.' }
  foreach ($p in 'ClaudeExe', 'GhExe', 'BoardScript') { if ($PSBoundParameters.ContainsKey($p) -and -not $TestMode) { throw "-$p is for tests only (needs -TestMode)." } }
  . (Join-Path $PSScriptRoot 'proof-lib.ps1')
  if ($TestMode -and $GhExe) { $script:GhExeOverride = $GhExe }
  $elevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  # Defaults: the same files worker-identity.ps1 will use (ProgramData copy, else the owner's seed copy).
  $lists = Resolve-RepoListPaths (Join-Path $env:ProgramData "MuseOps\$Machine") (Join-Path $env:LOCALAPPDATA 'muse-ops-worker')
  if (-not $Repos) { $Repos = $lists.Repos }
  if (-not $Deny) { $Deny = $lists.Deny }

  Write-Host "== Preflight for $Machine (read-only; nothing is changed)" -ForegroundColor Cyan
  Write-Host "  repos.json:      $Repos"
  Write-Host "  repos-deny.json: $Deny"
  if (-not (Test-Path -LiteralPath $Repos -PathType Leaf)) { throw "repos.json not found: $Repos" }
  $allowed = @(Read-RepoList $Repos)
  $denyList = $null
  # Only a path that does not exist at all means "no deny list"; a folder or unreadable file there is a failure.
  if (Test-Path -LiteralPath $Deny) {
    $denyList = @(Read-RepoList $Deny)
    Write-Host '  note: repos-deny.json names are checked for form only; a misspelled name would simply answer 404.' -ForegroundColor Yellow
  } elseif ($NoDenyList) { Write-Host '  WARNING: no repos-deny.json and -NoDenyList given: excluded private repositories will NOT be checked.' -ForegroundColor Yellow }
  else { Fail "no repos-deny.json at $Deny (pass -NoDenyList only if you accept that excluded private repositories are not checked)" }

  # Keys: same wording and order as worker-identity.ps1.
  $got = @{}
  if ($KeysFromStdin) {
    if ($stdinKeys.Count -ne $given.Count) { throw "The wrapper handed over $($stdinKeys.Count) of $($given.Count) keys." }
    for ($i = 0; $i -lt $given.Count; $i++) { $got[$given[$i]] = $stdinKeys[$i] }; $stdinKeys = $null
  } elseif ($TestMode -and $env:MUSEOPS_PREFLIGHT_TEST_KEYS) {
    $tk = @($env:MUSEOPS_PREFLIGHT_TEST_KEYS.Split(',')); Remove-Item Env:MUSEOPS_PREFLIGHT_TEST_KEYS
    if ($tk.Count -ne $given.Count) { throw "MUSEOPS_PREFLIGHT_TEST_KEYS needs exactly $($given.Count) comma-separated values." }
    for ($i = 0; $i -lt $given.Count; $i++) { $got[$given[$i]] = $tk[$i] }; $tk = $null
  } else {
    $keyName = @{ PC1 = 'Claude Code PC1'; PC2 = 'Pilot Harness (Claude Code PC2)' }[$Machine]
    $help = @{
      crosswalk = @("  1) Crosswalk: crosswalk.to/keys -> New key named EXACTLY `"$keyName`" (the peer worker trusts only this name), room museclaudepilot ONLY, posts + tasks allowed, no admin.", '  Paste the Crosswalk key')
      claude = @('  2) Claude: in a second (normal) PowerShell window run  claude setup-token  , sign in, copy the token it prints.', '  Paste the Claude token')
      github = @("  3) GitHub: github.com/settings/personal-access-tokens/new -> name museops-$($Machine.ToLower()), Only select repositories = the ones in repos.json (never employer ones), Contents + Pull requests: Read-only.", '  Paste the GitHub token') }
    $plain = { param($s) $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) } }
    foreach ($n in $given) {
      Write-Host $help[$n][0]
      try { $Host.UI.RawUI.FlushInputBuffer() } catch { }
      $ss = Read-Host -AsSecureString $help[$n][1]
      $got[$n] = & $plain $ss; $ss.Dispose()
    }
  }
  $k1 = $got['crosswalk']; $k2 = $got['claude']; $k3 = $got['github']; $got = $null
  $secrets = @(@($k1, $k2, $k3) | Where-Object { $null -ne $_ })
  foreach ($k in $secrets) { if ("$k".Length -lt 20) { throw 'A key looks too short.' } }
  foreach ($n in @('crosswalk', 'claude', 'github') | Where-Object { $given -notcontains $_ }) { Write-Host "== $n key: not given (stored key kept; the installer re-checks it as the worker)" -ForegroundColor Cyan }
  # Child output is printed only after every key value in it is replaced.
  $hide = { param([string]$t) foreach ($k in $secrets) { if ($k) { $t = $t.Replace($k, '[redacted]') } }; $t }
  # One child process with ONE extra environment variable (the key it needs). Every known credential variable inherited
  # from this shell is removed first. stdout+stderr captured with a time limit.
  $credVars = $CredentialEnvVars # proof-lib.ps1: the same list Invoke-Gh drops
  function Invoke-Child([string]$File, [string]$Arguments, [hashtable]$Env, [string]$Dir, [int]$Seconds, [string[]]$DropEnv = $credVars, [string]$DropPattern = '') {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $File; $psi.Arguments = $Arguments; $psi.WorkingDirectory = $Dir
    $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.RedirectStandardInput = $true
    foreach ($d in $DropEnv) { if ($psi.EnvironmentVariables.ContainsKey($d)) { $psi.EnvironmentVariables.Remove($d) } }
    if ($DropPattern) { foreach ($d in @($psi.EnvironmentVariables.Keys)) { if ($d -match $DropPattern) { $psi.EnvironmentVariables.Remove($d) } } }
    foreach ($n in $Env.Keys) { $psi.EnvironmentVariables[$n] = $Env[$n] }
    $p = [Diagnostics.Process]::Start($psi)
    $o = $p.StandardOutput.ReadToEndAsync(); $e = $p.StandardError.ReadToEndAsync(); $p.StandardInput.Close()
    if (-not $p.WaitForExit($Seconds * 1000)) { try { $p.Kill() } catch { }; return @{ Code = -1; Out = ''; Err = "did not finish within $Seconds s (stopped)" } }
    @{ Code = $p.ExitCode; Out = $o.Result; Err = $e.Result }
  }

  # (a) GitHub. GH_TOKEN only in the environment of each gh child process (Invoke-Gh in proof-lib.ps1), github.com pinned.
  if ($given -contains 'github') {
  Write-Host '== (a) GitHub token' -ForegroundColor Cyan
  if (-not (Test-GitHubTokenShape $k3)) { Fail 'the GitHub token must be a fine-grained token (starts with github_pat_)' }
  elseif (-not $script:GhExeOverride -and -not (Get-TrustedTool 'gh')) { Fail "gh (GitHub CLI) is not installed at $(Join-Path $env:ProgramFiles 'GitHub CLI\gh.exe')" }
  else {
    try {
      $listed = Get-GhListedRepos $k3
      if (-not $listed.Ok) { Fail "could not list the repositories the GitHub token can see ($($listed.Reason))" }
      else {
        $scope = Test-RepoScope $listed.Repos $allowed $denyList { param($n) Invoke-GhRepoProbe $n $k3 }
        Write-Host "  repos.json: $($scope.AllowedReadable) of $($scope.AllowedTotal) readable ($($scope.AllowedTotal - $scope.AllowedReadable) not), $($scope.AllowedByProbe) of them only by name (not in the listing)"
        Write-Host "  listing: $($scope.Listed) repositories, $($scope.Extras) not in repos.json"
        if ($scope.DenyChecked) { Write-Host "  repos-deny.json: $($scope.DenyNotReadable) of $($scope.DenyTotal) answer 404 (not readable)" }
        else { Write-Host '  repos-deny.json: NOT CHECKED (file missing)' -ForegroundColor Yellow }
        if ($scope.Problems.Count) { foreach ($x in $scope.Problems) { Fail (& $hide $x) } } else { Pass 'GitHub token scope' }
      }
    } catch { Fail "GitHub check failed: $(& $hide $_.Exception.Message)" }
  }
  }

  # (b) Crosswalk: the worker's own read path, key only in the child's environment.
  if ($given -contains 'crosswalk') {
  Write-Host '== (b) Crosswalk key' -ForegroundColor Cyan
  if (-not $BoardScript) { $BoardScript = Join-Path $PSScriptRoot 'preflight-board.js' }
  $node = Get-TrustedTool 'node'
  if (-not $node) { Fail "node is not installed at $(Join-Path $env:ProgramFiles 'nodejs\node.exe')" }
  elseif (-not (Test-Path -LiteralPath $BoardScript)) { Fail "board check script missing: $BoardScript" }
  else {
    $r = Invoke-Child $node "`"$BoardScript`"" @{ CROSSWALK_POLLER_KEY = $k1 } $PSScriptRoot 120
    $line = @((& $hide "$($r.Out)") -split "`r?`n" | Where-Object { $_ -like 'BOARD-*' } | Select-Object -Last 1)[0]
    if ($r.Code -eq 0 -and $line -match '^BOARD-OK \d+$') { Pass "board read from museclaudepilot ($($line.Substring(9)) open tasks)" }
    else { Fail "board read failed: $(if ($line) { $line } else { "exit $($r.Code), no BOARD line" })" }
  }
  }

  # (c) Claude: an empty temp folder (no project settings), user settings and hooks off, no MCP servers, the token only in env.
  if ($given -contains 'claude') {
  Write-Host '== (c) Claude token' -ForegroundColor Cyan
  if (-not $ClaudeExe) {
    $npmExe = Join-Path $env:APPDATA 'npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe'
    $nativeExe = Join-Path $env:USERPROFILE '.local\bin\claude.exe'
    $ClaudeExe = if (Test-Path $npmExe) { $npmExe } elseif (Test-Path $nativeExe) { $nativeExe } else { $null }
  }
  if (-not $ClaudeExe -or -not (Test-Path -LiteralPath $ClaudeExe)) { Fail 'Claude Code not found (npm or native install)' }
  else {
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("museops-preflight-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tmp | Out-Null
    # A fresh, EMPTY config/home folder for this child only (CLAUDE_CONFIG_DIR, HOME, USERPROFILE): claude can never find
    # the owner's saved login, settings or history, so PREFLIGHT-OK proves the pasted token alone works.
    $cfgHome = Join-Path $tmp 'home'
    New-Item -ItemType Directory -Path $cfgHome, (Join-Path $tmp 'work') | Out-Null
    $binDir = $null
    try {
      $runExe = $ClaudeExe
      if ($elevated -and -not $TestMode) {
        # Elevated: run a hashed copy from an admin-only folder, never the per-user path itself.
        $binDir = Join-Path $env:ProgramData ('MuseOps\preflight-bin-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $binDir | Out-Null
        icacls $binDir /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' /Q | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "could not protect $binDir (icacls exit $LASTEXITCODE)" }
        $want = (Get-FileHash -Algorithm SHA256 -LiteralPath $ClaudeExe).Hash
        $runExe = Join-Path $binDir 'claude.exe'
        Copy-Item -LiteralPath $ClaudeExe -Destination $runExe
        if ((Get-FileHash -Algorithm SHA256 -LiteralPath $runExe).Hash -ne $want) { throw 'claude.exe changed while it was being copied' }
        Write-Host "  running a hashed copy of $ClaudeExe from an admin-only folder (sha256 $($want.ToLower()))"
      }
      $cArgs = '-p "Reply with exactly: PREFLIGHT-OK" --max-turns 1 --setting-sources project --strict-mcp-config --no-session-persistence'
      # Every inherited ANTHROPIC_*/CLAUDE_*/cloud-provider/proxy-to-model setting is dropped (no other endpoint, model or
      # provider); every config/home/appdata location points at the empty folder.
      $claudeEnv = @{ CLAUDE_CODE_OAUTH_TOKEN = $k2; CLAUDE_CONFIG_DIR = $cfgHome; HOME = $cfgHome; USERPROFILE = $cfgHome; APPDATA = $cfgHome; LOCALAPPDATA = $cfgHome }
      $r = Invoke-Child $runExe $cArgs $claudeEnv (Join-Path $tmp 'work') 180 $credVars '^(ANTHROPIC_|CLAUDE_|CLAUDECODE|AWS_|GOOGLE_|GCLOUD_|CLOUD_ML_|VERTEX_|BEDROCK_|NODE_OPTIONS$|NODE_EXTRA_CA_CERTS$|DISABLE_)'
      if ($r.Code -eq 0 -and "$($r.Out)" -match 'PREFLIGHT-OK') { Pass 'claude answered PREFLIGHT-OK with the worker token' }
      else {
        # Fixed text only: claude's own output is never echoed here (it could contain anything).
        Fail "claude did not answer PREFLIGHT-OK (exit $($r.Code); $("$($r.Out)".Length) chars of output, $("$($r.Err)".Length) of errors). Check the token: run claude setup-token again."
      }
    } finally {
      Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
      if ($binDir) { Remove-Item -LiteralPath $binDir -Recurse -Force -ErrorAction SilentlyContinue }
    }
  }
  }
} catch {
  $msg = $_.Exception.Message
  foreach ($k in $secrets) { if ($k) { $msg = $msg.Replace($k, '[redacted]') } }
  Fail $msg
} finally {
  $k1 = $null; $k2 = $null; $k3 = $null; $secrets = @()
  Remove-Item Env:MUSEOPS_PREFLIGHT_TEST_KEYS -ErrorAction SilentlyContinue
}
if ($failed.Count) { Write-Host "PREFLIGHT FAIL ($($failed.Count) problem(s))" -ForegroundColor Red; exit 1 }
Write-Host 'PREFLIGHT PASS' -ForegroundColor Green
exit 0
