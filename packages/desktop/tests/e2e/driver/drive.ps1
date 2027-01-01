# drive.ps1: the Windows executor of the input driver (keys and mouse).
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File packages/desktop/tests/e2e/driver/drive.ps1 -Steps <steps.json> [-Log <file>]
#
# Runs plan.mjs (node) on the steps file, checks each input op against its
# guard and sends the events with SendInput, the way a person's keyboard and
# mouse do. What each step does and which window its guard is checked
# against: README.md, section Steps file. Every event goes to the log with a
# timestamp.
#
# Exit codes: README.md, section Running it.

param(
  [Parameter(Mandatory = $true)][string]$Steps,
  [string]$Log = '',
  [int]$GapMs = 20,
  # How long a layout step waits for the right Alt to become AltGr (README.md,
  # section Steps file); 0 looks once.
  [int]$AltGrMs = 10000
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $Log) { $Log = Join-Path ([IO.Path]::GetTempPath()) 'input-driver.log' }

function Write-Log($line) {
  $stamp = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
  Add-Content -Path $Log -Value "$stamp $line" -Encoding UTF8
}

# Keys the run holds down, and the toggle keys it presses, are put back on
# every way out, so a key left down or Caps Lock left on never reaches what
# the machine does next. A toggle key pressed an odd number of times is
# pressed once more; the driver counts its own presses, since a console
# process's view of the keyboard's toggle state may be out of date.
$script:held = [System.Collections.ArrayList]::new()
$script:toggled = @{}
$script:layouts = [System.Collections.ArrayList]::new()
function Stop-Run([int]$code) {
  for ($i = $script:held.Count - 1; $i -ge 0; $i--) {
    $k = $script:held[$i]
    # The log write stays out of the try, and may fail on its own, so a log
    # that cannot be written never stops the keys after this one going up.
    $said = "release vk 0x$($k.vk.ToString('x')) on the way out"
    try {
      if ($k.scan) { [DriverInput]::VkScan($k.vk, $true, $k.ext) } else { [DriverInput]::Vk($k.vk, $true) }
    } catch { $said = "release vk 0x$($k.vk.ToString('x')) failed: $($_.Exception.Message)" }
    try { Write-Log $said } catch { }
  }
  $script:held.Clear()
  foreach ($vk in @($script:toggled.Keys)) {
    if ($script:toggled[$vk] % 2 -eq 0) { continue }
    $said = "toggle 0x$($vk.ToString('x')) pressed once more, back to where the run found it"
    try {
      [DriverInput]::Vk([uint16]$vk, $false); [DriverInput]::Vk([uint16]$vk, $true)
    } catch { $said = "toggle 0x$($vk.ToString('x')) not put back: $($_.Exception.Message)" }
    try { Write-Log $said } catch { }
  }
  $script:toggled = @{}
  # A layout step's window is asked back to the layout it had, where it is
  # still open, and a layout the run loaded is unloaded, newest first.
  for ($i = $script:layouts.Count - 1; $i -ge 0; $i--) {
    $l = $script:layouts[$i]
    $said = "layout $($l.id) put back"
    try {
      if ($l.before -ne [IntPtr]::Zero -and $l.before -ne $l.hkl -and [DriverLayout]::IsWindow($l.hwnd)) {
        [DriverLayout]::Ask($l.hwnd, $l.before) | Out-Null
        $deadline = (Get-Date).AddMilliseconds(2000)
        while ([DriverLayout]::Of($l.hwnd) -ne $l.before -and [DriverLayout]::IsWindow($l.hwnd) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 20 }
        $said += ", window asked back to 0x$($l.before.ToInt64().ToString('x'))"
      }
      if ($l.unload) { $said += ", unloaded: $([DriverLayout]::Unload($l.hkl))" }
    } catch { $said = "layout $($l.id) not put back: $($_.Exception.Message)" }
    try { Write-Log $said } catch { }
  }
  $script:layouts.Clear()
  exit $code
}

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class DriverInput {
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public UNION u; }
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern IntPtr GetKeyboardLayout(uint thread);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern short VkKeyScanEx(char c, IntPtr layout);
  const uint KEYUP = 0x2, UNICODE = 0x4, EXTENDED = 0x1, SCANCODE = 0x8;
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  // Per-monitor awareness (v2, context -4), so points, window lookups, the
  // pointer read-back and UI Automation rectangles are all physical pixels on
  // every monitor whatever its scale. Where Windows has no per-monitor
  // awareness, or the process already has an awareness set, system awareness
  // is the fallback; the log says which one the run got.
  public static string DpiAware() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return "per-monitor"; } catch (EntryPointNotFoundException) { }
    return SetProcessDPIAware() ? "system" : "unchanged";
  }
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
  // The top-level window under a screen point: what a click there would hit.
  public static IntPtr RootAt(int x, int y) {
    POINT p; p.X = x; p.Y = y;
    return GetAncestor(WindowFromPoint(p), 2);
  }
  public static IntPtr At(int x, int y) { POINT p; p.X = x; p.Y = y; return WindowFromPoint(p); }
  public static int[] Cursor() { POINT p; GetCursorPos(out p); return new int[] { p.X, p.Y }; }
  // One mouse event. The INPUT is filled here, in C#: filled from PowerShell,
  // the inner struct is a copy and Windows gets an empty event that it
  // accepts and ignores. Positions are absolute over the
  // whole virtual desktop, so every monitor is reachable.
  static INPUT MouseEvent(int x, int y, uint flags) {
    int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
    INPUT i = new INPUT(); i.type = 0;
    i.u.mi.dx = (int)Math.Round((x - vx) * 65535.0 / (vw - 1));
    i.u.mi.dy = (int)Math.Round((y - vy) * 65535.0 / (vh - 1));
    i.u.mi.dwFlags = flags | 0x8000 | 0x4000;
    return i;
  }
  public static void MouseMove(int x, int y) { Send(new INPUT[] { MouseEvent(x, y, 0x0001) }); }
  public static void MouseButton(int x, int y, string button, bool up) {
    uint f = button == "right" ? (up ? 0x0010u : 0x0008u) : button == "middle" ? (up ? 0x0040u : 0x0020u) : (up ? 0x0004u : 0x0002u);
    Send(new INPUT[] { MouseEvent(x, y, f) });
  }
  [DllImport("user32.dll")] static extern uint MapVirtualKeyEx(uint code, uint mapType, IntPtr layout);
  static IntPtr ForegroundLayout() {
    uint pid;
    return GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(), out pid));
  }
  // A key as a keyboard sends it: the scan code the foreground window's
  // layout gives the virtual key, and the extended mark where the planner
  // says a keyboard sets it. The virtual key is left for Windows to derive.
  static INPUT ScanKey(ushort vk, bool up, bool ext) {
    uint sc = MapVirtualKeyEx(vk, 0, ForegroundLayout()) & 0xff;
    if (sc == 0) throw new Exception("no scan code for virtual key 0x" + vk.ToString("x"));
    INPUT i = new INPUT(); i.type = 1;
    i.u.ki.wScan = (ushort)sc;
    i.u.ki.dwFlags = SCANCODE | (up ? KEYUP : 0) | (ext ? EXTENDED : 0);
    return i;
  }
  public static void VkScan(ushort vk, bool up, bool ext) { Send(new INPUT[] { ScanKey(vk, up, ext) }); }
  static bool Extended(ushort vk) {
    switch (vk) {
      case 0x21: case 0x22: case 0x23: case 0x24: case 0x25: case 0x26: case 0x27: case 0x28:
      case 0x2d: case 0x2e: case 0x5b: case 0x5c: case 0xa3: case 0xa5: return true;
      default: return false;
    }
  }
  static void Send(INPUT[] a) {
    uint sent = SendInput((uint)a.Length, a, Marshal.SizeOf(typeof(INPUT)));
    if (sent != a.Length) throw new Exception("SendInput sent " + sent + " of " + a.Length + " (error " + Marshal.GetLastWin32Error() + ")");
  }
  static INPUT Key(ushort vk, bool up) {
    INPUT i = new INPUT(); i.type = 1;
    i.u.ki.wVk = vk;
    i.u.ki.dwFlags = (up ? KEYUP : 0) | (Extended(vk) ? EXTENDED : 0);
    return i;
  }
  public static void Vk(ushort vk, bool up) { Send(new INPUT[] { Key(vk, up) }); }
  public static void Unicode(string s) {
    foreach (char c in s) {
      INPUT d = new INPUT(); d.type = 1; d.u.ki.wScan = c; d.u.ki.dwFlags = UNICODE;
      INPUT u = d; u.u.ki.dwFlags = UNICODE | KEYUP;
      Send(new INPUT[] { d, u });
    }
  }
  // A character typed as a person would: the key the foreground window's
  // layout puts it on, with the shift state that layout needs (Ctrl+Alt is
  // AltGr). Returns false when the layout has no key for it.
  public static bool Char(char c) { return Char(c, false); }
  public static bool Char(char c, bool scan) {
    IntPtr layout = ForegroundLayout();
    short r = VkKeyScanEx(c, layout);
    if (r == -1) return false;
    ushort vk = (ushort)(r & 0xff);
    int mods = (r >> 8) & 0xff;
    var downs = new System.Collections.Generic.List<ushort>();
    if ((mods & 2) != 0) downs.Add(0x11);
    if ((mods & 4) != 0) downs.Add(0x12);
    if ((mods & 1) != 0) downs.Add(0x10);
    var seq = new System.Collections.Generic.List<INPUT>();
    foreach (ushort m in downs) seq.Add(scan ? ScanKey(m, false, false) : Key(m, false));
    seq.Add(scan ? ScanKey(vk, false, false) : Key(vk, false));
    seq.Add(scan ? ScanKey(vk, true, false) : Key(vk, true));
    downs.Reverse();
    foreach (ushort m in downs) seq.Add(scan ? ScanKey(m, true, false) : Key(m, true));
    Send(seq.ToArray());
    return true;
  }
  public static string Title(IntPtr h) { var s = new StringBuilder(512); GetWindowText(h, s, 512); return s.ToString(); }
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
  // Whether the left Ctrl is down now, whoever pressed it: Windows holds it
  // for a right Alt that is AltGr (docs/technical/session-format.md, section
  // Modifiers).
  public static bool LeftCtrlDown() { return (GetAsyncKeyState(0xA2) & 0x8000) != 0; }

  // The look of a waiting layout step (README.md, section Steps file): one
  // right Alt, down and up, behind a low-level keyboard hook of this thread's
  // that keeps every right Alt and left Ctrl event to itself, so the press
  // reaches no window and no hook installed before this one. Windows calls
  // the hook inside SendInput, since the thread that sends is the one that
  // installed it. Says what the hook was handed: "altgr" when Windows put a
  // left Ctrl down for the right Alt, "plain" when it did not, and otherwise
  // why the look does not count (no hook, or a press the hook did not get).
  [StructLayout(LayoutKind.Sequential)] struct KBDLLHOOKSTRUCT { public uint vkCode; public uint scanCode; public uint flags; public uint time; public IntPtr dwExtraInfo; }
  delegate IntPtr HookProc(int code, IntPtr w, IntPtr l);
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int id, HookProc f, IntPtr mod, uint thread);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h, int code, IntPtr w, IntPtr l);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
  static IntPtr lookHook;
  static HookProc lookProc;
  static bool lookAltDown, lookAltUp, lookCtrlDown;
  static IntPtr LookProc(int code, IntPtr w, IntPtr l) {
    if (code >= 0) {
      KBDLLHOOKSTRUCT k = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(l, typeof(KBDLLHOOKSTRUCT));
      bool up = (k.flags & 0x80) != 0;
      if (k.vkCode == 0xA5) { if (up) lookAltUp = true; else lookAltDown = true; return new IntPtr(1); }
      if (k.vkCode == 0xA2) { if (!up) lookCtrlDown = true; return new IntPtr(1); }
    }
    return CallNextHookEx(lookHook, code, w, l);
  }
  public static string LookAltGr() {
    lookAltDown = lookAltUp = lookCtrlDown = false;
    lookProc = new HookProc(LookProc);
    lookHook = SetWindowsHookEx(13, lookProc, GetModuleHandle(null), 0);
    if (lookHook == IntPtr.Zero) return "the keyboard hook could not be set (error " + Marshal.GetLastWin32Error() + "), so no right Alt was pressed";
    try {
      // The right Alt as an altgr step with scan sends it.
      VkScan(0xA5, false, true);
      VkScan(0xA5, true, true);
    } finally { UnhookWindowsHookEx(lookHook); lookHook = IntPtr.Zero; }
    if (!lookAltDown || !lookAltUp) return "the keyboard hook was not handed the right Alt it pressed (down: " + (lookAltDown ? "yes" : "no") + ", up: " + (lookAltUp ? "yes" : "no") + "), so that press may have reached the window";
    return lookCtrlDown ? "altgr" : "plain";
  }
}

