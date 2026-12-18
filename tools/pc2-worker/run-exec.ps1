# Started by the task MuseOps-<PC>Exec as the keyless exec account (museops-<pc>x). Runs exec-runner.js inside the job object (suite-job.ps1:
# memory and process caps, everything ends with it). No job runs without a passed access proof (setup\passed.txt), also after a restart.
$base = Split-Path $PSScriptRoot -Parent
# Nothing an earlier run left in this account's settings may steer our own scripts: machine-scope PATH, Windows' modules only, no Node options.
$env:PSModulePath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\Modules'
$env:PATH = [Environment]::GetEnvironmentVariable('Path', 'Machine')
foreach ($v in 'NODE_OPTIONS', 'NODE_PATH') { [Environment]::SetEnvironmentVariable($v, $null, 'Process') }
if (-not (Test-Path -LiteralPath (Join-Path $base 'setup\passed.txt'))) { exit 3 }
$cfg = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'exec.json') | ConvertFrom-Json
& (Join-Path $PSScriptRoot 'suite-job.ps1') $cfg.nodePath (Join-Path $PSScriptRoot 'exec-runner.js')
exit $LASTEXITCODE
