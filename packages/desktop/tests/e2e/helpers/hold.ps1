# hold.ps1: holds one process (every thread suspended) or lets it go again,
# for the suite's case of a program that answers nothing for a while. Sends no input.
#
#   hold.ps1 -ProcessId <pid> -Action hold|release
param(
  [Parameter(Mandatory = $true)][int]$ProcessId,
  [Parameter(Mandatory = $true)][ValidateSet('hold', 'release')][string]$Action
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class Hold {
  [DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr process);
  [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr process);
}
"@
$p = Get-Process -Id $ProcessId
$status = if ($Action -eq 'hold') { [Hold]::NtSuspendProcess($p.Handle) } else { [Hold]::NtResumeProcess($p.Handle) }
Write-Output ("{0}: status 0x{1:x}" -f $Action, $status)
if ($status -ne 0) { exit 2 }
exit 0