// Keyboard layouts: loading one, asking a window's thread to take it, and
// putting things back (README.md, section Steps file, the layout step).
public static class DriverLayout {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr LoadKeyboardLayout(string id, uint flags);
  [DllImport("user32.dll")] static extern bool UnloadKeyboardLayout(IntPtr hkl);
  [DllImport("user32.dll")] static extern int GetKeyboardLayoutList(int n, IntPtr[] list);
  [DllImport("user32.dll")] static extern IntPtr GetKeyboardLayout(uint thread);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  // Loads the layout and says whether the session had it loaded before.
  public static IntPtr Load(string id, out bool had) {
    var list = new IntPtr[GetKeyboardLayoutList(0, null)];
    int n = GetKeyboardLayoutList(list.Length, list);
    IntPtr hkl = LoadKeyboardLayout(id, 0);
    had = false;
    for (int i = 0; i < n; i++) if (list[i] == hkl) had = true;
    return hkl;
  }
  public static bool Unload(IntPtr hkl) { return UnloadKeyboardLayout(hkl); }
  public static IntPtr Of(IntPtr h) { uint pid; return GetKeyboardLayout(GetWindowThreadProcessId(h, out pid)); }
  // WM_INPUTLANGCHANGEREQUEST: the window's own thread takes the layout, as
  // when a person switches the input language with the window in front.
  public static bool Ask(IntPtr h, IntPtr hkl) { return PostMessage(h, 0x0050, IntPtr.Zero, hkl); }
}

