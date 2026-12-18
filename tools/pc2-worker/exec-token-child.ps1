# Runs AS the execution account (started by setup-exec-account.ps1 -ClaudeToken). Constant script: the account's Claude setup-token
# arrives as DATA on stdin, one line, so it is never part of any script text, command line or log. It is encrypted for THIS user
# (DPAPI, CurrentUser scope) into this account's own profile (claude-token.b64) and nowhere else. Nothing is printed except fixed words.
#
# TOKEN CHECK (owner 2026-12-18, after a pasted token was stored cut in two and every job then failed after 6 s): with -ClaudeExe, the
# stored token is tested at once, AS this account, by the smallest possible Claude call (the worker's billing probe: no tools, no MCP,
# no settings files, one turn, a 5-cent budget cap, 120 s). The child's environment is built from nothing: the token, a private config
# and temp folder, the system folders; no API key or cloud-provider variable can reach it. It passes ONLY when the call succeeds AND
# reports the subscription (apiKeySource none) AND paid extra usage is off for an allowlisted reason (overageStatus rejected,
# org_level_disabled, not in use): the same rule as lib.js billingOf. Prints TOKEN-CHECK OK or TOKEN-CHECK FAIL <fixed code>, never output.
param([string]$ClaudeExe)
$ErrorActionPreference = 'Stop'

# Pure: the verdict from the stream-json lines of the check call (exported for the tests by dot-sourcing with -ClaudeExe '').
function Get-TokenCheckVerdict([string[]]$Lines, [int]$ExitCode) {
  # Every usage event counts and the WORST wins (as lib.js readingFromStream): any sign of paid use beats any 'off'.
  $init = $null; $infos = @(); $result = $null
  foreach ($l in $Lines) {
    if (-not $l -or $l[0] -ne '{') { continue }
    try { $o = $l | ConvertFrom-Json } catch { continue }
    if ($o.type -eq 'system' -and $o.subtype -eq 'init') { $init = $o }
    elseif ($o.type -eq 'rate_limit_event' -and $o.rate_limit_info) { $infos += $o.rate_limit_info }
    elseif ($o.type -eq 'result') { $result = $o }
  }
  if ($init -and "$($init.apiKeySource)" -ne 'none') { return 'FAIL api-billing' }
  foreach ($i in $infos) { if ($i.isUsingOverage -eq $true -or $i.overageEnabled -eq $true -or "$($i.overageStatus)" -match '^allowed') { return 'FAIL extra-usage' } }
  # A subscription limit is not a bad token: say so, so nobody revokes a good one.
  foreach ($i in $infos) { if ("$($i.status)" -match 'rejected') { return 'FAIL limit-reached' } }
  if (-not $result) { return 'FAIL no-result' }
  if ($result.is_error -eq $true -or $ExitCode -ne 0) {
    if ($result.subtype -match 'limit' -or "$($result.result)" -match '(?i)usage limit|rate limit|limit (reached|exceeded)') { return 'FAIL limit-reached' }
    return 'FAIL auth-or-call'
  }
  if (-not $init) { return 'FAIL api-billing' }
  if (-not $infos.Count) { return 'FAIL unknown-billing' }
  foreach ($i in $infos) {
    if ("$($i.overageStatus)" -ne 'rejected' -or "$($i.overageDisabledReason)" -ne 'org_level_disabled' -or $i.isUsingOverage -ne $false) { return 'FAIL unknown-billing' }
  }
  return 'OK'
}

function Invoke-TokenCheck([string]$Exe, [string]$Token) {
  $tmp = Join-Path $env:LOCALAPPDATA ('muse-ops-exec\token-check-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo $Exe
    $psi.Arguments = '-p "Reply with the single word OK." --max-turns 1 --tools "" --output-format stream-json --verbose --setting-sources "" --strict-mcp-config --max-budget-usd 0.05'
    $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.CreateNoWindow = $true
    $psi.WorkingDirectory = $tmp
    $psi.EnvironmentVariables.Clear()   # built from nothing: no inherited API key, auth token or cloud-provider switch
    $sys = Join-Path $env:SystemRoot 'System32'
    foreach ($kv in @(@('SystemRoot', $env:SystemRoot), @('windir', $env:SystemRoot), @('SystemDrive', $env:SystemDrive), @('PATH', "$sys;$env:SystemRoot"),
        @('PATHEXT', '.COM;.EXE;.BAT;.CMD'), @('TEMP', $tmp), @('TMP', $tmp), @('USERPROFILE', $tmp), @('HOME', $tmp), @('APPDATA', $tmp), @('LOCALAPPDATA', $tmp),
        @('CLAUDE_CONFIG_DIR', (Join-Path $tmp 'cfg')), @('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB', '1'), @('CLAUDE_CODE_OAUTH_TOKEN', $Token))) {
      $psi.EnvironmentVariables[$kv[0]] = $kv[1]
    }
    $p = [System.Diagnostics.Process]::Start($psi)
    $errTask = $p.StandardError.ReadToEndAsync()
    $outTask = $p.StandardOutput.ReadToEndAsync()
    if (-not $p.WaitForExit(120000)) { try { $p.Kill(); $null = $p.WaitForExit(10000) } catch { }; return 'FAIL timeout' }   # exited before the folder is removed
    $p.WaitForExit()
    $null = $errTask.Result
    return (Get-TokenCheckVerdict (($outTask.Result) -split "`r?`n") $p.ExitCode)
  } finally {
    $psi = $null
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
}

if ($ClaudeExe -eq '') { return }   # dot-sourced by the tests for Get-TokenCheckVerdict / Invoke-TokenCheck only

try {
  if ($PSVersionTable.PSVersion.Major -ne 5) { throw 'needs Windows PowerShell 5.1' }
  Add-Type -AssemblyName System.Security
  $v = [Console]::In.ReadLine()
  # The shape only: never the value, in any message. A complete setup-token is about 108 characters; a shorter one was cut in two.
  if (-not $v -or $v -notmatch '^sk-ant-[A-Za-z0-9_-]{30,}$') { throw 'the line on stdin is not a Claude setup-token' }
  if ($v.Length -lt 100) { throw "the token is incomplete ($($v.Length) characters; a complete one is about 108): paste it again on one line" }
  $dir = Join-Path $env:LOCALAPPDATA 'muse-ops-exec'
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  # The file holds BASE64 of the DPAPI-protected bytes (what exec-runner.js readTokenDpapi expects).
  $file = Join-Path $dir 'claude-token.b64'
  [IO.File]::WriteAllText($file, [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($v), $null, 'CurrentUser')))
  [Console]::Out.WriteLine("TOKENFILE=$file")
  [Console]::Out.WriteLine('TOKEN-STORED')
  if ($ClaudeExe) {
    $verdict = 'FAIL no-answer'
    try { $verdict = Invoke-TokenCheck $ClaudeExe $v }
    finally {
      # Only a token that PASSED is kept: a failed, crashed or killed check leaves nothing on disk.
      if ($verdict -ne 'OK') { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue }
    }
    [Console]::Out.WriteLine("TOKEN-CHECK $verdict")
  }
  $v = $null
  exit 0
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
