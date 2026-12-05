# One autofail poll. NOT installed anywhere; a scheduler would call this.
# Reads the board key from %LOCALAPPDATA%\muse-ops-worker\autofail\board-key.dpapi (a DPAPI SecureString written with
# ConvertFrom-SecureString by the same Windows user), decrypts it in memory, and sets CROSSWALK_AUTOFAIL_KEY only for the
# child `node run.js` process (removed again in finally). The key is never echoed or logged.
# Extra switches are passed through: -DryRun, -Label TEST, -Fixture <file>, -Now <ISO>.
param([switch]$DryRun, [string]$Label, [string]$Fixture, [string]$Now)
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:LOCALAPPDATA 'muse-ops-worker\autofail'
$keyFile = Join-Path $dir 'board-key.dpapi'
function Write-AutofailLog([string]$event) {
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $line = @{ ts = (Get-Date).ToUniversalTime().ToString('o'); event = $event } | ConvertTo-Json -Compress
  Add-Content -Path (Join-Path $dir 'autofail.log') -Value $line
}
try {
  $a = @((Join-Path $PSScriptRoot 'run.js'))
  if ($DryRun) { $a += '--dry-run' }
  if ($Label) { $a += @('--label', $Label) }
  if ($Fixture) { $a += @('--fixture', $Fixture) }
  if ($Now) { $a += @('--now', $Now) }
  if (-not $DryRun) { # -Fixture alone still needs the key (the board is real); -DryRun never does
    if (-not (Test-Path -LiteralPath $keyFile)) { Write-AutofailLog 'AUTOFAIL_KEY_MISSING'; exit 2 }
    $secure = Get-Content -LiteralPath $keyFile -Raw | ConvertTo-SecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { $env:CROSSWALK_AUTOFAIL_KEY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
  }
  $node = (Get-Command node -ErrorAction Stop).Source
  & $node @a
  exit $LASTEXITCODE
} catch {
  Write-AutofailLog ('RUNNER_ERROR ' + $_.Exception.GetType().Name)
  exit 1
} finally {
  Remove-Item Env:CROSSWALK_AUTOFAIL_KEY -ErrorAction SilentlyContinue
}
