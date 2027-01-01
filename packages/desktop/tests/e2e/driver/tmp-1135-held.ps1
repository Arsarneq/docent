# tmp-1135-held.ps1: temporary measurement for #1135, removed before the pull request.
#
# -Mode held: one run of the driver (wait, guard, layout 00000406, AltGr held
#   with e, Alt+F4) into a window of this script's own, with ctfmon.exe
#   suspended from when the driver's log file appears until 700 ms after the
#   window reports the Danish layout. Says what the box held and what the
#   driver logged.
# -Mode test: the driver's own test, then the steps of its case 14 once more
#   (guard, layout 00000409, key altgr, with -AltGrMs 0).
# Sends keys: only for a machine nobody is using.

param([Parameter(Mandatory = $true)][ValidateSet('held', 'test')][string]$Mode)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$drive = Join-Path $here 'drive.ps1'
$work = Join-Path ([IO.Path]::GetTempPath()) ("tmp-1135-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $work | Out-Null
$ps = (Get-Process -Id $PID).Path
$psName = ([IO.Path]::GetFileName($ps)).ToLowerInvariant()
function Now { (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ') }

$native = @"
using System;
using System.Runtime.InteropServices;
public static class Tmp1135 {
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("ntdll.dll")] static extern int NtSuspendProcess(IntPtr h);
  [DllImport("ntdll.dll")] static extern int NtResumeProcess(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetKeyboardLayout(uint thread);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public static bool Hold(uint pid, bool hold) {
    IntPtr h = OpenProcess(0x0800, false, pid);
    if (h == IntPtr.Zero) return false;
    int r = hold ? NtSuspendProcess(h) : NtResumeProcess(h);
    CloseHandle(h);
    return r == 0;
  }
  public static long Layout(IntPtr h) { uint pid; return GetKeyboardLayout(GetWindowThreadProcessId(h, out pid)).ToInt64(); }
}
"@
Add-Type -TypeDefinition $native
Add-Type -AssemblyName System.Windows.Forms

# A window with one text box, which writes what the box holds when it closes
# and closes itself after 60 s.
function Start-Window($out) {
  $form = @"
Add-Type -AssemblyName System.Windows.Forms
`$f = New-Object Windows.Forms.Form
`$f.Text = 'input-driver-test'
`$f.TopMost = `$true
`$f.Width = 500; `$f.Height = 180
`$t = New-Object Windows.Forms.TextBox
`$t.Dock = 'Fill'; `$t.Multiline = `$true
`$f.Controls.Add(`$t)
`$timer = New-Object Windows.Forms.Timer
`$timer.Interval = 60000
`$timer.add_Tick({ `$f.Close() })
`$timer.Start()
`$f.add_Shown({ `$f.Activate(); `$t.Focus() })
`$f.add_FormClosing({ [IO.File]::WriteAllText('$out', `$t.Text, (New-Object Text.UTF8Encoding `$false)) })
[Windows.Forms.Application]::Run(`$f)
"@
  $p = Start-Process -FilePath $ps -ArgumentList @('-NoProfile', '-STA', '-Command', $form) -PassThru
  $deadline = (Get-Date).AddSeconds(20)
  while ((Get-Date) -lt $deadline) {
    $p.Refresh()
    if ($p.MainWindowTitle -eq 'input-driver-test') { break }
    Start-Sleep -Milliseconds 200
  }
  Start-Sleep -Milliseconds 800
  return $p
}
function Close-Window($p) {
  if (-not $p -or $p.HasExited) { return }
  try { [void]$p.CloseMainWindow(); if (-not $p.WaitForExit(5000)) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } } catch { }
}
function Write-Steps($steps) {
  $f = Join-Path $work ("steps-" + [Guid]::NewGuid().ToString('N').Substring(0, 6) + '.json')
  [IO.File]::WriteAllText($f, (ConvertTo-Json -InputObject @($steps) -Depth 5 -Compress), (New-Object Text.UTF8Encoding $false))
  return $f
}
$guard = @{ window = @{ process = $psName; title = '^input-driver-test$' } }

