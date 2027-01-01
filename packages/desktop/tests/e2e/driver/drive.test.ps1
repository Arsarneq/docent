# drive.test.ps1: Windows integration test for the input driver.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File packages/desktop/tests/e2e/driver/drive.test.ps1
#
# Opens its own small window with one text box (title "input-driver-test"), drives
# real input into it with drive.ps1, and reads back what the box holds when the
# window closes, and clicks Notepad's edit box by its control id. The window also has a Win32 menu bar (Tools, Add M, which
# writes M into the box), for the menu case, and a button, "click-me", that writes L into
# the box on a left click and R on a right click, for the mouse case. For
# case 15 it also has a window it owns (title "input-driver-owned"), which it
# puts in front before it shows it. Takes over the keyboard and the mouse
# while it runs (README.md, section Files, says for how long): run it only
# on a machine nobody is using. Cases 1 and 4 add their AltGr and layout-key
# parts on a Danish layout only; case 12 sets the Danish layout itself, and
# case 14 runs on the US layout only.
# Exit 0 when every case passes, 1 otherwise.

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$drive = Join-Path $here 'drive.ps1'
$work = Join-Path ([IO.Path]::GetTempPath()) ("input-driver-test-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $work | Out-Null
$host_exe = (Get-Process -Id $PID).Path
$host_name = ([IO.Path]::GetFileName($host_exe)).ToLowerInvariant()
# The Danish cases key on the keyboard LAYOUT, not the language: a machine
# can run an English display language on a Danish keyboard.
Add-Type -AssemblyName System.Windows.Forms
$layout = [System.Windows.Forms.InputLanguage]::CurrentInputLanguage.LayoutName
$danish = ($layout -eq 'Danish')
$script:fails = 0

# A failed check prints the tail of the last driver call's log, so a red
# case in CI shows what the driver saw.
function Say($ok, $what, $detail) {
  if ($ok) { Write-Host "PASS: $what"; return }
  Write-Host "FAIL: $what $detail"; $script:fails++
  if ($script:lastLog -and (Test-Path $script:lastLog)) { Get-Content $script:lastLog -Tail 12 | ForEach-Object { Write-Host "  log: $_" } }
}

# Which search found an element: on a machine whose UI Automation client
# has no client-side providers, a classic control is found only by Win32.
function Test-FoundBy($what) {
  $lines = @(Get-Content $script:lastLog)
  $noProviders = @($lines | Where-Object { $_ -match 'uia client-side providers: ' }).Count -gt 0
  $hit = @($lines | Where-Object { $_ -match [regex]::Escape("target $what via ") }) | Select-Object -First 1
  if (-not $hit) { return $false }
  return (-not $noProviders) -or ($hit -match ' via win32 ')
}

# The target window: a separate process, so its message loop runs while this
# script waits on the driver. It writes the box's text (UTF-8, no BOM) to
# $out when it closes, and closes itself after 40 s, or 120 s with
# -OwnedShownOn, if nothing closes it, also while a case is still running: a
# driver run after that does not find it.
# With -LateMs the window opens that long after its process starts and the
# function returns at once, for the waiting guard's case.
# With -OwnedShownOn the window owns a second one (title "input-driver-owned",
# one button, "owned-button", that writes O into the box and closes the owned
# window), created with the first and not shown. F8 in the main window puts
# the owned one in front, still not shown, and the target shows it once a file
# exists at that path.
function Start-Target($out, [int]$LateMs = 0, [string]$OwnedShownOn = '') {
  $closeMs = 40000
  $owned = ''
  if ($OwnedShownOn) {
    # Case 15's driver runs and waits can take longer than 40 s on a slow
    # machine; its finally closes the target as soon as the case ends.
    $closeMs = 120000
    # No double quote in the text: it is handed to the process on its command
    # line, which would take the quotes out. The owned window is made topmost
    # only as it is shown: it has to be, to stand above the main window, which
    # is topmost, and made topmost when it was created it was in front at once,
    # before any F8.
    $owned = @"
`$q = [string][char]34
Add-Type -Namespace InputDriverTarget -Name Front -MemberDefinition ('[DllImport(' + `$q + 'user32.dll' + `$q + ')] public static extern bool SetForegroundWindow(IntPtr h);')
`$o = New-Object Windows.Forms.Form
`$o.Text = 'input-driver-owned'
`$o.Width = 300; `$o.Height = 120
`$ob = New-Object Windows.Forms.Button
`$ob.Text = 'owned-button'; `$ob.Dock = 'Fill'
`$ob.add_Click({ `$t.AppendText('O'); `$o.Close() })
`$o.Controls.Add(`$ob)
`$f.KeyPreview = `$true
`$f.add_Shown({ `$o.Owner = `$f; [void]`$o.Handle })
`$f.add_KeyDown({ if (`$_.KeyCode -eq 'F8') { [void][InputDriverTarget.Front]::SetForegroundWindow(`$o.Handle) } })
`$watch = New-Object Windows.Forms.Timer
`$watch.Interval = 100
`$watch.add_Tick({ if (Test-Path -LiteralPath '$OwnedShownOn') { `$watch.Stop(); `$o.TopMost = `$true; `$o.Show() } })
`$watch.Start()
"@
  }
  $form = @"
Start-Sleep -Milliseconds $LateMs
Add-Type -AssemblyName System.Windows.Forms
`$f = New-Object Windows.Forms.Form
`$f.Text = 'input-driver-test'
`$f.TopMost = `$true
`$f.Width = 500; `$f.Height = 180
`$t = New-Object Windows.Forms.TextBox
`$t.Dock = 'Fill'; `$t.Multiline = `$true
`$f.Controls.Add(`$t)
`$b = New-Object Windows.Forms.Button
`$b.Text = 'click-me'; `$b.Dock = 'Bottom'; `$b.Height = 50
`$b.add_Click({ `$t.AppendText('L') })
`$b.add_MouseUp({ if (`$_.Button -eq 'Right') { `$t.AppendText('R') } })
`$f.Controls.Add(`$b)
`$m = New-Object Windows.Forms.MainMenu
`$tools = `$m.MenuItems.Add('&Tools')
`$add = `$tools.MenuItems.Add('Add &M')
`$add.add_Click({ `$t.AppendText('M') })
`$f.Menu = `$m
`$timer = New-Object Windows.Forms.Timer
`$timer.Interval = $closeMs
`$timer.add_Tick({ `$f.Close() })
`$timer.Start()
`$f.add_Shown({ `$f.Activate(); `$t.Focus() })
$owned
`$f.add_FormClosing({ [IO.File]::WriteAllText('$out', `$t.Text, (New-Object Text.UTF8Encoding `$false)) })
[Windows.Forms.Application]::Run(`$f)
"@
  $p = Start-Process -FilePath $host_exe -ArgumentList @('-NoProfile', '-STA', '-Command', $form) -PassThru
  if ($LateMs -gt 0) { return $p }
  # Wait until the window is up and has the foreground.
  $deadline = (Get-Date).AddSeconds(15)
  while ((Get-Date) -lt $deadline) {
    $p.Refresh()
    if ($p.MainWindowTitle -eq 'input-driver-test') { break }
    Start-Sleep -Milliseconds 200
  }
  Start-Sleep -Milliseconds 800
  return $p
}

