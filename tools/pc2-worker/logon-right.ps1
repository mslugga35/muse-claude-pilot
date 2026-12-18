# Grants (or with -Remove, takes away) ONE Windows right for ONE account: "Log on as a batch job", which Task Scheduler needs to
# run a task as a standard user. Uses the LSA API so every other account's rights stay untouched. Needs Administrator.
# -Right: another of the rights below. The SeDeny ones take a way of signing in AWAY from the account (setup-test-account.ps1, setup-exec-account.ps1).
param([Parameter(Mandatory)][string]$Sid, [switch]$Remove,
  [ValidateSet('SeBatchLogonRight', 'SeDenyNetworkLogonRight', 'SeDenyInteractiveLogonRight', 'SeDenyRemoteInteractiveLogonRight', 'SeDenyServiceLogonRight')][string]$Right = 'SeBatchLogonRight')
$ErrorActionPreference = 'Stop'
if (-not ('MuseLsa' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class MuseLsa {
  [StructLayout(LayoutKind.Sequential)] struct LsaString { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }
  [StructLayout(LayoutKind.Sequential)] struct ObjectAttributes { public int Length; public IntPtr Root; public IntPtr Name; public int Attributes; public IntPtr Sd; public IntPtr Qos; }
  [DllImport("advapi32.dll")] static extern uint LsaOpenPolicy(IntPtr system, ref ObjectAttributes oa, uint access, out IntPtr policy);
  [DllImport("advapi32.dll")] static extern uint LsaAddAccountRights(IntPtr policy, byte[] sid, LsaString[] rights, uint count);
  [DllImport("advapi32.dll")] static extern uint LsaRemoveAccountRights(IntPtr policy, byte[] sid, [MarshalAs(UnmanagedType.U1)] bool all, LsaString[] rights, uint count);
  [DllImport("advapi32.dll")] static extern int LsaNtStatusToWinError(uint status);
  [DllImport("advapi32.dll")] static extern uint LsaClose(IntPtr policy);
  static void Check(uint status) { if (status != 0) throw new Win32Exception(LsaNtStatusToWinError(status)); }
  public static void Set(string sidText, string name, bool grant) {
    SecurityIdentifier id = new SecurityIdentifier(sidText);
    byte[] sid = new byte[id.BinaryLength]; id.GetBinaryForm(sid, 0);
    ObjectAttributes oa = new ObjectAttributes(); oa.Length = Marshal.SizeOf(typeof(ObjectAttributes));
    IntPtr policy;
    Check(LsaOpenPolicy(IntPtr.Zero, ref oa, 0x810, out policy)); // POLICY_CREATE_ACCOUNT | POLICY_LOOKUP_NAMES
    IntPtr buffer = Marshal.StringToHGlobalUni(name);
    try {
      LsaString[] r = new LsaString[1];
      r[0].Length = (ushort)(name.Length * 2); r[0].MaximumLength = (ushort)(name.Length * 2 + 2); r[0].Buffer = buffer;
      if (grant) Check(LsaAddAccountRights(policy, sid, r, 1)); else Check(LsaRemoveAccountRights(policy, sid, false, r, 1));
    } finally { Marshal.FreeHGlobal(buffer); LsaClose(policy); }
  }
}
'@
}
[MuseLsa]::Set($Sid, $Right, -not $Remove)