if ($Mode -eq 'test') {
  & $ps -NoProfile -ExecutionPolicy Bypass -File (Join-Path $here 'drive.test.ps1') | Out-Host
  $rcTest = $LASTEXITCODE
  $layoutName = [System.Windows.Forms.InputLanguage]::CurrentInputLanguage.LayoutName
  $out = Join-Path $work 'again.txt'
  $log = Join-Path $work 'again.log'
  $p = Start-Window $out
  try {
    & $ps -NoProfile -ExecutionPolicy Bypass -File $drive -Steps (Write-Steps @($guard, @{ layout = '00000409' }, @{ key = 'altgr' })) -Log $log -AltGrMs 0 | Out-Host
    $rcAgain = $LASTEXITCODE
  } finally { Close-Window $p }
  if (Test-Path $log) { Get-Content $log | ForEach-Object { Write-Host "  again log: $_" } }
  $stop = @(Get-Content $log -ErrorAction SilentlyContinue | Where-Object { $_ -match ' layout 00000409 right Alt not AltGr after \d+ ms, 1 look\(s\), ' }).Count
  Write-Host "TMP1135 RESULT test: rc=$rcTest; case 14's steps again: rc=$rcAgain, stop lines with 1 look=$stop; machine layout '$layoutName'"
  exit $rcTest
}

# -Mode held
$ctfmon = @(Get-Process ctfmon -ErrorAction SilentlyContinue | ForEach-Object { [uint32]$_.Id })
Write-Host "TMP1135 held: ctfmon pids $($ctfmon -join ','); machine layout '$([System.Windows.Forms.InputLanguage]::CurrentInputLanguage.LayoutName)'; began $(Now)"
if ($ctfmon.Count -eq 0) { Write-Host 'TMP1135 RESULT held: no ctfmon to hold'; exit 9 }
# A process of its own lets ctfmon go after 30 s, whatever happens here.
$letGo = "Add-Type -TypeDefinition @'`n$native`n'@`nStart-Sleep -Seconds 30`n" + (($ctfmon | ForEach-Object { "[void][Tmp1135]::Hold($_, `$false)" }) -join "`n")
$letGoFile = Join-Path $work 'let-go.ps1'
[IO.File]::WriteAllText($letGoFile, $letGo)
Start-Process -FilePath $ps -WindowStyle Hidden -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $letGoFile) | Out-Null

$out = Join-Path $work 'held.txt'
$log = Join-Path $work 'held.log'
$said = Join-Path $work 'held-said.txt'
$p = Start-Window $out
$h = $p.MainWindowHandle
$steps = Write-Steps @(@{ wait = 500 }, $guard, @{ layout = '00000406' }, @{ down = 'altgr'; scan = $true }, @{ key = 'e'; scan = $true }, @{ up = 'altgr'; scan = $true }, @{ key = 'alt+f4' })
$d = Start-Process -FilePath $ps -NoNewWindow -PassThru -RedirectStandardOutput $said -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $drive, '-Steps', $steps, '-Log', $log)
$null = $d.Handle
$heldAt = ''; $danishAt = ''; $letAt = ''
try {
  $deadline = (Get-Date).AddSeconds(30)
  while (-not (Test-Path $log) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 5 }
  foreach ($id in $ctfmon) { [void][Tmp1135]::Hold($id, $true) }
  $heldAt = Now
  $deadline = (Get-Date).AddSeconds(10)
  while ((([Tmp1135]::Layout($h)) -band 0xffff) -ne 0x0406 -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 5 }
  $danishAt = if ((([Tmp1135]::Layout($h)) -band 0xffff) -eq 0x0406) { Now } else { 'never' }
  Start-Sleep -Milliseconds 700
} finally {
  # The time is read right before ctfmon is let go.
  $letAt = Now
  foreach ($id in $ctfmon) { [void][Tmp1135]::Hold($id, $false) }
}
$d.WaitForExit(40000) | Out-Null
$rc = if ($d.HasExited) { $d.ExitCode } else { 'still running' }
$p.WaitForExit(10000) | Out-Null
$got = if (Test-Path $out) { [IO.File]::ReadAllText($out) } else { '<no output>' }
Close-Window $p
if (Test-Path $said) { Get-Content $said | ForEach-Object { Write-Host "  driver said: $_" } }
if (Test-Path $log) { Get-Content $log | ForEach-Object { Write-Host "  driver log: $_" } }
$line = @(Get-Content $log -ErrorAction SilentlyContinue | Where-Object { $_ -match ' layout 00000406 right Alt (is|not) AltGr ' }) | Select-Object -First 1
$looks = if ($line -match ', (\d+) look\(s\)') { [int]$Matches[1] } else { 0 }
$stamp = if ($line) { ($line -split ' ')[0] } else { 'none' }
$after = ($line -and $letAt -and ([string]::CompareOrdinal($stamp, $letAt) -gt 0))
$euro = ($got -ceq [string][char]0x20AC)
Write-Host "TMP1135 RESULT held: euro typed=$euro (box U+$((($got.ToCharArray() | ForEach-Object { ([int]$_).ToString('X4') }) -join ' U+'))); driver rc=$rc; ctfmon held $heldAt; window Danish $danishAt; ctfmon let go $letAt; wait line stamped $stamp, looks=$looks, after the let go=$after"
exit 0
