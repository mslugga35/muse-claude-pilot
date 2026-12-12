# Thin CLI around verify-statement.ps1 (PC1, the trust root) for host.js. Reads the runner's grant counters from a JSON file
# the host wrote into admin-only staging, converts them to the hashtables Test-RunnerStatement expects, and prints ONE JSON
# line {ok, reason}. It adds no checks of its own and never changes the verdict. Exit 0 = ok, 3 = refused.
param(
  [Parameter(Mandatory)][string]$StatementPath, [Parameter(Mandatory)][string]$SignaturePath,
  [Parameter(Mandatory)][string]$AllowedSigners, [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9][A-Za-z0-9-]{1,31}$')][string]$Machine,
  [Parameter(Mandatory)][string]$StateFile, [Parameter(Mandatory)][ValidatePattern('^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$')][string]$NowUtc
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'verify-statement.ps1')
function ConvertTo-Hash($o) {
  if ($null -eq $o) { return $null }
  if ($o -is [array]) { return @($o | ForEach-Object { ConvertTo-Hash $_ }) }
  if ($o -is [psobject] -and $o -isnot [string] -and $o -isnot [ValueType]) {
    $h = @{}; foreach ($p in $o.PSObject.Properties) { $h[$p.Name] = ConvertTo-Hash $p.Value }; return $h
  }
  return $o
}
try {
  $state = ConvertTo-Hash (Get-Content -LiteralPath $StateFile -Raw | ConvertFrom-Json)
  if ($state -isnot [hashtable]) { $state = @{} }
  $now = [datetime]::ParseExact($NowUtc, "yyyy-MM-dd'T'HH:mm:ss'Z'", [Globalization.CultureInfo]::InvariantCulture,
    [Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal)
  $r = Test-RunnerStatement -StatementPath $StatementPath -SignaturePath $SignaturePath -AllowedSigners $AllowedSigners -Machine $Machine -State $state -NowUtc $now
  Write-Output (@{ ok = [bool]$r.Ok; reason = [string]$r.Reason } | ConvertTo-Json -Compress)
  if ($r.Ok) { exit 0 } else { exit 3 }
} catch {
  Write-Output (@{ ok = $false; reason = "verifier error: $($_.Exception.GetType().Name)" } | ConvertTo-Json -Compress)
  exit 4
}
