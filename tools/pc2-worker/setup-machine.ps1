# ONE-COMMAND worker setup for PC1 or PC2 (ml2scv, 2026-12-01). Reversible.
#   Install:  powershell -NoProfile -ExecutionPolicy Bypass -File <repo>\tools\pc2-worker\setup-machine.ps1 -Machine PC1
#   Undo:     powershell -NoProfile -ExecutionPolicy Bypass -File <repo>\tools\pc2-worker\setup-machine.ps1 -Machine PC1 -Rollback
# What it does, in order (stops at the first failure, nothing half-installed is left registered):
#   1. Checks node, git and the claude CLI are on PATH, and that this repo copy has the machine-profile code (PR #17).
#   2. Backs up %LOCALAPPDATA%\muse-ops-worker\{app, worker-prompt.md, config.json} to backup-<timestamp>\.
#   3. Puts the worker prompt in place from the private, synced claude-config repo:
#        ~/.claude/machine/muse-worker/worker-prompt.<Machine>.md  ->  %LOCALAPPDATA%\muse-ops-worker\worker-prompt.md
#   4. If the read-only Crosswalk key is not stored yet, runs ..\wake-poller\set-credentials.ps1 -Only crosswalk (hidden
#      prompt; DPAPI-encrypted for this Windows user). Make the key first at crosswalk.to/keys: scope READ, room
#      museclaudepilot. The key is never printed or written anywhere else.
#   5. Runs install-worker.ps1 -Machine <Machine> (registers MuseOps-<Machine>Worker, every 10 min).
#   6. SELF-TEST: (a) one worker dry run (reads the board, starts nothing), which must log a CHECK line without
#      CONFIG_ERROR / BOARD_READ_FAILED (proves the key works);
#      (b) one capped headless Claude run that adds a SELF-TEST task for this machine's board name, claims it and checks
#      it off, then posts one [HARNESS <Machine>] SELF-TEST line. Proves the PC can see, claim and close tasks.
# Pause any time: create an empty file PAUSE in %LOCALAPPDATA%\muse-ops-worker.
param([Parameter(Mandatory)][ValidateSet('PC1', 'PC2')][string]$Machine, [switch]$Rollback, [switch]$SkipSelfTest)
$ErrorActionPreference = 'Stop'
$home_ = Join-Path $env:LOCALAPPDATA 'muse-ops-worker'
$task = "MuseOps-${Machine}Worker"
$boardName = @{ PC1 = 'Claude Code PC1'; PC2 = 'Pilot Harness (Claude Code PC2)' }[$Machine]
function Step($n, $t) { Write-Host "[$n] $t" -ForegroundColor Cyan }

if ($Rollback) {
  $b = Get-ChildItem $home_ -Directory -Filter 'backup-*' -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -Last 1
  Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
  if ($b) {
    foreach ($x in 'app', 'worker-prompt.md', 'config.json') {
      $src = Join-Path $b.FullName $x
      if (Test-Path $src) { Remove-Item -Recurse -Force (Join-Path $home_ $x) -ErrorAction SilentlyContinue; Copy-Item -Recurse $src (Join-Path $home_ $x) }
    }
    Write-Host "Restored files from $($b.Name). Task $task removed; if this PC had a worker before, re-register it with that version's install-worker.ps1."
  } else { Write-Host "No backup found. Task $task removed (it was a fresh install)." }
  return
}

