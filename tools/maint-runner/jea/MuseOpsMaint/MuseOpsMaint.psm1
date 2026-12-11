# MuseOps maintenance endpoint: the ONLY privileged surface of the maintenance runner. Exposed through the JEA endpoint
# "MuseOps.Maint" (RoleCapabilities\MuseOpsMaint.psrc). The broker identity may call exactly these functions, each with one
# parameter, the manifest SHA-256:
#   Install-WorkerRelease   Restart-WorkerTask   Register-ApprovedTask   Get-MaintEndpointStatus (read-only)
# Every privileged function, before it changes anything:
#   1. copies the bundle the broker left in inbox\<hash>.json into admin-only staging (size cap, no reparse points),
#   2. runs gate-cli.js from the admin-only install with the ENDPOINT's own read-only board key: the hash, the operation name
#      and the approvals (2 independent agents + the owner's tap) are checked again here; the broker's word counts for nothing,
#   3. validates every operation parameter against a fixed pattern.
# Then preflight -> run -> verify -> rollback on failure, journaled to admin-only state\endpoint.jsonl.
# JEA security considerations followed: no Invoke-Expression, no Add-Type of input, no Start-Process of caller text: every
# program path is fixed or built from a validated name, and every argument is validated. The session is NoLanguage and
# transcribed (see setup-maint.ps1).
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'

$script:Test = $false
$script:Cfg = $null
function Get-EndpointConfig {
  if ($script:Cfg) { return $script:Cfg }
  $f = Join-Path $PSScriptRoot 'endpoint.json' # written by setup-maint.ps1; the module folder is admin-only
  $script:Cfg = Get-Content -LiteralPath $f -Raw | ConvertFrom-Json
  return $script:Cfg
}

