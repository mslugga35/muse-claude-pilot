# Runs AS the worker user (started by worker-identity.ps1). Constant script: the three keys arrive as DATA on stdin, one per
# line (crosswalk, claude, github), so they are never part of any compiled script text, command line or log.
# -NoDenyList (passed by worker-identity.ps1 only when the owner gave it): a missing repos-deny.json is accepted with a warning.
param([switch]$NoDenyList)
$ErrorActionPreference = 'Stop'
try {
  if ($PSVersionTable.PSVersion.Major -ne 5) { throw 'needs Windows PowerShell 5.1' }
  Add-Type -AssemblyName System.Security
  $home_ = Join-Path $env:LOCALAPPDATA 'muse-ops-worker'
  $c = Join-Path $home_ 'creds'
  New-Item -ItemType Directory -Force -Path $c, (Join-Path $home_ 'runs'), (Join-Path $env:USERPROFILE 'src') | Out-Null
  foreach ($n in 'crosswalk-key', 'claude-token') {
    $v = [Console]::In.ReadLine()
    if (-not $v) { throw "missing $n" }
    [IO.File]::WriteAllBytes((Join-Path $c "$n.bin"), [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($v), $null, 'CurrentUser'))
    $v = $null
  }
  $g = [Console]::In.ReadLine()
  if (-not $g) { throw 'missing github token' }
  . (Join-Path $PSScriptRoot 'proof-lib.ps1')
  # Only a fine-grained token (scoped to selected repositories). A classic ghp_ token reaches every repository of the account.
  if (-not (Test-GitHubTokenShape $g)) { throw 'The GitHub token must be a fine-grained token (starts with github_pat_).' }
  # gh keeps it in this user's own credential store; git uses it through gh. No environment variable.
  # Continue: under Stop, PowerShell 5.1 turns any stderr line of a 2>$null command into an error. The exit code decides.
  $ErrorActionPreference = 'Continue'
  $g | & gh auth login --hostname github.com --git-protocol https --with-token 2>$null
  $g = $null
  if ($LASTEXITCODE -ne 0) { throw 'gh auth login failed (check the GitHub token)' }
  $bad = $null
  # The token must be in this user's Windows credential store, never in plain text.
  $hosts = Join-Path $env:APPDATA 'GitHub CLI\hosts.yml'
  if ((Test-Path -LiteralPath $hosts) -and (Test-HostsPlaintext ([IO.File]::ReadAllText($hosts)))) { $bad = 'gh stored the GitHub token in plain text (hosts.yml)' }
  # The token must read exactly the repositories on the owner's list: at least one, every listed one (listed by /user/repos
  # OR readable by name: the listing can omit selected private repos), nothing else listed, and none of repos-deny.json
  # (each must answer a clean 404; any other answer fails the install). Test-RepoScope in proof-lib.ps1.
  if (-not $bad) {
    try {
      $cfgDir = Split-Path $PSScriptRoot -Parent
      $allowed = @(Read-RepoList (Join-Path $cfgDir 'repos.json'))
      $denyFile = Join-Path $cfgDir 'repos-deny.json'
      $deny = $null; $denyHash = 'none'
      # Read ONCE: the bytes that are parsed are the bytes whose hash is reported (the installer records it as "checked").
      if (Test-Path -LiteralPath $denyFile) { $db = [IO.File]::ReadAllBytes($denyFile); $denyHash = Get-BytesSha256 $db; $deny = @(ConvertFrom-RepoListText ([Text.Encoding]::UTF8.GetString($db)) $denyFile) }
      elseif ($NoDenyList) { [Console]::Out.WriteLine('WARNING: no repos-deny.json next to repos.json (-NoDenyList): excluded private repositories are NOT checked.') }
      else { throw 'no repos-deny.json next to repos.json (run the installer with -NoDenyList to accept that)' }
      $listed = Get-GhListedRepos
      if (-not $listed.Ok) { $bad = 'could not list the repositories the GitHub token can see' }
      else {
        $scope = Test-RepoScope $listed.Repos $allowed $deny { param($n) Invoke-GhRepoProbe $n }
        if ($scope.Problems.Count) { $bad = "the GitHub token's repositories do not match repos.json / repos-deny.json: $($scope.Problems -join '; ')" }
      }
    } catch { $bad = "the repository scope check failed: $($_.Exception.Message)" }
  }
  if ($bad) { & gh auth logout --hostname github.com 2>$null | Out-Null; throw "$bad. The token was signed out again; make a new one for exactly the repos.json list." }
  & gh auth setup-git --hostname github.com 2>$null | Out-Null
  & git config --global user.name 'mslugga35'
  & git config --global user.email '200022958+mslugga35@users.noreply.github.com'
  [Console]::Out.WriteLine("DENYHASH=$denyHash")
  [Console]::Out.WriteLine("PROFILE=$env:USERPROFILE")
  exit 0
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
