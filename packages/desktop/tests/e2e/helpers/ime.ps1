# ime.ps1: reads or sets the input language and the input method state of one
# program's keyboard window, for the suite's input method cases. It is the
# test's tool, not part of Docent: it posts the same request the language
# switcher posts and asks the input method through its own default window.
#
#   ime.ps1 -ProcessId <pid> -Action state|japanese|on|off
#   ime.ps1 -Action install
#
# install   adds Japanese to the user's languages and loads its layout, where
#           it is missing; the suite calls it only on a CI runner
#
# state     prints the layout and the input method state
# japanese  asks for the Japanese layout where the window has another
# on        asks the input method on, in hiragana
# off       asks the input method off
#
# State, on and off ask again until the state line has an answer, and the one
# asked for, for 15 seconds at most: a program held by its input method answers
# late, and a request it has not taken within a second is dropped.
# Every action ends with the state line. Exit 0, or 2 where the window or the
# Japanese layout is missing.
param(
  [int]$ProcessId = 0,
  [Parameter(Mandatory = $true)][ValidateSet('state', 'japanese', 'on', 'off', 'install')][string]$Action
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class Ime {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int l, t, r, b; }
  [StructLayout(LayoutKind.Sequential)] public struct GUITHREADINFO {
    public int cbSize; public int flags; public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret; public RECT rcCaret;
  }
  [DllImport("user32.dll")] public static extern int GetKeyboardLayoutList(int count, [Out] IntPtr[] list);
  [DllImport("user32.dll")] public static extern IntPtr GetKeyboardLayout(uint thread);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint thread, ref GUITHREADINFO info);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr window, uint message, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeoutW(IntPtr window, uint message, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);
  [DllImport("imm32.dll")] public static extern IntPtr ImmGetDefaultIMEWnd(IntPtr window);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr LoadKeyboardLayoutW(string id, uint flags);
  public static IntPtr Keyboard(IntPtr window) {
    uint process; uint thread = GetWindowThreadProcessId(window, out process);
    var info = new GUITHREADINFO(); info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
    if (GetGUIThreadInfo(thread, ref info) && info.hwndFocus != IntPtr.Zero) return info.hwndFocus;
    return window;
  }
  public static long Layout(IntPtr window) {
    uint process; uint thread = GetWindowThreadProcessId(window, out process);
    return GetKeyboardLayout(thread).ToInt64() & 0xFFFFFFFFL;
  }
  // WM_IME_CONTROL to the input method's default window; -1 where it gave no answer.
  public static long Control(IntPtr window, int command, long value) {
    IntPtr ime = ImmGetDefaultIMEWnd(Keyboard(window));
    if (ime == IntPtr.Zero) return -1;
    IntPtr answer;
    IntPtr sent = SendMessageTimeoutW(ime, 0x0283, (IntPtr)command, (IntPtr)value, 0x0002, 1000, out answer);
    return sent == IntPtr.Zero ? -1 : answer.ToInt64();
  }
}
"@
if ($Action -eq 'install') {
  $list = Get-WinUserLanguageList
  if (-not ($list | Where-Object { $_.LanguageTag -eq 'ja-JP' -or $_.LanguageTag -eq 'ja' })) { $list.Add('ja-JP'); Set-WinUserLanguageList $list -Force }
  $hkl = [Ime]::LoadKeyboardLayoutW('00000411', 0)
  Write-Output ('ime: Japanese layout 0x{0:x8}' -f ($hkl.ToInt64() -band 0xFFFFFFFFL))
  if ($hkl -eq [IntPtr]::Zero) { exit 2 }
  exit 0
}
$p = Get-Process -Id $ProcessId
for ($i = 0; $i -lt 50 -and $p.MainWindowHandle -eq [IntPtr]::Zero; $i++) { Start-Sleep -Milliseconds 200; $p.Refresh() }
$w = $p.MainWindowHandle
if ($w -eq [IntPtr]::Zero) { Write-Output 'ime: no window'; exit 2 }
function State { 'ime: layout=0x{0:x8} open={1} conversion={2}' -f [Ime]::Layout($w), [Ime]::Control($w, 5, 0), [Ime]::Control($w, 1, 0) }
function Ask([string]$until, [scriptblock]$request) {
  $watch = [Diagnostics.Stopwatch]::StartNew()
  do { & $request; Start-Sleep -Milliseconds 500; $state = State } until ($state -match $until -or $watch.ElapsedMilliseconds -ge 15000)
  Write-Output $state
  exit 0
}
switch ($Action) {
  'state' { Ask 'open=[01] ' { } }
  'japanese' {
    if (([Ime]::Layout($w) -band 0xFFFF) -ne 0x0411) {
      $list = New-Object IntPtr[] 32
      $count = [Ime]::GetKeyboardLayoutList(32, $list)
      $japanese = $list[0..($count - 1)] | Where-Object { ($_.ToInt64() -band 0xFFFF) -eq 0x0411 } | Select-Object -First 1
      if (-not $japanese) { Write-Output 'ime: no Japanese layout is installed'; exit 2 }
      Write-Output 'ime: asking for the Japanese layout'
      [void][Ime]::PostMessageW([Ime]::Keyboard($w), 0x0050, [IntPtr]::Zero, $japanese)
      Start-Sleep -Milliseconds 1000
    } else { Write-Output 'ime: the window has the Japanese layout already' }
  }
  'on' { Ask '0411 open=1 conversion=9$' { [void][Ime]::Control($w, 6, 1); Start-Sleep -Milliseconds 300; [void][Ime]::Control($w, 2, 9) } }
  'off' { Ask 'open=0 ' { [void][Ime]::Control($w, 6, 0) } }
}
Write-Output (State)
exit 0