// Classic Win32 controls and menus, read with Win32 itself, for where .NET's
// UI Automation client sees them only as bare panes (its client-side
// providers fail to load on some machines). Each search returns rectangles
// as { left, top, right, bottom } in screen pixels.
public static class Win32Find {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L; public int T; public int R; public int B; }
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetMenu(IntPtr h);
  [DllImport("user32.dll")] static extern int GetMenuItemCount(IntPtr m);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetMenuString(IntPtr m, uint item, StringBuilder s, int n, uint flags);
  [DllImport("user32.dll")] static extern bool GetMenuItemRect(IntPtr h, IntPtr m, uint item, out RECT r);
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  // The visible top-level windows, owned ones included (a common file dialog
  // is owned by its application's window, and UI Automation shows it under
  // that window rather than among the desktop's children).
  public static System.Collections.Generic.List<IntPtr> Tops() {
    var found = new System.Collections.Generic.List<IntPtr>();
    EnumWindows((h, l) => { if (IsWindowVisible(h)) found.Add(h); return true; }, IntPtr.Zero);
    return found;
  }
  // Whether Windows counts the window as shown.
  public static bool Shown(IntPtr h) { return IsWindowVisible(h); }
  public static string ClassOf(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }
  static int[] Box(RECT r) { return new int[] { r.L, r.T, r.R, r.B }; }
  // Visible child windows of a top-level window with this control id (and
  // window class, when one is named).
  public static System.Collections.Generic.List<int[]> Controls(IntPtr top, int id, string cls) {
    var found = new System.Collections.Generic.List<int[]>();
    EnumChildWindows(top, (h, l) => {
      if (GetDlgCtrlID(h) == id && IsWindowVisible(h) && (cls == null || ClassOf(h) == cls)) {
        RECT r; if (GetWindowRect(h, out r) && r.R > r.L && r.B > r.T) found.Add(Box(r));
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  // The text of a menu item as it shows: without the & that marks its access
  // key, and without a shortcut after a tab.
  static string ItemText(IntPtr m, uint i) {
    var s = new StringBuilder(256); GetMenuString(m, i, s, 256, 0x400);
    var t = s.ToString(); int tab = t.IndexOf('\t'); if (tab >= 0) t = t.Substring(0, tab);
    return t.Replace("&&", "\u0001").Replace("&", "").Replace("\u0001", "&");
  }
  static void Items(IntPtr h, IntPtr m, string name, System.Collections.Generic.List<int[]> found) {
    if (m == IntPtr.Zero) return;
    int n = GetMenuItemCount(m);
    for (uint i = 0; i < n; i++) {
      if (ItemText(m, i) != name) continue;
      RECT r; if (GetMenuItemRect(h, m, i, out r) && r.R > r.L && r.B > r.T) found.Add(Box(r));
    }
  }
  // For the log of a target that was not found: the child windows (control
  // id, class) and the menu texts the Win32 search looks through, at most max.
  public static System.Collections.Generic.List<string> Describe(IntPtr top, int max) {
    var lines = new System.Collections.Generic.List<string>();
    EnumChildWindows(top, (h, l) => {
      if (lines.Count < max) lines.Add("child id=" + GetDlgCtrlID(h) + " class=" + ClassOf(h) + " visible=" + IsWindowVisible(h));
      return true;
    }, IntPtr.Zero);
    uint pid; GetWindowThreadProcessId(top, out pid);
    var menus = new System.Collections.Generic.List<IntPtr[]>();
    menus.Add(new IntPtr[] { top, GetMenu(top) });
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid && IsWindowVisible(h) && ClassOf(h) == "#32768") menus.Add(new IntPtr[] { h, SendMessage(h, 0x01E1, IntPtr.Zero, IntPtr.Zero) });
      return true;
    }, IntPtr.Zero);
    foreach (var hm in menus) {
      if (hm[1] == IntPtr.Zero) continue;
      int n = GetMenuItemCount(hm[1]);
      for (uint i = 0; i < n && lines.Count < max; i++) lines.Add("menu of " + hm[0] + " item " + i + " '" + ItemText(hm[1], i) + "'");
    }
    return lines;
  }
  // Menu items by their shown text: in the menu bar of a top-level window,
  // and in every open pop-up menu of the same process.
  public static System.Collections.Generic.List<int[]> MenuItems(IntPtr top, string name) {
    var found = new System.Collections.Generic.List<int[]>();
    Items(top, GetMenu(top), name, found);
    uint pid; GetWindowThreadProcessId(top, out pid);
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid && IsWindowVisible(h) && ClassOf(h) == "#32768") Items(h, SendMessage(h, 0x01E1, IntPtr.Zero, IntPtr.Zero), name, found);
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@

# Screen points and element rectangles are physical pixels on every monitor.
$dpi = [DriverInput]::DpiAware()

function Get-Window($h) {
  $fpid = [uint32]0
  [DriverInput]::GetWindowThreadProcessId($h, [ref]$fpid) | Out-Null
  # Each process's name once per run: the owned-window search reads every
  # visible window's.
  if ($null -eq $script:processNames) { $script:processNames = @{} }
  if ($script:processNames.ContainsKey($fpid)) { $name = $script:processNames[$fpid] }
  else {
    $name = ''
    try { $name = (Get-Process -Id $fpid -ErrorAction Stop).ProcessName.ToLowerInvariant() + '.exe' } catch { $name = '?' }
    $script:processNames[$fpid] = $name
  }
  return @{ process = $name; title = [DriverInput]::Title($h) }
}
# The window in front, and whether Windows counts it as shown.
function Get-Foreground {
  $h = [DriverInput]::GetForegroundWindow()
  $w = Get-Window $h
  $w.shown = [Win32Find]::Shown($h)
  return $w
}
function Test-Guard($e, $w) {
  return ((-not $e.process) -or ($w.process -eq $e.process)) -and ((-not $e.title) -or ($w.title -match $e.title))
}

# The screen point of a mouse step: the point itself, or the middle of the
# one element the target names (README.md, section Steps file), polled for
# up to two seconds since a menu takes a moment to open.
function Resolve-Target($e) {
  $t = $e.target
  if ($null -ne $t.x) { return @([int]$t.x, [int]$t.y) }
  Initialize-Uia
  $AE = [System.Windows.Automation.AutomationElement]
  $what = if ($t.id) { "id '$($t.id)'" } else { "name '$($t.name)'" }
  if ($t.control) { $what += " control $($t.control)" }
  $prop = if ($t.id) { $AE::AutomationIdProperty } else { $AE::NameProperty }
  $value = if ($t.id) { [string]$t.id } else { [string]$t.name }
  $cond = New-Object System.Windows.Automation.PropertyCondition($prop, $value)
  $pick = 0
  if ($null -ne $t.index) { $pick = [int]$t.index }
  $deadline = (Get-Date).AddMilliseconds(2000)
  $found = @()
  $script:readErrors = 0; $script:lastReadError = ''
  do {
    $found = @()
    $via = 'uia'
    $tops = @()
    foreach ($root in $AE::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)) {
      try {
        $h = [IntPtr]$root.Current.NativeWindowHandle
        if (-not (Test-Guard $e (Get-Window $h))) { continue }
        $tops += $h
        foreach ($el in $root.FindAll([System.Windows.Automation.TreeScope]::Subtree, $cond)) {
          $c = $el.Current
          if ($t.control -and $c.ControlType.ProgrammaticName -ne "ControlType.$($t.control)") { continue }
          if ($c.BoundingRectangle.IsEmpty -or $c.IsOffscreen) { continue }
          $found += $c.BoundingRectangle
        }
      } catch { $script:readErrors += 1; $script:lastReadError = $_.Exception.Message }   # an element that went away while it was read
    }
    # Owned windows the guard names (a common file dialog), which UI
    # Automation does not list among the desktop's children. The window in
    # front is read right before them, for the log of a target not found.
    $front = Get-Foreground
    foreach ($h in [Win32Find]::Tops()) {
      if ($tops -contains $h) { continue }
      try {
        if (-not (Test-Guard $e (Get-Window $h))) { continue }
        $tops += $h
        foreach ($el in $AE::FromHandle($h).FindAll([System.Windows.Automation.TreeScope]::Subtree, $cond)) {
          $c = $el.Current
          if ($t.control -and $c.ControlType.ProgrammaticName -ne "ControlType.$($t.control)") { continue }
          if ($c.BoundingRectangle.IsEmpty -or $c.IsOffscreen) { continue }
          $found += $c.BoundingRectangle
        }
      } catch { $script:readErrors += 1; $script:lastReadError = $_.Exception.Message }
    }
    if ($found.Count -le $pick) {
      $w32 = @(Find-Win32 $t $tops)
      if ($w32.Count -gt 0) { $found = $w32; $via = 'win32' }
    }
    # With an index, the search waits until that many matches have shown.
    if ($found.Count -gt $pick) { break }
    Start-Sleep -Milliseconds 150
  } while ((Get-Date) -lt $deadline)
  if ($found.Count -eq 0 -or $pick -ge $found.Count -or ($found.Count -gt 1 -and $null -eq $t.index)) {
    Write-Log "target ${what}: $($found.Count) match(es); stopped"
    Write-TargetContext $e $AE $tops $front
    Write-Host "input-driver: $what matched $($found.Count) element(s) in the guard's windows; a mouse step needs exactly one, or an index"
    Stop-Run 5
  }
  $r = $found[$pick]
  Write-Log "target $what via $via rect=[$([int]$r.X),$([int]$r.Y),$([int]$r.Width)x$([int]$r.Height)] matches=$($found.Count)"
  return @([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2))
}

