# message-box.ps1: reads the text of a process's message box.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File message-box.ps1 -Process docent-desktop -Title 'Docent Desktop' -Out <file> [-TimeoutMs 15000]
#
# Waits for a visible top-level dialog window (class '#32770') of the process
# with that title, and writes the names of its text elements, as UI Automation
# reads them, to the file as a JSON array in UTF-8: the message a person reads
# in the box. The panel's alert() is such a box: the app shows it as a native
# message box titled with its window's title, outside the page, so the page's
# own dialog events never see it. Sends no input and leaves the box open.
#
# Exit: 0 written · 3 no such window within the time.

param(
  [Parameter(Mandatory = $true)][string]$Process,
  [Parameter(Mandatory = $true)][string]$Title,
  [Parameter(Mandatory = $true)][string]$Out,
  [int]$TimeoutMs = 15000
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class Box {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  public static string ClassOf(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }
  public static string TitleOf(IntPtr h) { var s = new StringBuilder(512); GetWindowText(h, s, 512); return s.ToString(); }
}
"@

function Find-Box {
  $ids = @(Get-Process -Name $Process -ErrorAction SilentlyContinue | ForEach-Object { [uint32]$_.Id })
  if ($ids.Count -eq 0) { return [IntPtr]::Zero }
  $script:found = [IntPtr]::Zero
  $cb = [Box+EnumProc]{
    param($h, $l)
    if (-not [Box]::IsWindowVisible($h)) { return $true }
    $wpid = [uint32]0
    [Box]::GetWindowThreadProcessId($h, [ref]$wpid) | Out-Null
    if ($ids -notcontains $wpid) { return $true }
    if ([Box]::ClassOf($h) -ne '#32770') { return $true }
    if ([Box]::TitleOf($h) -ne $Title) { return $true }
    $script:found = $h
    return $false
  }
  [Box]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
  return $script:found
}

$deadline = (Get-Date).AddMilliseconds($TimeoutMs)
$h = [IntPtr]::Zero
while ((Get-Date) -lt $deadline) {
  $h = Find-Box
  if ($h -ne [IntPtr]::Zero) { break }
  Start-Sleep -Milliseconds 100
}
if ($h -eq [IntPtr]::Zero) {
  Write-Output "no visible '#32770' window titled '$Title' of $Process within $TimeoutMs ms"
  exit 3
}

# The box draws its text a moment after it shows; read until it holds some.
$texts = @()
while ((Get-Date) -lt $deadline.AddMilliseconds(5000)) {
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($h)
  $cond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Text)
  $texts = @($root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond) |
      ForEach-Object { $_.Current.Name } | Where-Object { $_ })
  if ($texts.Count -gt 0) { break }
  Start-Sleep -Milliseconds 100
}

$json = ConvertTo-Json -InputObject @($texts) -Compress
[System.IO.File]::WriteAllText($Out, $json, (New-Object System.Text.UTF8Encoding($false)))
exit 0
