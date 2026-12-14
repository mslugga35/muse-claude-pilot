# Windows Filtering Platform filters for ONE account: no connection to this PC's own services, the home network or the VPN.
# Why not Windows Firewall rules: they do not filter traffic that stays on the PC (measured 2026-12-13 on PC1: a block-all outbound
# rule stopped the internet but not 127.0.0.1, ::1 or the PC's own addresses). These filters sit one level below and do.
# Ports 8900-8999 on this PC stay open so a project's tests can talk to their own web server (suite-ports.cjs puts it there). Windows never
# hands these ports out by itself (dynamic range starts at 10000) and the runner refuses to start while anything else listens on them.
# The account keeps the public IPv4 internet (package downloads). All IPv6 is blocked. Needs Administrator. Persistent = survives restarts.
if (-not ('MuseNet' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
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
  [DllImport("fwpuclnt.dll")] static extern uint FwpmSubLayerAdd0(IntPtr e, ref SubLayer s, IntPtr sd);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmSubLayerDeleteByKey0(IntPtr e, ref Guid k);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmFilterAdd0(IntPtr e, ref Filter f, IntPtr sd, out ulong id);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmFilterDeleteByKey0(IntPtr e, ref Guid k);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmFilterGetByKey0(IntPtr e, ref Guid k, out IntPtr f);
  [DllImport("fwpuclnt.dll")] static extern void FwpmFreeMemory0(ref IntPtr p);
  [DllImport("fwpuclnt.dll", CharSet = CharSet.Unicode)] static extern uint FwpmGetAppIdFromFileName0(string f, out IntPtr blob);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string s, uint rev, out IntPtr sd, out uint size);
  static readonly Guid LayerV4 = new Guid("c38d57d1-05a7-4c33-904f-7fbceee60e82"), LayerV6 = new Guid("4a72393b-319f-44bc-84c3-ba54dcb3b6b4");
  static readonly Guid CondUser = new Guid("af043a0a-b34d-4f86-979c-c90371af6e66"), CondApp = new Guid("d78e1e87-8644-4ea5-9437-d809ecefc971");
  static readonly Guid CondFlags = new Guid("632ce23b-5167-435c-86d7-e903684aa80c"), CondRemote = new Guid("b235ae9a-1d64-49b8-a44c-5ff3d9095045"), CondPort = new Guid("c35a604d-d22b-4e1a-91b4-68f674ee674b");
  static readonly Guid Sub = new Guid("6d757365-6f70-7300-7465-737400000001");
  // This PC, private networks, the VPN range (100.64/10), link-local, multicast and broadcast.
  static readonly string[] Nets = { "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "224.0.0.0/3" };
  static Guid Key(int i) { return new Guid("6d757365-6f70-7300-7465-7374000001" + i.ToString("x2")); }
  public static int Count { get { return Nets.Length + 4; } }
  static void Ok(uint r, string what) { if (r != 0) throw new Win32Exception(unchecked((int)r), what + " failed, code 0x" + r.ToString("x8")); }
  static IntPtr Put<T>(T v) { IntPtr p = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(T))); Marshal.StructureToPtr(v, p, false); return p; }
  static Cond C(Guid f, uint m, uint t, IntPtr v) { Cond c = new Cond(); c.field = f; c.match = m; c.value.type = t; c.value.v = v; return c; }
  static void Add(IntPtr e, int i, Guid layer, uint flags, bool permit, List<Cond> cs) {
    int n = Marshal.SizeOf(typeof(Cond)); IntPtr p = Marshal.AllocHGlobal(n * cs.Count);
    for (int k = 0; k < cs.Count; k++) Marshal.StructureToPtr(cs[k], new IntPtr(p.ToInt64() + k * n), false);
    Filter f = new Filter(); f.key = Key(i); f.d.name = "MuseOps test account " + (permit ? "own test ports " : "block ") + i; f.flags = flags; f.layer = layer; f.sub = Sub;
    f.n = (uint)cs.Count; f.conds = p; f.action.type = permit ? 0x1002u : 0x1001u; f.weight.type = 1; f.weight.v = new IntPtr(permit ? 15 : 1); // the permit is looked at first
    ulong id; Ok(FwpmFilterAdd0(e, ref f, IntPtr.Zero, out id), "filter " + i);
  }
  static IntPtr Open(bool dynamic) { Session s = new Session(); s.flags = dynamic ? 1u : 0u; s.wait = 15000; IntPtr e; Ok(FwpmEngineOpen0(null, 10, IntPtr.Zero, ref s, out e), "open"); return e; }
  static void Clear(IntPtr e) {
    for (int i = 0; i < 64; i++) { Guid k = Key(i); uint r = FwpmFilterDeleteByKey0(e, ref k); if (r != 0 && r != 0x80320003) Ok(r, "delete filter " + i); }
    Guid sk = Sub; uint q = FwpmSubLayerDeleteByKey0(e, ref sk); if (q != 0 && q != 0x80320007) Ok(q, "delete sublayer");
  }
  // sid: block this account (persistent). app: tests only, block one program until Close (temporary, gone with the process).
  public static IntPtr Install(string sid, string app) {
    bool temp = app != null; IntPtr e = Open(temp); IntPtr who; Cond c;
    if (temp) { Ok(FwpmGetAppIdFromFileName0(app, out who), "app id"); c = C(CondApp, 0, 12, who); }
    else { uint n; if (!ConvertStringSecurityDescriptorToSecurityDescriptorW("O:LSG:LSD:(A;;CC;;;" + sid + ")", 1, out who, out n)) throw new Win32Exception();
      Blob b = new Blob(); b.size = n; b.data = who; c = C(CondUser, 0, 14, Put(b)); }
    Ok(FwpmTransactionBegin0(e, 0), "begin");
    if (!temp) Clear(e);
    SubLayer s = new SubLayer(); s.key = Sub; s.d.name = "MuseOps test account"; s.flags = temp ? 0u : 1u; s.weight = 0xffff; Ok(FwpmSubLayerAdd0(e, ref s, IntPtr.Zero), "sublayer");
    uint fl = temp ? 0u : 1u; int i = 0;
    Range own = new Range(); own.low.type = 2; own.low.v = new IntPtr(8900); own.high.type = 2; own.high.v = new IntPtr(8999);
    foreach (Guid layer in new Guid[] { LayerV4, LayerV6 }) Add(e, i++, layer, fl, true, new List<Cond> { c, C(CondFlags, 6, 3, new IntPtr(1)), C(CondPort, 5, 258, Put(own)) });
    Add(e, i++, LayerV6, fl, false, new List<Cond> { c });
    Add(e, i++, LayerV4, fl, false, new List<Cond> { c, C(CondFlags, 6, 3, new IntPtr(1)) }); // any connection that stays on this PC
    foreach (string net in Nets) {
      string[] p = net.Split('/'); string[] o = p[0].Split('.'); V4Mask m = new V4Mask();
      m.addr = (uint.Parse(o[0]) << 24) | (uint.Parse(o[1]) << 16) | (uint.Parse(o[2]) << 8) | uint.Parse(o[3]); m.mask = 0xffffffffu << (32 - int.Parse(p[1]));
      Add(e, i++, LayerV4, fl, false, new List<Cond> { c, C(CondRemote, 0, 256, Put(m)) });
    }
    Ok(FwpmTransactionCommit0(e), "commit");
    if (temp) return e; FwpmEngineClose0(e); return IntPtr.Zero;
  }
  public static void Close(IntPtr e) { FwpmEngineClose0(e); }
  public static void Remove() { IntPtr e = Open(false); Ok(FwpmTransactionBegin0(e, 0), "begin"); Clear(e); Ok(FwpmTransactionCommit0(e), "commit"); FwpmEngineClose0(e); }
  public static int Installed() { IntPtr e = Open(false); int n = 0; for (int i = 0; i < Count; i++) { Guid k = Key(i); IntPtr f; if (FwpmFilterGetByKey0(e, ref k, out f) == 0) { n++; FwpmFreeMemory0(ref f); } } FwpmEngineClose0(e); return n; }
}
'@
}