# Stops the run (exit 3) unless the window under the point matches the guard.
function Assert-Under($e, $x, $y) {
  $w = Get-Window ([DriverInput]::RootAt($x, $y))
  if (-not (Test-Guard $e $w)) {
    $root = [DriverInput]::RootAt($x, $y); $hit = [DriverInput]::At($x, $y)
    Write-Log "guard MISMATCH at ($x,$y) wanted process=$($e.process) title=$($e.title) got process=$($w.process) title=$($w.title) root=$root class=$([Win32Find]::ClassOf($root)) hit=$hit class=$([Win32Find]::ClassOf($hit))"
    Write-Host "input-driver: the window under ($x,$y) is $($w.process) '$($w.title)', not the one the steps named; stopped"
    Stop-Run 3
  }
  return $w
}

# .NET's UI Automation client reads classic Win32 controls only through its
# client-side providers. They are registered once, before the first search,
# where they load; where they do not (README.md, Limits), the Win32 search
# below still finds edit boxes, buttons and menu items.
function Initialize-Uia {
  if ($script:uiaReady) { return }
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
  try {
    Add-Type -AssemblyName UIAutomationClientsideProviders
    $table = [UIAutomationClientsideProviders.UIAutomationClientSideProviders]::ClientSideProviderDescriptionTable
    [System.Windows.Automation.ClientSettings]::RegisterClientSideProviders($table)
    Write-Log "uia client-side providers registered: $($table.Count)"
  } catch { Write-Log "uia client-side providers: $($_.Exception.ToString())" }
  $script:uiaReady = $true
}

