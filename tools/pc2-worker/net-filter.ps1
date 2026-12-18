# Windows Filtering Platform filters for ONE account: no connection to this PC's own services, the home network or the VPN.
# Why not Windows Firewall rules: they do not filter traffic that stays on the PC (measured 2026-12-13 on PC1: a block-all outbound
# rule stopped the internet but not 127.0.0.1, ::1 or the PC's own addresses). These filters sit one level below and do.
# A window of local ports (default 8900-8999) stays open so a project's tests can talk to their own web server (suite-ports.cjs puts it
# there). Windows never hands these ports out by itself (dynamic range starts at 10000) and the runner refuses to start while anything
# else listens on them. Nothing outside this PC can connect to a server the account starts.
# The account keeps the public IPv4 internet (package downloads), except: mail ports (SMTP 25, 465, 587, 2525) and an optional list of
# extra IPv4 addresses/CIDRs from a local JSON file (-BlockFile; the owner's own public IPs live there, never in this repo).
# All IPv6 is blocked. Needs Administrator. Persistent = survives restarts.
#
# PER ACCOUNT (review finding H1): every filter key and the sublayer key are derived from the account's SID (UUID v5), so two accounts
# (the test account museops-<pc>t, the execution account museops-<pc>x) never share, replace or clear each other's filters.
# The old fixed-GUID filters (one shared set) are only touched by -RemoveLegacy.
#
# Use from another script WITHOUT running anything:  & (Join-Path $PSScriptRoot 'net-filter.ps1')   (defines [MuseNet]; call operator, so
# this file's parameters never overwrite the caller's variables)  or  . .\net-filter.ps1  (also defines the functions below).
# Direct use (Administrator, Windows PowerShell 5.1), exactly one mode:
#   -Status -Account <name|SID>                 read-only: that account's filters (count + kinds), changes nothing
#   -Install -Account <name|SID> [-TestPortLow n -TestPortHigh n] [-SmtpPorts 25,465,587,2525] [-BlockFile <json>]
#   -Remove  -Account <name|SID>                removes only that account's filters
#   -RemoveLegacy                               removes the OLD shared fixed-GUID filters (explicit; affects no per-account filter)
# -BlockFile: a JSON array of strings, or {"block": [...]}; each "a.b.c.d" or "a.b.c.d/n" (n 8-32).
param(
  [string]$Account, [switch]$Status, [switch]$Install, [switch]$Remove, [switch]$RemoveLegacy,
  [int]$TestPortLow = 8900, [int]$TestPortHigh = 8999, [int[]]$SmtpPorts = @(25, 465, 587, 2525), [string]$BlockFile
)
if (-not ('MuseNet' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
public static class MuseNet {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Disp { public string name; public string desc; }
  [StructLayout(LayoutKind.Sequential)] struct Blob { public uint size; public IntPtr data; }
  [StructLayout(LayoutKind.Sequential)] struct Session { public Guid key; public Disp d; public uint flags; public uint wait; public uint pid; public IntPtr sid; public IntPtr user; public int kernel; }
  [StructLayout(LayoutKind.Sequential)] struct SubLayer { public Guid key; public Disp d; public uint flags; public IntPtr provider; public Blob data; public ushort weight; }
  [StructLayout(LayoutKind.Sequential)] struct Value { public uint type; public IntPtr v; }
  [StructLayout(LayoutKind.Sequential)] struct Cond { public Guid field; public uint match; public Value value; }
  [StructLayout(LayoutKind.Sequential)] struct ActionT { public uint type; public Guid g; }
  [StructLayout(LayoutKind.Sequential)] struct Filter { public Guid key; public Disp d; public uint flags; public IntPtr provider; public Blob data; public Guid layer; public Guid sub; public Value weight; public uint n; public IntPtr conds; public ActionT action; public ulong ctx0; public ulong ctx1; public IntPtr reserved; public ulong id; public Value eff; }
  [StructLayout(LayoutKind.Sequential)] struct V4Mask { public uint addr; public uint mask; }
  [StructLayout(LayoutKind.Sequential)] struct Range { public Value low; public Value high; }
  [DllImport("fwpuclnt.dll", CharSet = CharSet.Unicode)] static extern uint FwpmEngineOpen0(string s, uint auth, IntPtr id, ref Session ses, out IntPtr e);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmEngineClose0(IntPtr e);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmTransactionBegin0(IntPtr e, uint f);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmTransactionCommit0(IntPtr e);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmTransactionAbort0(IntPtr e);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmSubLayerAdd0(IntPtr e, ref SubLayer s, IntPtr sd);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmSubLayerDeleteByKey0(IntPtr e, ref Guid k);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmFilterAdd0(IntPtr e, ref Filter f, IntPtr sd, out ulong id);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmFilterDeleteByKey0(IntPtr e, ref Guid k);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmFilterGetByKey0(IntPtr e, ref Guid k, out IntPtr f);
  [DllImport("fwpuclnt.dll")] static extern void FwpmFreeMemory0(ref IntPtr p);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string s, uint rev, out IntPtr sd, out uint size);
  static readonly Guid LayerV4 = new Guid("c38d57d1-05a7-4c33-904f-7fbceee60e82"), LayerV6 = new Guid("4a72393b-319f-44bc-84c3-ba54dcb3b6b4");
  static readonly Guid CondUser = new Guid("af043a0a-b34d-4f86-979c-c90371af6e66"), InV4 = new Guid("e1cd9fe7-f4b5-4273-96c0-592e487b8650"), InV6 = new Guid("a3b42c97-9f04-4672-b87e-cee9c483257f");
  static readonly Guid CondFlags = new Guid("632ce23b-5167-435c-86d7-e903684aa80c"), CondRemote = new Guid("b235ae9a-1d64-49b8-a44c-5ff3d9095045"), CondPort = new Guid("c35a604d-d22b-4e1a-91b4-68f674ee674b");
  // UUID v5 namespace for the per-account keys. It is a namespace, not a filter key: no filter or sublayer ever carries it.
  static readonly Guid KeyNamespace = new Guid("6d757365-6f70-7300-6e65-74666c740001");
  // This PC, private networks, the VPN range (100.64/10), link-local, multicast and broadcast.
  static readonly string[] Nets = { "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "224.0.0.0/3" };
  static readonly int[] SmtpAll = { 25, 465, 587, 2525 };
  public static int[] SmtpDefault { get { return (int[])SmtpAll.Clone(); } }
  // Filter index bands (a key is derived from SID + index; Status reads the kind from the index). 64 indexes are cleared per account.
  const int IxPermit = 0, IxInbound = 2, IxV6 = 4, IxLocal = 5, IxNets = 6, IxSmtp = 14, IxList = 15, IxMax = 64;
  public static int MaxListed { get { return IxMax - IxList; } }

  // ---- pure functions (no Windows calls): key derivation, address parsing, the plan ----
  static void Swap(byte[] b, int x, int y) { byte t = b[x]; b[x] = b[y]; b[y] = t; }
  static Guid V5(Guid ns, string name) {
    byte[] nb = ns.ToByteArray(); Swap(nb, 0, 3); Swap(nb, 1, 2); Swap(nb, 4, 5); Swap(nb, 6, 7); // .NET stores the first three fields little-endian; RFC 4122 hashes big-endian
    byte[] data = Encoding.UTF8.GetBytes(name); byte[] all = new byte[16 + data.Length];
    Array.Copy(nb, 0, all, 0, 16); Array.Copy(data, 0, all, 16, data.Length);
    byte[] h; using (SHA1 sha = SHA1.Create()) { h = sha.ComputeHash(all); }
    byte[] g = new byte[16]; Array.Copy(h, g, 16);
    g[6] = (byte)((g[6] & 0x0f) | 0x50); g[8] = (byte)((g[8] & 0x3f) | 0x80);
    Swap(g, 0, 3); Swap(g, 1, 2); Swap(g, 4, 5); Swap(g, 6, 7);
    return new Guid(g);
  }
  public static string CheckSid(string sid) {
    string s = (sid ?? "").Trim().ToUpperInvariant();
    if (!Regex.IsMatch(s, @"^S-1-\d+(-\d+)+$")) throw new ArgumentException("not a SID: " + sid);
    return s;
  }
  /// The key of filter number i of this account: UUID v5 over "SID|filter|i".
  public static Guid KeyFor(string sid, int i) { if (i < 0 || i >= IxMax) throw new ArgumentOutOfRangeException("i"); return V5(KeyNamespace, CheckSid(sid) + "|filter|" + i); }
  /// The sublayer key of this account: UUID v5 over "SID|sublayer".
  public static Guid SubFor(string sid) { return V5(KeyNamespace, CheckSid(sid) + "|sublayer"); }
  /// "a.b.c.d" or "a.b.c.d/n" (n 8-32) to "a.b.c.d/n" with the host bits cleared.
  public static string ParseNet(string text) {
    Match m = Regex.Match((text ?? "").Trim(), @"^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:/(\d{1,2}))?$");
    if (!m.Success) throw new ArgumentException("not an IPv4 address or CIDR: " + text);
    uint a = 0; for (int k = 1; k <= 4; k++) { int o = int.Parse(m.Groups[k].Value); if (o > 255) throw new ArgumentException("octet over 255: " + text); a = (a << 8) | (uint)o; }
    int p = m.Groups[5].Success ? int.Parse(m.Groups[5].Value) : 32;
    if (p < 8 || p > 32) throw new ArgumentException("prefix must be 8-32: " + text);
    a &= 0xffffffffu << (32 - p);
    return (a >> 24) + "." + ((a >> 16) & 255) + "." + ((a >> 8) & 255) + "." + (a & 255) + "/" + p;
  }
  public class Item {
    public int Index; public string Kind; public string Layer; public bool Permit; public int Flags; // Flags: 0 none, 1 loopback-only, 2 not loopback
    public int PortLo, PortHi; public int[] Ports; public string Net;
    public string Describe() {
      string s = Index + "|" + Kind + "|" + Layer + "|" + (Permit ? "permit" : "block");
      if (PortHi > 0) s += "|ports " + PortLo + "-" + PortHi;
      if (Ports != null) s += "|ports " + string.Join(",", Array.ConvertAll(Ports, delegate (int x) { return x.ToString(); }));
      if (Net != null) s += "|net " + Net;
      return s;
    }
  }
  static Item It(int i, string kind, string layer, bool permit, int flags) { Item t = new Item(); t.Index = i; t.Kind = kind; t.Layer = layer; t.Permit = permit; t.Flags = flags; return t; }
  /// Everything one account gets, in order. lo-hi: local ports its tests may use. smtp: mail ports to block (null = the default four).
  public static List<Item> Plan(int lo, int hi, int[] smtp, string[] listed) {
    if (lo < 1024 || hi > 65535 || lo > hi) throw new ArgumentException("test port window must be inside 1024-65535, low <= high");
    if (smtp == null) smtp = SmtpAll;
    foreach (int sp in smtp) if (sp < 1 || sp > 65535) throw new ArgumentException("bad SMTP port " + sp);
    List<Item> l = new List<Item>();
    Item a = It(IxPermit, "permit-test-ports", "connect4", true, 1); a.PortLo = lo; a.PortHi = hi; l.Add(a);
    Item b = It(IxPermit + 1, "permit-test-ports", "connect6", true, 1); b.PortLo = lo; b.PortHi = hi; l.Add(b);
    l.Add(It(IxInbound, "block-inbound", "accept4", false, 2));
    l.Add(It(IxInbound + 1, "block-inbound", "accept6", false, 2));
    l.Add(It(IxV6, "block-ipv6", "connect6", false, 0));
    l.Add(It(IxLocal, "block-local", "connect4", false, 1)); // any connection that stays on this PC
    for (int k = 0; k < Nets.Length; k++) { Item n = It(IxNets + k, "block-private-net", "connect4", false, 0); n.Net = ParseNetAny(Nets[k]); l.Add(n); }
    if (smtp.Length > 0) { Item s = It(IxSmtp, "block-smtp", "connect4", false, 0); s.Ports = (int[])smtp.Clone(); l.Add(s); }
    if (listed != null) {
      List<string> seen = new List<string>();
      foreach (string raw in listed) { string n = ParseNet(raw); if (!seen.Contains(n)) seen.Add(n); }
      if (seen.Count > MaxListed) throw new ArgumentException("at most " + MaxListed + " blocked addresses");
      for (int k = 0; k < seen.Count; k++) { Item n = It(IxList + k, "block-listed-ip", "connect4", false, 0); n.Net = seen[k]; l.Add(n); }
    }
    return l;
  }
  static string ParseNetAny(string cidr) { return cidr; } // the built-in list may use prefixes below 8
  public static int DefaultCount { get { return Plan(8900, 8999, null, null).Count; } }
  public static string KindOf(int i) {
    if (i < IxInbound) return "permit-test-ports"; if (i < IxV6) return "block-inbound"; if (i == IxV6) return "block-ipv6"; if (i == IxLocal) return "block-local";
    if (i < IxSmtp) return "block-private-net"; if (i == IxSmtp) return "block-smtp"; return "block-listed-ip";
  }

  // ---- Windows calls ----
  static Cond Who(string sid) {
    IntPtr sd; uint n; if (!ConvertStringSecurityDescriptorToSecurityDescriptorW("O:LSG:LSD:(A;;CC;;;" + sid + ")", 1, out sd, out n)) throw new Win32Exception();
    Blob b = new Blob(); b.size = n; b.data = sd; return C(CondUser, 0, 14, Put(b));
  }
  static Cond Net(string net) {
    string[] p = net.Split('/'); string[] o = p[0].Split('.'); V4Mask m = new V4Mask();
    m.addr = (uint.Parse(o[0]) << 24) | (uint.Parse(o[1]) << 16) | (uint.Parse(o[2]) << 8) | uint.Parse(o[3]); m.mask = 0xffffffffu << (32 - int.Parse(p[1]));
    return C(CondRemote, 0, 256, Put(m));
  }
  static void Ok(uint r, string what) { if (r != 0) throw new Win32Exception(unchecked((int)r), what + " failed, code 0x" + r.ToString("x8")); }
  static IntPtr Put<T>(T v) { IntPtr p = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(T))); Marshal.StructureToPtr(v, p, false); return p; }
  static Cond C(Guid f, uint m, uint t, IntPtr v) { Cond c = new Cond(); c.field = f; c.match = m; c.value.type = t; c.value.v = v; return c; }
  static Guid LayerOf(string l) {
    switch (l) { case "connect4": return LayerV4; case "connect6": return LayerV6; case "accept4": return InV4; case "accept6": return InV6; }
    throw new ArgumentException("layer " + l);
  }
  static void Add(IntPtr e, string sid, Guid sub, Cond who, Item t) {
    List<Cond> cs = new List<Cond>(); cs.Add(who);
    if (t.Flags == 1) cs.Add(C(CondFlags, 6, 3, new IntPtr(1))); else if (t.Flags == 2) cs.Add(C(CondFlags, 8, 3, new IntPtr(1)));
    if (t.PortHi > 0) { Range r = new Range(); r.low.type = 2; r.low.v = new IntPtr(t.PortLo); r.high.type = 2; r.high.v = new IntPtr(t.PortHi); cs.Add(C(CondPort, 5, 258, Put(r))); }
    if (t.Ports != null) foreach (int p in t.Ports) cs.Add(C(CondPort, 0, 2, new IntPtr(p))); // same field several times = any of them
    if (t.Net != null) cs.Add(Net(t.Net));
    int n = Marshal.SizeOf(typeof(Cond)); IntPtr arr = Marshal.AllocHGlobal(n * cs.Count);
    for (int k = 0; k < cs.Count; k++) Marshal.StructureToPtr(cs[k], new IntPtr(arr.ToInt64() + k * n), false);
    Filter f = new Filter(); f.key = KeyFor(sid, t.Index); f.d.name = "MuseOps account " + sid.Substring(sid.Length - 6) + " " + t.Kind + " " + t.Index; f.flags = 1u; f.layer = LayerOf(t.Layer); f.sub = sub;
    f.n = (uint)cs.Count; f.conds = arr; f.action.type = t.Permit ? 0x1002u : 0x1001u; f.weight.type = 1; f.weight.v = new IntPtr(t.Permit ? 15 : 1); // the permit is looked at first
    ulong id; Ok(FwpmFilterAdd0(e, ref f, IntPtr.Zero, out id), "filter " + t.Index);
  }
  static IntPtr Open() { Session s = new Session(); s.wait = 15000; IntPtr e; Ok(FwpmEngineOpen0(null, 10, IntPtr.Zero, ref s, out e), "open"); return e; }
  // Deletes THIS account's filters and sublayer, nobody else's: every key comes from this SID.
  static void Clear(IntPtr e, string sid) {
    for (int i = 0; i < IxMax; i++) { Guid k = KeyFor(sid, i); uint r = FwpmFilterDeleteByKey0(e, ref k); if (r != 0 && r != 0x80320003) Ok(r, "delete filter " + i); }
    Guid sk = SubFor(sid); uint q = FwpmSubLayerDeleteByKey0(e, ref sk); if (q != 0 && q != 0x80320007) Ok(q, "delete sublayer");
  }
  static void InTransaction(Action<IntPtr> work) {
    IntPtr e = Open(); bool open = false;
    try { Ok(FwpmTransactionBegin0(e, 0), "begin"); open = true; work(e); Ok(FwpmTransactionCommit0(e), "commit"); open = false; }
    finally { if (open) FwpmTransactionAbort0(e); FwpmEngineClose0(e); } // a failure leaves the old filters in place
  }
  public static void Install(string sid) { Install(sid, 8900, 8999, null, null); }
  // Replaces this account's filters in one transaction.
  public static void Install(string sid, int lo, int hi, int[] smtp, string[] listed) {
    string s = CheckSid(sid); List<Item> plan = Plan(lo, hi, smtp, listed); Guid sub = SubFor(s);
    InTransaction(delegate (IntPtr e) {
      Cond who = Who(s); Clear(e, s);
      SubLayer sl = new SubLayer(); sl.key = sub; sl.d.name = "MuseOps account " + s.Substring(s.Length - 6); sl.flags = 1u; sl.weight = 0xffff; Ok(FwpmSubLayerAdd0(e, ref sl, IntPtr.Zero), "sublayer");
      foreach (Item t in plan) Add(e, s, sub, who, t);
    });
  }
  public static void Remove(string sid) { string s = CheckSid(sid); InTransaction(delegate (IntPtr e) { Clear(e, s); }); }
  /// How many of this account's filters exist (compare with DefaultCount or Plan(...).Count).
  public static int Installed(string sid) { return Status(sid).Length; }
  /// Read-only: "index:kind" for each filter of this account that exists.
  public static string[] Status(string sid) {
    string s = CheckSid(sid); IntPtr e = Open(); List<string> l = new List<string>();
    try { for (int i = 0; i < IxMax; i++) { Guid k = KeyFor(s, i); IntPtr f; if (FwpmFilterGetByKey0(e, ref k, out f) == 0) { l.Add(i + ":" + KindOf(i)); FwpmFreeMemory0(ref f); } } } finally { FwpmEngineClose0(e); }
    return l.ToArray();
  }

  // ---- the OLD shared filters (fixed keys, one set for every account). Only the explicit -RemoveLegacy path touches them. ----
  static Guid LegacyKey(int i) { return new Guid("6d757365-6f70-7300-7465-7374000001" + i.ToString("x2")); }
  static readonly Guid LegacySub = new Guid("6d757365-6f70-7300-7465-737400000001");
  /// Read-only: how many old fixed-key filters exist.
  public static int LegacyInstalled() {
    IntPtr e = Open(); int n = 0;
    try { for (int i = 0; i < IxMax; i++) { Guid k = LegacyKey(i); IntPtr f; if (FwpmFilterGetByKey0(e, ref k, out f) == 0) { n++; FwpmFreeMemory0(ref f); } } } finally { FwpmEngineClose0(e); }
    return n;
  }
  public static void RemoveLegacy() {
    InTransaction(delegate (IntPtr e) {
      for (int i = 0; i < IxMax; i++) { Guid k = LegacyKey(i); uint r = FwpmFilterDeleteByKey0(e, ref k); if (r != 0 && r != 0x80320003) Ok(r, "delete old filter " + i); }
      Guid sk = LegacySub; uint q = FwpmSubLayerDeleteByKey0(e, ref sk); if (q != 0 && q != 0x80320007) Ok(q, "delete old sublayer");
    });
  }
}
'@
}

