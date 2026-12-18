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
  return , $t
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
  return "WSL-STARTED-NONZERO $Tag (exit $($p.ExitCode))"
}
# $Targets: objects with Tag, Path, Args. Returns the verdict lines.
function Invoke-WslProbe([Parameter(Mandatory)][object[]]$Targets, [Parameter(Mandatory)][string]$CopyDir) {
  New-Item -ItemType Directory -Force -Path $CopyDir | Out-Null
  foreach ($t in $Targets) {
    Test-WslOne $t.Tag $t.Path $t.Args
    $c = Join-Path $CopyDir "$($t.Tag)-copy.exe"
    try { Copy-Item -LiteralPath $t.Path -Destination $c -Force -ErrorAction Stop }
    catch { if ((Get-ProbeInnerException $_.Exception) -is [UnauthorizedAccessException]) { "WSL-FAILED $($t.Tag)-copy" } else { "WSL-ERROR $($t.Tag)-copy (copy failed)" }; continue }
    Test-WslOne "$($t.Tag)-copy" $c $t.Args
    Remove-Item -LiteralPath $c -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $CopyDir -Force -ErrorAction SilentlyContinue
}
if ($Run) {
  $targets = @(Get-Content -LiteralPath (Join-Path $PSScriptRoot 'wsl-targets.json') -Raw | ConvertFrom-Json)
  $dir = if ($WorkDir) { $WorkDir } else { Join-Path $env:LOCALAPPDATA 'muse-ops-exec\wslprobe' }
  $com = Get-WslComDenyLine ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
  $lines = @(Invoke-WslProbe -Targets $targets -CopyDir $dir)
  $com; $lines
  if ($com -eq 'WSL-COM-DENY-OK' -and $targets.Count -and @($lines | Where-Object { $_ -like 'WSL-FAILED *' }).Count -eq 2 * $targets.Count -and $lines.Count -eq 2 * $targets.Count) { exit 0 } else { exit 4 }
}
