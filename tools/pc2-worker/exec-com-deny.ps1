# Per-account COM deny for WSL. Every WSL client (any wsl.exe, any COPY of it) activates ONE COM server, the WSL service (AppID with
# LocalService = WSLService, or LxssManager on older WSL). Its AccessPermission and LaunchPermission values (binary self-relative security
# descriptors) get a DENY entry for the sandbox account in front of every existing entry. A copied exe cannot bypass that, and no file under
# System32 or WindowsApps is touched. Library: dot-sourced by setup-exec-account.ps1 and exec-wsl-probe.ps1. Windows PowerShell 5.1.
# A WSL package update may rewrite these values. The start-gate probe (exec-wsl-probe.ps1 -Run) notices and fails closed; re-run the setup to apply them again.
$ComDenyMask = 0x1F   # COM_RIGHTS_EXECUTE | EXECUTE_LOCAL | EXECUTE_REMOTE | ACTIVATE_LOCAL | ACTIVATE_REMOTE
$ComValueNames = 'AccessPermission', 'LaunchPermission'
$ComAppIdRoot = 'HKLM:\SOFTWARE\Classes\AppID'

# ---- Pure functions (no registry): the edit of one security descriptor. Tested on a fake byte array. ----
# Returns the descriptor with a DENY entry for $Sid and $Mask as the FIRST entry; every existing entry keeps its order.
function Add-ComDenyAce([byte[]]$Bytes, [string]$Sid, [int]$Mask = 0x1F) {
  $sd = New-Object System.Security.AccessControl.RawSecurityDescriptor ($Bytes, 0)
  if ($null -eq $sd.DiscretionaryAcl) { throw 'the security descriptor has no access list (it would allow everyone): refusing to edit it' }
  $ace = New-Object System.Security.AccessControl.CommonAce ([System.Security.AccessControl.AceFlags]::None, [System.Security.AccessControl.AceQualifier]::AccessDenied, $Mask, (New-Object System.Security.Principal.SecurityIdentifier $Sid), $false, $null)
  $sd.DiscretionaryAcl.InsertAce(0, $ace)
  $out = New-Object byte[] $sd.BinaryLength; $sd.GetBinaryForm($out, 0)
  return , $out
}
function Get-ComSddl([byte[]]$Bytes) { return (New-Object System.Security.AccessControl.RawSecurityDescriptor ($Bytes, 0)).GetSddlForm('All') }
# True when the FIRST entry is a deny for $Sid that covers every bit of $Mask.
function Test-ComDenyFirst([byte[]]$Bytes, [string]$Sid, [int]$Mask = 0x1F) {
  $sd = New-Object System.Security.AccessControl.RawSecurityDescriptor ($Bytes, 0)
  if ($null -eq $sd.DiscretionaryAcl -or $sd.DiscretionaryAcl.Count -lt 1) { return $false }
  $a = $sd.DiscretionaryAcl[0]
  return [bool]($a.AceQualifier -eq [System.Security.AccessControl.AceQualifier]::AccessDenied -and $a.SecurityIdentifier.Value -eq $Sid -and (($a.AccessMask -band $Mask) -eq $Mask))
}

