param($Machine, $Repos, $Deny, [switch]$NoDenyList, [switch]$KeysFromStdin)
# Stands in for preflight.ps1's slow network checks; reads the keys exactly as the real one does with -KeysFromStdin.
$got = @(1..3 | ForEach-Object { [Console]::In.ReadLine() })
Write-Host "  [stub preflight] keys via stdin=$KeysFromStdin match=$(($got -join ',') -eq $env:ZZ_KEYS); checking (12 s) ..."
Start-Sleep -Seconds 12
Write-Host 'PREFLIGHT PASS'; exit 0
