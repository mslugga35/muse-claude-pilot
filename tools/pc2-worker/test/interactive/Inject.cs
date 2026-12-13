using System;
using System.Runtime.InteropServices;
using System.Threading;

// Types into ANOTHER process's real console (conhost) by writing key events to its input buffer: the same events a person's
// typing or a right-click paste produces. Used by run-console-test.ps1 (manual test, 2026-12-12).
// Script: comma-separated steps.
//   w:<ms>        wait
//   until:<text>  wait (max 120 s) for the NEXT not-yet-used occurrence of <text> on the screen (one already visible when the
//                 step starts counts); fails the run (exit 3) on timeout, so input is only sent at the milestone it is meant for
//   t:<text>      type text            e   press Enter            lf  send a bare LF character (the line end of a paste)
//   dump:<file>   save the screen text (rows 0..cursor, at the real buffer width)
public static class Inject {
  [StructLayout(LayoutKind.Explicit, CharSet = CharSet.Unicode)]
  struct KEY_EVENT_RECORD {
    [FieldOffset(0)] public int bKeyDown; [FieldOffset(4)] public short wRepeatCount; [FieldOffset(6)] public short wVirtualKeyCode;
    [FieldOffset(8)] public short wVirtualScanCode; [FieldOffset(10)] public char UnicodeChar; [FieldOffset(12)] public int dwControlKeyState;
  }
  [StructLayout(LayoutKind.Explicit)]
  struct INPUT_RECORD { [FieldOffset(0)] public short EventType; [FieldOffset(4)] public KEY_EVENT_RECORD KeyEvent; }
  [StructLayout(LayoutKind.Sequential)]
  struct CSBI { public short sizeX, sizeY, curX, curY; public short attr; public short l, t, r, b; public short maxX, maxY; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateFile(string n, uint a, uint s, IntPtr sa, uint c, uint f, IntPtr t);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool WriteConsoleInput(IntPtr h, INPUT_RECORD[] r, uint n, out uint w);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool ReadConsoleOutputCharacter(IntPtr h, [Out] char[] buf, uint len, uint coord, out uint read);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetConsoleScreenBufferInfo(IntPtr h, out CSBI i);

  static void Key(IntPtr h, char c, short vk) {
    var r = new INPUT_RECORD[2];
    for (int i = 0; i < 2; i++) { r[i].EventType = 1; r[i].KeyEvent.bKeyDown = i == 0 ? 1 : 0; r[i].KeyEvent.wRepeatCount = 1; r[i].KeyEvent.wVirtualKeyCode = vk; r[i].KeyEvent.UnicodeChar = c; }
    uint w; if (!WriteConsoleInput(h, r, 2, out w)) throw new Exception("WriteConsoleInput " + Marshal.GetLastWin32Error());
  }
  // Screen rows 0..cursor row, each read at the buffer's real width (a wrapped line stays one row per screen row).
  static string Screen() {
    IntPtr o = CreateFile("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    CSBI info; GetConsoleScreenBufferInfo(o, out info);
    var sb = new System.Text.StringBuilder();
    for (int y = 0; y <= info.curY; y++) {
      var buf = new char[info.sizeX]; uint n;
      ReadConsoleOutputCharacter(o, buf, (uint)info.sizeX, (uint)(y << 16), out n);
      sb.AppendLine(new string(buf, 0, (int)n).TrimEnd());
    }
    return sb.ToString();
  }
  static int Count(string hay, string needle) { int c = 0, i = 0; while ((i = hay.IndexOf(needle, i, StringComparison.Ordinal)) >= 0) { c++; i += needle.Length; } return c; }
  public static int Run(uint pid, string script) {
    FreeConsole();
    if (!AttachConsole(pid)) return 2;
    IntPtr h = CreateFile("CONIN$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    int rc = 0; var used = new System.Collections.Generic.Dictionary<string, int>();
    foreach (var step in script.Split(',')) {
      if (step.StartsWith("w:")) Thread.Sleep(int.Parse(step.Substring(2)));
      else if (step.StartsWith("until:")) {
        string text = step.Substring(6); int seen; used.TryGetValue(text, out seen); var end = DateTime.UtcNow.AddSeconds(120);
        while (Count(Screen(), text) <= seen) { if (DateTime.UtcNow > end) { rc = 3; break; } Thread.Sleep(100); }
        if (rc != 0) break;
        used[text] = seen + 1;
        Thread.Sleep(300); // the prompt is printed; give Read-Host a moment to start reading
      }
      else if (step.StartsWith("t:")) foreach (var c in step.Substring(2)) Key(h, c, 0);
      else if (step == "e") Key(h, '\r', 0x0D);
      else if (step == "lf") Key(h, '\n', 0);
      else if (step.StartsWith("dump:")) System.IO.File.WriteAllText(step.Substring(5), Screen().TrimEnd() + "\n");
    }
    return rc;
  }
}
