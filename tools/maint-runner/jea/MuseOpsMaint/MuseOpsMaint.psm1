# MuseOps maintenance endpoint: the ONLY privileged surface of the maintenance runner. Exposed through the JEA endpoint
# "MuseOps.Maint" (RoleCapabilities\MuseOpsMaint.psrc). The broker identity may call exactly these functions, each with one
# parameter, the manifest SHA-256:
#   Start-ApprovedJob  Stop-ApprovedJob  Install-WorkerRelease  Restart-WorkerTask  Register-ApprovedTask  Get-MaintEndpointStatus
# Every function that starts or changes something, before it does:
#   1. takes the endpoint-wide lock (one operation at a time),
#   2. returns the stored result if this hash already ran (no replay); refuses if a previous run of it was interrupted,
#   3. reads the bundle the broker left in inbox\<hash>.json ONCE through one handle (size cap, no reparse points) into a
#      fresh admin-only staging folder for this call,
#   4. runs gate-cli.js from the admin-only install with the ENDPOINT's own read-only board key: the hash, the operation and
#      the approvals (2 independent agents, + the owner's tap for every non-routine class) are checked again here,
#   5. validates every parameter against a fixed pattern.
# Then preflight -> run -> verify -> rollback on failure, journaled to admin-only state\endpoint.jsonl.
# Script jobs (Start-ApprovedJob) never run here: they run as the dedicated standard user museops-job-<pc> through a one-shot
# task (S4U, no stored password), with only their own scripts and secrets. Stop-ApprovedJob ends every process of that user.
# JEA security considerations followed: no Invoke-Expression, no Add-Type, no Start-Process, no script block built from
# input: every program path is fixed or built from a validated name, and every argument is validated. The session is
# NoLanguage and transcribed (see setup-maint.ps1).
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'

$script:Test = $false
$script:Cfg = $null
$script:JobTask = 'MuseOps-Job-Run'
$script:CurrentOp = ''
$script:ClaimHeld = ''
$script:Stage = $null
function Get-EndpointConfig {
  if ($script:Cfg) { return $script:Cfg }
  $f = Join-Path $PSScriptRoot 'endpoint.json' # written by setup-maint.ps1; the module folder is admin-only
  $script:Cfg = Get-Content -LiteralPath $f -Raw | ConvertFrom-Json
  return $script:Cfg
}

