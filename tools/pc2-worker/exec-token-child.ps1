# Runs AS the execution account (started by setup-exec-account.ps1 -ClaudeToken). Constant script: the account's Claude setup-token
# arrives as DATA on stdin, one line, so it is never part of any script text, command line or log. It is encrypted for THIS user
# (DPAPI, CurrentUser scope) into this account's own profile (claude-token.b64) and nowhere else. Nothing is printed except a fixed word.
$ErrorActionPreference = 'Stop'
try {
  if ($PSVersionTable.PSVersion.Major -ne 5) { throw 'needs Windows PowerShell 5.1' }
  Add-Type -AssemblyName System.Security
  $v = [Console]::In.ReadLine()
  # The shape only: never the value, in any message.
  if (-not $v -or $v -notmatch '^sk-ant-[A-Za-z0-9_-]{30,}$') { throw 'the line on stdin is not a Claude setup-token' }
  $dir = Join-Path $env:LOCALAPPDATA 'muse-ops-exec'
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  # The file holds BASE64 of the DPAPI-protected bytes (what exec-runner.js readTokenDpapi expects).
  $file = Join-Path $dir 'claude-token.b64'
  [IO.File]::WriteAllText($file, [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($v), $null, 'CurrentUser')))
  $v = $null
  [Console]::Out.WriteLine("TOKENFILE=$file")
  [Console]::Out.WriteLine('TOKEN-STORED')
  exit 0
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
