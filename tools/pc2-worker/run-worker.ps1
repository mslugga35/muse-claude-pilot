# One worker check. Task Scheduler runs this every 3 minutes.
# Decrypts the SAME read-only Crosswalk key the wake poller uses (museclaudepilot only) into this process's
# environment for the board pre-check; the headless Claude Code run uses the owner's own Claude sign-in.
param([switch]$DryRun)
$ErrorActionPreference = 'Stop'
$home_ = Join-Path $env:LOCALAPPDATA 'muse-ops-worker'
# Task Scheduler starts tasks BELOW normal priority (7). On a busy 4-core PC that starved this check for 15+ minutes and made
# a 12 s GitHub lookup take over 100 s (measured 2026-12-12). Children started from here get normal priority too.
try { [Diagnostics.Process]::GetCurrentProcess().PriorityClass = 'Normal' } catch { }
try {
  # worker-identity.ps1 -Update left a list of paths to try: run the isolation proof as this user and nothing else.
  $setup = Join-Path (Split-Path $PSScriptRoot -Parent) 'setup'
  $probe = Join-Path $setup 'probe.txt'
  if (Test-Path $probe) {
    $base = Split-Path $PSScriptRoot -Parent
    $exe = (Get-Content (Join-Path $base 'config.json') -Raw | ConvertFrom-Json).claudePath
    $out = Join-Path $home_ 'proof-result.txt'
    $lines = @(& (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $setup 'identity-proof.ps1') -App $PSScriptRoot -Cfg $base -ClaudeExe $exe -Paths $probe) + 'PROOF-END'
    [IO.File]::WriteAllLines("$out.tmp", [string[]]$lines)
    Move-Item -Force "$out.tmp" $out
    exit 0
  }
  # Start gate (owner v68, adr8hk B): where the installer configured one, nothing below runs (no key decrypted, no Claude run)
  # unless the owner's fresh check says OK AND this worker's own probes cannot open any protected Intel cache file.
  $cfgFile = Join-Path (Split-Path $PSScriptRoot -Parent) 'config.json'
  $gateCfg = if (Test-Path $cfgFile) { Get-Content $cfgFile -Raw | ConvertFrom-Json }
  $gatePath = if ($gateCfg) { $gateCfg.driftStatus }
  if ($gatePath) {
    . (Join-Path $PSScriptRoot 'worker-gate.ps1')
    # Optional "ownerSid" (written by worker-identity.ps1): lets the gate accept a stale status while the owner has no session
    # (worker-gate.ps1 header). Absent or empty = a stale status blocks, as before.
    $verdict = Get-WorkerGateVerdict $gatePath -OwnerSid "$($gateCfg.ownerSid)"
    if ($verdict -ne 'OK') {
      New-Item -ItemType Directory -Force -Path $home_ | Out-Null
      Add-Content -Path (Join-Path $home_ 'worker.log') -Value (@{ ts = (Get-Date).ToUniversalTime().ToString('o'); event = 'GATE_BLOCKED'; reason = "$verdict" } | ConvertTo-Json -Compress)
      exit 3
    }
    if ($script:GateLastPath -eq 'owner-absent') {
      New-Item -ItemType Directory -Force -Path $home_ | Out-Null
      Add-Content -Path (Join-Path $home_ 'worker.log') -Value (@{ ts = (Get-Date).ToUniversalTime().ToString('o'); event = 'GATE_OWNER_ABSENT'; reason = 'stale status accepted: owner has no session' } | ConvertTo-Json -Compress)
    }
  }
  $own = Join-Path $home_ 'creds'
  if (Test-Path (Join-Path $own 'crosswalk-key.bin')) {
    # Dedicated worker identity (worker-identity.ps1): the worker's OWN keys, DPAPI-encrypted for this Windows user only.
    # GitHub is not here: gh keeps that token in this user's own credential store (no environment variable).
    Add-Type -AssemblyName System.Security
    $sec = { param($n) [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes((Join-Path $own "$n.bin")), $null, 'CurrentUser')) }
    $env:CROSSWALK_POLLER_KEY = & $sec 'crosswalk-key'
    $env:CROSSWALK_WORKER_KEY = $env:CROSSWALK_POLLER_KEY
    $env:CLAUDE_CODE_OAUTH_TOKEN = & $sec 'claude-token'
    # Execution role (P0-1218 Phase B): OPTIONAL separate board key for the broker. Without it the exec role uses the worker key above.
    if (Test-Path (Join-Path $own 'crosswalk-exec-key.bin')) { $env:CROSSWALK_EXEC_KEY = & $sec 'crosswalk-exec-key' }
    # Read-only config + instructions live next to the code (C:\ProgramData\MuseOps\<PC>), not in the writable profile.
    $cfgDir = Split-Path $PSScriptRoot -Parent
    if (Test-Path (Join-Path $cfgDir 'worker-prompt.md')) { $env:MUSE_WORKER_CONFIG_DIR = $cfgDir }
  } else {
    $env:CROSSWALK_POLLER_KEY = (Import-Clixml (Join-Path $env:LOCALAPPDATA 'muse-wake-poller\creds\crosswalk-key.xml')).GetNetworkCredential().Password
  }
  $node = (Get-Command node -ErrorAction Stop).Source
  $a = @((Join-Path $PSScriptRoot 'pc2-worker\worker.js'))
  if ($DryRun) { $a += '--dry-run' }
  & $node @a
  $code = $LASTEXITCODE
  # Task Scheduler never sees this code (conhost reports 0), so a node that was killed or crashed left no trace (2026-12-27).
  if ($code -ne 0) { Add-Content -Path (Join-Path $home_ 'worker.log') -Value (@{ ts = (Get-Date).ToUniversalTime().ToString('o'); event = 'NODE_EXIT'; code = $code } | ConvertTo-Json -Compress) }
  exit $code
} catch {
  $line = @{ ts = (Get-Date).ToUniversalTime().ToString('o'); event = 'RUNNER_ERROR'; error = $_.Exception.GetType().Name } | ConvertTo-Json -Compress
  New-Item -ItemType Directory -Force -Path $home_ | Out-Null
  Add-Content -Path (Join-Path $home_ 'worker.log') -Value $line
  exit 1
} finally {
  foreach ($v in 'CROSSWALK_POLLER_KEY', 'CROSSWALK_WORKER_KEY', 'CROSSWALK_EXEC_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'MUSE_WORKER_CONFIG_DIR') { Remove-Item "Env:$v" -ErrorAction SilentlyContinue }
}
