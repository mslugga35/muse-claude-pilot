# Claude Code runs this itself (MCP "headersHelper") to sign in to the board as the worker. It prints the Authorization header
# to Claude Code only. Why not an environment variable: CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1 (keeps keys away from the run's
# tools) also blanks ${...} in MCP headers, so the board rejected the sign-in. guard.js blocks tool calls that name this file.
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Security
  $f = Join-Path $env:LOCALAPPDATA 'muse-ops-worker\creds\crosswalk-key.bin'
  $k = [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($f), $null, 'CurrentUser')).Trim()
  [Console]::Out.Write((@{ Authorization = "Bearer $k" } | ConvertTo-Json -Compress))
  exit 0
} catch {
  [Console]::Error.WriteLine("board key not readable: $($_.Exception.GetType().Name)")
  exit 1
}