# Tests only. Not visible through JEA (the role capability lists the four functions above), and refused in any remote session.
function Enable-MaintEndpointTestMode {
  param([Parameter(Mandatory)][string]$Root, [Parameter(Mandatory)][string]$NodeExe, [Parameter(Mandatory)][string]$GateCli, [Parameter(Mandatory)][string]$Policy, [Parameter(Mandatory)][string]$SecretsScript, [string]$Machine = 'PC2')
  if (Get-Variable -Name PSSenderInfo -ValueOnly -ErrorAction SilentlyContinue) { throw 'test mode is not available in a remote session' }
  $tmp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
  if (-not ([IO.Path]::GetFullPath($Root)).StartsWith($tmp, [StringComparison]::OrdinalIgnoreCase)) { throw 'test root must be under %TEMP%' }
  $script:Test = $true
  $script:Cfg = [pscustomobject]@{ machine = $Machine; node = $NodeExe; gate_cli = $GateCli; policy = $Policy; data_dir = (Join-Path $Root 'data'); secure_dir = (Join-Path $Root 'secure'); jobs_dir = (Join-Path $Root 'jobs'); worker_base = (Join-Path $Root 'worker'); fake_github = (Join-Path $Root 'github'); fake_tasks = (Join-Path $Root 'fake-tasks.json'); system_store = (Join-Path $Root 'store-system'); secrets_ps1 = $SecretsScript; powershell = (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') }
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
function Out-Result([string]$Hash, [string]$State, [string]$Reason) {
  Write-EndpointJournal 'result' @{ hash = $Hash; state = $State; reason = $Reason }
  return (@{ state = $State; reason = $Reason; hash = $Hash } | ConvertTo-Json -Compress)
}
function Test-NoReparse([string]$Path) {
  $i = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
  return -not ($i.Attributes -band [IO.FileAttributes]::ReparsePoint)
}
function Copy-BundleToStaging([string]$Hash) {
  $c = Get-EndpointConfig
  $src = Join-Path (Join-Path $c.data_dir 'inbox') "$Hash.json"
  if (-not (Test-Path -LiteralPath $src -PathType Leaf) -or -not (Test-NoReparse $src)) { throw 'no bundle for this hash in the inbox' }
  if ((Get-Item -LiteralPath $src).Length -gt 1MB) { throw 'bundle too large' }
  $bytes = [IO.File]::ReadAllBytes($src) # read once; only this copy is used from here on
  $stage = Join-Path $c.secure_dir "staging\$Hash"
  if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
  New-Item -ItemType Directory -Path $stage -Force | Out-Null
  $dst = Join-Path $stage 'bundle.json'
  [IO.File]::WriteAllBytes($dst, $bytes)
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
function Get-SystemSecrets([string[]]$Names) {
  $c = Get-EndpointConfig
  $json = & $c.powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $c.secrets_ps1 -Action Get -Store $c.system_store -Names ($Names -join ',')
  if ($LASTEXITCODE -ne 0) { throw 'a named secret is missing from the system store' }
  return ($json | ConvertFrom-Json)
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

# ---------- public functions (the JEA surface) ----------
function Restart-WorkerTask {
  [CmdletBinding()]
  param([Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$ManifestSha256)
  $h = $ManifestSha256
  try {
    $stage = Copy-BundleToStaging $h
    $g = Invoke-Gate $stage 'Restart-WorkerTask' $h
    if (-not $g.ok) { return Out-Result $h 'refused' "endpoint gate: $($g.reason)" }
    $name = [string]$g.params.task
    if ($name -notmatch '^MuseOps-PC[12]Worker$') { return Out-Result $h 'refused' 'params.task must be MuseOps-PC1Worker or MuseOps-PC2Worker' }
    # preflight
    $t = Get-TaskInfo $name
    if (-not $t) { return Out-Result $h 'failed' "preflight: task $name not found; nothing changed" }
    if (($t.user -replace '^.*\\', '') -notmatch '^museops-pc[12]$') { return Out-Result $h 'refused' "preflight: $name does not run as a museops worker account; not touched" }
    $prior = [bool]$t.enabled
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
      try { Set-TaskRunning $name $prior $false; return Out-Result $h 'rolled-back' "$($_.Exception.Message); task state restored (enabled=$prior)" }
      catch { return Out-Result $h 'rollback-failed' "$($_.Exception.Message); could not restore the task state" }
    }
  } catch { return Out-Result $h 'failed' "endpoint: $($_.Exception.Message)" }
}

function Register-ApprovedTask {
  [CmdletBinding()]
  param([Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$ManifestSha256)
  $h = $ManifestSha256
  try {
    $stage = Copy-BundleToStaging $h
    $g = Invoke-Gate $stage 'Register-ApprovedTask' $h
    if (-not $g.ok) { return Out-Result $h 'refused' "endpoint gate: $($g.reason)" }
    $p = $g.params
    $bad = @()
    if ([string]$p.name -notmatch '^MuseOps-Job-[A-Za-z0-9-]{1,40}$') { $bad += 'name' }
    if ([string]$p.user -notmatch '^museops-[a-z0-9-]{1,30}$') { $bad += 'user' }
    if ([string]$p.interpreter -notin @('powershell', 'node')) { $bad += 'interpreter' }
    if ([string]$p.script.repo -notmatch '^mslugga35/[A-Za-z0-9][\w.-]{0,99}$' -or [string]$p.script.commit -notmatch '^[0-9a-f]{40}$' -or [string]$p.script.sha256 -notmatch '^[0-9a-f]{64}$' -or [string]$p.script.path -notmatch '^[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)*\.(ps1|js|mjs)$' -or [string]$p.script.path -match '\.\.') { $bad += 'script' }
    $every = 0; if (-not [int]::TryParse([string]$p.every_minutes, [ref]$every) -or $every -lt 5 -or $every -gt 1440) { $bad += 'every_minutes' }
    if ($bad.Count) { return Out-Result $h 'refused' "bad params: $($bad -join ', ')" }
    # preflight
    if (-not (Test-LocalNonAdminUser $p.user)) { return Out-Result $h 'refused' "preflight: $($p.user) is not a local non-admin account; nothing changed" }
    $bytes = Get-RepoFileBytes $p.script.repo $p.script.commit $p.script.path
    if ((Get-Sha256Hex $bytes) -ne $p.script.sha256) { return Out-Result $h 'refused' 'preflight: script content does not match its pinned sha256 (tampered release)' }
    $c = Get-EndpointConfig
    $dir = Join-Path $c.jobs_dir $p.name
    $old = Get-TaskInfo $p.name
    $backup = $null
    if (Test-Path -LiteralPath $dir) { $backup = "$dir.bak-$h"; Copy-Item -LiteralPath $dir -Destination $backup -Recurse -Force }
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
        elseif (-not $old) { Unregister-ScheduledTask -TaskName $p.name -TaskPath '\' -Confirm:$false -ErrorAction SilentlyContinue }
        Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
        if ($backup) { Move-Item -LiteralPath $backup -Destination $dir -Force }
        return Out-Result $h 'rolled-back' "$msg; previous state restored"
      } catch { return Out-Result $h 'rollback-failed' "$msg; rollback failed: $($_.Exception.Message)" }
    }
  } catch { return Out-Result $h 'failed' "endpoint: $($_.Exception.Message)" }
}

function Install-WorkerRelease {
  [CmdletBinding()]
  param([Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$ManifestSha256)
  $h = $ManifestSha256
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
    # preflight 1: every file from GitHub at the exact commit, hash-checked, written from the same bytes into admin-only staging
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
    if ($p.PSObject.Properties["reinstall"] -and $p.reinstall -eq $true) { $argv += "-Reinstall" }
    $keys = Get-SystemSecrets @('WORKER_CROSSWALK_KEY', 'WORKER_CLAUDE_TOKEN', 'WORKER_GITHUB_TOKEN')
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
    $errTask = $proc.StandardError.ReadToEndAsync()
    $out = $proc.StandardOutput.ReadToEnd()
    if (-not $proc.WaitForExit(3 * 3600 * 1000)) { $proc.Kill(); return Out-Result $h 'failed' 'installer timed out after 3 h and was killed; see the installer log' }
    $all = "$out`n$($errTask.Result)"
    foreach ($v in @($keys.WORKER_CROSSWALK_KEY, $keys.WORKER_CLAUDE_TOKEN, $keys.WORKER_GITHUB_TOKEN)) { if ($v) { $all = $all.Replace([string]$v, '[SECRET]') } }
    $logDir = Join-Path $c.secure_dir 'state\installs'; New-Item -ItemType Directory -Path $logDir -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $logDir "$h.log") -Value $all -Encoding UTF8
    $result = ([regex]::Matches($all, 'RESULT: ([^\r\n]+)') | Select-Object -Last 1)
    $word = if ($result) { $result.Groups[1].Value } else { 'no RESULT line' }
    # verify: the installer's own verdict (task principal by SID, enabled, health) + exit code
    if ($proc.ExitCode -eq 0 -and $word -match '^(INSTALLED|ALREADY INSTALLED)') { return Out-Result $h 'succeeded' "installer: $word" }
    if ($word -match 'ROLLED BACK') { return Out-Result $h 'rolled-back' "installer: $word" }
    if ($word -match 'NOT INSTALLED \(nothing was changed\)') { return Out-Result $h 'failed' "installer: $word" }
    return Out-Result $h 'rollback-failed' "installer: $word (exit $($proc.ExitCode)); needs the owner"
  } catch { return Out-Result $h 'failed' "endpoint: $($_.Exception.Message)" }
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

Export-ModuleMember -Function Install-WorkerRelease, Restart-WorkerTask, Register-ApprovedTask, Get-MaintEndpointStatus, Enable-MaintEndpointTestMode
