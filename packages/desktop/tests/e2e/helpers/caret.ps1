# caret.ps1: prints where the text caret of one process's main window stands,
# for the suite's input method cases. The edit box shows a composition before
# it is text of its own, so its caret moves while its text stays empty.
# Windows gives the caret without asking the program, so a held program is
# read too. Sends no input.
#
#   caret.ps1 -ProcessId <pid>
#
# Exit 0, or 2 where the window has no caret.
param([Parameter(Mandatory = $true)][int]$ProcessId)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class Caret {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int l, t, r, b; }
  [StructLayout(LayoutKind.Sequential)] public struct GUITHREADINFO {
    public int cbSize; public int flags; public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret; public RECT rcCaret;
  }
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint thread, ref GUITHREADINFO info);
  public static GUITHREADINFO Of(IntPtr window) {
    uint process; uint thread = GetWindowThreadProcessId(window, out process);
    var info = new GUITHREADINFO(); info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
    GetGUIThreadInfo(thread, ref info);
    return info;
  }
}
"@
$info = [Caret]::Of((Get-Process -Id $ProcessId).MainWindowHandle)
if ($info.hwndCaret -eq [IntPtr]::Zero) { Write-Output 'caret: none'; exit 2 }
Write-Output ('caret: {0},{1}' -f $info.rcCaret.l, $info.rcCaret.t)
exit 0