Step 1 'Prerequisites'
foreach ($c in 'node', 'git', 'claude') { if (-not (Get-Command $c -ErrorAction SilentlyContinue)) { throw "$c is not on PATH. Install it, then run this again." } }
if (-not (Select-String -Quiet -Path (Join-Path $PSScriptRoot 'lib.js') -Pattern 'MACHINE_PROFILES')) { throw 'This repo copy has no machine profiles (PR #17). git pull main (after the merge) or check out claude/pc1-worker-profile.' }
$prompt = Join-Path $env:USERPROFILE ".claude\machine\muse-worker\worker-prompt.$Machine.md"
if (-not (Test-Path $prompt)) { throw "Worker prompt not found at $prompt. Pull the claude-config repo (~/.claude) first: git -C `"$env:USERPROFILE\.claude`" pull" }

Step 2 'Backup'
New-Item -ItemType Directory -Force -Path $home_ | Out-Null
$bk = Join-Path $home_ ('backup-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory -Force -Path $bk | Out-Null
foreach ($x in 'app', 'worker-prompt.md', 'config.json') { $p = Join-Path $home_ $x; if (Test-Path $p) { Copy-Item -Recurse $p (Join-Path $bk $x) } }
Write-Host "  backup: $bk"

Step 3 'Worker prompt'
Copy-Item -Force $prompt (Join-Path $home_ 'worker-prompt.md')

Step 4 'Read-only Crosswalk key'
$key = Join-Path $env:LOCALAPPDATA 'muse-wake-poller\creds\crosswalk-key.xml'
if (Test-Path $key) { Write-Host '  already stored (not shown)' }
else {
  Write-Host '  Not stored yet. Create a READ-only key for room museclaudepilot at https://crosswalk.to/keys, then paste it at the hidden prompt.'
  & (Join-Path (Split-Path $PSScriptRoot -Parent) 'wake-poller\set-credentials.ps1') -Only crosswalk
  if (-not (Test-Path $key)) { throw 'Key was not stored. Nothing registered yet; run this again when you have the key.' }
}

Step 5 "Register $task"
& (Join-Path $PSScriptRoot 'install-worker.ps1') -Machine $Machine

if ($SkipSelfTest) { Write-Host 'Self-test skipped.'; return }
Step 6 'Self-test'
$log = Join-Path $home_ 'worker.log'
$before = if (Test-Path $log) { (Get-Content $log).Count } else { 0 }
# Dry run: reads the board and logs what it WOULD do; never starts a task (worker.js: DRY_RUN_WOULD_RUN). No PAUSE file
# here on purpose: a paused worker skips the board read, which is exactly what this step must prove.
& (Join-Path $home_ 'app\run-worker.ps1') -DryRun | Out-Null
$new = if (Test-Path $log) { Get-Content $log | Select-Object -Skip $before } else { @() }
$check = $new | Where-Object { $_ -match '"event":"CHECK"' } | Select-Object -Last 1
if (-not $check -or $check -match 'CONFIG_ERROR|BOARD_READ_FAILED' -or ($new -match 'RUNNER_ERROR|CRASH')) { throw "Self-test (a) failed: the dry run did not read the board. New log lines:`n$($new -join "`n")" }
Write-Host "  (a) board read OK: $check"

$stamp = Get-Date -Format 'yyyy-MM-dd HH:mm'
$p = "You are the $Machine worker self-test. Use only the crosswalk tools, agent `"$boardName`", crosswalk museclaudepilot. " +
  "1) tasks add: title `"SELF-TEST $Machine $stamp (setup-machine.ps1)`", for `"$boardName`", details `"Installer self-test; closes itself.`". " +
  "2) tasks claim that id. 3) tasks done that id, note `"self-test: added, claimed, closed by $Machine`". " +
  "4) post one fyi line for Muse: `"[HARNESS $Machine] SELF-TEST OK ${stamp}: can add, claim and close tasks as '$boardName'`" with idempotency_key `"selftest-$Machine-$stamp`". " +
  "Print only: SELFTEST OK <task id> <post id>, or SELFTEST FAILED <reason>."
$wd = Join-Path $env:TEMP ("selftest-" + [guid]::NewGuid().ToString('N')); New-Item -ItemType Directory $wd | Out-Null
Push-Location $wd
try {
  $out = & claude -p $p --setting-sources project --model sonnet --max-turns 12 --allowedTools 'mcp__claude_ai_crosswalk__tasks mcp__claude_ai_crosswalk__post' --disallowedTools 'Bash Write Edit Read WebFetch WebSearch Agent' 2>$null
} finally { Pop-Location; Remove-Item -Recurse -Force $wd -ErrorAction SilentlyContinue }
$line = ($out | Select-String -Pattern '^SELFTEST' | Select-Object -Last 1).Line
if ($line -notmatch '^SELFTEST OK') { throw "Self-test (b) failed: $line" }
Write-Host "  (b) $line"
Write-Host "DONE. $task is live. Log: $log  Pause: create $home_\PAUSE  Undo: -Rollback" -ForegroundColor Green
