# Every top-level window with its class, process, visibility and place.
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices; using System.Text;
public static class W {
  public delegate bool P(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct R { public int l, t, r, b; }
  [DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out R r);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  public static string All() {
    var o = new StringBuilder();
    EnumWindows((h, l) => { R r; uint p; var c = new StringBuilder(200); GetClassNameW(h, c, 200); GetWindowRect(h, out r); GetWindowThreadProcessId(h, out p);
      string n = "?"; try { n = System.Diagnostics.Process.GetProcessById((int)p).ProcessName; } catch { }
      if (IsWindowVisible(h) || n == "notepad" || c.ToString().ToLower().Contains("cand") || c.ToString().Contains("CTF")) o.AppendLine((IsWindowVisible(h) ? "shown  " : "hidden ") + n + " " + c + " " + r.l + "," + r.t + " " + (r.r - r.l) + "x" + (r.b - r.t)); return true; }, IntPtr.Zero);
    return o.ToString();
  }
}
"@
[W]::All()
