using System;
using System.Runtime.InteropServices;
using System.Threading;

// Types into ANOTHER process's real console (conhost) by writing key events to its input buffer:
// the same events a person's typing or a right-click paste produces. Usage: Inject <pid> <script>
// script: comma-separated steps. "w:<ms>" waits, "t:<text>" types text, "e" presses Enter, "lf" sends a bare LF char.
public static class Inject {
  [StructLayout(LayoutKind.Explicit, CharSet = CharSet.Unicode)]
  struct KEY_EVENT_RECORD {
    [FieldOffset(0)] public int bKeyDown; [FieldOffset(4)] public short wRepeatCount; [FieldOffset(6)] public short wVirtualKeyCode;
    [FieldOffset(8)] public short wVirtualScanCode; [FieldOffset(10)] public char UnicodeChar; [FieldOffset(12)] public int dwControlKeyState;
  }
  [StructLayout(LayoutKind.Explicit)]
  struct INPUT_RECORD { [FieldOffset(0)] public short EventType; [FieldOffset(4)] public KEY_EVENT_RECORD KeyEvent; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateFile(string n, uint a, uint s, IntPtr sa, uint c, uint f, IntPtr t);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool WriteConsoleInput(IntPtr h, INPUT_RECORD[] r, uint n, out uint w);

  static void Key(IntPtr h, char c, short vk) {
    var r = new INPUT_RECORD[2];
    for (int i = 0; i < 2; i++) { r[i].EventType = 1; r[i].KeyEvent.bKeyDown = i == 0 ? 1 : 0; r[i].KeyEvent.wRepeatCount = 1; r[i].KeyEvent.wVirtualKeyCode = vk; r[i].KeyEvent.UnicodeChar = c; }
    uint w; if (!WriteConsoleInput(h, r, 2, out w)) throw new Exception("WriteConsoleInput " + Marshal.GetLastWin32Error());
  }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool ReadConsoleOutputCharacter(IntPtr h, [Out] char[] buf, uint len, uint coord, out uint read);
  // Saves the visible text of the console (first 300 rows x 160 cols) to a file.
  static void Dump(string file) {
    IntPtr o = CreateFile("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    var sb = new System.Text.StringBuilder();
    for (int y = 0; y < 300; y++) {
      var buf = new char[160]; uint n;
      ReadConsoleOutputCharacter(o, buf, 160, (uint)(y << 16), out n);
      var line = new string(buf, 0, (int)n).TrimEnd();
      sb.AppendLine(line);
    }
    System.IO.File.WriteAllText(file, sb.ToString().TrimEnd() + "\n");
  }
  public static int Run(uint pid, string script) {
    FreeConsole();
    if (!AttachConsole(pid)) return 2;
    IntPtr h = CreateFile("CONIN$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    foreach (var step in script.Split(',')) {
      if (step.StartsWith("w:")) Thread.Sleep(int.Parse(step.Substring(2)));
      else if (step.StartsWith("t:")) foreach (var c in step.Substring(2)) Key(h, c, 0);
      else if (step == "e") Key(h, '\r', 0x0D);
      else if (step == "lf") Key(h, '\n', 0);
      else if (step.StartsWith("dump:")) Dump(step.Substring(5));
    }
    return 0;
  }
}
