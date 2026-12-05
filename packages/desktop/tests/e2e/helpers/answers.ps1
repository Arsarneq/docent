# answers.ps1: waits until a process's window answers, as a person's program
# does once it has started: its message loop takes a message and UI
# Automation describes a control in it.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File answers.ps1 -Process value-window [-TimeoutMs 15000]
#
# A program the suite starts itself (helpers/value-window.ps1) can still be
# busy starting when a test sends it a key: the first key then goes to a
# window that answers neither the app's input-method question nor its
# description for seconds, and what the test measures comes after the step
# was committed (docent#983). Each try sends WM_NULL with a 500 ms limit
# (SMTO_ABORTIFHUNG) and asks UI Automation for the first control in the window;
# it ends at the first try where both answer. It sends no input. Prints the
# time it took, in milliseconds.
#
# Exit: 0 it answers · 3 no such window within the time · 5 it did not answer
# within the time.

param(
  [Parameter(Mandatory = $true)][string]$Process,
  [int]$TimeoutMs = 15000
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class Answers {
  [DllImport("user32.dll", SetLastError = true)]
  public static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);
  public static bool TakesMessages(IntPtr h) {
    IntPtr r;
    // WM_NULL, SMTO_ABORTIFHUNG.
    return SendMessageTimeout(h, 0, IntPtr.Zero, IntPtr.Zero, 0x0002, 500, out r) != IntPtr.Zero;
  }
}
"@

$watch = [Diagnostics.Stopwatch]::StartNew()
$window = [IntPtr]::Zero
while ($watch.ElapsedMilliseconds -lt $TimeoutMs) {
  $p = Get-Process -Name $Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | Select-Object -First 1
  if ($p) { $window = $p.MainWindowHandle; break }
  Start-Sleep -Milliseconds 100
}
if ($window -eq [IntPtr]::Zero) { Write-Output "no window of $Process within $TimeoutMs ms"; exit 3 }

while ($watch.ElapsedMilliseconds -lt $TimeoutMs) {
  if ([Answers]::TakesMessages($window)) {
    try {
      $root = [System.Windows.Automation.AutomationElement]::FromHandle($window)
      $focus = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
      if ($focus -ne $null) {
        $null = $focus.Current.ControlType
        Write-Output $watch.ElapsedMilliseconds
        exit 0
      }
    } catch { }
  }
  Start-Sleep -Milliseconds 100
}
Write-Output "$Process did not answer within $TimeoutMs ms"
exit 5
