# MANUAL real-console test of the install-safe.ps1 key path (2026-12-12). Windows PowerShell 5.1, ADMIN (the real
# worker-identity.ps1 checks for admin before its key step). Not part of `node --test`: it opens a console window.
#
# What it proves, on a REAL conhost console with typed keystrokes (WriteConsoleInput, the same events typing or a paste make):
#   - the 3 keys are asked ONCE; keys typed ahead are cleared; an empty entry is asked again;
#   - Enter presses during the slow preflight (the 2026-12-12 failure) no longer reach any prompt;
#   - the preflight and the REAL worker-identity.ps1 key path both receive the same 3 keys on stdin;
#   - a failing installer's reason is shown with the rollback, and the run rolls back.
# Input is sent only after the prompt it is meant for has appeared (until:), and the prompt/retry counts are exact, so junk that
# reached a prompt would fail the run. NOT covered here: restoring a disabled owner task (this fixture has none and the test
# copy stops before disabling anything); install-safe.test.js covers that path.
# Safety: everything runs on a temp COPY. The copy of worker-identity.ps1 stops right after validating the keys (before any
# change) and its -Remove path is disabled; install-safe.ps1 runs in -TestMode with ZZTEST task names and temp folders. Keys are
# fake.
# -NoFlushControl: the SAME run against a copy whose Clear-TypeAhead does nothing. It must FAIL the way the owner's run did
# (typed-ahead keys answer the prompt): proof that the buffer clear, not timing luck, is what the fixed run relies on.
param([string]$Name = 'stress', [string]$Steps, [switch]$NoFlushControl)
$ErrorActionPreference = 'Stop'
$src = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent   # tools\pc2-worker
$R = Join-Path ([IO.Path]::GetTempPath()) ("console-test-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $R, "$R\pc2-worker", "$R\base", "$R\seed", "$R\taskbak" | Out-Null
Copy-Item -Recurse -Force "$src\*" "$R\pc2-worker"
Copy-Item "$PSScriptRoot\preflight-stub.ps1" $R
Set-Content "$R\seed\repos.json" '["a"]'; Set-Content "$R\seed\repos-deny.json" '["denied"]'
& node "$src\testkit\patch-identity.mjs" "$R\pc2-worker\worker-identity.ps1"
if ($LASTEXITCODE -ne 0) { throw 'patch failed' }
if ($NoFlushControl) {
  $isf = "$R\pc2-worker\install-safe.ps1"; $line = 'function Clear-TypeAhead { try { $Host.UI.RawUI.FlushInputBuffer() } catch { } }'
  $txt = [IO.File]::ReadAllText($isf); if ($txt.IndexOf($line) -lt 0) { throw 'control: Clear-TypeAhead not found' }
  [IO.File]::WriteAllText($isf, $txt.Replace($line, 'function Clear-TypeAhead { }')); $Name = "$Name-noflush-control"
}
# Test-only hook (TestMode): a 4 s "slow step" right before each prompt's buffer clear. The junk below is typed during it, so it
# is in the buffer BEFORE the clear every time (deterministic, not a startup race).
$env:MUSEOPS_TEST_PROMPT_DELAY_MS = '4000'
Add-Type -Path "$PSScriptRoot\Inject.cs"
$fakeGh = 'github' + '_pat_fakecccccccccccccccccccccc'   # assembled at runtime so secret scanners do not flag a test literal
$env:ZZ_KEYS = "fakekey-crosswalk-aaaaaaaaaaaa,fakekey-claude-bbbbbbbbbbbbbbbbb,$fakeGh"
if (-not $Steps) {
  # junk + Enters before the first prompt; key 1 pasted with a trailing LF; an empty Enter at prompt 2; 3 Enters during preflight.
  $Steps = "until:== Keys (asked ONCE,w:500,e,e,t:junk,e,until:Paste the Crosswalk key,t:fakekey-crosswalk-aaaaaaaaaaaa,e,lf,until:Paste the Claude token,e,until:Paste it again,until:Paste the Claude token,t:fakekey-claude-bbbbbbbbbbbbbbbbb,e,until:Paste the GitHub token,t:$fakeGh,e,until:checking (12 s),e,w:1500,e,w:1500,e,until:RESULT:,w:1000"
}
$hex = -join ((1..8) | ForEach-Object { '{0:x}' -f (Get-Random -Max 16) })
$a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$R\pc2-worker\install-safe.ps1`"", '-Machine', 'PC2', '-TestMode', '-NoRePin',
  '-TaskName', "MuseOps-ZZTEST${hex}Worker-Isolated", '-OwnerTaskName', "MuseOps-ZZTEST${hex}Worker", '-WorkerUser', 'zztest-nobody',
  '-BaseDir', "`"$R\base`"", '-InstallerScript', "`"$R\pc2-worker\worker-identity.ps1`"", '-PreflightScript', "`"$R\preflight-stub.ps1`"",
  '-OwnerLogFile', "`"$R\owner.log`"", '-TaskBackupDir', "`"$R\taskbak`"", '-SeedDir', "`"$R\seed`"", '-NoDenyList', '-WaitMinutes', '1', '-VerifyMinutes', '1')
$cmd = "$R\$Name.cmd"
Set-Content -LiteralPath $cmd -Encoding ASCII -Value "@echo off`r`npowershell.exe $($a -join ' ')`r`necho WRAPPER EXIT %ERRORLEVEL%`r`nping -n 600 127.0.0.1 >nul"
$p = Start-Process cmd.exe -ArgumentList @('/c', "`"$cmd`"") -PassThru
Start-Sleep -Seconds 2
$screen = "$R\$Name.screen.txt"
$injectRc = [Inject]::Run([uint32]$p.Id, $Steps)
[void][Inject]::Run([uint32]$p.Id, "dump:$screen")
Get-CimInstance Win32_Process -Filter "ParentProcessId=$($p.Id)" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
$t = Get-Content -Raw $screen
$n = { param($re) [regex]::Matches($t, $re).Count }
$checks = [ordered]@{
  'every milestone reached in time'                = ($injectRc -eq 0)
  'Crosswalk key asked exactly once'               = ((& $n 'Paste the Crosswalk key') -eq 1)
  'Claude token asked twice (one empty retry)'     = ((& $n 'Paste the Claude token') -eq 2)
  'GitHub token asked exactly once'                = ((& $n 'Paste the GitHub token') -eq 1)
  'exactly one retry (typed-ahead junk cleared)'   = ((& $n 'too short \(empty or cut off\)\. Paste it again') -eq 1)
  'preflight got the keys on stdin'                = ($t -match 'stub preflight\] keys via stdin=True match=True')
  'installer did not prompt'                       = ($t -match 'the keys you entered once at the start are used')
  'installer got the same keys on stdin'           = ($t -match 'TEST STOP after keys \(nothing changed\): 3 keys via stdin, match=True')
  'failure reason shown with the rollback'         = ($t -match 'the installer failed \(exit 1\): TEST STOP after keys')
  'wrapper rolled back (no owner task here)'       = ($t -match 'RESULT: ROLLED BACK')
  'no key text on screen'                          = (-not ($env:ZZ_KEYS.Split(',') | Where-Object { $t.Contains($_) }))
}
if ($NoFlushControl) {
  # Expected to fail like the owner's run: the typed-ahead Enters/junk answer the Crosswalk prompt.
  # The exact failure: the typed-ahead Enter, Enter, junk answer all 3 Crosswalk tries, so the run ends NOT INSTALLED before the
  # Claude prompt ever appears (the injector then times out waiting for it: rc 3 is EXPECTED here).
  $checks = [ordered]@{
    'CONTROL: injector stopped at the missing Claude prompt (rc 3)' = ($injectRc -eq 3)
    'CONTROL: all 3 Crosswalk tries consumed by typed-ahead input'  = ((& $n 'too short \(empty or cut off\)\. Paste it again') -eq 3 -and (& $n 'Paste the Crosswalk key') -eq 3)
    'CONTROL: run ended NOT INSTALLED (no valid key after 3 tries)'  = ($t -match 'No valid key after 3 tries' -and $t -match 'RESULT: NOT INSTALLED')
    'CONTROL: no Claude prompt was reached'                          = ((& $n 'Paste the Claude token') -eq 0)
    'CONTROL: no key text on screen'                             = (-not ($env:ZZ_KEYS.Split(',') | Where-Object { $t.Contains($_) }))
  }
}
$checks.GetEnumerator() | ForEach-Object { '{0} {1}' -f $(if ($_.Value) { 'PASS' } else { 'FAIL' }), $_.Key }
"screen: $screen"
if ($checks.Values -contains $false) { exit 1 }
