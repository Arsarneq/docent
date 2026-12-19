# text.ps1: prints the text of the edit box of one process's main window
# (WM_GETTEXT on its first child of class Edit), for the suite's input method cases. Sends no input.
#
#   text.ps1 -ProcessId <pid>
param([Parameter(Mandatory = $true)][int]$ProcessId)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class Txt {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string cls, string title);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageTimeoutW(IntPtr h, uint msg, IntPtr w, StringBuilder l, uint flags, uint timeout, out IntPtr result);
}
"@
$p = Get-Process -Id $ProcessId
$edit = [Txt]::FindWindowExW($p.MainWindowHandle, [IntPtr]::Zero, 'Edit', $null)
if ($edit -eq [IntPtr]::Zero) { Write-Output 'text: no edit box'; exit 2 }
$sb = New-Object System.Text.StringBuilder 4096
$r = [IntPtr]::Zero
[void][Txt]::SendMessageTimeoutW($edit, 0x000D, [IntPtr]4096, $sb, 0x0002, 2000, [ref]$r)
Write-Output ('text: ' + ($sb.ToString() | ConvertTo-Json -Compress))
exit 0
