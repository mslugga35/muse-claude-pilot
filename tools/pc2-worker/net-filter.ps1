# Windows Filtering Platform filters for ONE account: no connection to this PC's own services, the home network or the VPN.
# Why not Windows Firewall rules: they do not filter traffic that stays on the PC (measured 2026-12-13 on PC1: a block-all outbound
# rule stopped the internet but not 127.0.0.1, ::1 or the PC's own addresses). These filters sit one level below and do.
# A window of local ports (default 8900-8999, at most 128 ports, never inside the OS dynamic range) stays open so a project's tests can talk
# to their own web server (suite-ports.cjs puts it there). The runner refuses to start while anything else listens on them.
# Nothing outside this PC can connect to a server the account starts.
# The account keeps the public IPv4 internet (package downloads), except: mail ports 25, 465, 587, 2525 (always; -SmtpPorts can only ADD
# ports), the reserved and documentation ranges, and an optional list of extra IPv4 addresses/CIDRs from a local JSON file (-BlockFile;
# the owner's own public IPs live there, never in this repo). All IPv6 is blocked. Needs Administrator. Persistent = survives restarts.
#
# PER ACCOUNT (review finding H1): every filter key and the sublayer key are derived from the account's SID (UUID v5), so two accounts
# (the test account museops-<pc>t, the execution account museops-<pc>x) never share, replace or clear each other's filters.
# Install ends by reading every filter back (Verify: every planned index, no extra index, the sublayer, layer/action/weight/conditions).
#
# HOW TO USE THIS FILE: INVOKE it (`& .\net-filter.ps1 -Status ...`), never dot-source it: its parameters (-Remove ...) would overwrite the
# caller's variables of the same name. Scripts that need the [MuseNet] type or the helpers dot-source net-filter-lib.ps1 (no parameters).
# Exactly one mode (Administrator, Windows PowerShell 5.1):
#   -Status -Account <name|SID> [window/BlockFile options]   read-only: expected vs found, kinds, problems; changes nothing
#       (give the same -BlockFile as at install, or the listed-IP filters show up as "extra")
#   -Install -Account <local user> [-TestPortLow n -TestPortHigh n] [-SmtpPorts <extra ports>] [-BlockFile <json>] [-RequireBlockList]
#       -RequireBlockList: refuse a missing, empty or null list (the execution account's setup always passes it)
#   -Remove  -Account <name|SID>        removes only that account's filters
#   -RemoveLegacy [-Force] [options as for -Status]
#       Removes the OLD shared fixed-GUID filters. Those filters protect the account named inside them: removing them leaves that account
#       OPEN unless its own per-SID set is complete. Refused unless Verify passes for that SID, or -Force (prints a warning). When no
#       account has that SID any more, they protect nothing and are removed.
# -Account must be a user account (never Everyone, SYSTEM, Local/Network Service or a BUILTIN group). The SID is canonicalised first.
# -BlockFile: a JSON array of strings, or {"block": [...]}; each "a.b.c.d" or "a.b.c.d/n" (n 8-32). Refused when anyone but Administrators/
# SYSTEM/TrustedInstaller can write the file or its folder, or owns it.
param(
  [string]$Account, [switch]$Status, [switch]$Install, [switch]$Remove, [switch]$RemoveLegacy, [switch]$Force, [switch]$RequireBlockList,
  [int]$TestPortLow = 8900, [int]$TestPortHigh = 8999, [int[]]$SmtpPorts = @(), [string]$BlockFile
)
. (Join-Path $PSScriptRoot 'net-filter-lib.ps1')

if ($Status -or $Install -or $Remove -or $RemoveLegacy) {
  $ErrorActionPreference = 'Stop'
  if (@($Status, $Install, $Remove, $RemoveLegacy | Where-Object { $_ }).Count -ne 1) { throw 'Give exactly one of -Status, -Install, -Remove, -RemoveLegacy.' }
  $list = if ($BlockFile) { Get-MuseNetBlockList $BlockFile } else { $null }
  if ($RequireBlockList -and -not $Install) { throw '-RequireBlockList belongs to -Install.' }
  if ($RemoveLegacy) {
    $lsid = [MuseNet]::LegacySid()
    if (-not $lsid) { Write-Host 'No old shared filters present.' }
    else {
      $exists = (Get-MuseNetAccountState $lsid) -eq 'exists' # a lookup that FAILS throws here: refuse, never treat as "no account"
      $problems = if ($exists) { [string[]][MuseNet]::Verify($lsid, [MuseNet]::Plan($TestPortLow, $TestPortHigh, $SmtpPorts, [string[]]$list)) } else { [string[]]@() }
      $d = [MuseNet]::LegacyDecision($problems, $exists, [bool]$Force)
      if ($d -eq 'refuse') { throw "Refused: the old filters protect $lsid and its own per-account set is not complete ($($problems -join '; ')). Install it first, or use -Force." }
      if ($d -eq 'ok-force') { Write-Host "WARNING: -Force. $lsid has no complete per-account set: removing the old filters leaves that account OPEN." -ForegroundColor Yellow }
      [MuseNet]::RemoveLegacy(); Write-Host "Old shared filters removed ($d). Left: $([MuseNet]::LegacyInstalled())"
    }
  } else {
    if (-not $Account) { throw '-Account <name or SID> is required.' }
    $sid = Resolve-MuseNetSid $Account -MustBeLocalUser:$Install
    if ($Status) {
      [MuseNet]::StatusReport($sid, [MuseNet]::Plan($TestPortLow, $TestPortHigh, $SmtpPorts, [string[]]$list)) | ForEach-Object { Write-Host $_ }
      Write-Host "Old shared fixed-key filters present: $([MuseNet]::LegacyInstalled()) (remove with -RemoveLegacy)"
    } elseif ($Install) {
      Install-MuseNetAccount $sid $TestPortLow $TestPortHigh $SmtpPorts ([string[]]$list) -RequireBlockList:$RequireBlockList
      Write-Host "Installed and verified filters for $Account (test ports $TestPortLow-$TestPortHigh, SMTP blocked plus $(@($SmtpPorts).Count) extra, listed addresses: $(@($list).Count))"
    } else {
      [MuseNet]::Remove($sid); Write-Host "Removed the filters of $Account only."
    }
  }
}