# The Win32 search of README.md's element table, for classic controls that
# UI Automation shows only as bare panes. Returns rectangles with X, Y,
# Width, Height.
function Find-Win32($t, $tops) {
  $boxes = @()
  if ($t.id -and ($t.id -match '^[0-9]+$') -and (-not $t.control -or $t.control -in @('Edit', 'Button'))) {
    $cls = if ($t.control) { [string]$t.control } else { $null }
    foreach ($h in $tops) { $boxes += @([Win32Find]::Controls($h, [int]$t.id, $cls)) }
  } elseif ($t.name -and $t.control -eq 'MenuItem') {
    foreach ($h in $tops) { $boxes += @([Win32Find]::MenuItems($h, [string]$t.name)) }
  }
  # A pop-up menu is found from every window of its process: keep each once.
  $seen = @{}
  foreach ($b in $boxes) {
    $k = "$($b[0]),$($b[1]),$($b[2]),$($b[3])"
    if ($seen.ContainsKey($k)) { continue }
    $seen[$k] = $true
    [pscustomobject]@{ X = $b[0]; Y = $b[1]; Width = $b[2] - $b[0]; Height = $b[3] - $b[1] }
  }
}

# For a target that was not found: which top-level windows the guard took,
# and the first elements under each, so the log shows what the search saw.
# The last line is the window that was in front at the search's last look,
# whether it met the guard and whether it was shown.
function Write-TargetContext($e, $AE, $tops, $front) {
  if ($script:readErrors -gt 0) { Write-Log "  read errors: $($script:readErrors), last: $($script:lastReadError)" }
  $all = $AE::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
  Write-Log "  top-level windows: $($all.Count)"
  foreach ($root in $all) {
    try {
      $w = Get-Window ([IntPtr]$root.Current.NativeWindowHandle)
      $ok = Test-Guard $e $w
      Write-Log "  window process=$($w.process) title='$($w.title)' class=$($root.Current.ClassName) guard=$ok"
      if (-not $ok) { continue }
      $n = 0
      foreach ($el in $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)) {
        $c = $el.Current
        Write-Log "    $($c.ControlType.ProgrammaticName) name='$($c.Name)' id='$($c.AutomationId)' offscreen=$($c.IsOffscreen) rect=$($c.BoundingRectangle)"
        $n++
        if ($n -ge 40) { Write-Log '    ...'; break }
      }
    } catch { Write-Log "  window read error: $($_.Exception.Message)" }
  }
  # What the Win32 search saw in the same windows: child controls and menu texts.
  foreach ($h in $tops) {
    foreach ($line in [Win32Find]::Describe($h, 40)) { Write-Log "  win32 $line" }
  }
  Write-Log "  foreground at the last look: process=$($front.process) title='$($front.title)' shown=$($front.shown) guard=$(Test-Guard $e $front)"
}

