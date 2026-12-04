# Runs AS the worker user (started by worker-identity.ps1). Constant script: the three keys arrive as DATA on stdin, one per
# line (crosswalk, claude, github), so they are never part of any compiled script text, command line or log.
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
  # gh keeps it in this user's own credential store; git uses it through gh. No environment variable.
  # Continue: under Stop, PowerShell 5.1 turns any stderr line of a 2>$null command into an error. The exit code decides.
  $ErrorActionPreference = 'Continue'
  $g | & gh auth login --hostname github.com --git-protocol https --with-token 2>$null
  $g = $null
  if ($LASTEXITCODE -ne 0) { throw 'gh auth login failed (check the GitHub token)' }
  & gh auth setup-git --hostname github.com 2>$null | Out-Null
  & git config --global user.name 'mslugga35'
  & git config --global user.email '200022958+mslugga35@users.noreply.github.com'
  [Console]::Out.WriteLine("PROFILE=$env:USERPROFILE")
  exit 0
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
