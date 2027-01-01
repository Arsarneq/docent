# tmp-1135-batch.ps1: temporary measurement for #1135, removed again right after
# the push that starts it.
#
# The driver's own test, then the steps of its case 14 once more (guard, layout
#   00000409, key altgr, with -AltGrMs 0).
# Sends keys: only for a machine nobody is using.

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$drive = Join-Path $here 'drive.ps1'
$work = Join-Path ([IO.Path]::GetTempPath()) ("tmp-1135-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $work | Out-Null
$ps = (Get-Process -Id $PID).Path
$psName = ([IO.Path]::GetFileName($ps)).ToLowerInvariant()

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
