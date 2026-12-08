# Dispatcher shadow run: ONE dry-run tick (tools/dispatcher/tick.js). NOT INSTALLED: see docs/dispatcher/STAGE3.md,
# "How to run the 24 h shadow run". Decrypts the same read-only Crosswalk poller key the wake poller uses into this
# process's environment only, forces dry run (DISPATCHER_LIVE removed), and clears the key afterwards. Never prints it.
$ErrorActionPreference = 'Stop'
$home_ = Join-Path $env:LOCALAPPDATA 'muse-dispatcher'
try {
  Remove-Item Env:DISPATCHER_LIVE -ErrorAction SilentlyContinue
  $env:CROSSWALK_POLLER_KEY = (Import-Clixml (Join-Path $env:LOCALAPPDATA 'muse-wake-poller\creds\crosswalk-key.xml')).GetNetworkCredential().Password
  $node = (Get-Command node -ErrorAction Stop).Source
  & $node (Join-Path $PSScriptRoot 'tick.js')
  exit $LASTEXITCODE
} catch {
  $line = @{ at = (Get-Date).ToUniversalTime().ToString('o'); outcome = 'RUNNER_ERROR'; error = $_.Exception.GetType().Name } | ConvertTo-Json -Compress
  New-Item -ItemType Directory -Force -Path $home_ | Out-Null
  Add-Content -Path (Join-Path $home_ 'ticks.log') -Value $line
  exit 1
} finally {
  Remove-Item Env:CROSSWALK_POLLER_KEY -ErrorAction SilentlyContinue
}