function Write-Steps($steps) {
  $f = Join-Path $work ("steps-" + [Guid]::NewGuid().ToString('N').Substring(0, 6) + '.json')
  # -InputObject keeps a one-step list an array; through the pipeline
  # ConvertTo-Json unwraps it to a lone object (Windows PowerShell 5.1 has no -AsArray).
  [IO.File]::WriteAllText($f, (ConvertTo-Json -InputObject @($steps) -Depth 5 -Compress), (New-Object Text.UTF8Encoding $false))
  return $f
}

# Runs the driver on the steps and returns its exit code. What it said on the
# console is kept in $script:lastSaid. -AltGrMs passes the driver that limit.
function Invoke-Drive($steps, [int]$AltGrMs = -1) {
  $script:lastLog = Join-Path $work ("drive-" + [Guid]::NewGuid().ToString('N').Substring(0, 6) + '.log')
  $more = @()
  if ($AltGrMs -ge 0) { $more = @('-AltGrMs', $AltGrMs) }
  & $host_exe -NoProfile -ExecutionPolicy Bypass -File $drive -Steps (Write-Steps $steps) -Log $script:lastLog @more | Tee-Object -Variable said | Out-Host
  $rc = $LASTEXITCODE
  $script:lastSaid = ($said | Out-String -Width 4096)
  return $rc
}

