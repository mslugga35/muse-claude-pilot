# Started by the task MuseOps-<PC>Exec (powershell -NoProfile -File) as the keyless exec account (museops-<pc>x). Runs exec-runner.js inside
# the job object (suite-job.ps1: memory and process caps) with an EXPLICIT environment: the block is cleared, then only the names below are set,
# from Windows APIs and the MACHINE-scope PATH, never from this account's user-scope settings (review H4). Known limit: this account's profile
# and HKCU can persist what a job writes there; a broker-side post-run sweep is a later item.
# START GATE on EVERY start, before any job runs (account-setup review H3). Here: (4) the proof marker setup\passed.txt and (1) Test-ExecWsl from
# exec-wsl-probe.ps1 (true when ANY WSL path is usable, a copied exe included = gate fails; a missing probe file = failed). In exec-runner.js, first thing:
# (2) networkClosed and (3) the token decrypts and is longer than 20 characters (checked, never printed, discarded). Any failure answers the
# waiting jobs ERROR 'start gate: <which>' (node exec-runner.js --gate-fail <which>) and exits non-zero. No claude runs.
$base = Split-Path $PSScriptRoot -Parent
$cfg = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'exec.json') | ConvertFrom-Json
$win = [Environment]::GetFolderPath('Windows')
$tmp = Join-Path $base 'work\.run-tmp'
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$allow = @{
  SystemRoot = $win; windir = $win; SystemDrive = $win.Substring(0, 2)
  ComSpec = (Join-Path $win 'System32\cmd.exe'); PATHEXT = '.COM;.EXE;.BAT;.CMD'
  PATH = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  PSModulePath = (Join-Path $win 'System32\WindowsPowerShell\v1.0\Modules')
  TEMP = $tmp; TMP = $tmp
  USERNAME = [Environment]::UserName; USERDOMAIN = [Environment]::UserDomainName
  USERPROFILE = [Environment]::GetFolderPath('UserProfile'); APPDATA = [Environment]::GetFolderPath('ApplicationData')
  LOCALAPPDATA = [Environment]::GetFolderPath('LocalApplicationData'); ProgramFiles = [Environment]::GetFolderPath('ProgramFiles')
  ProgramData = [Environment]::GetFolderPath('CommonApplicationData')
}
function Quote([string]$s) { '"' + $s.Replace('"', '\"') + '"' }
function Start-Node([string]$more) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = (Join-Path $win 'System32\WindowsPowerShell\v1.0\powershell.exe')
  $psi.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' + (Quote (Join-Path $PSScriptRoot 'suite-job.ps1')) + ' ' + (Quote $cfg.nodePath) + ' ' + (Quote (Join-Path $PSScriptRoot 'exec-runner.js')) + $more
  $psi.UseShellExecute = $false
  $psi.WorkingDirectory = $base
  $psi.EnvironmentVariables.Clear()
  foreach ($k in $allow.Keys) { $psi.EnvironmentVariables[$k] = [string]$allow[$k] }
  $p = [System.Diagnostics.Process]::Start($psi)
  $p.WaitForExit()
  return $p.ExitCode
}
function Fail-Gate([string]$which, [int]$code) { [void](Start-Node " --gate-fail $which"); exit $code }
# (4) no job runs without a passed access proof, also after a restart
$passed = Join-Path $base 'setup\passed.txt'
$want = [string]$cfg.proofSha256
$got = ''
try { $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $passed -ErrorAction Stop).Hash } catch { $got = '' }
# the installer records the sha256 of passed.txt as proofSha256 in exec.json; a missing file, a missing value or a mismatch fails the gate
if ($want -notmatch '^[0-9a-fA-F]{64}$' -or $got -ne $want.ToUpperInvariant()) { Fail-Gate 'proof' 3 }
# (1) WSL probe: Test-ExecWsl is true when ANY WSL path is usable, which fails the gate; a missing probe file or any error also fails it
$wslUsable = $true
try { . (Join-Path $PSScriptRoot 'exec-wsl-probe.ps1'); $wslUsable = ((Test-ExecWsl) -eq $true) } catch { $wslUsable = $true }
if ($wslUsable) { Fail-Gate 'wsl' 4 }
exit (Start-Node '')
