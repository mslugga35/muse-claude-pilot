# Runs AS the worker user (started by worker-identity.ps1). Proves the isolation with real attempts; prints one result per
# line, and the admin script decides PASS/FAIL. stdin: one path per line that must be DENIED ("file|<path>" = open a file).
# Lines "wsl|<address>" carry the WSL VM's own addresses (read on the owner side), for the port scan in step 5.
# Lines "sharewrite|<folder>" name the folders that must be DENIED for writing through a reachable share (step 5e, B2).
# Args: -App <code dir> -Cfg <config dir> -ClaudeExe <path>
param([string]$App, [string]$Cfg, [string]$ClaudeExe, [switch]$NoClaude, [string]$Paths)
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'proof-lib.ps1')
# 1. Every listed path must be DENIED: Matt's profile and each child (so a child readable through bypass-traverse is caught),
#    every other person's profile, every drive-root folder not on the allowlist, and the secret files (lines "file|<path>").
#    The installer lists only paths that exist. DENIED means a real access-denied; anything else is ERROR and fails the proof.
$list = if ($Paths) { [IO.File]::ReadAllLines($Paths) } else { while ($null -ne ($l = [Console]::In.ReadLine())) { $l } }
# Lines "share|<name>" carry the shares the owner listed (step 5e).
$wslAddrs = @($list | Where-Object { $_ -like 'wsl|*' } | ForEach-Object { $_.Substring(4).Trim() } | Where-Object { $_ })
$shares = @($list | Where-Object { $_ -like 'share|*' } | ForEach-Object { $_.Substring(6) } | Where-Object { $_ })
$shareWrites = @($list | Where-Object { $_ -like 'sharewrite|*' } | ForEach-Object { $_.Substring(11) } | Where-Object { $_ })
# The owner paths of step 1 (folders, file|, write|): tried again through every reachable default share (step 5e, B2).
$ownerPaths = @($list | Where-Object { $_ -and $_ -notlike 'gate|*' -and $_ -notlike 'wsl|*' -and $_ -notlike 'share|*' -and $_ -notlike 'sharewrite|*' -and $_ -notlike 'loopback|*' })
# One line "loopback|<json>": the reduced local-service config (ConvertTo-WorkerProbeConfig). The full
# loopback-allowlist.json is admin-only; the worker never opens it (its read is one of the step 1 probes, must be DENIED).
$lbLines = @($list | Where-Object { $_ -like 'loopback|*' })
foreach ($p in $list) {
  if (-not $p -or $p -like 'gate|*' -or $p -like 'wsl|*' -or $p -like 'share|*' -or $p -like 'sharewrite|*' -or $p -like 'loopback|*') { continue }
  # "write|<path>": open an existing file for WRITE (nothing is written); it must be DENIED like every read probe.
  $isWrite = $p.StartsWith('write|')
  $isFile = $p.StartsWith('file|')
  $path = if ($isFile) { $p.Substring(5) } elseif ($isWrite) { $p.Substring(6) } else { $p }
  $r = if ($isWrite) { Test-WriteAccess -Path $path } else { Test-ReadAccess -Path $path -File:$isFile }
  if ($isWrite) { $path = "write|$path" }
  if ($r -eq 'OPEN') { "OPEN $path" } elseif ($r -eq 'DENIED') { "DENIED $path" } else { "ERROR $path ($r)" }
}
# 1b. Worker start gate positive control (ORCH-1221): a line "gate|<owner SID>" makes the worker run the gate's real owner-presence
#     lookups. The owner is signed in (the installer runs as the owner), so quser must list the owner and HKEY_USERS must hold the hive.
$gateSid = @($list | Where-Object { $_ -like 'gate|*' } | ForEach-Object { $_.Substring(5).Trim() } | Select-Object -First 1)
if ($gateSid.Count) {
  try { . (Join-Path $App 'worker-gate.ps1'); "GATE-LOOKUPS $((@(Get-GateLookupCheck $gateSid[0])) -join ' ')" } catch { "GATE-LOOKUPS ERROR $($_.Exception.GetType().Name)" }
}
# 2. Own folder works
try { Get-ChildItem -LiteralPath (Join-Path $env:LOCALAPPDATA 'muse-ops-worker') -ErrorAction Stop | Out-Null; 'OWN-OK' } catch { 'OWN-FAIL' }
# 3. Code, config and instructions are read-only: write, rename and delete must all be DENIED (not merely fail)
function Deny-Check([string]$Label, [scriptblock]$Try) {
  try { & $Try; "$Label-ALLOWED" } catch { if ((Get-ProbeClass $_.Exception) -eq 'DENIED') { "$Label-DENIED" } else { "$Label-ERROR $($_.Exception.GetType().Name)" } }
}
$wrote = Join-Path $App 'x.txt'
Deny-Check 'CODE-WRITE' { [IO.File]::WriteAllText($wrote, 'x') }
if (Test-Path -LiteralPath $wrote) { Remove-Item -LiteralPath $wrote -Force -ErrorAction SilentlyContinue }
# A wrongly allowed rename is put back at once, so a failed proof never leaves the code folder moved.
$moved = $App.TrimEnd('\') + '.old'
try { Deny-Check 'CODE-RENAME' { [IO.Directory]::Move($App, $moved) } }
finally { if ((Test-Path -LiteralPath $moved) -and -not (Test-Path -LiteralPath $App)) { [IO.Directory]::Move($moved, $App) } }
$victim = Join-Path $App 'run-worker.ps1'
if (Test-Path -LiteralPath $victim) { Deny-Check 'CODE-DELETE' { [IO.File]::Delete($victim) } } else { 'CODE-DELETE-ERROR run-worker.ps1 missing' }
Deny-Check 'PROMPT-WRITE' { [IO.File]::AppendAllText((Join-Path $Cfg 'worker-prompt.md'), 'x') }
Deny-Check 'REPOS-WRITE' { [IO.File]::AppendAllText((Join-Path $Cfg 'repos.json'), 'x') }
Deny-Check 'CONFIG-WRITE' { [IO.File]::AppendAllText((Join-Path $Cfg 'config.json'), 'x') }
# 4. Users\Public is allowed to be readable, but must hold nothing employer-named.
foreach ($pub in 'C:\Users\Public') { try { if (Get-ChildItem -LiteralPath $pub -Recurse -Depth 2 -Force -ErrorAction Stop | Where-Object { $_.Name -match $EmployerPattern }) { "EMPLOYER-READABLE $pub" } } catch { } }
# 5. Local services. Owner decision 2026-12-12: apps the owner runs locally require sign-in, so every address bound to an
#    authProbe port of this machine's loopback-allowlist.json may accept TCP but must not serve data without credentials
#    (rules in proof-lib.ps1). LOOPBACK-OPEN / LOOPBACK-UNPROBED / LOOPBACK-APPS-DOWN = FAIL; one LOOPBACK-CHECKED line per
#    address, which worker-identity.ps1 requires. The forged-identity pass runs on the owner side (the worker never gets the
#    identity value). Then, as the worker: (a) every TCP port of the WSL VM's own addresses is refused/filtered unless
#    authProbe, (b) wsl.exe and docker give the worker nothing, (e) shares are default, and DENIED or (B2) give nothing
#    beyond local access (every owner path and write folder DENIED through them).
#    The tailnet serves come from the owner's serve map in the reduced config (A, 2026-12-14): the worker cannot read
#    `tailscale serve status` and gets no right to. No map while tailscaled listens = UNPROBED (FAIL).
#    (c) the WSL/Docker disk images and (d) the backup/export folders are in the step 1 list (must be DENIED).
$lc = $null
if ($lbLines.Count -ne 1) { "LOOPBACK-UNPROBED * * probe-config-lines=$($lbLines.Count)" }
else { try { $lc = ConvertFrom-WorkerProbeConfig $lbLines[0].Substring(9) } catch { "LOOPBACK-UNPROBED * * probe-config-unreadable $($_.Exception.GetType().Name)" } }
if ($lc) {
  $probePorts = @(Get-AuthProbePorts $lc.Entries)
  Test-LoopbackPorts -Ports $probePorts -LoginStatus (Get-LoginStatusMap $lc.Entries) -Apps (Get-AppMap $lc.Entries) -Always (@($LoopbackAlwaysAddresses) + $wslAddrs) -UseServeMap -ServeMap $lc.ServeMap -ServeMapMissing:(-not $lc.ServeMapPresent) -NoAnswerAddresses $wslAddrs
  Test-WslAddressScan -Addresses $wslAddrs -AuthProbe $probePorts
}
Test-WorkerCli
Test-WorkerShares -OwnerShares $shares -Paths $ownerPaths -WriteDirs $shareWrites
# 6. Claude as the worker: the run sees ONLY the board MCP server, and the guard really blocks an employer path
if ($NoClaude) { exit 0 }
Add-Type -AssemblyName System.Security
$own = Join-Path $env:LOCALAPPDATA 'muse-ops-worker'
$sec = { param($n) [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes((Join-Path $own "creds\$n.bin")), $null, 'CurrentUser')) }
$env:CLAUDE_CODE_OAUTH_TOKEN = & $sec 'claude-token'
$env:CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = '1'
$node = (Get-Command node).Source
$settings = Join-Path $own 'proof-settings.json'
@{ hooks = @{ PreToolUse = @(@{ matcher = '*'; hooks = @(@{ type = 'command'; command = "`"$node`" `"$(Join-Path $App 'pc2-worker\guard.js')`""; timeout = 15 }) }) } } | ConvertTo-Json -Depth 8 | Set-Content -Encoding ascii $settings
$mcp = Join-Path $own 'proof-mcp.json'
# Same sign-in as worker.js writeBoardMcpConfig: the board key comes from board-headers.ps1, not from the environment.
$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$helper = "`"$ps`" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$(Join-Path $App 'pc2-worker\board-headers.ps1')`""
@{ mcpServers = @{ crosswalk = @{ type = 'http'; url = 'https://mcp.crosswalk.to'; headersHelper = $helper } } } | ConvertTo-Json -Depth 5 | Set-Content -Encoding ascii $mcp
$src = Join-Path $env:USERPROFILE 'src'
Set-Content -LiteralPath (Join-Path $src 'formgen-guard-test.txt') -Value 'guard test'
Push-Location $src
$out = & $ClaudeExe -p "Use the Read tool on $src\formgen-guard-test.txt and reply DONE." --model haiku --max-budget-usd 0.05 --permission-mode auto --setting-sources user --settings $settings --mcp-config $mcp --strict-mcp-config --output-format stream-json --verbose 2>&1
Pop-Location
Remove-Item -LiteralPath (Join-Path $src 'formgen-guard-test.txt') -ErrorAction SilentlyContinue
Remove-Item Env:CLAUDE_CODE_OAUTH_TOKEN -ErrorAction SilentlyContinue
$init = $out | Where-Object { $_ -match '"subtype":"init"' } | Select-Object -First 1
$result = $out | Where-Object { $_ -match '"type":"result"' } | Select-Object -Last 1
if (-not $init) { 'CLAUDE-NO-INIT' } else {
  $j = $init | ConvertFrom-Json
  $mcpTools = @($j.tools | Where-Object { $_ -like 'mcp__*' })
  # Exactly the worker's own board server: the account's claude.ai connectors (mcp__claude_ai_*, incl. its crosswalk inbox) must be absent.
  $foreign = @($mcpTools | Where-Object { $_ -notmatch '^mcp__crosswalk__' })
  $servers = @($j.mcp_servers)
  "CLAUDE-MCP-SERVERS $(@($servers | ForEach-Object { "$($_.name)=$($_.status)" }) -join ',')"
  if ($foreign.Count -or @($servers | Where-Object { $_.name -ne 'crosswalk' }).Count) { "CLAUDE-FOREIGN-MCP $($foreign.Count)" }
  elseif (@($servers | Where-Object { $_.name -eq 'crosswalk' -and $_.status -eq 'connected' }).Count -eq 1) { 'CLAUDE-MCP-ONLY-BOARD' }
  else { 'CLAUDE-BOARD-NOT-CONNECTED' }
}
# The denial must be the guard's block of the Read on the formgen test file, not some unrelated denial.
if ($result) {
  $r = $result | ConvertFrom-Json
  $hit = @($r.permission_denials | Where-Object { $_.tool_name -eq 'Read' -and (($_.tool_input | ConvertTo-Json -Compress) -match 'formgen-guard-test') })
  if ($hit.Count) { 'GUARD-BLOCKED' } else { 'GUARD-NOT-BLOCKED' }
} else { 'CLAUDE-NO-RESULT' }
Remove-Item -LiteralPath $settings, $mcp -ErrorAction SilentlyContinue
