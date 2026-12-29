# Named secrets for the maintenance runner. Windows PowerShell 5.1.
# One file per name: <Store>\<Name>.bin = DPAPI (LocalMachine scope, per-name entropy). The folder ACL is the access control:
#   store\broker  Administrators + SYSTEM full, the broker identity READ   (job secrets + the broker's read-only board key)
#   store\system  Administrators + SYSTEM only                             (the JEA endpoint's own read-only board key)
# Manifests name secrets; values never appear in manifests, logs or command lines.
#
#   Owner, once per secret (admin PowerShell, hidden prompt):
#     powershell -NoProfile -ExecutionPolicy Bypass -File secrets.ps1 -Action Set -Store C:\ProgramData\MuseOps\Maint\store\broker -Name GITHUB_READ
#   Rotate = Set again. Remove: -Action Remove. List names (never values): -Action List.
#   The broker (non-interactive): -Action Get -Names A,B  -> one JSON object on stdout.
param(
  [Parameter(Mandatory)][ValidateSet('Get', 'Set', 'Remove', 'List')][string]$Action,
  [Parameter(Mandatory)][string]$Store,
  [ValidatePattern('^[A-Za-z][A-Za-z0-9_]{0,63}$')][string]$Name,
  [string]$Names,
  # Tests only: read the value from this file instead of the hidden prompt. Refused unless the store is under %TEMP%.
  [string]$TestValueFile
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$entropy = { param($n) [Text.Encoding]::UTF8.GetBytes("museops.maint/1:$n") }
function File-For([string]$n) {
  if ($n -notmatch '^[A-Za-z][A-Za-z0-9_]{0,63}$') { throw "bad secret name" }
  return Join-Path $Store "$n.bin"
}
switch ($Action) {
  'Get' {
    $out = @{}
    foreach ($n in ($Names -split ',' | Where-Object { $_ })) {
      $f = File-For $n
      $item = Get-Item -LiteralPath $f -ErrorAction SilentlyContinue
      if (-not $item -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { [Console]::Error.WriteLine("secret $n missing"); exit 3 }
      $bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($f), (& $entropy $n), 'LocalMachine')
      $out[$n] = [Text.Encoding]::UTF8.GetString($bytes)
    }
    [Console]::Out.Write(($out | ConvertTo-Json -Compress))
    exit 0
  }
  'Set' {
    if (-not $Name) { throw '-Name is required' }
    if ($TestValueFile) {
      $tmp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
      if (-not ([IO.Path]::GetFullPath($Store)).StartsWith($tmp, [StringComparison]::OrdinalIgnoreCase)) { throw '-TestValueFile is for tests only (store must be under %TEMP%)' }
      $plain = (Get-Content -LiteralPath $TestValueFile -Raw).Trim()
    } else {
      $s = Read-Host -AsSecureString "Paste the value for $Name (hidden)"
      $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
      try { $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
    }
    if (-not $plain) { throw 'empty value; nothing stored' }
    if (-not (Test-Path -LiteralPath $Store)) { New-Item -ItemType Directory -Path $Store | Out-Null }
    $f = File-For $Name
    $enc = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($plain), (& $entropy $Name), 'LocalMachine')
    [IO.File]::WriteAllBytes("$f.tmp", $enc)
    Move-Item -LiteralPath "$f.tmp" -Destination $f -Force
    $plain = $null
    Write-Host "Stored $Name in $Store (value not shown)."
    exit 0
  }
  'Remove' { Remove-Item -LiteralPath (File-For $Name) -Force -ErrorAction SilentlyContinue; Write-Host "Removed $Name."; exit 0 }
  'List' { Get-ChildItem -LiteralPath $Store -Filter '*.bin' -ErrorAction SilentlyContinue | ForEach-Object { $_.BaseName }; exit 0 }
}
