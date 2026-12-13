# One pass of apply-change.js --auto (scheduled by install-apply.ps1). The key exists only in this process.
$base = Split-Path $PSScriptRoot -Parent
try {
  $env:GH_TOKEN = (Import-Clixml (Join-Path $base 'key.xml')).GetNetworkCredential().Password
  $out = @(& node (Join-Path $PSScriptRoot 'apply-change.js') --auto (Join-Path $base 'projects.json') 2>&1 | ForEach-Object { "$_" })
  if (-not $out.Count) { $out = @('checked, nothing new') }
} catch { $out = @("failed: $($_.Exception.GetType().Name)") } finally { Remove-Item Env:GH_TOKEN -ErrorAction SilentlyContinue }
$log = Join-Path $base 'apply.log'
$old = @(Get-Content $log -Tail 500 -ErrorAction SilentlyContinue)
Set-Content -Encoding utf8 $log ($old + ($out | ForEach-Object { "$(Get-Date -Format s) $_" }))
