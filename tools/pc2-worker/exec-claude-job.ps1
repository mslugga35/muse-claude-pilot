# Starts ONE program inside its OWN Windows job object, for exec-runner.js (P0-1218 B4b, review H3).
#   powershell -NoProfile -File exec-claude-job.ps1 -Exe <program> -ArgsFile <json> -Cwd <folder>
# The job ends everything it holds when its last handle closes (kill on close), and this script holds the only handle. So when exec-runner.js
# kills THIS process (taskkill /T /F) on a timeout, Windows also ends what the program detached on purpose. Memory and process caps as in suite-job.ps1.
# The arguments come from a JSON file ({"args":[...]}) and are quoted here, because Windows PowerShell 5.1 mangles quotes passed to a program.
# stdout/stderr are inherited, so the caller's pipe reads the program's output directly. The environment is inherited from the caller (it holds
# the token only in that process tree); nothing here prints it.
param([Parameter(Mandatory)][string]$Exe, [Parameter(Mandatory)][string]$ArgsFile, [Parameter(Mandatory)][string]$Cwd)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class MuseExecJob {
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long a, b; public uint flags; public UIntPtr c, d; public uint active; public UIntPtr e; public uint f, g; }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct Ext { public Basic basic; public Io io; public UIntPtr procMem, jobMem, peakProc, peakJob; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr a, IntPtr n);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr j, int c, ref Ext i, int n);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  public static void Enter(uint processes, ulong bytes) {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero); if (job == IntPtr.Zero) throw new Win32Exception();
    Ext x = new Ext(); x.basic.flags = 0x2000 | 0x200 | 0x8; x.basic.active = processes; x.jobMem = new UIntPtr(bytes); // kill on close, memory, count
    if (!SetInformationJobObject(job, 9, ref x, Marshal.SizeOf(typeof(Ext)))) throw new Win32Exception();
    if (!AssignProcessToJobObject(job, GetCurrentProcess())) throw new Win32Exception();
  }
}
'@
[MuseExecJob]::Enter(150, 3GB)
function Quote([string]$s) {
  if ($s -eq '') { return '""' }
  if ($s -notmatch '[\s"]') { return $s }
  $s = [regex]::Replace($s, '(\\*)"', '$1$1\"')
  $s = [regex]::Replace($s, '(\\+)$', '$1$1')
  return '"' + $s + '"'
}
$list = @((Get-Content -Raw -Encoding UTF8 -LiteralPath $ArgsFile | ConvertFrom-Json).args)
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $Exe
$psi.Arguments = (@($list | ForEach-Object { Quote ([string]$_) })) -join ' '
$psi.WorkingDirectory = $Cwd
$psi.UseShellExecute = $false
$p = [System.Diagnostics.Process]::Start($psi)
$p.WaitForExit()
exit $p.ExitCode