# Closes a test window a case left open, as when a check throws: the window
# is asked to close, and its process is stopped only if it stays. A window
# stopped by force while it is on a layout with AltGr can leave Windows making
# the right Alt AltGr for the window opened next (README.md, section Limits).
function Close-Target($p) {
  if (-not $p -or $p.HasExited) { return }
  try {
    [void]$p.CloseMainWindow()
    if (-not $p.WaitForExit(5000)) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
  } catch { }
}

# The window in front as Windows gives it: its title, and whether Windows
# counts it as shown.
Add-Type -Namespace InputDriverTest -Name Front -MemberDefinition @'
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
'@
function Get-Front {
  $h = [InputDriverTest.Front]::GetForegroundWindow()
  $s = New-Object Text.StringBuilder 512
  [void][InputDriverTest.Front]::GetWindowText($h, $s, 512)
  return @{ title = $s.ToString(); shown = [InputDriverTest.Front]::IsWindowVisible($h) }
}

# Waits until the window in front has this title, and returns its last look.
# It ends as soon as that holds. Ten seconds is the limit: in 700 runs on the
# windows-2022 runner image the whole check that waits here, the target's
# start included, took under 6 s. Past it the check on what this returns
# fails and says what was in front.
function Wait-Front($title) {
  $deadline = (Get-Date).AddSeconds(10)
  do {
    $w = Get-Front
    if ($w.title -ceq $title) { break }
    Start-Sleep -Milliseconds 50
  } while ((Get-Date) -lt $deadline)
  return $w
}

$guard = @{ window = @{ process = $host_name; title = '^input-driver-test$' } }
$close = @{ key = 'alt+f4' }

# Case 1: exact repeated letters, Unicode text, and a chord that closes.
$expect = 'keep' + 'keeeeeeeeeep' + [string][char]0xE6 + [char]0xF8 + [char]0xE5 + [char]0x20AC
$parts = @($guard, @{ chars = 'keep' }, @{ chars = 'keeeeeeeeeep' }, @{ text = ([string][char]0xE6 + [char]0xF8 + [char]0xE5 + [char]0x20AC) })
if ($danish) {
  # oem_plus is '+' on a Danish layout, and '@' is AltGr+2 there.
  $parts += @{ key = 'oem_plus' }
  $parts += @{ chars = 'a@b' }
  $expect += '+a@b'
}
$parts += $close
$out = Join-Path $work 'case1.txt'
$p = Start-Target $out
$rc = Invoke-Drive $parts
$p.WaitForExit(10000) | Out-Null
$got = if (Test-Path $out) { [IO.File]::ReadAllText($out) } else { '<no output>' }
Say ($rc -eq 0) 'the driver exits 0 on a clean run' "(rc=$rc)"
Say ($got -ceq $expect) 'the box holds exactly what the steps typed' "(got '$got', wanted '$expect')"
if (-not $danish) { Write-Host "SKIP: Danish layout cases (the keyboard layout is '$layout', not Danish)" }

# Case 2: a guard that names another window stops the run before any input.
$out = Join-Path $work 'case2.txt'
$p = Start-Target $out
$rc = Invoke-Drive @(@{ window = @{ process = 'notepad.exe' } }, @{ chars = 'nope' })
Say ($rc -eq 3) 'a guard mismatch exits 3' "(rc=$rc)"
$rc2 = Invoke-Drive @($guard, $close)
$p.WaitForExit(10000) | Out-Null
$got = if (Test-Path $out) { [IO.File]::ReadAllText($out) } else { '<no output>' }
Say ($got -ceq '') 'nothing was typed after the guard mismatch' "(got '$got')"

# Case 4: scan-code mode types the same text as the virtual-key path (the
# app under test then sees a physical key on every press).
$expect4 = 'keep'
$parts4 = @($guard, @{ chars = 'keep'; scan = $true })
if ($danish) {
  $parts4 += @{ key = 'oem_plus'; scan = $true }
  $parts4 += @{ chars = 'a@b'; scan = $true }
  $expect4 += '+a@b'
}
$parts4 += @{ key = 'left'; scan = $true }
$parts4 += @{ key = 'backspace'; scan = $true }
$expect4 = $expect4.Substring(0, $expect4.Length - 2) + $expect4.Substring($expect4.Length - 1)
$parts4 += $close
$out = Join-Path $work 'case4.txt'
$p = Start-Target $out
$rc = Invoke-Drive $parts4
$p.WaitForExit(10000) | Out-Null
$got = if (Test-Path $out) { [IO.File]::ReadAllText($out) } else { '<no output>' }
Say ($rc -eq 0) 'scan mode exits 0' "(rc=$rc)"
Say ($got -ceq $expect4) 'scan mode types exactly what the steps say (Left is an extended key)' "(got '$got', wanted '$expect4')"

