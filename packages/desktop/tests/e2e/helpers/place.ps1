# place.ps1: puts one process's main window in the top or bottom half of the
# left half of the screen, above other windows, and brings it to the front,
# for the suite's cases that need two windows apart. Input: one unassigned key
# (0x88), as
# front.ps1 sends, so call it before a recording starts.
#
#   place.ps1 -ProcessId <pid> -Where top|bottom
param(
  [Parameter(Mandatory = $true)][int]$ProcessId,
  [Parameter(Mandatory = $true)][ValidateSet('top', 'bottom')][string]$Where
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class Place {
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint flags);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
}
"@
$p = Get-Process -Id $ProcessId
for ($i = 0; $i -lt 50 -and $p.MainWindowHandle -eq [IntPtr]::Zero; $i++) { Start-Sleep -Milliseconds 200; $p.Refresh() }
$w = $p.MainWindowHandle
if ($w -eq [IntPtr]::Zero) { Write-Output 'place: no window'; exit 2 }
$area = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$width = [int]($area.Width / 2); $height = [int]($area.Height / 2)
$y = if ($Where -eq 'top') { $area.Top } else { $area.Top + $height }
[void][Place]::SetWindowPos($w, [IntPtr](-1), $area.Left, $y, $width, $height, 0x0040)
[Place]::keybd_event(0x88, 0, 0, [UIntPtr]::Zero); [Place]::keybd_event(0x88, 0, 2, [UIntPtr]::Zero)
[void][Place]::SetForegroundWindow($w)
Start-Sleep -Milliseconds 300
Write-Output ("place: pid {0} at {1},{2} {3}x{4} (screen {5}x{6})" -f $ProcessId, $area.Left, $y, $width, $height, $area.Width, $area.Height)
exit 0
