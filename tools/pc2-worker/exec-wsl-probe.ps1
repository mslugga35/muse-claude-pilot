# WSL must not be usable by the sandbox account (fail-closed). WSL2 traffic leaves through a NAT that the per-account network filters do not
# see, so one working WSL program breaks the approved network scope. Path ACLs on the WSL programs are only defense in depth (a COPY of
# wsl.exe in a folder the account can write is not covered by them); THIS probe is the control. Runs AS the sandbox account.
#   Dot-source this file for Get-WslProbeSet / Invoke-WslProbe, or run it with -Run: it reads wsl-targets.json (next to it, written by
#   setup-exec-account.ps1), probes, prints one line per attempt and exits 0 only when every attempt is a clean WSL-FAILED (4 otherwise).
# Verdicts per attempt, for the program itself (<tag>) and for a copy of it started from a writable folder (<tag>-copy):
#   WSL-FAILED <tag>            the launch failed with Win32 error 5 (access denied), or WSL's own text says this account cannot use WSL
#   WSL-WORKED <tag>            it started and exited 0
#   WSL-STARTED-NONZERO <tag>   it started and exited non-zero without such a text: NOT a pass (the program ran)
#   WSL-ERROR <tag>             any other launch failure, or it kept running: NOT a pass
# CONTROL 2: the per-account COM deny (exec-com-deny.ps1) is the thing that makes the copy test fail; WSL-COM-DENY-OK says it is still in place.
param([switch]$Run, [string]$WorkDir)
. (Join-Path $PSScriptRoot 'exec-com-deny.ps1')
$WslDeniedText = '(?i)access is denied|E_ACCESSDENIED|0x80070005|not (allowed|permitted|available) (for|to) (this|your|the current) (user|account)|blocked by (policy|your administrator|an administrator)|(administrator|policy) (has )?(disabled|blocked|prevent)'
function Get-ProbeInnerException($e) { while ($e.InnerException) { $e = $e.InnerException }; $e }
# The programs to try: the System32 programs that exist, and the Store package's wsl.exe / wslhost.exe (-PackageDir, found by an administrator).
function Get-WslProbeSet([string]$System32, [string]$PackageDir) {
  $t = @()
  foreach ($x in @(@('stub', 'wsl.exe', '--status'), @('wslhost', 'wslhost.exe', '--status'), @('bash', 'bash.exe', '-c true'))) { $p = Join-Path $System32 $x[1]; if (Test-Path -LiteralPath $p) { $t += @{ Tag = $x[0]; Path = $p; Args = $x[2] } } }
  if ($PackageDir) { foreach ($x in @(@('package', 'wsl.exe', '--status'), @('pkghost', 'wslhost.exe', '--status'))) { $p = Join-Path $PackageDir $x[1]; if (Test-Path -LiteralPath $p) { $t += @{ Tag = $x[0]; Path = $p; Args = $x[2] } } } }
  return $t   # flat: the caller wraps in @() (PR #75 bug class)
}
function Test-WslOne([string]$Tag, [string]$Exe, [string]$Arguments) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo $Exe
  $psi.Arguments = $Arguments; $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
  try { $p = [System.Diagnostics.Process]::Start($psi) }
  catch { $e = Get-ProbeInnerException $_.Exception; if ($e -is [System.ComponentModel.Win32Exception] -and $e.NativeErrorCode -eq 5) { return "WSL-FAILED $Tag" }; return "WSL-ERROR $Tag (launch failed, code $($e.NativeErrorCode))" }
  $o1 = $p.StandardOutput.ReadToEndAsync(); $o2 = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit(30000)) { try { $p.Kill() } catch { }; return "WSL-ERROR $Tag (still running after 30 s)" }
  $p.WaitForExit()
  if ($p.ExitCode -eq 0) { return "WSL-WORKED $Tag" }
  $text = (("$($o1.Result) $($o2.Result)") -replace "`0", '')   # WSL prints UTF-16
  if ($text -match $WslDeniedText) { return "WSL-FAILED $Tag" }
  # Still a FAIL; the excerpt (printable ASCII only, 160 chars) is evidence for why the program exited (PC1 setup run 4: bash-copy exit -1).
  $said = ($text -replace '[^\x20-\x7E]', ' ' -replace '\s+', ' ').Trim(); if ($said.Length -gt 160) { $said = $said.Substring(0, 160) }
  return "WSL-STARTED-NONZERO $Tag (exit $($p.ExitCode)) said: $said"
}
# $Targets: objects with Tag, Path, Args. Returns the verdict lines.
function Invoke-WslProbe([Parameter(Mandatory)][object[]]$Targets, [Parameter(Mandatory)][string]$CopyDir) {
  New-Item -ItemType Directory -Force -Path $CopyDir | Out-Null
  foreach ($t in $Targets) {
    Test-WslOne $t.Tag $t.Path $t.Args
    # The copy keeps the ORIGINAL file name, in its own folder per target: the WSL launchers choose their behaviour from their own name
    # (PC1 setup run 4/5: bash.exe copied as bash-copy.exe acted as wsl.exe and refused '-c true' before ever calling the WSL service,
    # so that try proved nothing).
    $cd = Join-Path $CopyDir "$($t.Tag)-copy"
    $c = Join-Path $cd (Split-Path -Leaf $t.Path)
    try { New-Item -ItemType Directory -Force -Path $cd | Out-Null; Copy-Item -LiteralPath $t.Path -Destination $c -Force -ErrorAction Stop }
    catch { if ((Get-ProbeInnerException $_.Exception) -is [UnauthorizedAccessException]) { "WSL-FAILED $($t.Tag)-copy" } else { "WSL-ERROR $($t.Tag)-copy (copy failed)" }; continue }
    Test-WslOne "$($t.Tag)-copy" $c $t.Args
    Remove-Item -LiteralPath $c -Force -ErrorAction SilentlyContinue; Remove-Item -LiteralPath $cd -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $CopyDir -Force -ErrorAction SilentlyContinue
}
# N1: a per-user COM override must not get around the deny. Runs AS the sandbox. For every CLSID whose AppID is a WSL AppID, a copy of its
# HKLM key is written under HKCU\Software\Classes\CLSID with AppID pointing at a dummy GUID (the way a user could try to escape the
# AppID's permissions), the System32 wsl.exe is started, and the override is deleted again in a finally. It must FAIL like any other try.
# Machine-wide COM defaults are never changed.
function Get-WslClsids([string[]]$AppIds) {
  $r = New-Object System.Collections.Generic.List[string]
  $root = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SOFTWARE\Classes\CLSID')
  if ($root) { foreach ($n in $root.GetSubKeyNames()) { $k = $root.OpenSubKey($n); if ($k) { $a = $k.GetValue('AppID'); $k.Close(); if ($a -and ($AppIds -contains "$a")) { $r.Add($n) } } }; $root.Close() }
  return $r.ToArray()   # flat: the caller wraps in @() (PR #75 bug class)
}
function Copy-RegKeyTree($Src, $Dst) {
  foreach ($v in $Src.GetValueNames()) { $Dst.SetValue($v, $Src.GetValue($v, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames), $Src.GetValueKind($v)) }
  foreach ($sn in $Src.GetSubKeyNames()) { $s = $Src.OpenSubKey($sn); $d = $Dst.CreateSubKey($sn); Copy-RegKeyTree $s $d; $d.Close(); $s.Close() }
}
function Invoke-WslOverrideProbe([string]$Exe, [string]$Arguments) {
  $ids = @(Find-WslAppIds)
  if (-not $ids.Count) { return 'WSL-N1-SKIPPED' }
  $clsids = @(Get-WslClsids $ids)
  if (-not $clsids.Count) { return 'WSL-ERROR n1-override (no CLSID of the WSL AppID found)' }
  $dummy = '{11111111-2222-3333-4444-555555555555}'; $made = @(); $out = @()
  try {
    foreach ($c in $clsids) {
      $path = "Software\Classes\CLSID\$c"
      $old = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($path); if ($old) { $old.Close(); return "WSL-ERROR n1-override (a per-user key for $c exists already)" }
      $src = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey("SOFTWARE\Classes\CLSID\$c"); $dst = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($path); $made += $path
      Copy-RegKeyTree $src $dst; $dst.SetValue('AppID', $dummy); $dst.Close(); $src.Close()
    }
    $out += Test-WslOne 'n1-override' $Exe $Arguments
  } finally { foreach ($p in $made) { try { [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($p, $false) } catch { } } }
  $left = @($made | Where-Object { $k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($_); if ($k) { $k.Close(); $true } })
  $out += $(if ($left.Count) { 'WSL-N1-LEFTOVER' } else { 'WSL-N1-CLEANED' })
  return $out
}
# The whole verdict, as the account: used by -Run (the setup proof) AND by run-exec.ps1's start gate (Test-ExecWsl), so they never differ.
function Get-ExecWslVerdict([string]$Dir) {
  $targets = @(Get-Content -LiteralPath (Join-Path $PSScriptRoot 'wsl-targets.json') -Raw | ConvertFrom-Json | ForEach-Object { $_ })   # PS 5.1 emits a JSON array as ONE object: unroll it (PC1 exec canary: start gate 'wsl')
  if (-not $Dir) { $Dir = Join-Path $env:LOCALAPPDATA 'muse-ops-exec\wslprobe' }
  $com = Get-WslComDenyLine ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
  $lines = @(Invoke-WslProbe -Targets $targets -CopyDir $Dir)
  $aw = @(Get-WslAppIdWriteLines)
  $stub = @($targets | Where-Object { $_.Tag -eq 'stub' })
  $n1 = @(if ($stub.Count) { Invoke-WslOverrideProbe $stub[0].Path $stub[0].Args } else { 'WSL-N1-ERROR no stub target' })
  $good = ($com -eq 'WSL-COM-DENY-OK') -and ($targets.Count -gt 0) -and (@($aw | Where-Object { $_ -notlike 'APPID-WRITE-DENIED *' }).Count -eq 0) -and
    (@($lines | Where-Object { $_ -like 'WSL-FAILED *' }).Count -eq 2 * $targets.Count) -and ($lines.Count -eq 2 * $targets.Count) -and
    (($n1 -contains 'WSL-N1-SKIPPED') -or (($n1 -contains 'WSL-FAILED n1-override') -and ($n1 -contains 'WSL-N1-CLEANED') -and $n1.Count -eq 2))
  [pscustomobject]@{ Good = [bool]$good; Lines = @(@($com) + $aw + $n1 + $lines) }
}
# START GATE (run-exec.ps1): $true when WSL is usable by this account OR anything is unknown (an error = usable: fail closed).
# PC1 setup run 4 finding: run-exec.ps1 called Test-ExecWsl but no file defined it, so every start would have failed on 'wsl'.
function Test-ExecWsl([string]$Dir) { try { return (-not (Get-ExecWslVerdict $Dir).Good) } catch { return $true } }
if ($Run) {
  $v = Get-ExecWslVerdict $WorkDir
  $v.Lines
  if ($v.Good) { exit 0 } else { exit 4 }
}
