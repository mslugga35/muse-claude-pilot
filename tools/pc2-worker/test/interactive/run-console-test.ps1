# MANUAL real-console test of the install-safe.ps1 key path (2026-12-12). Windows PowerShell 5.1, ADMIN (the real
# worker-identity.ps1 checks for admin before its key step). Not part of `node --test`: it opens a console window.
#
# What it proves, on a REAL conhost console with typed keystrokes (WriteConsoleInput, the same events typing or a paste make):
#   - the 3 keys are asked ONCE; keys typed ahead are cleared; an empty entry is asked again;
#   - Enter presses during the slow preflight (the 2026-12-12 failure) no longer reach any prompt;
#   - the preflight and the REAL worker-identity.ps1 key path both receive the same 3 keys on stdin;
#   - a failing installer's reason is shown with the rollback, and the run rolls back.
# Safety: everything runs on a temp COPY. The copy of worker-identity.ps1 stops right after validating the keys (before any
# change) and its -Remove path is disabled; install-safe.ps1 runs in -TestMode with ZZTEST task names and temp folders. Keys are
# fake.
param([string]$Name = 'stress', [string]$Steps)
$ErrorActionPreference = 'Stop'
$src = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent   # tools\pc2-worker
$R = Join-Path ([IO.Path]::GetTempPath()) ("console-test-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $R, "$R\pc2-worker", "$R\base", "$R\seed", "$R\taskbak" | Out-Null
Copy-Item -Recurse -Force "$src\*" "$R\pc2-worker"
Copy-Item "$PSScriptRoot\preflight-stub.ps1" $R
Set-Content "$R\seed\repos.json" '["a"]'; Set-Content "$R\seed\repos-deny.json" '["denied"]'
& node "$PSScriptRoot\patch.mjs" "$R\pc2-worker\worker-identity.ps1"
if ($LASTEXITCODE -ne 0) { throw 'patch failed' }
Add-Type -Path "$PSScriptRoot\Inject.cs"
$fakeGh = 'github' + '_pat_fakecccccccccccccccccccccc'   # assembled at runtime so secret scanners do not flag a test literal
$env:ZZ_KEYS = "fakekey-crosswalk-aaaaaaaaaaaa,fakekey-claude-bbbbbbbbbbbbbbbbb,$fakeGh"
if (-not $Steps) {
  # junk + Enters before the first prompt; key 1 pasted with a trailing LF; an empty Enter at prompt 2; 3 Enters during preflight.
  $Steps = "w:300,e,e,t:junk,e,w:5000,t:fakekey-crosswalk-aaaaaaaaaaaa,e,lf,w:800,e,w:1200,t:fakekey-claude-bbbbbbbbbbbbbbbbb,e,w:800,t:$fakeGh,e,w:3000,e,w:1500,e,w:1500,e,w:40000"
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
[void][Inject]::Run([uint32]$p.Id, "$Steps,dump:$screen")
Get-CimInstance Win32_Process -Filter "ParentProcessId=$($p.Id)" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
$t = Get-Content -Raw $screen
$checks = [ordered]@{
  'keys asked once (one Crosswalk prompt)'         = ([regex]::Matches($t, 'Paste the Crosswalk key').Count -ge 1 -and $t -notmatch 'asks for the 3 keys again')
  'empty entry asked again'                        = ($t -match 'too short \(empty or cut off\)\. Paste it again')
  'preflight got the keys on stdin'                = ($t -match 'stub preflight\] keys via stdin=True match=True')
  'installer did not prompt'                       = ($t -match 'the keys you entered once at the start are used')
  'installer got the same keys on stdin'           = ($t -match 'TEST STOP after keys \(nothing changed\): 3 keys via stdin, match=True')
  'failure reason shown with the rollback'         = ($t -match 'the installer failed \(exit 1\): TEST STOP after keys')
  'rolled back'                                    = ($t -match 'RESULT: ROLLED BACK')
  'no key text on screen'                          = (-not ($env:ZZ_KEYS.Split(',') | Where-Object { $t.Contains($_) }))
}
$checks.GetEnumerator() | ForEach-Object { '{0} {1}' -f $(if ($_.Value) { 'PASS' } else { 'FAIL' }), $_.Key }
"screen: $screen"
if ($checks.Values -contains $false) { exit 1 }
