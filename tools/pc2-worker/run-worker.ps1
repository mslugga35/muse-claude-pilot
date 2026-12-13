# One worker check. Task Scheduler runs this every 3 minutes.
# Decrypts the SAME read-only Crosswalk key the wake poller uses (museclaudepilot only) into this process's
# environment for the board pre-check; the headless Claude Code run uses the owner's own Claude sign-in.
param([switch]$DryRun)
$ErrorActionPreference = 'Stop'
$home_ = Join-Path $env:LOCALAPPDATA 'muse-ops-worker'
try {
  # worker-identity.ps1 -Update left a list of paths to try: run the isolation proof as this user and nothing else.
  $setup = Join-Path (Split-Path $PSScriptRoot -Parent) 'setup'
  # worker-identity.ps1 -Resume left a hand-over request (no key in it): store the keys it names (read from its one-instance
  # pipe, only this account may open it) and re-run the GitHub scope check as this user, then nothing else.
  $handover = Join-Path $setup 'handover.json'
  if (Test-Path $handover) {
    $h = Get-Content $handover -Raw | ConvertFrom-Json
    $out = Join-Path $home_ 'handover-result.txt'
    New-Item -ItemType Directory -Force -Path $home_ | Out-Null
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $hArgs = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', "`"$(Join-Path $setup 'identity-child.ps1')`"", '-Resume', '-Only', "`"$(@($h.keys) -join ',')`"")
    if ($h.pipe) { $hArgs += @('-Pipe', "`"$($h.pipe)`"") }
    if ($h.noDenyList) { $hArgs += '-NoDenyList' }
    $psi.Arguments = $hArgs -join ' '
    $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.RedirectStandardInput = $true
    $p = [System.Diagnostics.Process]::Start($psi)
    $o = $p.StandardOutput.ReadToEndAsync(); $e = $p.StandardError.ReadToEndAsync(); $p.StandardInput.Close()
    if (-not $p.WaitForExit(540000)) { try { $p.Kill() } catch { }; $code = -1 } else { $p.WaitForExit(); $code = $p.ExitCode }
    # Only fixed, expected fields are saved (no raw tool output): DENYHASH (hex), PROFILE (a path), WARNING lines, and the
    # child's own error text with anything token-shaped masked.
    $mask = { param($t) "$t" -replace 'github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9]+|sk-ant-[A-Za-z0-9_-]+', '[redacted]' }
    $keep = @("$($o.Result)" -split "`r?`n" | Where-Object { $_ -match '^DENYHASH=([0-9A-Fa-f]{64}|none)$' -or $_ -match '^PROFILE=[A-Za-z]:\\[^\r\n]*$' -or $_ -like 'WARNING: *' } | ForEach-Object { & $mask $_ })
    $errs = @("$($e.Result)" -split "`r?`n" | Where-Object { $_ } | Select-Object -First 5 | ForEach-Object { 'ERROR ' + (& $mask $_) })
    $lines = $keep + $errs + "EXIT=$code" + 'HANDOVER-END'
    [IO.File]::WriteAllLines("$out.tmp", [string[]]$lines)
    Move-Item -Force "$out.tmp" $out
    exit 0
  }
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
  $gatePath = if (Test-Path $cfgFile) { (Get-Content $cfgFile -Raw | ConvertFrom-Json).driftStatus }
  if ($gatePath) {
    . (Join-Path $PSScriptRoot 'worker-gate.ps1')
    $verdict = Get-WorkerGateVerdict $gatePath
    if ($verdict -ne 'OK') {
      New-Item -ItemType Directory -Force -Path $home_ | Out-Null
      Add-Content -Path (Join-Path $home_ 'worker.log') -Value (@{ ts = (Get-Date).ToUniversalTime().ToString('o'); event = 'GATE_BLOCKED'; reason = "$verdict" } | ConvertTo-Json -Compress)
      exit 3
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
  exit $LASTEXITCODE
} catch {
  $line = @{ ts = (Get-Date).ToUniversalTime().ToString('o'); event = 'RUNNER_ERROR'; error = $_.Exception.GetType().Name } | ConvertTo-Json -Compress
  New-Item -ItemType Directory -Force -Path $home_ | Out-Null
  Add-Content -Path (Join-Path $home_ 'worker.log') -Value $line
  exit 1
} finally {
  foreach ($v in 'CROSSWALK_POLLER_KEY', 'CROSSWALK_WORKER_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'MUSE_WORKER_CONFIG_DIR') { Remove-Item "Env:$v" -ErrorAction SilentlyContinue }
}