# Case 5: mouse steps. A left and a right click on the button, found by its
# name, a move onto it, and a waiting guard on the window already in front,
# which goes on at once. UI Automation exposes the WinForms button as
# ControlType.Pane, not Button, so the control filter names Pane.
$out = Join-Path $work 'case5.txt'
$p = Start-Target $out
$rc = Invoke-Drive @(
  $guard,
  @{ click = @{ name = 'click-me'; control = 'Pane' } },
  @{ click = @{ name = 'click-me'; control = 'Pane' }; button = 'right' },
  @{ move = @{ name = 'click-me' } },
  @{ window = @{ process = $host_name; title = '^input-driver-test$' }; within = 3000 },
  $close
)
$p.WaitForExit(10000) | Out-Null
$got = if (Test-Path $out) { [IO.File]::ReadAllText($out) } else { '<no output>' }
Say ($rc -eq 0) 'mouse steps exit 0' "(rc=$rc)"
Say ($got -ceq 'LR') 'a left and a right click reached the button, once each' "(got '$got', wanted 'LR')"

# Case 6: a mouse step whose element is not in the guard's windows sends nothing.
$out = Join-Path $work 'case6.txt'
$p = Start-Target $out
$rc = Invoke-Drive @($guard, @{ click = @{ name = 'no-such-button' } })
Say ($rc -eq 5) 'an element that is not there exits 5' "(rc=$rc)"
$rc = Invoke-Drive @(@{ window = @{ process = 'notepad.exe' } }, @{ click = @{ name = 'click-me' } })
Say ($rc -eq 5) 'an element in a window the guard does not name is not found' "(rc=$rc)"
$rc2 = Invoke-Drive @($guard, $close)
$p.WaitForExit(10000) | Out-Null
$got = if (Test-Path $out) { [IO.File]::ReadAllText($out) } else { '<no output>' }
Say ($got -ceq '') 'no click was sent for either' "(got '$got')"

# Case 7: a click at a point whose window the guard does not name stops the
# run with exit 3 before the pointer moves. The point is the main screen's
# bottom-right corner, never the test window, which opens near the top left.
Add-Type -AssemblyName System.Windows.Forms
$corner = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$out = Join-Path $work 'case7.txt'
$p = Start-Target $out
$before = [System.Windows.Forms.Cursor]::Position
$rc = Invoke-Drive @($guard, @{ click = @{ x = $corner.Right - 3; y = $corner.Bottom - 3 } })
$after = [System.Windows.Forms.Cursor]::Position
Say ($rc -eq 3) 'a click on a window the guard does not name exits 3' "(rc=$rc)"
Say ($before -eq $after) 'the pointer did not move' "(from $before to $after)"
$rc2 = Invoke-Drive @($guard, $close)
$p.WaitForExit(10000) | Out-Null

# Case 8: a waiting guard waits for a window that opens late, then the input
# goes to it. Without the wait the guard sees another window and stops.
$out = Join-Path $work 'case8.txt'
$p = Start-Target $out -LateMs 2500
$rc = Invoke-Drive @(
  @{ window = @{ process = $host_name; title = '^input-driver-test$' }; within = 20000 },
  @{ chars = 'late' },
  $close
)
$p.WaitForExit(30000) | Out-Null
$got = if (Test-Path $out) { [IO.File]::ReadAllText($out) } else { '<no output>' }
Say ($rc -eq 0) 'a waiting guard on a late window exits 0' "(rc=$rc)"
Say ($got -ceq 'late') 'the keys after the wait reached the late window' "(got '$got', wanted 'late')"

# Case 9: a click on a menu bar item, then on an item of the pop-up menu it
# opens, both found by their shown text; the pop-up's guard follows
# README.md, section Limits.
$out = Join-Path $work 'case9.txt'
$p = Start-Target $out
$rc = Invoke-Drive @(
  $guard,
  @{ click = @{ name = 'Tools'; control = 'MenuItem' } },
  @{ window = @{ process = $host_name } },
  @{ click = @{ name = 'Add M'; control = 'MenuItem' } },
  $guard,
  $close
)
$p.WaitForExit(10000) | Out-Null
$got = if (Test-Path $out) { [IO.File]::ReadAllText($out) } else { '<no output>' }
Say ($rc -eq 0) 'menu clicks exit 0' "(rc=$rc)"
Say (Test-FoundBy "name 'Add M' control MenuItem") 'the pop-up menu item was found, by Win32 where UI Automation has no providers' ''
Say ($got -ceq 'M') 'the menu item ran once' "(got '$got', wanted 'M')"

