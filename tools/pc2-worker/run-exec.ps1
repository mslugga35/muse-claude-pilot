# Started by the task MuseOps-<PC>Exec (powershell -NoProfile -File) as the keyless exec account (museops-<pc>x). Runs exec-runner.js inside
# the job object (suite-job.ps1: memory and process caps) with an EXPLICIT environment: the block is cleared, then only the names below are set,
# from Windows APIs and the MACHINE-scope PATH, never from this account's user-scope settings (review H4). No job runs without a passed access
# proof (setup\passed.txt), also after a restart. Known limit: this account's profile and HKCU can still persist what a job writes there;
# a broker-side post-run sweep is a later item.
$base = Split-Path $PSScriptRoot -Parent
if (-not (Test-Path -LiteralPath (Join-Path $base 'setup\passed.txt'))) { exit 3 }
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
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = (Join-Path $win 'System32\WindowsPowerShell\v1.0\powershell.exe')
$psi.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' + (Quote (Join-Path $PSScriptRoot 'suite-job.ps1')) + ' ' + (Quote $cfg.nodePath) + ' ' + (Quote (Join-Path $PSScriptRoot 'exec-runner.js'))
$psi.UseShellExecute = $false
$psi.WorkingDirectory = $base
$psi.EnvironmentVariables.Clear()
foreach ($k in $allow.Keys) { $psi.EnvironmentVariables[$k] = [string]$allow[$k] }
$p = [System.Diagnostics.Process]::Start($psi)
$p.WaitForExit()
exit $p.ExitCode
