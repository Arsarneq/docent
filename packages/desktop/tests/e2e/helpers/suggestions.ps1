# suggestions.ps1: waits until the Japanese input method shows its list of
# suggestions in one process, or until the list is gone, for the suite's input
# method cases. The list is a window of the process's own, and Windows says
# whether it is shown without asking the process, so a held program is read
# too. A list that never showed is gone too, so wait for shown first. Sends
# no input.
#
#   suggestions.ps1 -ProcessId <pid> -Until shown|gone [-TimeoutMs 30000]
#
# Prints the time it took, in milliseconds. Exit 0, or 3 where it did not come
# within the time.
param(
  [Parameter(Mandatory = $true)][int]$ProcessId,
  [Parameter(Mandatory = $true)][ValidateSet('shown', 'gone')][string]$Until,
  [int]$TimeoutMs = 30000
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class Suggestions {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string cls, string title);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  public static bool Shown(uint of) {
    for (IntPtr w = IntPtr.Zero; (w = FindWindowExW(IntPtr.Zero, w, "mscandui40.candidate", null)) != IntPtr.Zero; ) {
      uint process; GetWindowThreadProcessId(w, out process);
      if (process == of && IsWindowVisible(w)) return true;
    }
    return false;
  }
}
"@
$watch = [Diagnostics.Stopwatch]::StartNew()
while ([Suggestions]::Shown($ProcessId) -ne ($Until -eq 'shown')) {
  if ($watch.ElapsedMilliseconds -ge $TimeoutMs) { Write-Output "suggestions: not $Until within $TimeoutMs ms"; exit 3 }
  Start-Sleep -Milliseconds 50
}
Write-Output "suggestions: $Until after $($watch.ElapsedMilliseconds) ms"
exit 0