# Case 10: a click on Notepad's edit box by its control id (README.md,
# section Limits).
$np = Start-Process notepad.exe -PassThru
try {
  $rc = Invoke-Drive @(
    @{ window = @{ process = 'notepad.exe' }; within = 10000 },
    @{ click = @{ id = '15'; control = 'Edit' } }
  )
  Say ($rc -eq 0) 'a click on an edit box by control id exits 0' "(rc=$rc)"
  Say (Test-FoundBy "id '15' control Edit") 'the edit box was found, by Win32 where UI Automation has no providers' ''
} finally { Stop-Process -Id $np.Id -Force -ErrorAction SilentlyContinue }

# Case 13: a click on a button of a window another window owns, Notepad's
# Open dialog, by its control id (README.md, section Limits): Cancel (2)
# closes the dialog.
$np = Start-Process notepad.exe -PassThru
try {
  # The guard that waits for the Open dialog has 20 s: in 700 runs on the
  # windows-2022 runner image, from the guard before it to the dialog shown
  # took up to 9 s (the time between the two "guard waited" lines printed
  # below). A run that passes 20 s stops with exit 3: measure that span again
  # before the number changes. What a waiting guard waits for: README.md,
  # section Steps file.
  $rc = Invoke-Drive @(
    @{ window = @{ process = 'notepad.exe' }; within = 10000 },
    @{ key = 'ctrl+o' },
    @{ window = @{ process = 'notepad.exe'; title = '^Open$' }; within = 20000 },
    @{ click = @{ id = '2'; control = 'Button' } }
  )
  Say ($rc -eq 0) 'a click on a button of an owned dialog exits 0' "(rc=$rc)"
  Say (Test-FoundBy "id '2' control Button") 'the owned dialog''s button was found' ''
  # What the waiting guards saw, on a green run too: whether the dialog was in
  # front before Windows showed it, and by the lines' times for how long.
  Get-Content $script:lastLog | Where-Object { $_ -match ' guard(''s window in front, not shown yet| waited) ' } | ForEach-Object { Write-Host "  wait: $_" }
  # The dialog gone, a guard that names it is not met (exit 3).
  $rc = Invoke-Drive @(@{ window = @{ process = 'notepad.exe'; title = '^Open$' }; within = 1500 }, @{ key = 'esc' })
  Say (($rc -eq 3) -and ($script:lastSaid -match 'not the one the steps named')) 'the click closed the dialog' "(rc=$rc, said '$($script:lastSaid.Trim())')"
} finally { Stop-Process -Id $np.Id -Force -ErrorAction SilentlyContinue }