# Checks the window under the point against the step's guard, moves the
# pointer there and reads it back. Returns the point.
function Move-Pointer($e) {
  $pt = Resolve-Target $e
  $x = $pt[0]; $y = $pt[1]
  $w = Assert-Under $e $x $y
  [DriverInput]::MouseMove($x, $y)
  Start-Sleep -Milliseconds $GapMs
  $c = [DriverInput]::Cursor()
  if ([Math]::Abs($c[0] - $x) -gt 2 -or [Math]::Abs($c[1] - $y) -gt 2) {
    Write-Log "pointer sent to ($x,$y) is at ($($c[0]),$($c[1])); stopped"
    Write-Host "input-driver: Windows took the pointer move to ($x,$y) and did not make it (the pointer is at $($c[0]),$($c[1])); stopped"
    Stop-Run 4
  }
  Write-Log "move ($x,$y) over process=$($w.process) title=$($w.title)"
  return @($x, $y)
}

# Anything that throws (Windows refusing SendInput, say) stops the run as 4.
# Its own writes may fail too (a log that cannot be written is one way in), and
# an error inside a trap is not caught by it, so they never stand between the
# error and the clean-up.
trap {
  try { Write-Log "error: $($_.Exception.Message)" } catch { }
  try { Write-Host "input-driver: $($_.Exception.Message)" } catch { }
  Stop-Run 4
}

