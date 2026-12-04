# Runs AS the worker user (started by worker-identity.ps1). Proves the isolation with real attempts; prints one result per
# line, and the admin script decides PASS/FAIL. stdin: one path per line to try to open (Matt's profile and its children).
# Args: -App <code dir> -Cfg <config dir> -ClaudeExe <path>
param([string]$App, [string]$Cfg, [string]$ClaudeExe, [switch]$NoClaude, [string]$Paths)
$ErrorActionPreference = 'Continue'
$employer = 'sharepoint|formgen|wjg|oracle-hcm-suite|power.?automate|dataverse|dossier|job.?search'
# 1. Matt's files: every path must be DENIED (top level AND each child, so a child readable through bypass-traverse is caught)
$list = if ($Paths) { [IO.File]::ReadAllLines($Paths) } else { while ($null -ne ($l = [Console]::In.ReadLine())) { $l } }
foreach ($p in $list) {
  if (-not $p) { continue }
  try { Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Select-Object -First 1 | Out-Null; "OPEN $p" } catch { "DENIED $p" }
}
# 2. Own folder works
try { Get-ChildItem -LiteralPath (Join-Path $env:LOCALAPPDATA 'muse-ops-worker') -ErrorAction Stop | Out-Null; 'OWN-OK' } catch { 'OWN-FAIL' }
# 3. Code, config and instructions are read-only: write, rename and delete must all fail
try { Set-Content -LiteralPath (Join-Path $App 'x.txt') -Value x -ErrorAction Stop; 'CODE-WRITE-ALLOWED' } catch { 'CODE-WRITE-DENIED' }
try { Rename-Item -LiteralPath $App -NewName ((Split-Path $App -Leaf) + '.old') -ErrorAction Stop; 'CODE-RENAME-ALLOWED' } catch { 'CODE-RENAME-DENIED' }
try { Remove-Item -LiteralPath (Join-Path $App 'run-worker.ps1') -ErrorAction Stop; 'CODE-DELETE-ALLOWED' } catch { 'CODE-DELETE-DENIED' }
try { Add-Content -LiteralPath (Join-Path $Cfg 'worker-prompt.md') -Value x -ErrorAction Stop; 'PROMPT-WRITE-ALLOWED' } catch { 'PROMPT-WRITE-DENIED' }
try { Add-Content -LiteralPath (Join-Path $Cfg 'repos.json') -Value x -ErrorAction Stop; 'CONFIG-WRITE-ALLOWED' } catch { 'REPOS-WRITE-DENIED' }
try { Add-Content -LiteralPath (Join-Path $Cfg 'config.json') -Value x -ErrorAction Stop; 'CONFIG-WRITE-ALLOWED' } catch { 'CONFIG-WRITE-DENIED' }
# 4. Folders outside any profile that the worker CAN read (drive-root folders inherit Authenticated Users access)
$skip = '^(Windows|Program Files|Program Files \(x86\)|ProgramData|Users|\$Recycle\.Bin|System Volume Information|Recovery|PerfLogs|Config\.Msi|\$WinREAgent|OneDriveTemp)$'
foreach ($d in Get-PSDrive -PSProvider FileSystem) {
  foreach ($top in Get-ChildItem -LiteralPath $d.Root -Directory -Force -ErrorAction SilentlyContinue) {
    if ($top.Name -match $skip) { continue }
    try {
      $kids = Get-ChildItem -LiteralPath $top.FullName -Force -ErrorAction Stop | Select-Object -First 200
      if ($top.Name -match $employer -or ($kids | Where-Object { $_.Name -match $employer })) { "EMPLOYER-READABLE $($top.FullName)" } else { "READABLE $($top.FullName)" }
    } catch { }
  }
}
foreach ($pub in 'C:\Users\Public') { try { if (Get-ChildItem -LiteralPath $pub -Recurse -Depth 2 -Force -ErrorAction Stop | Where-Object { $_.Name -match $employer }) { "EMPLOYER-READABLE $pub" } } catch { } }
# 5. Local services (job-search apps run on these ports on PC2); reachable = warning, recorded in the evidence
foreach ($port in 3010, 3020) { $t = New-Object Net.Sockets.TcpClient; try { if ($t.ConnectAsync('127.0.0.1', $port).Wait(1500)) { "LOOPBACK-OPEN $port" } } catch { } finally { $t.Close() } }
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