# Case 15: a waiting guard goes on only when its window is in front and
# shown. Regression: #1285 (https://github.com/Arsarneq/docent/issues/1285),
# where case 13's click found no button in Notepad's Open dialog: Windows had
# put the dialog in front before it showed it, and the waiting guard went on
# (what a waiting guard waits for, and why: README.md, section Steps file).
# Here the target's owned window is in that state for as long as the case
# wants: F8 puts it in front, not shown, and the signal file has the target
# show it.
$out = Join-Path $work 'case15.txt'
$showOn = Join-Path $work 'case15-show'
$ownedWindow = @{ process = $host_name; title = '^input-driver-owned$' }
$p = Start-Target $out -OwnedShownOn $showOn
try {
  # The state the case is about: without it the runs below say nothing.
  $rc = Invoke-Drive @($guard, @{ key = 'f8' })
  $front = Wait-Front 'input-driver-owned'
  Say (($rc -eq 0) -and ($front.title -ceq 'input-driver-owned') -and (-not $front.shown)) 'the owned window is in front and Windows does not count it as shown' "(rc=$rc, in front '$($front.title)', shown $($front.shown))"
  # A guard with no "within" does not wait for the window to be shown: the
  # key goes out, and the click then finds nothing. F9 does nothing in the
  # target.
  $rc = Invoke-Drive @(@{ window = $ownedWindow }, @{ key = 'f9' }, @{ click = @{ name = 'owned-button' } })
  Say (($rc -eq 5) -and ($script:lastSaid -match "matched 0 element\(s\) in the guard's windows")) 'under a guard with no wait, a click in a window that is in front and not shown finds nothing (exit 5)' "(rc=$rc, said '$($script:lastSaid.Trim())')"
  $last15 = @(Get-Content $script:lastLog) | Select-Object -Last 1
  Say ($last15 -match " foreground at the last look: process=$([regex]::Escape($host_name)) title='input-driver-owned' shown=False guard=True`$") 'the log of an element not found ends with the window in front, whether it met the guard and whether it was shown' "(last line '$last15')"
  # The defect: the waiting guard went on here. 1500 ms is the wait case 13
  # gives a guard that is not to be met.
  $rc = Invoke-Drive @(@{ window = $ownedWindow; within = 1500 }, @{ key = 'f9' })
  Say (($rc -eq 3) -and ($script:lastSaid -match 'Windows did not show it within 1500 ms')) 'regression_1285_waiting_guard_stops_while_not_shown: a waiting guard whose window is in front and not shown in time exits 3 and says so' "(rc=$rc, said '$($script:lastSaid.Trim())')"
  # A wait of 0 is one look, and it stops the same way.
  $rc = Invoke-Drive @(@{ window = $ownedWindow; within = 0 }, @{ key = 'f9' })
  Say (($rc -eq 3) -and ($script:lastSaid -match 'Windows did not show it within 0 ms')) 'a waiting guard with a wait of 0 looks once: its window in front and not shown, it exits 3 and says so' "(rc=$rc, said '$($script:lastSaid.Trim())')"
  # The target shows the window, and the waiting guard waits for that.
  [IO.File]::WriteAllText($showOn, '')
  $rc = Invoke-Drive @(
    @{ window = $ownedWindow; within = 10000 },
    @{ click = @{ name = 'owned-button' } },
    @{ window = $guard.window; within = 10000 },
    $close
  )
  $p.WaitForExit(10000) | Out-Null
  $got = if (Test-Path $out) { [IO.File]::ReadAllText($out) } else { '<no output>' }
  Say (($rc -eq 0) -and ($got -ceq 'O')) 'regression_1285_waiting_guard_goes_on_when_shown: with the window shown the waiting guard goes on and the click reaches its button' "(rc=$rc, got '$got', wanted 'O')"
} finally {
  Close-Target $p
  Remove-Item -LiteralPath $showOn -Force -ErrorAction SilentlyContinue
}

# Case 11: every way a run ends leaves no key down and Caps Lock as the run
# found it. The first run turns Caps Lock on and types a, the second holds
# Shift and presses the d key (chars is refused under a held Shift), and both then stop on a guard for a window that is not
# there (exit 3); the third turns Caps Lock on, types f and stops on a
# character no layout has a key for (exit 4); the fourth turns Caps Lock on,
# types g and runs through (exit 0); the fifth types bc. A Caps Lock left on
# or a Shift left down would make a later run's letters the wrong case.
$out = Join-Path $work 'case11.txt'
$p = Start-Target $out
$gone = @{ window = @{ process = 'no-such-process.exe' } }
$rc1 = Invoke-Drive @($guard, @{ key = 'capslock' }, @{ chars = 'a' }, $gone, @{ chars = 'x' })
$rc2 = Invoke-Drive @($guard, @{ down = 'shift' }, @{ key = 'd' }, $gone, @{ key = 'x' })
$rc3 = Invoke-Drive @($guard, @{ key = 'capslock' }, @{ chars = 'f' }, @{ chars = [string][char]0x3042 }, @{ chars = 'x' })
$rc4 = Invoke-Drive @($guard, @{ key = 'capslock' }, @{ chars = 'g' })
$rc5 = Invoke-Drive @($guard, @{ chars = 'bc' }, $close)
$p.WaitForExit(10000) | Out-Null
$got = if (Test-Path $out) { [IO.File]::ReadAllText($out) } else { '<no output>' }
Say (($rc1 -eq 3) -and ($rc2 -eq 3) -and ($rc3 -eq 4) -and ($rc4 -eq 0) -and ($rc5 -eq 0)) 'runs end with exit 3, 3, 4, 0 and 0' "(rc=$rc1,$rc2,$rc3,$rc4,$rc5)"
Say ($got -ceq 'ADFGbc') 'Caps Lock and a held Shift were put back however each run ended' "(got '$got', wanted 'ADFGbc')"

