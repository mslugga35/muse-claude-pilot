# Started by the task MuseOps-<PC>Tests as the limited test account: the access proof while a probe list is waiting, else the test jobs.
$base = Split-Path $PSScriptRoot -Parent
# Nothing an earlier project left in this account's settings may steer our own scripts: Windows' modules only, no Node options.
$env:PSModulePath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\Modules'
foreach ($v in 'NODE_OPTIONS', 'NODE_PATH') { [Environment]::SetEnvironmentVariable($v, $null, 'Process') }
if (Test-Path -LiteralPath (Join-Path $base 'setup\probe.txt')) {
  $out = Join-Path $base 'out\proof.txt'
  $lines = @(& (Join-Path $PSScriptRoot 'suite-proof.ps1') -Base $base)
  [IO.File]::WriteAllLines("$out.tmp", [string[]]$lines); Move-Item -Force "$out.tmp" $out
  exit 0
}
# No project code without a passed proof (also after a restart in the middle of one).
if (-not (Test-Path -LiteralPath (Join-Path $base 'setup\passed.txt'))) { exit 3 }
& (Join-Path $env:ProgramFiles 'nodejs\node.exe') (Join-Path $PSScriptRoot 'suite-runner.js')
exit $LASTEXITCODE
