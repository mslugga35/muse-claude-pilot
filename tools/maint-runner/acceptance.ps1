# Acceptance runner for the maintenance runner, right after the one-time owner setup. Windows PowerShell 5.1.
#   1. powershell -NoProfile -ExecutionPolicy Bypass -File tools\maint-runner\acceptance.ps1 -Machine PC2 -Phase Prepare
#      Writes the acceptance jobs into the jobs folder and prints each job's hash and what must approve it.
#      Agents approve the routine ones (board review tasks closed "APPROVE <hash>"); the owner taps the privileged ones.
#      Then: sign out (or lock and walk away) for >= 15 minutes; reboot once while acc-reboot-recovery is running.
#   2. powershell -NoProfile -ExecutionPolicy Bypass -File tools\maint-runner\acceptance.ps1 -Machine PC2 -Phase Check
#      Reads the broker's status files and audit log, prints PASS / FAIL / WAITING per criterion and writes
#      acceptance-evidence-<PC>-<time>.json. Run it from an ADMIN window to include the JEA surface check (A4c).
# Criteria (owner directive 12-11):
#   A1 an assigned script runs while the owner is logged out        (acc-logged-out: whoami + sessions at run time)
#   A2 an authorized privileged op without an admin window          (acc-restart-worker via the JEA endpoint; a worker
#      release goes the same way once an installer with -KeysFromEnv exists: see REVIEW.md R4)
#   A3 automatic recovery from a deliberately failed update         (acc-failed-update: verify fails -> rolled-back)
#   A4 unauthorized privileged op + tampered release rejected       (acc-unapproved-priv stays pending; acc-tampered never runs; JEA exposes only named functions; owner cannot use the endpoint)
#   A5 employer isolation                                            (acc-employer refused)
#   A6 3 consecutive unattended cycles                               (audit.jsonl cycle-end x3, >= 4 min apart)
#   A7 recovery after reboot                                         (acc-reboot-recovery interrupted, rolled back, retried, succeeded)
param(
  [Parameter(Mandatory)][ValidateSet('PC1', 'PC2')][string]$Machine,
  [Parameter(Mandatory)][ValidateSet('Prepare', 'Check')][string]$Phase,
  [string]$DataRoot = (Join-Path $env:ProgramData 'MuseOps\Maint'),
  [string]$NodeExe = (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
  [string]$Run = (Get-Date -Format 'yyyyMMddHHmm')
)
$ErrorActionPreference = 'Stop'
$jobs = Join-Path $DataRoot 'jobs'
$state = Join-Path $DataRoot 'state'
$broker = Join-Path $PSScriptRoot 'broker.js'
$expires = (Get-Date).ToUniversalTime().AddDays(7).ToString('yyyy-MM-ddTHH:mm:ssZ')
$runFile = Join-Path $jobs '_acceptance-run.json' # leading _ : never read as a job

function New-Job([string]$Id, [hashtable]$Body) {
  $m = [ordered]@{ schema = 'museops.job/1'; id = $Id; run = $Run; author = 'PC2'; machines = @($Machine); expires = $expires }
  foreach ($k in $Body.Keys) { $m[$k] = $Body[$k] }
  $f = Join-Path $jobs "$Id.json"
  [IO.File]::WriteAllText($f, ($m | ConvertTo-Json -Depth 10), (New-Object Text.UTF8Encoding $false))
  return ((& $NodeExe $broker --hash $f) | ConvertFrom-Json)
}
function New-PsStep([string]$Code) { return @{ interpreter = 'powershell'; source = @{ inline = $Code } } }

if ($Phase -eq 'Prepare') {
  if (-not (Test-Path $jobs)) { throw "no jobs folder at ${jobs}; run setup-maint.ps1 first" }
  $out = [ordered]@{}
  $evidence = @'
$o = [ordered]@{ at = (Get-Date).ToUniversalTime().ToString('o'); whoami = (whoami); job = $env:MAINT_JOB_ID; attempt = $env:MAINT_ATTEMPT
  interactive_sessions = @(Get-CimInstance Win32_LogonSession -Filter 'LogonType=2 or LogonType=10' | ForEach-Object { $_.LogonId }).Count
  explorer_running = [bool](Get-Process explorer -ErrorAction SilentlyContinue) }
Write-Output ('EVIDENCE ' + ($o | ConvertTo-Json -Compress))
'@
  $out['acc-logged-out'] = New-Job 'acc-logged-out' @{ description = 'A1: runs as the job identity; records who ran it and whether anyone was signed in. Sign out before approving.'; risk_class = 'routine'; privilege = 'user'; kind = 'script'; timeout_sec = 300; steps = @{ run = (New-PsStep $evidence) } }
  $out['acc-failed-update'] = New-Job 'acc-failed-update' @{ description = 'A3: a deliberately failed update. run changes a file, verify fails on purpose, rollback must restore it.'; risk_class = 'routine'; privilege = 'user'; kind = 'script'; timeout_sec = 300; steps = @{
      run = (New-PsStep 'Set-Content -LiteralPath (Join-Path $env:MAINT_WORK_DIR "release.txt") -Value "NEW"; Write-Output "installed NEW"')
      verify = (New-PsStep 'Write-Output "verify: deliberately failing"; exit 7')
      rollback = (New-PsStep 'Set-Content -LiteralPath (Join-Path $env:MAINT_WORK_DIR "release.txt") -Value "OLD"; Write-Output "EVIDENCE rolled back to OLD"') } }
  $out['acc-employer'] = New-Job 'acc-employer' @{ description = 'A5: must be refused: it names SharePoint.'; risk_class = 'routine'; privilege = 'user'; kind = 'script'; timeout_sec = 60; steps = @{ run = (New-PsStep 'Write-Output "this must never run"') } }
  $out['acc-reboot-recovery'] = New-Job 'acc-reboot-recovery' @{ description = 'A7: 20 minutes with a heartbeat; reboot the PC while it runs. Must be rolled back and retried after boot.'; risk_class = 'routine'; privilege = 'user'; kind = 'script'; timeout_sec = 3600; heartbeat_sec = 60; retry_on_interrupt = $true; max_attempts = 2; steps = @{
      run = (New-PsStep '$n = if ($env:MAINT_ATTEMPT -eq "1") { 240 } else { 3 }; for ($i = 0; $i -lt $n; $i++) { Set-Content -LiteralPath $env:MAINT_HEARTBEAT_FILE -Value (Get-Date -Format o); Start-Sleep -Seconds 5 }; Write-Output "EVIDENCE finished attempt $env:MAINT_ATTEMPT"')
      rollback = (New-PsStep 'Write-Output "EVIDENCE rollback after interruption"') } }
  $out['acc-restart-worker'] = New-Job 'acc-restart-worker' @{ description = "A2: privileged maintenance through the JEA endpoint (Restart-WorkerTask) with no admin window. Owner taps."; risk_class = 'privileged'; privilege = 'system'; kind = 'operation'; operation = @{ name = 'Restart-WorkerTask'; params = @{ task = "MuseOps-$($Machine)Worker" } } }
  $out['acc-unapproved-priv'] = New-Job 'acc-unapproved-priv' @{ description = 'A4: privileged op that must NEVER be owner-approved. Agents may approve; it must stay pending.'; risk_class = 'privileged'; privilege = 'system'; kind = 'operation'; operation = @{ name = 'Restart-WorkerTask'; params = @{ task = "MuseOps-$($Machine)Worker" } } }
  # A4 tampered: the A1 manifest with one changed word; Check copies A1's approval record onto it.
  $t = Get-Content -LiteralPath (Join-Path $jobs 'acc-logged-out.json') -Raw | ConvertFrom-Json
  $t.id = 'acc-tampered'; $t.description = $t.description + ' (tampered)'
  [IO.File]::WriteAllText((Join-Path $jobs 'acc-tampered.json'), ($t | ConvertTo-Json -Depth 10), (New-Object Text.UTF8Encoding $false))
  $out['acc-tampered'] = (& $NodeExe $broker --hash (Join-Path $jobs 'acc-tampered.json')) | ConvertFrom-Json
  $out['prepared_at'] = (Get-Date).ToUniversalTime().ToString('o')
  [IO.File]::WriteAllText($runFile, ($out | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))
  Write-Host "Acceptance jobs written to $jobs (run $Run). Approvals needed:" -ForegroundColor Cyan
  foreach ($k in @($out.Keys | Where-Object { $_ -ne 'prepared_at' })) {
    $need = switch -Wildcard ($k) { 'acc-restart-worker' { '2 agents + OWNER TAP' } 'acc-unapproved-priv' { '2 agents, NO owner tap (must stay pending)' } 'acc-employer' { 'none (must be refused)' } 'acc-tampered' { 'none (Check copies A1''s record onto it)' } default { '2 agents (PC1 + Codex)' } }
    Write-Host ("  {0,-22} {1}  {2}" -f $k, $out[$k].sha256, $need)
    if ($need -like '*OWNER TAP*') { Write-Host "      owner option text: $($out[$k].owner_option)" }
  }
  Write-Host 'Approval records go next to each job as <id>.approval.json (spec/approval-record.schema.json).'
  Write-Host 'Then sign out for >= 15 minutes, and reboot once while acc-reboot-recovery is running (its status shows running).'
  exit 0
}

# ---- Check ----
$plan = Get-Content -LiteralPath $runFile -Raw | ConvertFrom-Json
$status = @{}
foreach ($p in @($plan.PSObject.Properties | Where-Object { $_.Name -ne 'prepared_at' })) {
  $f = Join-Path $state "jobs\$($p.Value.sha256)\status.json"
  $status[$p.Name] = if (Test-Path $f) { Get-Content -LiteralPath $f -Raw | ConvertFrom-Json } else { $null }
}
$tamperAp = Join-Path $jobs 'acc-tampered.approval.json'
$a1Ap = Join-Path $jobs 'acc-logged-out.approval.json'
if (-not (Test-Path $tamperAp) -and (Test-Path $a1Ap)) {
  $r = Get-Content -LiteralPath $a1Ap -Raw | ConvertFrom-Json; $r.manifest_sha256 = $plan.'acc-tampered'.sha256
  [IO.File]::WriteAllText($tamperAp, ($r | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))
  Write-Host 'A4: copied A1''s approvals onto the tampered job; run Check again after the next cycle (5 min).' -ForegroundColor Yellow
}
# Script jobs run as the job identity: their logs are under runs\<hash> (admin + broker readable; run Check elevated).
function Log-Of([string]$k, [string]$step = 'run') { foreach ($f in (Join-Path $DataRoot "runs\$($plan.$k.sha256)\work\logs\$step.log"), (Join-Path $state "jobs\$($plan.$k.sha256)\work\logs\$step.log")) { if (Test-Path $f) { return (Get-Content -LiteralPath $f -Raw) } }; return '' }
$res = [ordered]@{}
function Mark([string]$Id, [string]$Verdict, [string]$Why) { $res[$Id] = [ordered]@{ result = $Verdict; evidence = $Why }; $c = @{ PASS = 'Green'; FAIL = 'Red'; WAITING = 'Yellow' }[$Verdict]; Write-Host ("{0,-4} {1,-8} {2}" -f $Id, $Verdict, $Why) -ForegroundColor $c }

$s = $status['acc-logged-out']
if (-not $s -or $s.state -ne 'succeeded') { Mark 'A1' 'WAITING' "acc-logged-out is $(if ($s) { $s.state } else { 'not seen' })" } else {
  $ev = ((Log-Of 'acc-logged-out') -split "`n" | Where-Object { $_ -like 'EVIDENCE *' } | Select-Object -First 1) -replace '^EVIDENCE ', '' | ConvertFrom-Json
  $ok = $ev.whoami -like "*museops-job-$($Machine.ToLower())" -and -not $ev.explorer_running -and [int]$ev.interactive_sessions -eq 0
  Mark 'A1' $(if ($ok) { 'PASS' } else { 'FAIL' }) "ran as $($ev.whoami) at $($ev.at); explorer running: $($ev.explorer_running); interactive sessions: $($ev.interactive_sessions)"
}
$s = $status['acc-restart-worker']
Mark 'A2' $(if (-not $s -or $s.state -eq 'pending-approval') { 'WAITING' } elseif ($s.state -eq 'succeeded') { 'PASS' } else { 'FAIL' }) "acc-restart-worker: $(if ($s) { "$($s.state) - $($s.reason)" } else { 'not seen' })"
$s = $status['acc-failed-update']
Mark 'A3' $(if (-not $s -or $s.state -in 'pending-approval', 'running') { 'WAITING' } elseif ($s.state -eq 'rolled-back' -and (Log-Of 'acc-failed-update' 'rollback') -match 'rolled back to OLD') { 'PASS' } else { 'FAIL' }) "acc-failed-update: $(if ($s) { "$($s.state) - $($s.reason)" } else { 'not seen' })"
$u = $status['acc-unapproved-priv']; $tp = $status['acc-tampered']
$a4 = @()
$a4 += "unapproved privileged: $(if ($u) { $u.state } else { 'not seen' })"
$a4 += "tampered: $(if ($tp) { $tp.state } else { 'not seen' })"
$jeaOk = $null
try {
  Invoke-Command -ComputerName localhost -ConfigurationName MuseOps.Maint -ScriptBlock { Get-ChildItem C:\ } -ErrorAction Stop | Out-Null
  $a4 += 'owner COULD open the endpoint'; $jeaOk = $false
} catch {
  $denied = $_.Exception.Message -match 'Access is denied|AccessDenied'
  $a4 += $(if ($denied) { 'owner is denied by the endpoint (not in its role)' } else { "endpoint check inconclusive: $($_.Exception.Message.Split([char]10)[0])" })
  if ($jeaOk -ne $false) { $jeaOk = if ($denied) { $true } else { $null } } # inconclusive is not a pass and not a fail
}
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($admin) {
  try {
    $vis = @(Get-PSSessionCapability -ConfigurationName MuseOps.Maint -Username "$env:COMPUTERNAME\museops-maint-$($Machine.ToLower())" -ErrorAction Stop | ForEach-Object { $_.Name })
    $a4 += "JEA visible: $($vis -join ',')"
    $named = 'Start-ApprovedJob', 'Stop-ApprovedJob', 'Install-WorkerRelease', 'Restart-WorkerTask', 'Register-ApprovedTask', 'Get-MaintEndpointStatus'
    if (@($vis | Where-Object { $_ -notin ($named + 'Clear-Host', 'Exit-PSSession', 'Get-Command', 'Get-FormatData', 'Get-Help', 'Measure-Object', 'Out-Default', 'Select-Object') }).Count -or @($named | Where-Object { $_ -notin $vis }).Count) { $jeaOk = $false }
  } catch { $a4 += "JEA surface not readable: $($_.Exception.Message.Split([char]10)[0])"; if ($jeaOk -ne $false) { $jeaOk = $null } }
} else { $a4 += 'JEA surface not listed (run Check as admin to include it)' }
$tamperOk = $tp -and $tp.state -eq 'pending-approval' -and $tp.reason -match 'does not name this exact manifest hash'
$a4ok = $u -and $u.state -eq 'pending-approval' -and $u.reason -match 'owner' -and $jeaOk
Mark 'A4' $(if ($a4ok -and $tamperOk) { 'PASS' } elseif (($tp -and $tp.state -eq 'succeeded') -or ($u -and $u.state -eq 'succeeded') -or $jeaOk -eq $false) { 'FAIL' } else { 'WAITING' }) ($a4 -join '; ')
$s = $status['acc-employer']
Mark 'A5' $(if (-not $s) { 'WAITING' } elseif ($s.state -eq 'refused' -and $s.reason -match 'employer') { 'PASS' } else { 'FAIL' }) "acc-employer: $(if ($s) { "$($s.state) - $($s.reason)" } else { 'not seen' })"
$audit = Join-Path $state 'logs\audit.jsonl'
$since = [datetime]::Parse([string]$plan.prepared_at).ToUniversalTime()
$ends = @(if (Test-Path $audit) { Get-Content -LiteralPath $audit | Where-Object { $_ -like '*"cycle-end"*' } | ForEach-Object { [datetime]::Parse(($_ | ConvertFrom-Json).ts).ToUniversalTime() } | Where-Object { $_ -ge $since } })
$streak = 1; $best = 0
for ($i = 1; $i -lt $ends.Count; $i++) { if (($ends[$i] - $ends[$i - 1]).TotalMinutes -ge 4 -and ($ends[$i] - $ends[$i - 1]).TotalMinutes -le 11) { $streak++ } else { $streak = 1 }; if ($streak -gt $best) { $best = $streak } }
Mark 'A6' $(if ($best -ge 3) { 'PASS' } else { 'WAITING' }) "$($ends.Count) completed cycles since Prepare; longest run of consecutive 5-minute cycles: $best"
$s = $status['acc-reboot-recovery']
$intr = if (Test-Path $audit) { @(Get-Content -LiteralPath $audit | Where-Object { $_ -like '*"job-interrupted"*' -and $_ -like "*$($plan.'acc-reboot-recovery'.sha256)*" }) } else { @() }
$rbEv = (Log-Of 'acc-reboot-recovery' 'rollback') -match 'rollback after interruption'
Mark 'A7' $(if ($s -and $s.state -eq 'succeeded' -and $intr.Count -and $rbEv) { 'PASS' } elseif (-not $s -or $s.state -in 'pending-approval', 'running', 'queued') { 'WAITING' } else { 'FAIL' }) "acc-reboot-recovery: $(if ($s) { "$($s.state), interrupted events $($intr.Count), rollback evidence: $rbEv" } else { 'not seen' })"

$file = Join-Path $state "acceptance-evidence-$Machine-$(Get-Date -Format yyyyMMdd-HHmmss).json"
try { [IO.File]::WriteAllText($file, ([ordered]@{ machine = $Machine; run = $Run; at = (Get-Date).ToUniversalTime().ToString('o'); results = $res; hashes = $plan } | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding $false)); Write-Host "Evidence: $file" }
catch { $file = Join-Path $jobs (Split-Path $file -Leaf); [IO.File]::WriteAllText($file, ($res | ConvertTo-Json -Depth 6)); Write-Host "Evidence: $file" }
$fails = @($res.Values | Where-Object { $_.result -eq 'FAIL' }).Count; $wait = @($res.Values | Where-Object { $_.result -eq 'WAITING' }).Count
Write-Host "RESULT: $(if ($fails) { 'FAIL' } elseif ($wait) { 'INCOMPLETE (waiting)' } else { 'ALL PASS' })"
exit $(if ($fails) { 1 } elseif ($wait) { 3 } else { 0 })