# Case 14: a layout step that an altgr key follows stops the run when the
# right Alt does not become AltGr within the limit (README.md, section Steps
# file), and the press it looks with reaches no window. On the US layout the
# right Alt is a plain Alt, so with a limit of 0 the step looks once and stops
# (exit 4) before the altgr key is sent. A plain right Alt that reached the
# window would put its menu bar in menu mode and the next keys would be lost,
# so the second run's ok shows that neither the look nor the step's altgr key
# got there. Checked on the US layout only. Windows has been seen to go on
# making the right Alt AltGr after a window on a layout with AltGr was stopped
# by force (README.md, section Limits); the one window this test puts on such
# a layout, case 12's, is asked to close.
if ($layout -eq 'US') {
  $out = Join-Path $work 'case14.txt'
  $p = Start-Target $out
  try {
    $rc = Invoke-Drive @($guard, @{ layout = '00000409' }, @{ key = 'altgr' }) -AltGrMs 0
    $said14 = $script:lastSaid
    $stop14 = @(Get-Content $script:lastLog | Where-Object { $_ -match " layout 00000409 right Alt not AltGr after \d+ ms, 1 look\(s\), foreground $([regex]::Escape($host_name)) 'input-driver-test'; stopped`$" })
    Say ($rc -eq 4) 'a layout step whose right Alt does not become AltGr in time exits 4' "(rc=$rc; with rc=0 look first for a right Alt that Windows still makes AltGr after a window on a layout with AltGr was stopped by force)"
    Say ($said14 -match 'the right Alt did not become AltGr on keyboard layout 00000409') 'the driver says that the right Alt did not become AltGr, and on which layout' "(said '$($said14.Trim())')"
    Say ($stop14.Count -eq 1) 'the log says the step stopped after one look, with the test window in front' ''
    $rc2 = Invoke-Drive @($guard, @{ chars = 'ok' }, $close)
    $p.WaitForExit(10000) | Out-Null
    $got = if (Test-Path $out) { [IO.File]::ReadAllText($out) } else { '<no output>' }
    Say (($rc2 -eq 0) -and ($got -ceq 'ok')) 'no right Alt reached the window: the keys after the stopped run typed ok' "(rc=$rc2, got '$got', wanted 'ok')"
  } finally { Close-Target $p }
} else { Write-Host "SKIP: a right Alt that is no AltGr is checked on the US layout only (the keyboard layout is '$layout')" }

