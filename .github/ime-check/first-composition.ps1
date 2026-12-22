# first-composition.ps1: docent#1181. The input method warm-up of
# ime-composition.spec.js on a fresh runner, step for step with docent's own
# helpers and driver, with a trace of the messages Notepad's window thread
# takes. Then it tries what makes a composition a "first" one again on the
# same machine. No build of the app.
#
# Exit: 0 when it ran (the log says what came out); 2 a build of the trace
# failed; 13 docent is not checked out.
param([Parameter(Mandatory = $true)][string]$Out)
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$e2e = Join-Path $env:GITHUB_WORKSPACE 'packages\desktop\tests\e2e'
if (-not (Test-Path $e2e)) { Write-Output 'ime-check: docent is not checked out'; exit 13 }
[Console]::OutputEncoding = [Text.Encoding]::UTF8
function Say($l) { Write-Output ("{0} ime-check: {1}" -f (Get-Date).ToUniversalTime().ToString('HH:mm:ss.fff'), $l) }
$bin = Join-Path $env:RUNNER_TEMP 'ime-check'; New-Item -ItemType Directory -Force $bin | Out-Null
& gcc -O1 -w -shared -o "$bin\trace.dll" "$here\trace.c" -limm32; if ($LASTEXITCODE) { exit 2 }
& gcc -O1 -w -DHOST -o "$bin\trace.exe" "$here\trace.c" -limm32; if ($LASTEXITCODE) { exit 2 }
$trace = Join-Path $env:PUBLIC 'trace.log'
function Helper($name, [string[]]$a) { $t = (& powershell -NoProfile -ExecutionPolicy Bypass -File "$e2e\helpers\$name" @a 2>&1 | Out-String).Trim(); Say "$name $a -> $t"; $t }
function Drive($label, $steps) {
  $f = "$bin\steps.json"; [IO.File]::WriteAllText($f, $steps); $log = "$Out\drive-$label.txt"
  & powershell -NoProfile -ExecutionPolicy Bypass -File "$e2e\driver\drive.ps1" -Steps $f -Log $log -GapMs 30 | Out-Null
  Say "drive $label rc $LASTEXITCODE"
}
$guard = '{"window":{"process":"notepad.exe","title":"Notepad$"}}'
$compose = "[$guard,{""click"":{""id"":""15""}},{""wait"":500},{""key"":""n"",""scan"":true},{""key"":""i"",""scan"":true},{""wait"":700},{""key"":""space"",""scan"":true},{""wait"":300},{""key"":""enter"",""scan"":true}]"
$ni = 'text: "' + [char]0x306b + '"'
function Round($label) {
  if (Test-Path $trace) { Remove-Item $trace -Force }
  Helper 'ime.ps1' @('-Action', 'install') | Select-Object -SkipLast 1
  $np = Start-Process notepad.exe -PassThru
  Push-Location $bin; $tr = Start-Process "$bin\trace.exe" -ArgumentList $np.Id -PassThru -WindowStyle Hidden -RedirectStandardOutput "$bin\host.txt"; Pop-Location
  Helper 'answers.ps1' @('-Process', 'notepad') | Select-Object -SkipLast 1
  Helper 'ime.ps1' @('-ProcessId', $np.Id, '-Action', 'japanese') | Select-Object -SkipLast 1
  Helper 'ime.ps1' @('-ProcessId', $np.Id, '-Action', 'on') | Select-Object -SkipLast 1
  Drive $label $compose
  $sw = [Diagnostics.Stopwatch]::StartNew()
  do { $r = @(Helper 'text.ps1' @('-ProcessId', $np.Id)); $t = $r[-1] } while ($t -ne $ni -and $sw.ElapsedMilliseconds -lt 9000)
  $ok = $t -eq $ni
  Say "ROUND $label committed=$ok text=$t after=$($sw.ElapsedMilliseconds) ms"
  if (-not $ok) {
    & powershell -NoProfile -ExecutionPolicy Bypass -File "$e2e\helpers\screen.ps1" -Png "$Out\fail-$label.png"
    Helper 'ime.ps1' @('-ProcessId', $np.Id, '-Action', 'state') | Select-Object -SkipLast 1
    Drive "$label-enter" "[$guard,{""key"":""enter"",""scan"":true},{""wait"":800}]"
    Helper 'text.ps1' @('-ProcessId', $np.Id) | Select-Object -SkipLast 1
    Drive "$label-again" ("[$guard,{""key"":""n"",""scan"":true},{""key"":""i"",""scan"":true},{""wait"":700},{""key"":""space"",""scan"":true},{""wait"":300},{""key"":""enter"",""scan"":true},{""wait"":1500}]")
    Helper 'text.ps1' @('-ProcessId', $np.Id) | Select-Object -SkipLast 1
    Get-Content "$bin\host.txt" -ErrorAction SilentlyContinue
  }
  taskkill /PID $np.Id /T /F | Out-Null; Stop-Process -Id $tr.Id -Force -ErrorAction SilentlyContinue
  if (Test-Path $trace) { Copy-Item $trace "$Out\trace-$label.txt" }
}
Say "cpus $env:NUMBER_OF_PROCESSORS; ime processes: $((Get-Process | Where-Object { $_.Name -match 'ctfmon|IME|TextInput|TabTip' }).Name -join ' ')"
function ImeState($label) {
  Say "STATE $label processes: $((Get-Process | Where-Object { $_.Name -match 'ctfmon|IME|TextInput|dllhost' } | ForEach-Object { "$($_.Name)/$($_.Id)" }) -join ' ')"
  foreach ($d in "$env:APPDATA\Microsoft\IME", "$env:LOCALAPPDATA\Microsoft\IME", "$env:APPDATA\Microsoft\InputMethod", "$env:LOCALAPPDATA\Microsoft\InputPersonalization") {
    Get-ChildItem -Recurse -Force $d -ErrorAction SilentlyContinue | Where-Object { -not $_.PSIsContainer } | ForEach-Object { Say "STATE $label $($_.LastWriteTimeUtc.ToString('HH:mm:ss')) $($_.Length) $($_.FullName)" }
  }
  foreach ($k in 'HKCU:\Software\Microsoft\IME', 'HKCU:\Software\Microsoft\InputMethod') { if (Test-Path $k) { Say "STATE $label $k $(@(Get-ChildItem -Recurse $k).Count) keys" } }
}
# Puts the user's input method data back to what a user who never used one has.
function Forget([string[]]$what) {
  if ($what -contains 'processes') { Get-Process | Where-Object { $_.Name -match '^(ImeBroker|IMJP|TextInputHost|ctfmon)' } | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 500 }
  if ($what -contains 'files') { Remove-Item -Recurse -Force "$env:APPDATA\Microsoft\IME", "$env:LOCALAPPDATA\Microsoft\IME" -ErrorAction SilentlyContinue }
  if ($what -contains 'registry') { Remove-Item -Recurse -Force 'HKCU:\Software\Microsoft\IME' -ErrorAction SilentlyContinue }
}
ImeState 'before'
Round 'first'
ImeState 'after-first'
Round 'second'
Forget @('processes'); Round 'processes'
Forget @('processes', 'files'); Round 'files'
Forget @('processes', 'files', 'registry'); Round 'registry'
Forget @('processes', 'files', 'registry'); Round 'registry2'
ImeState 'end'
exit 0
