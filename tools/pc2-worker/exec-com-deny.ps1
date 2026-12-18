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
# EVERY AppID of the WSL service (LocalService WSLService, or LxssManager on older WSL), found at run time; an empty list when there is none.
function Find-WslAppIds {
  $r = @()
  foreach ($k in Get-ChildItem -LiteralPath $ComAppIdRoot -ErrorAction SilentlyContinue) {
    $ls = (Get-ItemProperty -LiteralPath $k.PSPath -Name LocalService -ErrorAction SilentlyContinue).LocalService
    if ($ls -in 'WSLService', 'LxssManager') { $r += $k.PSChildName }
  }
  return $r   # flat: every caller wraps in @() (bug class "comma-return wrapped again by @()", PR #75)
}
function Read-ComValue([string]$AppId, [string]$Name) {
  $v = (Get-ItemProperty -LiteralPath (Join-Path $ComAppIdRoot $AppId) -Name $Name -ErrorAction Stop).$Name
  if ($v -isnot [byte[]]) { throw "the value $Name of AppID $AppId is not a binary security descriptor" }
  return , $v
}
function ConvertTo-B64([byte[]]$b) { return [Convert]::ToBase64String($b) }
# Backs both values of EVERY WSL AppID up first (an entry already in the backup is NEVER overwritten; only AppIDs it lacks are added), then
# puts the deny in front of both values of each and reads them back.
function Set-WslComDeny([string]$Sid, [string]$BackupFile) {
  $ids = @(Find-WslAppIds)
  if (-not $ids.Count) {
    if (Test-Path -LiteralPath (Join-Path $env:SystemRoot 'System32\wsl.exe')) { throw 'REFUSED: wsl.exe exists but no AppID with LocalService WSLService or LxssManager was found, so WSL cannot be denied per account' }
    Write-Host '  WSL is not installed on this PC: no COM deny needed'; return
  }
  $rec = [ordered]@{ sid = $Sid; appIds = [ordered]@{} }
  if (Test-Path -LiteralPath $BackupFile) {
    $old = Get-Content -LiteralPath $BackupFile -Raw | ConvertFrom-Json
    $rec.sid = $old.sid
    foreach ($p in $old.appIds.PSObject.Properties) { $rec.appIds[$p.Name] = [ordered]@{ AccessPermission = [ordered]@{ base64 = $p.Value.AccessPermission.base64; sddl = $p.Value.AccessPermission.sddl }; LaunchPermission = [ordered]@{ base64 = $p.Value.LaunchPermission.base64; sddl = $p.Value.LaunchPermission.sddl } } }
  }
  $added = @()
  foreach ($id in $ids) {
    if ($rec.appIds.Contains($id)) { continue }
    $e = [ordered]@{}; foreach ($n in $ComValueNames) { $b = Read-ComValue $id $n; $e[$n] = [ordered]@{ base64 = (ConvertTo-B64 $b); sddl = (Get-ComSddl $b) } }
    $rec.appIds[$id] = $e; $added += $id
  }
  if ($added.Count) {
    New-Item -ItemType Directory -Force -Path (Split-Path $BackupFile) | Out-Null
    [IO.File]::WriteAllText($BackupFile, ($rec | ConvertTo-Json -Depth 6))
    Write-Host "  original AccessPermission and LaunchPermission of $($added.Count) AppID(s) saved to $BackupFile"
  } else { Write-Host "  backup already holds every AppID, kept as it is: $BackupFile" }
  foreach ($id in $ids) {
    $key = Join-Path $ComAppIdRoot $id
    foreach ($n in $ComValueNames) {
      $cur = Read-ComValue $id $n
      if (Test-ComDenyFirst $cur $Sid $ComDenyMask) { Write-Host "  $id $n already denies the account"; continue }
      Set-ItemProperty -LiteralPath $key -Name $n -Value (Add-ComDenyAce $cur $Sid $ComDenyMask) -Type Binary
      # Read back and parse (the SDDL text starts with O:..G:.. before D:, so a text anchor on ^D: never matched on a real machine).
      $back = Read-ComValue $id $n
      if (-not (Test-ComDenyFirst $back $Sid $ComDenyMask)) { throw "$id $n was written but its entries do not start with a deny for the account: $(Get-ComSddl $back)" }
      Write-Host "  CHANGED: $id $n now starts with a deny for the account (COM execute and activate)"
    }
  }
}
# Puts a value back ONLY when it is exactly what setup left (the backup plus the deny). A value someone changed since (a WSL update, say)
# is not touched: it is reported, the backup stays, and the manual step is printed. Returns $true when everything is back and the backup is gone.
function Restore-WslComDeny([string]$BackupFile) {
  if (-not (Test-Path -LiteralPath $BackupFile)) { Write-Host '  no WSL COM backup file: nothing to restore'; return $true }
  $rec = Get-Content -LiteralPath $BackupFile -Raw | ConvertFrom-Json; $keep = $false
  foreach ($p in $rec.appIds.PSObject.Properties) {
    $id = $p.Name
    foreach ($n in $ComValueNames) {
      $orig = [Convert]::FromBase64String($p.Value.$n.base64)
      try { $cur = Read-ComValue $id $n } catch { $keep = $true; Write-Warning "  AppID $id $n cannot be read now ($($_.Exception.Message)); left alone."; continue }
      if ((ConvertTo-B64 $cur) -ceq (ConvertTo-B64 $orig)) { Write-Host "  $id $n is already the original"; continue }
      if ((ConvertTo-B64 $cur) -cne (ConvertTo-B64 (Add-ComDenyAce $orig $rec.sid $ComDenyMask))) {
        $keep = $true
        Write-Warning "  $id $n is neither the original nor what setup wrote (changed since, for example by a WSL update): NOT touched."
        Write-Host "  Manual step: decide if the original is still right, then run:  Set-ItemProperty -LiteralPath '$(Join-Path $ComAppIdRoot $id)' -Name $n -Type Binary -Value ([Convert]::FromBase64String((Get-Content -LiteralPath '$BackupFile' -Raw | ConvertFrom-Json).appIds.'$id'.$n.base64))" -ForegroundColor Yellow
        continue
      }
      Set-ItemProperty -LiteralPath (Join-Path $ComAppIdRoot $id) -Name $n -Value $orig -Type Binary
      if ((ConvertTo-B64 (Read-ComValue $id $n)) -cne (ConvertTo-B64 $orig)) { throw "$id $n is not byte-identical to the backup after the restore; the backup stays in $BackupFile" }
      Write-Host "  RESTORED $n of AppID $id (byte-identical)"
    }
  }
  if ($keep) { Write-Host "  The backup stays in $BackupFile." -ForegroundColor Yellow; return $false }
  [IO.File]::Delete($BackupFile); return $true
}
# The line the proof and the runner's start gate use: the deny is the first entry of BOTH values of EVERY WSL AppID for this very account.
function Get-WslComDenyLine([string]$Sid) {
  $ids = @(Find-WslAppIds)
  if (-not $ids.Count) { if (Test-Path -LiteralPath (Join-Path $env:SystemRoot 'System32\wsl.exe')) { return 'WSL-COM-DENY-MISSING (no WSL AppID found)' } else { return 'WSL-COM-DENY-OK' } }
  foreach ($id in $ids) {
    foreach ($n in $ComValueNames) {
      try { $ok = Test-ComDenyFirst (Read-ComValue $id $n) $Sid $ComDenyMask } catch { $ok = $false }
      if (-not $ok) { return "WSL-COM-DENY-MISSING ($n of AppID $id)" }
    }
  }
  return 'WSL-COM-DENY-OK'
}
# The account itself must not be able to open an AppID key for writing (it could remove the deny). One line per AppID.
function Get-WslAppIdWriteLines {
  foreach ($id in @(Find-WslAppIds)) {
    try {
      $k = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey("SOFTWARE\Classes\AppID\$id", $true)
      if ($k) { $k.Close(); "APPID-WRITE-OPEN $id" } else { "APPID-WRITE-ERROR $id (no key)" }
    } catch {
      $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }
      if ($e -is [UnauthorizedAccessException] -or $e -is [Security.SecurityException]) { "APPID-WRITE-DENIED $id" } else { "APPID-WRITE-ERROR $id" }
    }
  }
}