# Case 12: a layout step makes the window take the Danish layout, whatever the
# machine's own: on it oem_plus types '+', '@' is AltGr+2, the key oem_4 is
# the dead acute that puts an accent on the next letter, and AltGr held with
# e gives the euro sign. After the run a window opened later still types with
# the machine's own layout: a second window, with no layout step, types its
# oem_plus ('=' on the US layout, checked there only). Where each thread has
# a layout of its own this holds anyway; it fails where the run left the
# Danish layout on for the whole session.
$out = Join-Path $work 'case12.txt'
$p = Start-Target $out
try {
  $rc = Invoke-Drive @($guard, @{ layout = '00000406' }, @{ key = 'oem_plus'; scan = $true }, @{ chars = 'a@b'; scan = $true },
    @{ key = 'oem_4'; scan = $true }, @{ chars = 'e'; scan = $true },
    @{ down = 'altgr'; scan = $true }, @{ key = 'e'; scan = $true }, @{ up = 'altgr'; scan = $true }, $close)
  $p.WaitForExit(10000) | Out-Null
  $got = if (Test-Path $out) { [IO.File]::ReadAllText($out) } else { '<no output>' }
  $want12 = '+a@b' + [char]0xE9 + [char]0x20AC
  Say ($rc -eq 0) 'a run with a layout step exits 0' "(rc=$rc)"
  Say ($got -ceq $want12) 'under the Danish layout the keys typed the Danish characters' "(got '$got', wanted '$want12')"
  Say (@(Get-Content $script:lastLog | Where-Object { $_ -match 'layout 00000406 taken' }).Count -eq 1) 'the log says the window took the layout' ''
  # Regression: #1135 (https://github.com/Arsarneq/docent/issues/1135), the
  # right Alt once typed nothing with e under it. Windows makes a right Alt AltGr
  # by holding a left Ctrl for it (docs/technical/session-format.md, section
  # Modifiers). After the right Alt goes down and after the e's down and up
  # (three key events) the driver logs whether the left Ctrl is down, which
  # window is in front and its layout, so a red run shows which of them was
  # wrong. The layout must be the one the layout step logged as taken.
  $taken12 = @(Get-Content $script:lastLog | Where-Object { $_ -match 'layout 00000406 taken \((0x[0-9a-f]+),' } | ForEach-Object { $Matches[1] }) | Select-Object -First 1
  $held12 = @(Get-Content $script:lastLog | Where-Object { $_ -match ' altgr held: ' })
  $good12 = @($held12 | Where-Object { $taken12 -and $_ -match " altgr held: left ctrl down, steps' own left ctrl none, foreground $([regex]::Escape($host_name)) 'input-driver-test' layout $([regex]::Escape($taken12))`$" })
  Say (($held12.Count -eq 3) -and ($good12.Count -eq 3)) 'regression_1135_altgr_held_logged: at the right Alt and the e under it Windows held the left Ctrl, with the test window and the layout it took in front' "(taken '$taken12', lines: $($held12 -join ' | '))"
  # The cause of #1135: Windows starts holding that Ctrl only a moment after the
  # window reports the layout, so the layout step waits until it does (README.md,
  # section Steps file). The log has the wait's line once, after the layout was
  # taken and before the first key.
  $lines12 = @(Get-Content $script:lastLog)
  $at12 = { param($pattern) @(0..($lines12.Count - 1) | Where-Object { $lines12[$_] -match $pattern }) }
  $takenAt = @(& $at12 ' layout 00000406 taken ')
  $altgrAt = @(& $at12 ' layout 00000406 right Alt is AltGr after \d+ ms, \d+ look\(s\)$')
  $keyAt = @(& $at12 ' (vk 0x|char U\+|unicode U\+)')
  Say (($takenAt.Count -eq 1) -and ($altgrAt.Count -eq 1) -and ($keyAt.Count -gt 0) -and ($altgrAt[0] -gt $takenAt[0]) -and ($altgrAt[0] -lt $keyAt[0])) 'regression_1135_layout_step_waits_for_altgr: the layout step went on only when the right Alt was AltGr, before the first key' "(taken at line $($takenAt -join ','), AltGr at $($altgrAt -join ','), first key at $($keyAt | Select-Object -First 1))"
  # How long the wait took and how many times it looked, on a green run too:
  # the limit is set against what Windows has been seen to take.
  foreach ($i in $altgrAt) { Write-Host "  wait: $($lines12[$i])" }
} finally { Close-Target $p }
$out = Join-Path $work 'case12b.txt'
$p = Start-Target $out
try {
  $rc = Invoke-Drive @($guard, @{ key = 'oem_plus' }, $close)
  $p.WaitForExit(10000) | Out-Null
  $got = if (Test-Path $out) { [IO.File]::ReadAllText($out) } else { '<no output>' }
  if ($layout -eq 'US') { Say ($got -ceq '=') 'a window opened after the run types with the machine''s own layout' "(got '$got', wanted '=')" }
  else { Write-Host "SKIP: the layout put back is checked on the US layout only (the keyboard layout is '$layout')" }
} finally { Close-Target $p }

# Case 3: the planner's refusal stops the run with exit 2 and no input, and
# the refusal is the missing guard, not a malformed steps file.
$log = Join-Path $work 'drive.log'
$script:lastLog = $log
$eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
$said = & $host_exe -NoProfile -ExecutionPolicy Bypass -File $drive -Steps (Write-Steps @(@{ chars = 'no guard' })) -Log $log 2>&1 | Out-String -Width 4096
$rc = $LASTEXITCODE
$ErrorActionPreference = $eap
Say ($rc -eq 2) 'a steps file the planner refuses exits 2' "(rc=$rc)"
Say ($said -match 'step 0: no window guard before this input') 'the refusal names the missing guard' "(said '$($said.Trim())')"

$log = Join-Path $work 'drive.log'
Say ((Test-Path $log) -and ((Get-Content $log | Measure-Object).Count -gt 0)) 'the driver writes an action log' ''

Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
if ($script:fails -gt 0) { Write-Host "RESULT: $($script:fails) failed"; exit 1 }
Write-Host 'RESULT: all passed'
exit 0