# ---- PowerShell side: small helpers (pure, except where named) ----
function Get-MuseNetKey([Parameter(Mandatory)][string]$Sid, [int]$Index = -1) { if ($Index -lt 0) { [MuseNet]::SubFor($Sid) } else { [MuseNet]::KeyFor($Sid, $Index) } }
function Get-MuseNetBlockList([Parameter(Mandatory)][string]$Path) {
  $j = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
  $items = if ($j -is [array]) { $j } elseif ($j.PSObject.Properties['block']) { $j.block } else { throw 'BlockFile: expected a JSON array or {"block": [...]}' }
  @($items | ForEach-Object { [MuseNet]::ParseNet("$_") } | Select-Object -Unique) # validates every entry
}
function Resolve-MuseNetSid([Parameter(Mandatory)][string]$Name) {
  if ($Name -match '^S-1-') { return [MuseNet]::CheckSid($Name) }
  (New-Object Security.Principal.NTAccount($Name)).Translate([Security.Principal.SecurityIdentifier]).Value
}

# ---- direct use: only when a mode switch is given. Loading the file (. or &) without one changes nothing. ----
if ($Status -or $Install -or $Remove -or $RemoveLegacy) {
  $ErrorActionPreference = 'Stop'
  if (@($Status, $Install, $Remove, $RemoveLegacy | Where-Object { $_ }).Count -ne 1) { throw 'Give exactly one of -Status, -Install, -Remove, -RemoveLegacy.' }
  if ($RemoveLegacy) {
    [MuseNet]::RemoveLegacy(); Write-Host "Old shared filters removed. Left: $([MuseNet]::LegacyInstalled())"
  } else {
    if (-not $Account) { throw '-Account <name or SID> is required.' }
    $sid = Resolve-MuseNetSid $Account
    if ($Status) {
      $k = @([MuseNet]::Status($sid)); Write-Host "Account $Account ($sid): $($k.Count) filters (a full default set is $([MuseNet]::DefaultCount))"
      $k | ForEach-Object { $_.Split(':')[1] } | Group-Object | Sort-Object Name | ForEach-Object { Write-Host "  $($_.Name): $($_.Count)" }
      Write-Host "Old shared fixed-key filters present: $([MuseNet]::LegacyInstalled()) (remove with -RemoveLegacy)"
    } elseif ($Install) {
      $list = if ($BlockFile) { Get-MuseNetBlockList $BlockFile } else { $null }
      [MuseNet]::Install($sid, $TestPortLow, $TestPortHigh, $SmtpPorts, [string[]]$list)
      Write-Host "Installed $([MuseNet]::Installed($sid)) filters for $Account (test ports $TestPortLow-$TestPortHigh, SMTP blocked: $($SmtpPorts -join ','), listed addresses: $(@($list).Count))"
    } else {
      [MuseNet]::Remove($sid); Write-Host "Removed the filters of $Account only."
    }
  }
}