# Plan first: a refused steps file sends nothing.
$json = & node (Join-Path $here 'plan.mjs') $Steps
if ($LASTEXITCODE -ne 0) { Write-Log "plan refused $Steps (rc=$LASTEXITCODE)"; exit 2 }
$events = $json | ConvertFrom-Json
Write-Log "start $Steps events=$(@($events).Count) dpi=$dpi"

foreach ($e in $events) {
  switch ($e.type) {
    'assert' {
      if ($e.any) { $fg = Get-Foreground; Write-Log "guard any (foreground process=$($fg.process) title=$($fg.title))"; break }
      $fg = Get-Foreground
      # A guard with "within" waits for its window (README.md, section Steps
      # file); a wait of 0 is one look.
      if ($null -ne $e.within) {
        $deadline = (Get-Date).AddMilliseconds([int]$e.within)
        $hidden = $false
        while (-not ((Test-Guard $e $fg) -and $fg.shown) -and (Get-Date) -lt $deadline) {
          if ((Test-Guard $e $fg) -and -not $hidden) { $hidden = $true; Write-Log "guard's window in front, not shown yet (process=$($fg.process) title=$($fg.title))" }
          Start-Sleep -Milliseconds 50; $fg = Get-Foreground
        }
        Write-Log "guard waited (within $($e.within)) foreground process=$($fg.process) title=$($fg.title) shown=$($fg.shown)"
        if ((Test-Guard $e $fg) -and -not $fg.shown) {
          Write-Log "guard NOT SHOWN wanted process=$($e.process) title=$($e.title): in front, not shown within $($e.within) ms"
          Write-Host "input-driver: the foreground window is $($fg.process) '$($fg.title)', the one the steps named, but Windows did not show it within $($e.within) ms; stopped"
          Stop-Run 3
        }
      }
      if (-not (Test-Guard $e $fg)) {
        Write-Log "guard MISMATCH wanted process=$($e.process) title=$($e.title) got process=$($fg.process) title=$($fg.title)"
        Write-Host "input-driver: the foreground window is $($fg.process) '$($fg.title)', not the one the steps named; stopped"
        Stop-Run 3
      }
      break
    }
    'sleep' { Write-Log "sleep $($e.ms)"; Start-Sleep -Milliseconds $e.ms; break }
    'vk' {
      $vk = [uint16][Convert]::ToInt32($e.vk, 16)
      if ($e.scan) { [DriverInput]::VkScan($vk, [bool]$e.up, [bool]$e.ext) }
      else { [DriverInput]::Vk($vk, [bool]$e.up) }
      # Down before up, so a key is held from the moment it is sent.
      if ($e.up) { foreach ($k in @($script:held | Where-Object { $_.vk -eq $vk })) { $script:held.Remove($k) } }
      else {
        [void]$script:held.Add([pscustomobject]@{ vk = $vk; scan = [bool]$e.scan; ext = [bool]$e.ext })
        if ($vk -eq 0x14 -or $vk -eq 0x90) { $script:toggled[[int]$vk] = 1 + [int]$script:toggled[[int]$vk] }
      }
      Write-Log "vk $($e.vk) $(if ($e.up) { 'up' } else { 'down' })$(if ($e.scan) { ' scan' + $(if ($e.ext) { ' ext' } else { '' }) } else { '' })$(if ($e.release) { ' release' } else { '' })"
      Start-Sleep -Milliseconds $GapMs
      # Windows makes a right Alt AltGr by holding a left Ctrl for it
      # (docs/technical/session-format.md, section Modifiers). After the right
      # Alt goes down and after each key event (down and up) sent while it is
      # held, the log says whether the left Ctrl is down, whether the steps
      # hold a left Ctrl of their own (then the left Ctrl says nothing about
      # AltGr), and which window and layout were in front (#1135).
      if (@($script:held | Where-Object { $_.vk -eq 0xa5 }).Count -gt 0) {
        $h = [DriverInput]::GetForegroundWindow()
        $fg = Get-Window $h
        $own = if (@($script:held | Where-Object { $_.vk -eq 0x11 }).Count -gt 0) { 'held' } else { 'none' }
        Write-Log "altgr held: left ctrl $(if ([DriverInput]::LeftCtrlDown()) { 'down' } else { 'up' }), steps' own left ctrl $own, foreground $($fg.process) '$($fg.title)' layout 0x$(([DriverLayout]::Of($h)).ToInt64().ToString('x'))"
      }
      break
    }
    'char' {
      $s = [string]$e.char
      if ($s.Length -ne 1 -or -not [DriverInput]::Char($s[0], [bool]$e.scan)) {
        Write-Log "char U+$(([int][char]$s[0]).ToString('X4')) is not on the layout; stopped"
        Write-Host "input-driver: '$s' has no key on this layout; use a text step for it"
        Stop-Run 4
      }
      Write-Log "char U+$(([int][char]$s[0]).ToString('X4'))"
      Start-Sleep -Milliseconds $GapMs
      break
    }
    'unicode' {
      [DriverInput]::Unicode([string]$e.char)
      Write-Log "unicode U+$(([int][char]([string]$e.char)[0]).ToString('X4'))"
      Start-Sleep -Milliseconds $GapMs
      break
    }
    'layout' {
      # The guard before this step has just checked the foreground window.
      $h = [DriverInput]::GetForegroundWindow()
      $before = [DriverLayout]::Of($h)
      $had = $false
      $hkl = [DriverLayout]::Load([string]$e.id, [ref]$had)
      if ($hkl -eq [IntPtr]::Zero) {
        Write-Log "layout $($e.id) could not be loaded; stopped"
        Write-Host "input-driver: keyboard layout $($e.id) could not be loaded"
        Stop-Run 4
      }
      [void]$script:layouts.Add([pscustomobject]@{ id = [string]$e.id; hwnd = $h; before = $before; hkl = $hkl; unload = -not $had })
      [DriverLayout]::Ask($h, $hkl) | Out-Null
      $deadline = (Get-Date).AddMilliseconds(2000)
      while ([DriverLayout]::Of($h) -ne $hkl -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 20 }
      if ([DriverLayout]::Of($h) -ne $hkl) {
        Write-Log "layout $($e.id) not taken by the window (it has 0x$(([DriverLayout]::Of($h)).ToInt64().ToString('x'))); stopped"
        Write-Host "input-driver: the window did not take keyboard layout $($e.id)"
        Stop-Run 4
      }
      # The wait's clock starts when the window has reported the layout.
      $clock = [Diagnostics.Stopwatch]::StartNew()
      Write-Log "layout $($e.id) taken (0x$($hkl.ToInt64().ToString('x')), was 0x$($before.ToInt64().ToString('x')))"
      # An altgr key follows this step (the planner's mark): Windows makes the
      # right Alt AltGr only a moment after the window reports the layout, so
      # the step looks until it does, and stops the run when the limit passes
      # first (README.md, section Steps file). The guard is not checked again
      # between looks: a look that counts reached no window.
      if ($e.altgr) {
        $looks = 0
        while ($true) {
          $looks++
          $saw = [DriverInput]::LookAltGr()
          $ms = $clock.ElapsedMilliseconds
          if ($saw -eq 'altgr') { Write-Log "layout $($e.id) right Alt is AltGr after $ms ms, $looks look(s)"; break }
          if ($saw -ne 'plain') {
            Write-Log "layout $($e.id) could not look whether the right Alt is AltGr: $saw; stopped"
            Write-Host "input-driver: could not look whether the right Alt is AltGr on keyboard layout $($e.id): $saw"
            Stop-Run 4
          }
          if ($ms -ge $AltGrMs) {
            $fg = Get-Foreground
            Write-Log "layout $($e.id) right Alt not AltGr after $ms ms, $looks look(s), foreground $($fg.process) '$($fg.title)'; stopped"
            Write-Host "input-driver: the right Alt did not become AltGr on keyboard layout $($e.id) within $AltGrMs ms of the window taking it"
            Stop-Run 4
          }
          Start-Sleep -Milliseconds 20
        }
      }
      break
    }
    'move' { Move-Pointer $e | Out-Null; break }
    'click' {
      $pt = Move-Pointer $e
      for ($n = 0; $n -lt [int]$e.count; $n++) {
        # Each press is checked again where the pointer is: a window that came
        # up under it since the move (a hover pop-up, say) stops the run.
        $c = [DriverInput]::Cursor()
        Assert-Under $e $c[0] $c[1] | Out-Null
        [DriverInput]::MouseButton($pt[0], $pt[1], [string]$e.button, $false)
        Start-Sleep -Milliseconds $GapMs
        [DriverInput]::MouseButton($pt[0], $pt[1], [string]$e.button, $true)
        Start-Sleep -Milliseconds $GapMs
      }
      Write-Log "click $($e.button) x$($e.count) at ($($pt[0]),$($pt[1]))"
      break
    }
    default { Write-Log "unknown event $($e.type)"; Stop-Run 4 }
  }
}
Write-Log 'done'
Stop-Run 0
