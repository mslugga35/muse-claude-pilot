# Runs AS the worker user. Constant script: keys arrive as DATA, one per line, never in any script text, command line or log.
#   Full install (worker-identity.ps1, with the worker's password): the 3 keys (crosswalk, claude, github) on stdin.
#   -Resume (started by run-worker.ps1 through the worker's own task, NO password involved): only the keys named in -Only, read
#   from the one-instance named pipe -Pipe (proof-lib.ps1 Receive-KeyLines). Keys not named are KEPT as stored; the GitHub
#   scope check always runs again (with the stored gh login when no new token is given).
# GitHub token rules (owner 2026-12-12): a token that reaches MORE than allowed (an excluded repository, or anything not on
# repos.json) is signed out and deleted at once, even though a new one must then be made: least privilege beats convenience.
# Any other failed check (a repos.json entry it cannot read, a check that could not run) keeps the token.
# -NoDenyList (passed by worker-identity.ps1 only when the owner gave it): a missing repos-deny.json is accepted with a warning.
param([switch]$NoDenyList, [switch]$Resume, [string]$Only = 'crosswalk,claude,github', [string]$Pipe)
$ErrorActionPreference = 'Stop'
try {
  if ($PSVersionTable.PSVersion.Major -ne 5) { throw 'needs Windows PowerShell 5.1' }
  Add-Type -AssemblyName System.Security
  . (Join-Path $PSScriptRoot 'proof-lib.ps1')
  $names = if ($Resume) { ConvertTo-KeyNameList $Only } else { @($WorkerKeyNames) }
  # Read every line first (before any native program runs and could inherit stdin).
  $lines = if ($Resume) { if ($names.Count) { if (-not $Pipe) { throw '-Resume with keys needs -Pipe' }; Receive-KeyLines $Pipe $names.Count } else { @() } }
    else { @(foreach ($n in $names) { [Console]::In.ReadLine() }) }
  $home_ = Join-Path $env:LOCALAPPDATA 'muse-ops-worker'
  $c = Join-Path $home_ 'creds'
  New-Item -ItemType Directory -Force -Path $c, (Join-Path $home_ 'runs'), (Join-Path $env:USERPROFILE 'src') | Out-Null
  $marker = Join-Path $c $WorkerKeyFiles.github
  $g = $null
  for ($i = 0; $i -lt $names.Count; $i++) {
    $n = $names[$i]; $v = if ($i -lt @($lines).Count) { $lines[$i] } else { $null }
    if (-not $v) { throw "missing $n key" }
    if ($n -eq 'github') { $g = $v }
    else { [IO.File]::WriteAllBytes((Join-Path $c $WorkerKeyFiles[$n]), [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($v), $null, 'CurrentUser')) }
    $v = $null
  }
  $lines = $null
  # Continue: under Stop, PowerShell 5.1 turns any stderr line of a 2>$null command into an error. The exit code decides.
  $ErrorActionPreference = 'Continue'
  # gh only from its admin-owned install folder, and never with an inherited token or host override (login, status and
  # logout must act on the stored credential, exactly like the scope probes in proof-lib.ps1 Invoke-Gh).
  foreach ($v in @('GH_HOST') + $CredentialEnvVars) { Remove-Item "Env:$v" -ErrorAction SilentlyContinue }
  $env:GH_PROMPT_DISABLED = '1'
  $ghExe = Get-TrustedTool 'gh'
  if (-not $ghExe) { throw "gh (GitHub CLI) is not installed at $(Join-Path $env:ProgramFiles 'GitHub CLI\gh.exe')" }
  if ($g) {
    # Only a fine-grained token (scoped to selected repositories). A classic ghp_ token reaches every repository of the account.
    if (-not (Test-GitHubTokenShape $g)) { throw 'The GitHub token must be a fine-grained token (starts with github_pat_).' }
    # gh keeps it in this user's own credential store; git uses it through gh. No environment variable.
    Remove-Item -LiteralPath $marker -Force -ErrorAction SilentlyContinue
    $g | & $ghExe auth login --hostname github.com --git-protocol https --with-token 2>$null | Out-Null
    $g = $null
    if ($LASTEXITCODE -ne 0) { throw 'gh auth login failed (check the GitHub token)' }
    [IO.File]::WriteAllText($marker, 'gh login stored (no key in this file)')
  } else {
    # Resume without a new GitHub token: the stored login must still be there. `gh auth status` also fails on a network error,
    # so a failure here is INCONCLUSIVE: the marker (and the token) stay; the scope check below cannot pass without a login.
    $st = Invoke-Gh @('auth', 'status', '--hostname', 'github.com')
    if ($st.Code -ne 0) { throw 'the stored GitHub login could not be confirmed (gh auth status failed; a network problem looks the same). The token is KEPT; run again. If it keeps failing, run with -ReplaceKeys or -Remove.' }
  }
  $signOut = $null; $keep = $null
  # The token must be in this user's Windows credential store, never in plain text.
  $hosts = Join-Path $env:APPDATA 'GitHub CLI\hosts.yml'
  if ((Test-Path -LiteralPath $hosts) -and (Test-HostsPlaintext ([IO.File]::ReadAllText($hosts)))) { $signOut = 'gh stored the GitHub token in plain text (hosts.yml)' }
  # The token must read exactly the repositories on the owner's list: at least one, every listed one (listed by /user/repos
  # OR readable by name: the listing can omit selected private repos), nothing else listed, and none of repos-deny.json
  # (each must answer a clean 404; any other answer fails the install). Test-RepoScope in proof-lib.ps1.
  $denyHash = 'none'
  if (-not $signOut) {
    try {
      $cfgDir = Split-Path $PSScriptRoot -Parent
      $allowed = @(Read-RepoList (Join-Path $cfgDir 'repos.json'))
      $denyFile = Join-Path $cfgDir 'repos-deny.json'
      $deny = $null
      # Read ONCE: the bytes that are parsed are the bytes whose hash is reported (the installer records it as "checked").
      if (Test-Path -LiteralPath $denyFile) { $db = [IO.File]::ReadAllBytes($denyFile); $denyHash = Get-BytesSha256 $db; $deny = @(ConvertFrom-RepoListText ([Text.Encoding]::UTF8.GetString($db)) $denyFile) }
      elseif ($NoDenyList) { [Console]::Out.WriteLine('WARNING: no repos-deny.json next to repos.json (-NoDenyList): excluded private repositories are NOT checked.') }
      else { throw 'no repos-deny.json next to repos.json (run the installer with -NoDenyList to accept that)' }
      $listed = Get-GhListedRepos
      if (-not $listed.Ok) { $keep = 'could not list the repositories the GitHub token can see' }
      else {
        $scope = Test-RepoScope $listed.Repos $allowed $deny { param($n) Invoke-GhRepoProbe $n }
        $over = Select-OverBroadScope $scope.Problems
        if ($over.Count) { $signOut = "the GitHub token reaches more than allowed: $($over -join '; ')" }
        elseif ($scope.Problems.Count) { $keep = "the GitHub token's repositories do not match repos.json / repos-deny.json: $($scope.Problems -join '; ')" }
      }
    } catch { $keep = "the repository scope check failed: $($_.Exception.Message)" }
  }
  if ($signOut) {
    $lo = Invoke-Gh @('auth', 'logout', '--hostname', 'github.com')
    $left = Invoke-Gh @('auth', 'status', '--hostname', 'github.com')
    $plainLeft = (Test-Path -LiteralPath $hosts) -and (Test-HostsPlaintext ([IO.File]::ReadAllText($hosts)))
    if ($lo.Code -ne 0 -or $left.Code -eq 0 -or $plainLeft) { throw "$signOut. The GitHub token could NOT be removed from the worker (logout exit $($lo.Code)). The worker stays switched off; remove everything with worker-identity.ps1 -Remove and revoke the token on github.com." }
    Remove-Item -LiteralPath $marker -Force -ErrorAction SilentlyContinue
    throw "$signOut. The GitHub token was SIGNED OUT and DELETED from the worker (least privilege: a token that reaches more than allowed is never kept, even though a new one must be made). The other stored keys are KEPT; the next run asks ONLY for a new GitHub token, for exactly the repos.json list."
  }
  if ($keep) { throw "$keep. The GitHub token is KEPT (it reaches nothing it should not); fix repos.json or the token's repository selection on github.com, then run again (no key is asked)." }
  & $ghExe auth setup-git --hostname github.com 2>$null | Out-Null
  & git config --global user.name 'mslugga35'
  & git config --global user.email '200022958+mslugga35@users.noreply.github.com'
  [Console]::Out.WriteLine("DENYHASH=$denyHash")
  [Console]::Out.WriteLine("PROFILE=$env:USERPROFILE")
  exit 0
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