# Tests only. Not visible through JEA (the role capability does not list it), and refused in any remote session.
function Enable-MaintEndpointTestMode {
  param([Parameter(Mandatory)][string]$Root, [Parameter(Mandatory)][string]$NodeExe, [Parameter(Mandatory)][string]$GateCli, [Parameter(Mandatory)][string]$Policy, [Parameter(Mandatory)][string]$SecretsScript, [string]$Machine = 'PC2', [string]$HostJs = '')
  if (Get-Variable -Name PSSenderInfo -ValueOnly -ErrorAction SilentlyContinue) { throw 'test mode is not available in a remote session' }
  $tmp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
  if (-not ([IO.Path]::GetFullPath($Root)).StartsWith($tmp, [StringComparison]::OrdinalIgnoreCase)) { throw 'test root must be under %TEMP%' }
  $script:Test = $true
  $script:Cfg = [pscustomobject]@{ machine = $Machine; node = $NodeExe; gate_cli = $GateCli; host_js = $HostJs; policy = $Policy; data_dir = (Join-Path $Root 'data'); secure_dir = (Join-Path $Root 'secure'); jobs_dir = (Join-Path $Root 'jobs'); runs_dir = (Join-Path $Root 'runs'); worker_base = (Join-Path $Root 'worker'); fake_github = (Join-Path $Root 'github'); fake_tasks = (Join-Path $Root 'fake-tasks.json'); system_store = (Join-Path $Root 'store-system'); job_store = (Join-Path $Root 'store-jobs'); secrets_ps1 = $SecretsScript; broker_user = 'museops-maint-test'; job_user = 'museops-job-test'; powershell = (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') }
}

# ---------- helpers (private) ----------
function Write-EndpointJournal([string]$Event, [hashtable]$Fields) {
  $c = Get-EndpointConfig
  $dir = Join-Path $c.secure_dir 'state'
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $o = [ordered]@{ ts = (Get-Date).ToUniversalTime().ToString('o'); event = $Event }
  foreach ($k in $Fields.Keys) { $o[$k] = $Fields[$k] }
  Add-Content -LiteralPath (Join-Path $dir 'endpoint.jsonl') -Value ($o | ConvertTo-Json -Compress -Depth 6) -Encoding UTF8
}
function Get-StateFile([string]$Kind, [string]$Hash) { $c = Get-EndpointConfig; $d = Join-Path $c.secure_dir "state\$Kind"; if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }; return (Join-Path $d "$Hash.json") }
function Out-Result([string]$Hash, [string]$State, [string]$Reason) {
  Write-EndpointJournal 'result' @{ hash = $Hash; state = $State; reason = $Reason }
  $json = (@{ state = $State; reason = $Reason; hash = $Hash } | ConvertTo-Json -Compress)
  $stored = (@{ state = $State; reason = $Reason; hash = $Hash; op = $script:CurrentOp } | ConvertTo-Json -Compress)
  # Every outcome except "refused" (nothing was done; an approval may still come) is final for this hash: no replay.
  if ($State -ne 'refused' -and $State -ne 'started' -and $State -ne 'stopped' -and $script:CurrentOp -ne 'Start-ApprovedJob') { [IO.File]::WriteAllText((Get-StateFile 'results' $Hash), $stored) }
  # Only the invocation that took the claim (under the lock) may clear it, after its result is stored.
  if ($script:ClaimHeld -eq $Hash) { Remove-Item -LiteralPath (Get-StateFile 'claims' $Hash) -Force -ErrorAction SilentlyContinue; $script:ClaimHeld = '' }
  return $json
}
# One operation at a time; a stored result is returned instead of running again; an interrupted run is never re-run blind.
function Invoke-Serialized([string]$Hash, [string]$Op, [scriptblock]$Body) {
  $m = New-Object Threading.Mutex($false, 'Global\MuseOpsMaintEndpoint')
  $held = $false
  try {
    try { $held = $m.WaitOne(600000) } catch [Threading.AbandonedMutexException] { $held = $true }
    if (-not $held) { return (@{ state = 'refused'; reason = 'endpoint busy with another operation; try again'; hash = $Hash } | ConvertTo-Json -Compress) } # no side effects
    $script:CurrentOp = $Op; $script:ClaimHeld = ''; $script:Stage = $null
    $done = Get-StateFile 'results' $Hash
    if (Test-Path -LiteralPath $done) {
      $r = Get-Content -LiteralPath $done -Raw | ConvertFrom-Json
      if ($r.PSObject.Properties['op'] -and $r.op -ne $Op) { return (@{ state = 'refused'; reason = "this hash was a $($r.op) job, not $Op"; hash = $Hash } | ConvertTo-Json -Compress) }
      return (@{ state = $r.state; reason = "already executed (no replay): $($r.reason)"; hash = $Hash } | ConvertTo-Json -Compress) }
    $claim = Get-StateFile 'claims' $Hash
    if (Test-Path -LiteralPath $claim) { $script:ClaimHeld = $Hash; return Out-Result $Hash 'failed' "a previous $Op run of this hash was interrupted ($((Get-Content -LiteralPath $claim -Raw).Trim())); not re-run: the owner checks the endpoint journal" }
    return (& $Body)
  } finally {
    if ($script:Stage) { Remove-Item -LiteralPath $script:Stage -Recurse -Force -ErrorAction SilentlyContinue } # no staging left behind
    if ($held) { $m.ReleaseMutex() }; $m.Dispose()
  }
}
function Set-Claim([string]$Hash, [string]$Op) { [IO.File]::WriteAllText((Get-StateFile 'claims' $Hash), "$Op started $((Get-Date).ToUniversalTime().ToString('o'))"); $script:ClaimHeld = $Hash }
function Test-NoReparse([string]$Path) {
  $i = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
  return -not ($i.Attributes -band [IO.FileAttributes]::ReparsePoint)
}
function Copy-BundleToStaging([string]$Hash) {
  $c = Get-EndpointConfig
  $inbox = Join-Path $c.data_dir 'inbox'
  $src = Join-Path $inbox "$Hash.json"
  if (-not (Test-Path -LiteralPath $src -PathType Leaf) -or -not (Test-NoReparse $inbox) -or -not (Test-NoReparse $src)) { throw 'no plain bundle file for this hash in the inbox' }
  # One handle: the size check and the read are on the same open file.
  $fs = [IO.File]::Open($src, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
  try {
    if ($fs.Length -gt 1MB) { throw 'bundle too large' }
    $bytes = New-Object byte[] ([int]$fs.Length); $n = 0
    while ($n -lt $bytes.Length) { $r = $fs.Read($bytes, $n, $bytes.Length - $n); if ($r -le 0) { break }; $n += $r }
    if ($n -ne $bytes.Length) { throw 'bundle changed while it was read' }
  } finally { $fs.Dispose() }
  $stage = Join-Path $c.secure_dir "staging\$Hash-$([guid]::NewGuid().ToString('N'))" # fresh folder per call
  New-Item -ItemType Directory -Path $stage -Force | Out-Null
  $script:Stage = $stage # removed when the call ends
  [IO.File]::WriteAllBytes((Join-Path $stage 'bundle.json'), $bytes)
  return $stage
}
function Invoke-Gate([string]$Stage, [string]$Op, [string]$Hash) {
  $c = Get-EndpointConfig
  $out = & $c.node $c.gate_cli verify --bundle (Join-Path $Stage 'bundle.json') --policy $c.policy --op $Op --hash $Hash 2>$null
  $code = $LASTEXITCODE
  $line = @($out | Where-Object { $_ -like '{*' })[-1]
  if (-not $line) { return [pscustomobject]@{ ok = $false; reason = "gate gave no answer (exit $code)" } }
  $g = $line | ConvertFrom-Json
  if ($code -ne 0 -or -not $g.ok -or $g.hash -ne $Hash) { return [pscustomobject]@{ ok = $false; reason = [string]$g.reason } }
  return $g
}
function Test-EmployerClean([string]$File) {
  $c = Get-EndpointConfig
  $out = & $c.node $c.gate_cli scan --file $File 2>$null
  return ($LASTEXITCODE -eq 0)
}
function Get-RepoFileBytes([string]$Repo, [string]$Commit, [string]$Path) {
  $c = Get-EndpointConfig
  if ($script:Test) { return [IO.File]::ReadAllBytes((Join-Path $c.fake_github "$Commit\$($Path -replace '/', '\')")) }
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $u = "https://raw.githubusercontent.com/$Repo/$Commit/$Path"
  $r = Invoke-WebRequest -Uri $u -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 60
  if ($r.StatusCode -ne 200) { throw "fetch $Path HTTP $($r.StatusCode)" }
  return $r.RawContentStream.ToArray()
}
function Get-Sha256Hex([byte[]]$Bytes) {
  $h = [Security.Cryptography.SHA256]::Create()
  try { return -join ($h.ComputeHash($Bytes) | ForEach-Object { $_.ToString('x2') }) } finally { $h.Dispose() }
}
function Get-StoreSecrets([string]$Store, [string[]]$Names) {
  $c = Get-EndpointConfig
  $json = & $c.powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $c.secrets_ps1 -Action Get -Store $Store -Names ($Names -join ',')
  if ($LASTEXITCODE -ne 0) { throw 'a named secret is missing from the store' }
  return ($json | ConvertFrom-Json)
}
function Set-PathAcl([string]$Path, [string[]]$Grants) {
  if ($script:Test) { return }
  & (Join-Path $env:SystemRoot 'System32\icacls.exe') $Path /inheritance:r /grant:r @Grants /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls exit $LASTEXITCODE on $Path" }
}
# Scheduled-task operations. Test mode keeps a fake registry in a JSON file instead of touching Task Scheduler.
function Read-FakeTasks { $c = Get-EndpointConfig; if (Test-Path -LiteralPath $c.fake_tasks) { return (Get-Content -LiteralPath $c.fake_tasks -Raw | ConvertFrom-Json) } return [pscustomobject]@{} }
function Save-FakeTasks($t) { $c = Get-EndpointConfig; $t | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $c.fake_tasks -Encoding UTF8 }
function Get-TaskInfo([string]$Name) {
  if ($script:Test) { $t = Read-FakeTasks; $p = $t.PSObject.Properties[$Name]; if ($p) { return $p.Value } return $null }
  $t = Get-ScheduledTask -TaskName $Name -TaskPath '\' -ErrorAction SilentlyContinue
  if (-not $t) { return $null }
  $i = $t | Get-ScheduledTaskInfo
  return [pscustomobject]@{ user = [string]$t.Principal.UserId; enabled = [bool]$t.Settings.Enabled; state = [string]$t.State; last_run = [string]$i.LastRunTime; last_result = [int]$i.LastTaskResult; action = [string]$t.Actions[0].Execute; args = [string]$t.Actions[0].Arguments }
}
function Set-TaskRunning([string]$Name, [bool]$Enabled, [bool]$Restart) {
  if ($script:Test) {
    $t = Read-FakeTasks; $x = $t.PSObject.Properties[$Name].Value
    if ($x.PSObject.Properties['fail_start'] -and $x.fail_start -and $Restart) { throw 'fake start failure' }
    $x.enabled = $Enabled; if ($Restart) { $x.state = 'Running'; $x.last_run = (Get-Date).ToString('o') }
    Save-FakeTasks $t; return
  }
  if ($Restart) { Stop-ScheduledTask -TaskName $Name -TaskPath '\' -ErrorAction SilentlyContinue }
  if ($Enabled) { Enable-ScheduledTask -TaskName $Name -TaskPath '\' | Out-Null } else { Disable-ScheduledTask -TaskName $Name -TaskPath '\' | Out-Null }
  if ($Restart) { Start-ScheduledTask -TaskName $Name -TaskPath '\' }
}
function Test-LocalNonAdminUser([string]$User) {
  if ($script:Test) { return $User -like 'museops-*' }
  $u = Get-LocalUser -Name $User -ErrorAction SilentlyContinue
  if (-not $u) { return $false }
  $admins = Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction Stop | ForEach-Object { [string]$_.SID }
  return -not ($admins -contains [string]$u.SID)
}
function Stop-JobIdentityProcesses {
  # Containment: the job identity runs nothing but approved jobs, so after a job EVERY process it owns is ended.
  # Matched by the account's SID (resolved from the configured COMPUTER\user), never by a bare user name.
  $c = Get-EndpointConfig
  if ($script:Test) { return 0 }
  $sid = (New-Object Security.Principal.NTAccount($c.job_user)).Translate([Security.Principal.SecurityIdentifier]).Value
  $n = 0
  foreach ($p in @(Get-CimInstance Win32_Process)) {
    $o = Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid -ErrorAction SilentlyContinue
    if ($o -and [string]$o.Sid -eq $sid) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; $n++ }
  }
  return $n
}

# ---------- public functions (the JEA surface) ----------
function Start-ApprovedJob {
  [CmdletBinding()]
  param([Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$ManifestSha256)
  $h = $ManifestSha256
  $c = Get-EndpointConfig
  $m = New-Object Threading.Mutex($false, 'Global\MuseOpsMaintEndpoint')
  $held = $false
  $script:Stage = $null; $script:ClaimHeld = ''; $script:CurrentOp = 'Start-ApprovedJob'
  $sf = $null
  try {
    try { $held = $m.WaitOne(600000) } catch [Threading.AbandonedMutexException] { $held = $true }
    if (-not $held) { return (@{ state = 'refused'; reason = 'endpoint busy with another operation; try again'; hash = $h } | ConvertTo-Json -Compress) }
    # The endpoint's own record (admin-only) decides replay and recovery, never the job-writable status file.
    $recFile = Get-StateFile 'jobruns' $h
    $rec = if (Test-Path -LiteralPath $recFile) { Get-Content -LiteralPath $recFile -Raw | ConvertFrom-Json } else { [pscustomobject]@{ starts = 0; last = ''; result = '' } }
    if ($rec.last -eq 'finished') { return (@{ state = [string]$rec.result; reason = "already finished (no replay): $($rec.result)"; hash = $h; replay = $true } | ConvertTo-Json -Compress) }
    $t = Get-TaskInfo $script:JobTask
    if ($t -and $t.state -eq 'Running') { return (@{ state = 'refused'; reason = 'another job is running as the job identity'; hash = $h } | ConvertTo-Json -Compress) }
    if ($t) {
      # A finished task nobody stopped (broker crash): record its outcome first, then clean up, then decide.
      $done = Complete-JobTask $t 0
      if (-not $done.ok) { return (@{ state = 'refused'; reason = "previous job task could not be cleaned up: $($done.why)"; hash = $h } | ConvertTo-Json -Compress) }
      $rec = if (Test-Path -LiteralPath $recFile) { Get-Content -LiteralPath $recFile -Raw | ConvertFrom-Json } else { $rec }
      if ($rec.last -eq 'finished') { return (@{ state = [string]$rec.result; reason = "already finished (no replay): $($rec.result)"; hash = $h; replay = $true } | ConvertTo-Json -Compress) }
    }
    $recover = ($rec.last -eq 'started') # a previous start never reached Stop with a finished exit code
    $attempt = [int]$rec.starts + 1
    $stage = Copy-BundleToStaging $h
    $runDir = Join-Path $c.runs_dir $h
    New-Item -ItemType Directory -Path $runDir -Force | Out-Null
    # gate (op Start-ApprovedJob = a script job) + fetch, hash-check, UTF-8-check and employer-scan the scripts into runDir\steps
    $gateArgs = @('prepare', '--bundle', (Join-Path $stage 'bundle.json'), '--policy', $c.policy, '--hash', $h, '--out', $runDir, '--attempt', [string]$attempt)
    if ($recover) { $gateArgs += '--recover' }
    $out = & $c.node $c.gate_cli @gateArgs 2>$null
    $code = $LASTEXITCODE
    $line = @($out | Where-Object { $_ -like '{*' })[-1]
    $p = if ($line) { $line | ConvertFrom-Json } else { $null }
    if ($code -ne 0 -or -not $p -or -not $p.ok -or $p.hash -ne $h) { return Out-Result $h 'refused' "endpoint gate: $(if ($p) { $p.reason } else { "no answer (exit $code)" })" }
    if ($attempt -gt ([int]$p.max_attempts + 1)) {
      # one start per allowed attempt, plus one recovery start that only rolls back
      [IO.File]::WriteAllText($recFile, (@{ starts = $attempt - 1; last = 'finished'; result = 'failed' } | ConvertTo-Json -Compress))
      return Out-Result $h 'failed' "start limit reached ($($attempt - 1) starts); not started again"
    }
    $work = Join-Path $runDir 'work'; New-Item -ItemType Directory -Path $work -Force | Out-Null
    Set-PathAcl $runDir @('*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', "$($c.broker_user):(OI)(CI)RX", "$($c.job_user):(OI)(CI)RX")
    Set-PathAcl $work @('*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', "$($c.broker_user):(OI)(CI)RX", "$($c.job_user):(OI)(CI)M")
    $names = @($p.secrets | Where-Object { $_ })
    if ($names.Count) {
      $vals = Get-StoreSecrets $c.job_store $names
      $sf = Join-Path $runDir 'secrets.json'
      # Final ACL on an EMPTY file first (job identity only), then the content: never readable by anyone else.
      [IO.File]::WriteAllText($sf, '')
      Set-PathAcl $sf @('*S-1-5-32-544:F', '*S-1-5-18:F', "$($c.job_user):M")
      [IO.File]::WriteAllText($sf, ($vals | ConvertTo-Json -Compress))
      $vals = $null
    }
    [IO.File]::WriteAllText($recFile, (@{ starts = $attempt; last = 'started'; result = '' } | ConvertTo-Json -Compress))
    $hostJs = if ($c.PSObject.Properties['host_js'] -and $c.host_js) { $c.host_js } else { Join-Path (Split-Path $c.gate_cli -Parent) 'job-host.js' }
    if ($script:Test) {
      $tk = Read-FakeTasks
      $tk | Add-Member -NotePropertyName $script:JobTask -NotePropertyValue ([pscustomobject]@{ user = $c.job_user; enabled = $true; state = 'Running'; last_run = (Get-Date).ToString('o'); last_result = 267009; action = $c.node; args = "`"$hostJs`" `"$runDir`"" }) -Force
      Save-FakeTasks $tk
    } else {
      $action = New-ScheduledTaskAction -Execute $c.node -Argument "`"$hostJs`" `"$runDir`""
      $principal = New-ScheduledTaskPrincipal -UserId $c.job_user -LogonType S4U -RunLevel Limited
      $set = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 24) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
      Register-ScheduledTask -TaskName $script:JobTask -TaskPath '\' -Action $action -Principal $principal -Settings $set -Force | Out-Null
      Start-ScheduledTask -TaskName $script:JobTask -TaskPath '\'
    }
    $sf = $null # handed over: the host deletes it after reading
    Write-EndpointJournal 'job-started' @{ hash = $h; run = $runDir; user = $c.job_user; attempt = $attempt; recover = $recover }
    return (@{ state = 'started'; reason = "running as $($c.job_user)$(if ($recover) { ' (recovery: rollback first)' })"; hash = $h; run = $runDir; attempt = $attempt } | ConvertTo-Json -Compress)
  } catch {
    if ($sf) { Remove-Item -LiteralPath $sf -Force -ErrorAction SilentlyContinue }
    return Out-Result $h 'failed' "endpoint: $($_.Exception.Message)"
  } finally {
    if ($script:Stage) { Remove-Item -LiteralPath $script:Stage -Recurse -Force -ErrorAction SilentlyContinue }
    if ($held) { $m.ReleaseMutex() }; $m.Dispose()
  }
}

# Finishes the job task that is registered now (caller holds the endpoint lock). Order matters for crash consistency:
# 1 wait briefly for a host that is just exiting, 2 read the outcome Task Scheduler recorded, 3 PERSIST it in the endpoint
# record, 4 only then stop/unregister/kill/clean, 5 verify containment. Returns @{ ok; result; code; killed; why }.
function Complete-JobTask($t, [int]$WaitSeconds) {
  $c = Get-EndpointConfig
  $m = [regex]::Match([string]$t.args, '([0-9a-f]{64})"?\s*$')
  $taskHash = if ($m.Success) { $m.Groups[1].Value } else { '' }
  $deadline = (Get-Date).AddSeconds($WaitSeconds)
  while ($t.state -eq 'Running' -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 2; $t = Get-TaskInfo $script:JobTask; if (-not $t) { break } }
  $running = $t -and $t.state -eq 'Running'
  $code = if ($t) { [int64]$t.last_result } else { -1 }
  $map = @{ 0 = 'succeeded'; 10 = 'failed'; 11 = 'rolled-back'; 12 = 'rollback-failed' } # 20 = host error: stays pending
  $result = if (-not $running -and $map.ContainsKey([int]$code)) { $map[[int]$code] } else { 'interrupted' }
  if ($taskHash -and $result -ne 'interrupted') {
    $recFile = Get-StateFile 'jobruns' $taskHash
    if (Test-Path -LiteralPath $recFile) {
      $rec = Get-Content -LiteralPath $recFile -Raw | ConvertFrom-Json
      if ($rec.last -eq 'started') { [IO.File]::WriteAllText($recFile, (@{ starts = [int]$rec.starts; last = 'finished'; result = $result } | ConvertTo-Json -Compress)) }
    }
  }
  if ($script:Test) { $tk = Read-FakeTasks; $tk.PSObject.Properties.Remove($script:JobTask); Save-FakeTasks $tk }
  else {
    if ($running) { Stop-ScheduledTask -TaskName $script:JobTask -TaskPath '\' }
    Unregister-ScheduledTask -TaskName $script:JobTask -TaskPath '\' -Confirm:$false
  }
  $n = Stop-JobIdentityProcesses
  if ($taskHash) { Remove-Item -LiteralPath (Join-Path (Join-Path $c.runs_dir $taskHash) 'secrets.json') -Force -ErrorAction SilentlyContinue }
  if (Get-TaskInfo $script:JobTask) { return @{ ok = $false; why = 'the job task is still registered' } }
  if ($taskHash -and (Test-Path -LiteralPath (Join-Path (Join-Path $c.runs_dir $taskHash) 'secrets.json'))) { return @{ ok = $false; why = 'the secrets file could not be removed' } }
  if (-not $script:Test) { Start-Sleep -Seconds 1; if ((Stop-JobIdentityProcesses) -gt 0) { return @{ ok = $false; why = 'job identity processes survived the stop' } } }
  Write-EndpointJournal 'job-stopped' @{ hash = $taskHash; killed = $n; exit = $code; result = $result }
  return @{ ok = $true; result = $result; code = $code; killed = $n; hash = $taskHash }
}

function Stop-ApprovedJob {
  [CmdletBinding()]
  param([Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$ManifestSha256)
  # Reports the host's EXIT CODE as recorded by Task Scheduler (0 succeeded, 10 failed, 11 rolled-back, 12 rollback-failed).
  # A host still running after a short wait = interrupted: the record stays "started" and the next Start recovers.
  $h = $ManifestSha256
  $c = Get-EndpointConfig
  $m = New-Object Threading.Mutex($false, 'Global\MuseOpsMaintEndpoint')
  $held = $false
  $fail = { param($why) (@{ state = 'failed'; reason = "stop: $why"; hash = $h } | ConvertTo-Json -Compress) }
  try {
    try { $held = $m.WaitOne(600000) } catch [Threading.AbandonedMutexException] { $held = $true }
    if (-not $held) { return (& $fail 'endpoint busy') }
    $runDir = Join-Path $c.runs_dir $h
    $t = Get-TaskInfo $script:JobTask
    if ($t -and $t.args -notlike "*$runDir*") { return (& $fail 'the active job task belongs to another job; not touched') }
    if (-not $t) {
      # Nothing registered (already finished and cleaned, or never started): report what the record holds.
      Remove-Item -LiteralPath (Join-Path $runDir 'secrets.json') -Force -ErrorAction SilentlyContinue
      $recFile = Get-StateFile 'jobruns' $h
      $res = if (Test-Path -LiteralPath $recFile) { $r = Get-Content -LiteralPath $recFile -Raw | ConvertFrom-Json; if ($r.last -eq 'finished') { [string]$r.result } else { 'interrupted' } } else { 'interrupted' }
      return (@{ state = 'stopped'; result = $res; reason = "no job task registered; record says $res"; hash = $h } | ConvertTo-Json -Compress)
    }
    $done = Complete-JobTask $t $(if ($script:Test) { 0 } else { 60 }) # a host that just wrote "done" gets time to exit
    if (-not $done.ok) { return (& $fail $done.why) }
    return (@{ state = 'stopped'; result = $done.result; reason = "host exit $($done.code) => $($done.result); $($done.killed) process(es) of the job identity ended"; hash = $h } | ConvertTo-Json -Compress)
  } catch { return (& $fail $_.Exception.Message) }
  finally { if ($held) { $m.ReleaseMutex() }; $m.Dispose() }
}

function Restart-WorkerTask {
  [CmdletBinding()]
  param([Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$ManifestSha256)
  $h = $ManifestSha256
  Invoke-Serialized $h 'Restart-WorkerTask' {
    try {
      $stage = Copy-BundleToStaging $h
      $g = Invoke-Gate $stage 'Restart-WorkerTask' $h
      if (-not $g.ok) { return Out-Result $h 'refused' "endpoint gate: $($g.reason)" }
      $name = [string]$g.params.task
      if ($name -notmatch '^MuseOps-PC[12]Worker$') { return Out-Result $h 'refused' 'params.task must be MuseOps-PC1Worker or MuseOps-PC2Worker' }
      $t = Get-TaskInfo $name
      if (-not $t) { return Out-Result $h 'failed' "preflight: task $name not found; nothing changed" }
      if (($t.user -replace '^.*\\', '') -notmatch '^museops-pc[12]$') { return Out-Result $h 'refused' "preflight: $name does not run as a museops worker account; not touched" }
      $prior = [bool]$t.enabled
      Set-Claim $h 'Restart-WorkerTask'
      Write-EndpointJournal 'start' @{ hash = $h; op = 'Restart-WorkerTask'; task = $name; prior_enabled = $prior }
      try {
        $before = Get-Date
        Set-TaskRunning $name $true $true
        Start-Sleep -Seconds $(if ($script:Test) { 0 } else { 5 })
        $after = Get-TaskInfo $name
        $ran = $after.state -eq 'Running' -or ([datetime]$after.last_run -ge $before.AddSeconds(-5))
        if (-not $ran) { throw 'verify: task did not start' }
        if (-not $prior) { Set-TaskRunning $name $false $false } # it was disabled: one run, then back as it was
        return Out-Result $h 'succeeded' "restarted $name"
      } catch {
        $msg = $_.Exception.Message
        try {
          Set-TaskRunning $name $prior $false
          if ([bool](Get-TaskInfo $name).enabled -ne $prior) { throw 'enabled state not restored' }
          return Out-Result $h 'rolled-back' "$msg; task state restored (enabled=$prior)"
        } catch { return Out-Result $h 'rollback-failed' "$msg; could not restore the task state: $($_.Exception.Message)" }
      }
    } catch { return Out-Result $h 'failed' "endpoint: $($_.Exception.Message)" }
  }
}

function Register-ApprovedTask {
  [CmdletBinding()]
  param([Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$ManifestSha256)
  $h = $ManifestSha256
  Invoke-Serialized $h 'Register-ApprovedTask' {
    try {
      $stage = Copy-BundleToStaging $h
      $g = Invoke-Gate $stage 'Register-ApprovedTask' $h
      if (-not $g.ok) { return Out-Result $h 'refused' "endpoint gate: $($g.reason)" }
      $p = $g.params
      $bad = @()
      if ([string]$p.name -notmatch '^MuseOps-Job-[A-Za-z0-9-]{1,40}$' -or [string]$p.name -eq $script:JobTask) { $bad += 'name' }
      if ([string]$p.user -notmatch '^museops-[a-z0-9-]{1,30}$') { $bad += 'user' }
      if ([string]$p.interpreter -notin @('powershell', 'node')) { $bad += 'interpreter' }
      if ([string]$p.script.repo -notmatch '^mslugga35/[A-Za-z0-9][\w.-]{0,99}$' -or [string]$p.script.commit -notmatch '^[0-9a-f]{40}$' -or [string]$p.script.sha256 -notmatch '^[0-9a-f]{64}$' -or [string]$p.script.path -notmatch '^[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)*\.(ps1|js|mjs)$' -or [string]$p.script.path -match '\.\.') { $bad += 'script' }
      $every = 0; if (-not [int]::TryParse([string]$p.every_minutes, [ref]$every) -or $every -lt 5 -or $every -gt 1440) { $bad += 'every_minutes' }
      if ($bad.Count) { return Out-Result $h 'refused' "bad params: $($bad -join ', ')" }
      # preflight
      if (-not (Test-LocalNonAdminUser $p.user)) { return Out-Result $h 'refused' "preflight: $($p.user) is not a local non-admin account; nothing changed" }
      $bytes = Get-RepoFileBytes $p.script.repo $p.script.commit $p.script.path
      if ((Get-Sha256Hex $bytes) -ne $p.script.sha256) { return Out-Result $h 'refused' 'preflight: script content does not match its pinned sha256 (tampered release)' }
      $probe = Join-Path $stage 'script.txt'; [IO.File]::WriteAllBytes($probe, $bytes)
      if (-not (Test-EmployerClean $probe)) { return Out-Result $h 'refused' 'preflight: employer-isolated: the script names employer / job-search resources' }
      $c = Get-EndpointConfig
      $dir = Join-Path $c.jobs_dir $p.name
      $old = Get-TaskInfo $p.name
      $oldXml = if ($old -and -not $script:Test) { Export-ScheduledTask -TaskName $p.name -TaskPath '\' } else { $null }
      $backup = $null
      if (Test-Path -LiteralPath $dir) { $backup = "$dir.bak-$h"; Copy-Item -LiteralPath $dir -Destination $backup -Recurse -Force }
      Set-Claim $h 'Register-ApprovedTask'
      Write-EndpointJournal 'start' @{ hash = $h; op = 'Register-ApprovedTask'; task = $p.name; replaced = [bool]$old }
      try {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        $file = Join-Path $dir ([IO.Path]::GetFileName($p.script.path))
        [IO.File]::WriteAllBytes($file, $bytes)
        $exe = if ($p.interpreter -eq 'node') { $c.node } else { $c.powershell }
        $arg = if ($p.interpreter -eq 'node') { "`"$file`"" } else { "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$file`"" }
        if ($script:Test) {
          $t = Read-FakeTasks
          $t | Add-Member -NotePropertyName $p.name -NotePropertyValue ([pscustomobject]@{ user = $p.user; enabled = $true; state = 'Ready'; last_run = ''; last_result = 0; action = $exe; args = $arg }) -Force
          Save-FakeTasks $t
        } else {
          $action = New-ScheduledTaskAction -Execute $exe -Argument $arg
          $trig = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $every)
          $principal = New-ScheduledTaskPrincipal -UserId $p.user -LogonType S4U -RunLevel Limited
          $set = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 4)
          Register-ScheduledTask -TaskName $p.name -TaskPath '\' -Action $action -Trigger $trig -Principal $principal -Settings $set -Force | Out-Null
        }
        $v = Get-TaskInfo $p.name
        if (-not $v -or $v.user -notlike "*$($p.user)" -or $v.action -ne $exe) { throw 'verify: registered task does not match the manifest' }
        if ((Get-Sha256Hex ([IO.File]::ReadAllBytes($file))) -ne $p.script.sha256) { throw 'verify: installed script hash differs' }
        return Out-Result $h 'succeeded' "registered $($p.name) as $($p.user)"
      } catch {
        $msg = $_.Exception.Message
        try {
          if ($script:Test) { $t = Read-FakeTasks; $t.PSObject.Properties.Remove($p.name); if ($old) { $t | Add-Member -NotePropertyName $p.name -NotePropertyValue $old -Force }; Save-FakeTasks $t }
          else {
            Unregister-ScheduledTask -TaskName $p.name -TaskPath '\' -Confirm:$false -ErrorAction SilentlyContinue
            if ($oldXml) { Register-ScheduledTask -TaskName $p.name -TaskPath '\' -Xml $oldXml -Force | Out-Null } # the replaced definition comes back
          }
          Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
          if ($backup) { Move-Item -LiteralPath $backup -Destination $dir -Force }
          $now = Get-TaskInfo $p.name
          if ([bool]$old -ne [bool]$now) { throw 'task presence not restored' }
          return Out-Result $h 'rolled-back' "$msg; previous state restored"
        } catch { return Out-Result $h 'rollback-failed' "$msg; rollback failed: $($_.Exception.Message)" }
      }
    } catch { return Out-Result $h 'failed' "endpoint: $($_.Exception.Message)" }
  }
}

function Install-WorkerRelease {
  [CmdletBinding()]
  param([Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$ManifestSha256)
  $h = $ManifestSha256
  Invoke-Serialized $h 'Install-WorkerRelease' {
    try {
      $stage = Copy-BundleToStaging $h
      $g = Invoke-Gate $stage 'Install-WorkerRelease' $h
      if (-not $g.ok) { return Out-Result $h 'refused' "endpoint gate: $($g.reason)" }
      $p = $g.params; $c = Get-EndpointConfig
      $bad = @()
      if ([string]$p.repo -ne 'mslugga35/muse-claude-pilot') { $bad += 'repo' }
      if ([string]$p.commit -notmatch '^[0-9a-f]{40}$') { $bad += 'commit' }
      if ([string]$p.machine -ne $c.machine) { $bad += "machine (this is $($c.machine))" }
      if ([string]$p.installer -ne 'tools/pc2-worker/install-safe.ps1') { $bad += 'installer' }
      if ([string]$p.lists -ne 'installed') { $bad += 'lists (only "installed": the approved lists already in place are re-used)' }
      $files = @{}
      foreach ($prop in $p.files.PSObject.Properties) {
        if ($prop.Name -notmatch '^tools/(pc2-worker|wake-poller)/[A-Za-z0-9_.-]+$' -or [string]$prop.Value -notmatch '^[0-9a-f]{64}$') { $bad += "files[$($prop.Name)]" } else { $files[$prop.Name] = [string]$prop.Value }
      }
      if (-not $files.ContainsKey('tools/pc2-worker/install-safe.ps1')) { $bad += 'files must include the installer' }
      if ($bad.Count) { return Out-Result $h 'refused' "bad params: $($bad -join '; ')" }
      # preflight 1: every file from GitHub at the exact commit, hash-checked, written from the same bytes into admin-only staging.
      # (No employer text scan here: the worker's own guard legitimately names the employer systems it blocks.)
      $tree = Join-Path $stage 'tree'
      foreach ($k in $files.Keys) {
        $bytes = Get-RepoFileBytes $p.repo $p.commit $k
        if ((Get-Sha256Hex $bytes) -ne $files[$k]) { return Out-Result $h 'refused' "preflight: $k does not match its pinned sha256 (tampered release); nothing changed" }
        $dst = Join-Path $tree ($k -replace '/', '\')
        New-Item -ItemType Directory -Path (Split-Path $dst -Parent) -Force | Out-Null
        [IO.File]::WriteAllBytes($dst, $bytes)
      }
      $installer = Join-Path $tree 'tools\pc2-worker\install-safe.ps1'
      # preflight 2: the installer must accept its keys without a person at the keyboard
      $ast = [Management.Automation.Language.Parser]::ParseFile($installer, [ref]$null, [ref]$null)
      $params = @($ast.ParamBlock.Parameters | ForEach-Object { $_.Name.VariablePath.UserPath })
      if ($params -notcontains 'KeysFromEnv') { return Out-Result $h 'refused' 'preflight: this installer version prompts for its keys (no -KeysFromEnv); it cannot run unattended. Nothing changed.' }
      # preflight 3: the project lists already installed (admin-only) are snapshotted and pinned for the installer
      $lists = Join-Path $stage 'lists'; New-Item -ItemType Directory -Path $lists -Force | Out-Null
      $argv = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $installer, '-Machine', $c.machine, '-NoRePin', '-KeysFromEnv')
      foreach ($pair in @(@('repos.json', '-StagedRepos', '-ExpectRepoHash'), @('repos-deny.json', '-StagedDeny', '-ExpectDenyHash'))) {
        $src = Join-Path $c.worker_base $pair[0]
        if (-not (Test-Path -LiteralPath $src -PathType Leaf) -or -not (Test-NoReparse $src)) { return Out-Result $h 'failed' "preflight: installed $($pair[0]) not found; nothing changed" }
        $b = [IO.File]::ReadAllBytes($src); $dst = Join-Path $lists $pair[0]; [IO.File]::WriteAllBytes($dst, $b)
        $argv += @($pair[1], $dst, $pair[2], (Get-Sha256Hex $b))
      }
      if ($p.PSObject.Properties['reinstall'] -and $p.reinstall -eq $true) { $argv += '-Reinstall' }
      $keys = Get-StoreSecrets $c.system_store @('WORKER_CROSSWALK_KEY', 'WORKER_CLAUDE_TOKEN', 'WORKER_GITHUB_TOKEN')
      Set-Claim $h 'Install-WorkerRelease'
      Write-EndpointJournal 'start' @{ hash = $h; op = 'Install-WorkerRelease'; commit = $p.commit; files = $files.Count }
      # run: the staged installer, with its own verify + automatic rollback (install-safe.ps1 steps 5-6)
      $psi = New-Object Diagnostics.ProcessStartInfo
      $psi.FileName = $c.powershell
      $psi.Arguments = ($argv | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -join ' '
      $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.CreateNoWindow = $true
      $psi.EnvironmentVariables['MUSEOPS_CROSSWALK_KEY'] = [string]$keys.WORKER_CROSSWALK_KEY
      $psi.EnvironmentVariables['MUSEOPS_CLAUDE_TOKEN'] = [string]$keys.WORKER_CLAUDE_TOKEN
      $psi.EnvironmentVariables['MUSEOPS_GITHUB_TOKEN'] = [string]$keys.WORKER_GITHUB_TOKEN
      $proc = [Diagnostics.Process]::Start($psi)
      $outTask = $proc.StandardOutput.ReadToEndAsync(); $errTask = $proc.StandardError.ReadToEndAsync() # both drained, no pipe deadlock
      if (-not $proc.WaitForExit(3 * 3600 * 1000)) {
        & (Join-Path $env:SystemRoot 'System32\taskkill.exe') /PID $proc.Id /T /F | Out-Null
        return Out-Result $h 'rollback-failed' 'installer timed out after 3 h; its process tree was killed mid-install; needs the owner'
      }
      $all = "$($outTask.Result)`n$($errTask.Result)"
      foreach ($v in @($keys.WORKER_CROSSWALK_KEY, $keys.WORKER_CLAUDE_TOKEN, $keys.WORKER_GITHUB_TOKEN)) { if ($v) { $all = $all.Replace([string]$v, '[SECRET]') } }
      $logDir = Join-Path $c.secure_dir 'state\installs'; New-Item -ItemType Directory -Path $logDir -Force | Out-Null
      Set-Content -LiteralPath (Join-Path $logDir "$h.log") -Value $all -Encoding UTF8
      $result = ([regex]::Matches($all, '(?m)^RESULT: ([^\r\n]+)') | Select-Object -Last 1)
      $line = if ($result) { $result.Groups[1].Value.Trim() } else { '' }
      # Only fixed labels leave this function; the installer's own text stays in the admin-only log.
      $word = switch -Regex ($line) {
        '^NOT INSTALLED \(nothing was changed\)' { 'NOT INSTALLED (nothing was changed)'; break }
        '^ALREADY INSTALLED' { 'ALREADY INSTALLED'; break }
        '^INSTALLED' { 'INSTALLED'; break }
        '^ROLLED BACK' { 'ROLLED BACK'; break }
        '^ROLLBACK INCOMPLETE' { 'ROLLBACK INCOMPLETE'; break }
        '^ROLLBACK UNCONFIRMED' { 'ROLLBACK UNCONFIRMED'; break }
        default { 'unrecognized RESULT' }
      }
      # verify: the installer's own verdict (task principal by SID, enabled, health) + exit code. Only fixed words are reported.
      if ($proc.ExitCode -eq 0 -and $word -match '^(INSTALLED|ALREADY INSTALLED)') { return Out-Result $h 'succeeded' "installer: $word" }
      if ($word -eq 'ROLLED BACK') { return Out-Result $h 'rolled-back' "installer: $word" }
      if ($word -eq 'NOT INSTALLED (nothing was changed)') { return Out-Result $h 'failed' "installer: $word" }
      return Out-Result $h 'rollback-failed' "installer: $word (exit $($proc.ExitCode)); needs the owner"
    } catch { return Out-Result $h 'failed' "endpoint: $($_.Exception.Message)" }
  }
}

function Get-MaintEndpointStatus {
  [CmdletBinding()]
  param([Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$ManifestSha256)
  $c = Get-EndpointConfig
  $f = Join-Path $c.secure_dir 'state\endpoint.jsonl'
  if (-not (Test-Path -LiteralPath $f)) { return '[]' }
  $lines = @(Get-Content -LiteralPath $f -Tail 2000 | Where-Object { $_ -like "*$ManifestSha256*" })
  return '[' + ($lines -join ',') + ']'
}

Export-ModuleMember -Function Start-ApprovedJob, Stop-ApprovedJob, Install-WorkerRelease, Restart-WorkerTask, Register-ApprovedTask, Get-MaintEndpointStatus, Enable-MaintEndpointTestMode
