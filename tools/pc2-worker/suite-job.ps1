# Runs one program inside a Windows job object, for suite-runner.js. When this script ends, however it ends, Windows ends everything the
# program started, also what it detached on purpose (measured 2026-12-13: a detached process survived a search by owner).
# The job also caps memory and the number of processes, so a project cannot take the PC down.
#   powershell -File suite-job.ps1 <program> <arguments...>
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class MuseJob {
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long a, b; public uint flags; public UIntPtr c, d; public uint active; public UIntPtr e; public uint f, g; }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct Ext { public Basic basic; public Io io; public UIntPtr procMem, jobMem, peakProc, peakJob; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr a, IntPtr n);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr j, int c, ref Ext i, int n);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  public static void Enter(uint processes, ulong bytes) {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero); if (job == IntPtr.Zero) throw new Win32Exception();
    Ext x = new Ext(); x.basic.flags = 0x2000 | 0x200 | 0x8; x.basic.active = processes; x.jobMem = new UIntPtr(bytes); // end with the job, memory, count
    if (!SetInformationJobObject(job, 9, ref x, Marshal.SizeOf(typeof(Ext)))) throw new Win32Exception();
    if (!AssignProcessToJobObject(job, GetCurrentProcess())) throw new Win32Exception();
  }
}
'@
[MuseJob]::Enter(150, 3GB)
$ErrorActionPreference = 'Continue'
$rest = @($args | Select-Object -Skip 1)
& $args[0] @rest
if ($null -eq $LASTEXITCODE) { exit 1 } # the program never started
exit $LASTEXITCODE
