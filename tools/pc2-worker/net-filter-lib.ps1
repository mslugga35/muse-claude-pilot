# Library for net-filter.ps1: the [MuseNet] type (Windows Filtering Platform) and small helpers. NO parameters, runs nothing:
# dot-source it (. net-filter-lib.ps1) from other scripts. (net-filter.ps1 itself has parameters: invoke it, never dot-source it.)
# See net-filter.ps1 for what the filters do. Review notes: H1 per-account keys + Verify, M3 window checks, M4 fixed SMTP floor,
# L1/L2 SID checks, L3 block-file ACL, L4 reserved ranges.
if (-not ('MuseNet' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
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
  [DllImport("fwpuclnt.dll")] static extern uint FwpmSubLayerGetByKey0(IntPtr e, ref Guid k, out IntPtr s);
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
  // This PC, private networks, the VPN range (100.64/10), link-local, multicast and broadcast, and the reserved/documentation ranges (L4).
  static readonly string[] Nets = { "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "224.0.0.0/3",
    "192.0.0.0/24", "192.0.2.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "192.88.99.0/24" };
  // Mail ports: always blocked (M4). A caller can only ADD ports to this floor.
  static readonly int[] SmtpAll = { 25, 465, 587, 2525 };
  public static int[] SmtpDefault { get { return (int[])SmtpAll.Clone(); } }
  public const int MaxWindow = 128;
  // Filter index bands (a key is derived from SID + index; Status reads the kind from the index). 64 indexes are cleared per account.
  const int IxPermit = 0, IxInbound = 2, IxV6 = 4, IxLocal = 5, IxNets = 6, IxSmtp = 20, IxList = 21, IxMax = 64;
  public static int MaxListed { get { return IxMax - IxList; } }

  // ---- pure functions (no Windows filter calls): key derivation, address parsing, the plan, the checks ----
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
  /// Canonical form of an account SID (L2). Refuses everyone, authenticated users, interactive, SYSTEM, local/network service and the built-in groups (L1).
  public static string CheckSid(string sid) {
    string s = (sid ?? "").Trim().ToUpperInvariant();
    if (!Regex.IsMatch(s, @"^S-1-\d+(-\d+)+$")) throw new ArgumentException("not a SID: " + sid);
    string c; try { c = new SecurityIdentifier(s).Value; } catch (Exception ex) { throw new ArgumentException("not a SID: " + sid, ex); }
    if (c == "S-1-1-0" || c == "S-1-5-18" || c == "S-1-5-19" || c == "S-1-5-20" || c == "S-1-5-11" || c == "S-1-5-4" || c.StartsWith("S-1-5-32-")) throw new ArgumentException("not an account SID (well-known or built-in group): " + c);
    return c;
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
  /// Reads the output of "netsh int ipv4 show dynamicport tcp|udp": {start, count} (the first two numbers after a colon).
  public static int[] ParseDynamic(string text) {
    MatchCollection m = Regex.Matches(text ?? "", @":\s*(\d+)");
    if (m.Count < 2) throw new ArgumentException("cannot read the dynamic port range");
    int start = int.Parse(m[0].Groups[1].Value), count = int.Parse(m[1].Groups[1].Value);
    if (start < 1 || count < 1 || start + count - 1 > 65535) throw new ArgumentException("implausible dynamic port range");
    return new int[] { start, count };
  }
  /// M3: span at most MaxWindow, inside 1024-65535, and clear of every dynamic range (flat pairs start,count; at least one pair is required).
  public static void CheckWindow(int lo, int hi, int[] dyn) {
    if (lo < 1024 || hi > 65535 || lo > hi) throw new ArgumentException("test port window must be inside 1024-65535, low <= high");
    if (hi - lo + 1 > MaxWindow) throw new ArgumentException("test port window is " + (hi - lo + 1) + " ports; at most " + MaxWindow);
    if (dyn == null || dyn.Length < 2 || dyn.Length % 2 != 0) throw new ArgumentException("the dynamic port range is unknown: refusing the window");
    for (int k = 0; k < dyn.Length; k += 2) { int s = dyn[k], e = dyn[k] + dyn[k + 1] - 1; if (lo <= e && hi >= s) throw new ArgumentException("test port window " + lo + "-" + hi + " overlaps the dynamic range " + s + "-" + e); }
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
  public static List<Item> Plan(int lo, int hi, int[] extraSmtp, string[] listed) { return Plan(lo, hi, extraSmtp, listed, false); }
  /// Everything one account gets, in order. lo-hi: local ports its tests may use. extraSmtp: ports ADDED to the fixed mail floor.
  /// requireList: refuse a null or empty listed-address set (the execution account always passes true).
  public static List<Item> Plan(int lo, int hi, int[] extraSmtp, string[] listed, bool requireList) {
    if (lo < 1024 || hi > 65535 || lo > hi) throw new ArgumentException("test port window must be inside 1024-65535, low <= high");
    if (hi - lo + 1 > MaxWindow) throw new ArgumentException("test port window is " + (hi - lo + 1) + " ports; at most " + MaxWindow);
    List<int> smtp = new List<int>(SmtpAll);
    if (extraSmtp != null) foreach (int sp in extraSmtp) { if (sp < 1 || sp > 65535) throw new ArgumentException("bad SMTP port " + sp); if (!smtp.Contains(sp)) smtp.Add(sp); }
    smtp.Sort();
    List<string> seen = new List<string>();
    if (listed != null) foreach (string raw in listed) { string n = ParseNet(raw); if (!seen.Contains(n)) seen.Add(n); }
    if (requireList && seen.Count == 0) throw new ArgumentException("a block list is required and it is missing or empty");
    if (seen.Count > MaxListed) throw new ArgumentException("at most " + MaxListed + " blocked addresses");
    List<Item> l = new List<Item>();
    Item a = It(IxPermit, "permit-test-ports", "connect4", true, 1); a.PortLo = lo; a.PortHi = hi; l.Add(a);
    Item b = It(IxPermit + 1, "permit-test-ports", "connect6", true, 1); b.PortLo = lo; b.PortHi = hi; l.Add(b);
    l.Add(It(IxInbound, "block-inbound", "accept4", false, 2));
    l.Add(It(IxInbound + 1, "block-inbound", "accept6", false, 2));
    l.Add(It(IxV6, "block-ipv6", "connect6", false, 0));
    l.Add(It(IxLocal, "block-local", "connect4", false, 1)); // any connection that stays on this PC
    for (int k = 0; k < Nets.Length; k++) { Item n = It(IxNets + k, "block-private-net", "connect4", false, 0); n.Net = Nets[k]; l.Add(n); }
    Item sm = It(IxSmtp, "block-smtp", "connect4", false, 0); sm.Ports = smtp.ToArray(); l.Add(sm);
    for (int k = 0; k < seen.Count; k++) { Item n = It(IxList + k, "block-listed-ip", "connect4", false, 0); n.Net = seen[k]; l.Add(n); }
    return l;
  }
  public static int DefaultCount { get { return Plan(8900, 8999, null, null).Count; } }
  public static string KindOf(int i) {
    if (i < IxInbound) return "permit-test-ports"; if (i < IxV6) return "block-inbound"; if (i == IxV6) return "block-ipv6"; if (i == IxLocal) return "block-local";
    if (i < IxSmtp) return "block-private-net"; if (i == IxSmtp) return "block-smtp"; return "block-listed-ip";
  }
  static Guid LayerOf(string l) {
    switch (l) { case "connect4": return LayerV4; case "connect6": return LayerV6; case "accept4": return InV4; case "accept6": return InV6; }
    throw new ArgumentException("layer " + l);
  }
  static int CondCount(Item t) { return 1 + (t.Flags != 0 ? 1 : 0) + (t.PortHi > 0 ? 1 : 0) + (t.Ports != null ? t.Ports.Length : 0) + (t.Net != null ? 1 : 0); }
  /// What a read-back filter looked like.
  public class Found { public int Index; public Guid Layer, Sub; public uint Action, NumConds; public long Weight; public string[] Conds; }
  /// H1: compares the plan with what Windows holds. Missing index, extra index, missing sublayer, and layer/sublayer/action/weight/condition count
  /// of every planned filter. Empty result = the account's filters are exactly the plan.
  public static string[] Diff(string sid, List<Item> plan, List<Found> found, bool subExists) {
    string s = CheckSid(sid); Guid sub = SubFor(s); List<string> p = new List<string>();
    if (!subExists) p.Add("sublayer missing");
    Dictionary<int, Found> have = new Dictionary<int, Found>(); foreach (Found f in found) have[f.Index] = f;
    Dictionary<int, Item> want = new Dictionary<int, Item>(); foreach (Item t in plan) want[t.Index] = t;
    foreach (Item t in plan) {
      Found f; if (!have.TryGetValue(t.Index, out f)) { p.Add("missing index " + t.Index + " (" + t.Kind + ")"); continue; }
      if (f.Layer != LayerOf(t.Layer)) p.Add("index " + t.Index + ": wrong layer");
      if (f.Sub != sub) p.Add("index " + t.Index + ": wrong sublayer");
      if (f.Action != (t.Permit ? 0x1002u : 0x1001u)) p.Add("index " + t.Index + ": wrong action");
      if (f.Weight != (t.Permit ? 15L : 1L)) p.Add("index " + t.Index + ": wrong weight " + f.Weight);
      if (f.NumConds != (uint)CondCount(t)) p.Add("index " + t.Index + ": " + f.NumConds + " conditions, expected " + CondCount(t));
      string[] ex = ExpectedConds(s, t); string[] fo = f.Conds == null ? new string[0] : (string[])f.Conds.Clone();
      Array.Sort(ex, StringComparer.Ordinal); Array.Sort(fo, StringComparer.Ordinal);
      if (string.Join("\n", ex) != string.Join("\n", fo)) p.Add("index " + t.Index + ": conditions differ (expected " + string.Join(" ; ", ex) + " / found " + string.Join(" ; ", fo) + ")");
    }
    foreach (Found f in found) if (!want.ContainsKey(f.Index)) p.Add("extra index " + f.Index + " (" + KindOf(f.Index) + ")");
    return p.ToArray();
  }
  /// M1: may the old shared filters be removed? ok / ok-force / ok-no-account / refuse.
  public static string LegacyDecision(string[] verifyProblems, bool accountExists, bool force) {
    if (!accountExists) return "ok-no-account"; // the SID in the old filters names nobody: they protect nothing
    if (verifyProblems == null || verifyProblems.Length == 0) return "ok";
    return force ? "ok-force" : "refuse";
  }
  /// The first account SID of a security descriptor's DACL (how a WFP user condition names its account).
  public static string SidFromSd(byte[] sd) {
    RawSecurityDescriptor r = new RawSecurityDescriptor(sd, 0);
    if (r.DiscretionaryAcl == null) return null;
    foreach (GenericAce ace in r.DiscretionaryAcl) { CommonAce c = ace as CommonAce; if (c != null) return c.SecurityIdentifier.Value; }
    return null;
  }

  static void NetParts(string net, out uint addr, out uint mask) {
    string[] p = net.Split('/'); string[] o = p[0].Split('.');
    addr = (uint.Parse(o[0]) << 24) | (uint.Parse(o[1]) << 16) | (uint.Parse(o[2]) << 8) | uint.Parse(o[3]); mask = 0xffffffffu << (32 - int.Parse(p[1]));
  }
  static string CV(Guid f, uint m, uint t, string v) { return f.ToString() + "|" + m + "|" + t + "|" + v; }
  /// H1/round 2: what each condition of this plan item must be, as "field|match|type|value" (value: sid, u32, u16, range, net as hex addr/mask).
  public static string[] ExpectedConds(string sid, Item t) {
    List<string> l = new List<string>();
    l.Add(CV(CondUser, 0, 14, "sid:" + CheckSid(sid)));
    if (t.Flags == 1) l.Add(CV(CondFlags, 6, 3, "u32:1")); else if (t.Flags == 2) l.Add(CV(CondFlags, 8, 3, "u32:1"));
    if (t.PortHi > 0) l.Add(CV(CondPort, 5, 258, "range:" + t.PortLo + "-" + t.PortHi));
    if (t.Ports != null) foreach (int p in t.Ports) l.Add(CV(CondPort, 0, 2, "u16:" + p));
    if (t.Net != null) { uint a, m; NetParts(t.Net, out a, out m); l.Add(CV(CondRemote, 0, 256, "net:" + a.ToString("x8") + "/" + m.ToString("x8"))); }
    return l.ToArray();
  }
  /// A security descriptor blob read from Windows memory is never bigger than this (a real one is about 40 bytes).
  public const int MaxSdBytes = 4096;
  public static void CheckSdSize(uint size) { if (size == 0 || size > MaxSdBytes) throw new InvalidOperationException("security descriptor size " + size + " is not plausible (limit " + MaxSdBytes + ")"); }

  // ---- Windows calls ----
  static Cond Who(string sid) {
    IntPtr sd; uint n; if (!ConvertStringSecurityDescriptorToSecurityDescriptorW("O:LSG:LSD:(A;;CC;;;" + sid + ")", 1, out sd, out n)) throw new Win32Exception();
    Blob b = new Blob(); b.size = n; b.data = sd; return C(CondUser, 0, 14, Put(b));
  }
  static Cond Net(string net) {
    V4Mask m = new V4Mask(); NetParts(net, out m.addr, out m.mask);
    return C(CondRemote, 0, 256, Put(m));
  }
  static void Ok(uint r, string what) { if (r != 0) throw new Win32Exception(unchecked((int)r), what + " failed, code 0x" + r.ToString("x8")); }
  static IntPtr Put<T>(T v) { IntPtr p = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(T))); Marshal.StructureToPtr(v, p, false); return p; }
  static Cond C(Guid f, uint m, uint t, IntPtr v) { Cond c = new Cond(); c.field = f; c.match = m; c.value.type = t; c.value.v = v; return c; }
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
  /// Replaces this account's filters in one transaction, then reads them back (Verify). dyn: the OS dynamic port ranges as flat start,count pairs.
  public static void Install(string sid, int lo, int hi, int[] extraSmtp, string[] listed, bool requireList, int[] dyn) {
    string s = CheckSid(sid); CheckWindow(lo, hi, dyn); List<Item> plan = Plan(lo, hi, extraSmtp, listed, requireList); Guid sub = SubFor(s);
    InTransaction(delegate (IntPtr e) {
      Cond who = Who(s); Clear(e, s);
      SubLayer sl = new SubLayer(); sl.key = sub; sl.d.name = "MuseOps account " + s.Substring(s.Length - 6); sl.flags = 1u; sl.weight = 0xffff; Ok(FwpmSubLayerAdd0(e, ref sl, IntPtr.Zero), "sublayer");
      foreach (Item t in plan) Add(e, s, sub, who, t);
    });
    string[] problems = Verify(s, plan);
    if (problems.Length > 0) throw new InvalidOperationException("filters installed but verification failed: " + string.Join("; ", problems));
  }
  public static void Remove(string sid) { string s = CheckSid(sid); InTransaction(delegate (IntPtr e) { Clear(e, s); }); }
  static string[] ReadConds(IntPtr conds, uint n) {
    List<string> l = new List<string>(); if (n > 64 || conds == IntPtr.Zero) { l.Add("unreadable"); return l.ToArray(); }
    int sz = Marshal.SizeOf(typeof(Cond));
    for (uint k = 0; k < n; k++) {
      Cond c = (Cond)Marshal.PtrToStructure(new IntPtr(conds.ToInt64() + (long)k * sz), typeof(Cond)); string v;
      switch (c.value.type) {
        case 3: v = "u32:" + (c.value.v.ToInt64() & 0xffffffffL); break;
        case 2: v = "u16:" + (c.value.v.ToInt64() & 0xffffL); break;
        case 14: { try { Blob b = (Blob)Marshal.PtrToStructure(c.value.v, typeof(Blob)); CheckSdSize(b.size); byte[] sd = new byte[b.size]; Marshal.Copy(b.data, sd, 0, (int)b.size); v = "sid:" + SidFromSd(sd); } catch (Exception) { v = "sid:?"; } break; }
        case 258: { Range r = (Range)Marshal.PtrToStructure(c.value.v, typeof(Range)); v = "range:" + (r.low.v.ToInt64() & 0xffffL) + "-" + (r.high.v.ToInt64() & 0xffffL); break; }
        case 256: { V4Mask m = (V4Mask)Marshal.PtrToStructure(c.value.v, typeof(V4Mask)); v = "net:" + m.addr.ToString("x8") + "/" + m.mask.ToString("x8"); break; }
        default: v = "?"; break;
      }
      l.Add(CV(c.field, c.match, c.value.type, v));
    }
    return l.ToArray();
  }
  static List<Found> ReadBack(IntPtr e, string sid, out bool subExists) {
    List<Found> l = new List<Found>();
    for (int i = 0; i < IxMax; i++) {
      Guid k = KeyFor(sid, i); IntPtr p;
      if (FwpmFilterGetByKey0(e, ref k, out p) != 0) continue;
      try { Filter f = (Filter)Marshal.PtrToStructure(p, typeof(Filter)); Found x = new Found(); x.Index = i; x.Layer = f.layer; x.Sub = f.sub; x.Action = f.action.type; x.NumConds = f.n; x.Weight = f.weight.v.ToInt64() & 0xff; x.Conds = ReadConds(f.conds, f.n); l.Add(x); }
      finally { FwpmFreeMemory0(ref p); }
    }
    Guid sk = SubFor(sid); IntPtr sp; subExists = FwpmSubLayerGetByKey0(e, ref sk, out sp) == 0; if (subExists) FwpmFreeMemory0(ref sp);
    return l;
  }
  /// H1, read-only: the problems between the plan and what Windows holds for this account (empty = exact match).
  public static string[] Verify(string sid, List<Item> plan) {
    string s = CheckSid(sid); IntPtr e = Open();
    try { bool sub; List<Found> f = ReadBack(e, s, out sub); return Diff(s, plan, f, sub); } finally { FwpmEngineClose0(e); }
  }
  /// Read-only: "index:kind" for each filter of this account that exists.
  public static string[] Status(string sid) {
    string s = CheckSid(sid); IntPtr e = Open(); List<string> l = new List<string>();
    try { bool sub; foreach (Found f in ReadBack(e, s, out sub)) l.Add(f.Index + ":" + KindOf(f.Index)); } finally { FwpmEngineClose0(e); }
    return l.ToArray();
  }
  /// Read-only report: expected vs found, the kinds found, and every problem.
  public static string[] StatusReport(string sid, List<Item> plan) {
    string s = CheckSid(sid); IntPtr e = Open(); List<string> o = new List<string>();
    try {
      bool sub; List<Found> f = ReadBack(e, s, out sub); string[] p = Diff(s, plan, f, sub);
      o.Add("expected " + plan.Count + " filters, found " + f.Count + ", sublayer " + (sub ? "present" : "missing"));
      foreach (Found x in f) o.Add("found " + x.Index + ":" + KindOf(x.Index));
      o.Add(p.Length == 0 ? "VERIFY OK" : "VERIFY FAILED"); foreach (string q in p) o.Add("  problem: " + q);
    } finally { FwpmEngineClose0(e); }
    return o.ToArray();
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
  /// Read-only: the account SID named in the user condition of the old filters (null when none exist).
  public static string LegacySid() {
    IntPtr e = Open();
    try {
      for (int i = 0; i < IxMax; i++) {
        Guid k = LegacyKey(i); IntPtr p; if (FwpmFilterGetByKey0(e, ref k, out p) != 0) continue;
        try {
          Filter f = (Filter)Marshal.PtrToStructure(p, typeof(Filter)); if (f.n < 1) continue;
          Cond c = (Cond)Marshal.PtrToStructure(f.conds, typeof(Cond)); if (c.field != CondUser) continue;
          Blob b = (Blob)Marshal.PtrToStructure(c.value.v, typeof(Blob)); CheckSdSize(b.size); // never trust a size read from memory
          byte[] sd = new byte[b.size]; Marshal.Copy(b.data, sd, 0, (int)b.size);
          return SidFromSd(sd);
        } finally { FwpmFreeMemory0(ref p); }
      }
    } finally { FwpmEngineClose0(e); }
    return null;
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

# ---- PowerShell helpers ----
function Get-MuseNetKey([Parameter(Mandatory)][string]$Sid, [int]$Index = -1) { if ($Index -lt 0) { [MuseNet]::SubFor($Sid) } else { [MuseNet]::KeyFor($Sid, $Index) } }

# The one entry point for installing: reads the OS dynamic port ranges (netsh, or -NetshText for tests) and refuses windows that overlap them.
function Get-MuseNetDynamic([string[]]$NetshText) {
  if (-not $NetshText) { $NetshText = @('tcp', 'udp') | ForEach-Object { (& netsh int ipv4 show dynamicport $_) -join "`n" } }
  $pairs = foreach ($t in $NetshText) { [MuseNet]::ParseDynamic($t) }
  [int[]]@($pairs)
}
function Install-MuseNetAccount([Parameter(Mandatory)][string]$Sid, [int]$Low = 8900, [int]$High = 8999, [int[]]$ExtraSmtp = @(), [string[]]$Listed, [switch]$RequireBlockList, [string[]]$NetshText) {
  Resolve-MuseNetSid $Sid -MustBeLocalUser | Out-Null # must be an existing local USER account, checked here too (not only by the caller)
  [MuseNet]::Install($Sid, $Low, $High, $ExtraSmtp, $Listed, [bool]$RequireBlockList, (Get-MuseNetDynamic $NetshText)) # ends with Verify; throws on mismatch
}

# L1 + L2: canonical SID, never a well-known or group SID; -MustBeLocalUser: it must be an existing local USER account.
function Resolve-MuseNetSid([Parameter(Mandatory)][string]$Name, [switch]$MustBeLocalUser) {
  $raw = if ($Name -match '^S-1-') { $Name } else { (New-Object Security.Principal.NTAccount($Name)).Translate([Security.Principal.SecurityIdentifier]).Value }
  $sid = [MuseNet]::CheckSid($raw)
  if ($MustBeLocalUser -and (Get-MuseNetAccountState $sid) -ne 'exists') { throw "$Name is not an existing local user account" }
  $sid
}
# "absent" (the lookup ran and found no such local user) is NOT the same as a lookup that failed: a failure throws, and callers refuse.
function Get-MuseNetAccountState([Parameter(Mandatory)][string]$Sid, [scriptblock]$Lookup = { param($s) Get-LocalUser -SID (New-Object Security.Principal.SecurityIdentifier $s) -ErrorAction Stop }) {
  $c = [MuseNet]::CheckSid($Sid)
  try { $r = & $Lookup $c } catch {
    if ($_.Exception.GetType().Name -eq 'UserNotFoundException') { return 'absent' }
    throw "account lookup for $c failed (not the same as 'no such account'): $($_.Exception.Message)"
  }
  if ($r) { 'exists' } else { 'absent' }
}

# M2: may this recorded SID be used to remove filters for $ExpectedUser? Yes when no account has the SID any more, or the account is $ExpectedUser.
function Test-MuseNetRecordedSid([Parameter(Mandatory)][string]$Sid, [Parameter(Mandatory)][string]$ExpectedUser, [scriptblock]$Lookup = { param($s) try { (New-Object Security.Principal.SecurityIdentifier $s).Translate([Security.Principal.NTAccount]).Value } catch [Security.Principal.IdentityNotMappedException] { $null } }) {
  $c = [MuseNet]::CheckSid($Sid)
  try { $name = & $Lookup $c } catch { throw "account lookup for $c failed, so the record is not used: $($_.Exception.Message)" } # a lookup ERROR is not "no such account"
  if (-not $name) { return $true }
  (Split-Path $name -Leaf) -ieq $ExpectedUser
}

# L3: a file the account's own code can write must not feed the block list. Rules: objects with Sid, Allow (bool), Rights (long).
$script:MuseNetTrusted = 'S-1-5-32-544', 'S-1-5-18', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
function Get-MuseNetAclProblems([object[]]$Rules, [string]$OwnerSid, [string]$What) {
  $mask = [long]0x10000000 + [long]0x40000000 + 0x2 + 0x4 + 0x10 + 0x40 + 0x100 + 0x10000 + 0x40000 + 0x80000 # write data/append/EA/delete child/attrs/delete/change ACL/take owner/generic write+all
  if ($OwnerSid -and $OwnerSid -notin $script:MuseNetTrusted) { "$What is owned by $OwnerSid" }
  foreach ($r in $Rules) { if ($r.Allow -and ($r.Sid -notin $script:MuseNetTrusted) -and (([long]$r.Rights -band $mask) -ne 0)) { "$What can be changed by $($r.Sid)" } }
}
function Get-MuseNetPathProblems([string]$Path, [string]$What) {
  $acl = Get-Acl -LiteralPath $Path
  $rules = foreach ($a in $acl.Access) { [pscustomobject]@{ Sid = $a.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value; Allow = ($a.AccessControlType -eq 'Allow'); Rights = [long]$a.FileSystemRights } }
  Get-MuseNetAclProblems @($rules) ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value) $What
}
# Pure: the JSON array or {"block": [...]}, every entry validated.
function Read-MuseNetBlockJson([Parameter(Mandatory)][string]$Path) {
  $j = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
  $items = if ($j -is [array]) { $j } elseif ($j.PSObject.Properties['block']) { $j.block } else { throw 'BlockFile: expected a JSON array or {"block": [...]}' }
  @($items | ForEach-Object { [MuseNet]::ParseNet("$_") } | Select-Object -Unique)
}
# Pure: the folders whose ACL decides who can replace the file: its own folder, then every ancestor strictly below $StopDir
# (ProgramData, or the drive root for a path outside it; those two grant everyone "create folder" by design and cannot replace a child).
function Get-MuseNetAncestorDirs([Parameter(Mandatory)][string]$FilePath, [Parameter(Mandatory)][string]$StopDir) {
  $stop = $StopDir.TrimEnd('\'); $d = [IO.Path]::GetDirectoryName($FilePath); $first = $true
  while ($d) {
    $t = $d.TrimEnd('\')
    if (-not $first -and ($t -ieq $stop -or -not [IO.Path]::GetDirectoryName($d))) { break } # stop dir, or the drive root
    $d; $first = $false
    $d = [IO.Path]::GetDirectoryName($d)
  }
}
function Get-MuseNetBlockList([Parameter(Mandatory)][string]$Path) {
  $full = (Resolve-Path -LiteralPath $Path).Path
  $p = @(Get-MuseNetPathProblems $full "BlockFile $full")
  foreach ($d in Get-MuseNetAncestorDirs $full $env:ProgramData) {
    $p += @(Get-MuseNetPathProblems $d "folder $d")
    if ((Get-Item -LiteralPath $d -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { $p += "folder $d is a reparse point" }
  }
  if ($p.Count) { throw "BlockFile refused (a non-administrator could change it): $($p -join '; ')" }
  Read-MuseNetBlockJson $Path
}

# M2 (round 3): the folder that holds the saved SID. Pure core: what is wrong with it, given what was found.
function Get-MuseNetDirProblems([bool]$Exists, [bool]$Reparse, [string]$OwnerSid, [bool]$MustExist) {
  if (-not $Exists) { if ($MustExist) { 'the folder is missing' }; return }
  if ($Reparse) { 'the folder is a reparse point (junction or symbolic link)' }
  if (-not $OwnerSid -or $OwnerSid -notin $script:MuseNetTrusted) { "the folder is owned by $OwnerSid, not by Administrators, SYSTEM or TrustedInstaller" }
}
# Call before creating the folder (an existing one must be ours and not a link), and again after the owner and ACL are set (-MustExist).
function Assert-MuseNetRecordDir([Parameter(Mandatory)][string]$Dir, [switch]$MustExist) {
  $exists = Test-Path -LiteralPath $Dir; $reparse = $false; $owner = $null
  if ($exists) { $reparse = [bool]((Get-Item -LiteralPath $Dir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint); $owner = (Get-Acl -LiteralPath $Dir).GetOwner([Security.Principal.SecurityIdentifier]).Value }
  $parent = Split-Path -Parent $Dir
  $p = @(Get-MuseNetDirProblems $exists $reparse $owner ([bool]$MustExist))
  if ((Test-Path -LiteralPath $parent) -and ((Get-Item -LiteralPath $parent -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { $p += "the parent folder $parent is a reparse point" }
  if ($p.Count) { throw "Refusing to use ${Dir}: $($p -join '; ')" }
}