# ---- Registry ----
# The AppID of the WSL service, found at run time; $null when there is none.
function Find-WslAppId {
  foreach ($k in Get-ChildItem -LiteralPath $ComAppIdRoot -ErrorAction SilentlyContinue) {
    $ls = (Get-ItemProperty -LiteralPath $k.PSPath -Name LocalService -ErrorAction SilentlyContinue).LocalService
    if ($ls -in 'WSLService', 'LxssManager') { return $k.PSChildName }
  }
  return $null
}
function Read-ComValue([string]$AppId, [string]$Name) {
  $v = (Get-ItemProperty -LiteralPath (Join-Path $ComAppIdRoot $AppId) -Name $Name -ErrorAction Stop).$Name
  if ($v -isnot [byte[]]) { throw "the value $Name of AppID $AppId is not a binary security descriptor" }
  return , $v
}
# Backs both values up (an existing backup is NEVER overwritten), then puts the deny in front of both and reads them back.
function Set-WslComDeny([string]$Sid, [string]$BackupFile) {
  $id = Find-WslAppId
  if (-not $id) {
    if (Test-Path -LiteralPath (Join-Path $env:SystemRoot 'System32\wsl.exe')) { throw 'REFUSED: wsl.exe exists but no AppID with LocalService WSLService or LxssManager was found, so WSL cannot be denied per account' }
    Write-Host '  WSL is not installed on this PC: no COM deny needed'; return
  }
  if (-not (Test-Path -LiteralPath $BackupFile)) {
    $rec = [ordered]@{ appId = $id }
    foreach ($n in $ComValueNames) { $b = Read-ComValue $id $n; $rec[$n] = [ordered]@{ base64 = [Convert]::ToBase64String($b); sddl = (Get-ComSddl $b) } }
    New-Item -ItemType Directory -Force -Path (Split-Path $BackupFile) | Out-Null
    [IO.File]::WriteAllText($BackupFile, ($rec | ConvertTo-Json -Depth 4))
    Write-Host "  original AccessPermission and LaunchPermission of AppID $id saved to $BackupFile"
  } else { Write-Host "  backup already exists, kept as it is: $BackupFile" }
  $key = Join-Path $ComAppIdRoot $id
  foreach ($n in $ComValueNames) {
    $cur = Read-ComValue $id $n
    if (Test-ComDenyFirst $cur $Sid $ComDenyMask) { Write-Host "  $n already denies the account"; continue }
    Set-ItemProperty -LiteralPath $key -Name $n -Value (Add-ComDenyAce $cur $Sid $ComDenyMask) -Type Binary
    $sddl = Get-ComSddl (Read-ComValue $id $n)
    if ($sddl -notmatch ('^D:[A-Z]*\(D;;[^;]*;;;' + [regex]::Escape($Sid) + '\)')) { throw "$n was written but its entries do not start with a deny for the account: $sddl" }
    Write-Host "  CHANGED: $n now starts with a deny for the account (COM execute and activate)"
  }
}
# Puts both values back exactly, checks them byte for byte, then deletes the backup.
function Restore-WslComDeny([string]$BackupFile) {
  if (-not (Test-Path -LiteralPath $BackupFile)) { Write-Host '  no WSL COM backup file: nothing to restore'; return }
  $rec = Get-Content -LiteralPath $BackupFile -Raw | ConvertFrom-Json
  $key = Join-Path $ComAppIdRoot $rec.appId
  foreach ($n in $ComValueNames) {
    $want = [Convert]::FromBase64String($rec.$n.base64)
    Set-ItemProperty -LiteralPath $key -Name $n -Value $want -Type Binary
    $got = Read-ComValue $rec.appId $n
    if ([Convert]::ToBase64String($got) -cne [Convert]::ToBase64String($want)) { throw "$n is not byte-identical to the backup after the restore; the backup stays in $BackupFile" }
    Write-Host "  RESTORED $n of AppID $($rec.appId) (byte-identical)"
  }
  [IO.File]::Delete($BackupFile)
}
# The line the proof and the runner's start gate use: the deny is the first entry of BOTH values for this very account.
function Get-WslComDenyLine([string]$Sid) {
  $id = Find-WslAppId
  if (-not $id) { if (Test-Path -LiteralPath (Join-Path $env:SystemRoot 'System32\wsl.exe')) { return 'WSL-COM-DENY-MISSING (no WSL AppID found)' } else { return 'WSL-COM-DENY-OK' } }
  foreach ($n in $ComValueNames) {
    try { $ok = Test-ComDenyFirst (Read-ComValue $id $n) $Sid $ComDenyMask } catch { $ok = $false }
    if (-not $ok) { return "WSL-COM-DENY-MISSING ($n of AppID $id)" }
  }
  return 'WSL-COM-DENY-OK'
}
