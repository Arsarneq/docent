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
& gcc -O1 -w -o "$bin\purge.exe" "$here\purge.c"; if ($LASTEXITCODE) { exit 2 }
$trace = Join-Path $env:PUBLIC 'trace.log'
function Helper($name, [string[]]$a) { $t = (& powershell -NoProfile -ExecutionPolicy Bypass -File "$e2e\helpers\$name" @a 2>&1 | Out-String).Trim(); Say "$name $a -> $t"; $t }
function Drive($label, $steps) {
  $f = "$bin\steps.json"; [IO.File]::WriteAllText($f, $steps); $log = "$Out\drive-$label.txt"
  & powershell -NoProfile -ExecutionPolicy Bypass -File "$e2e\driver\drive.ps1" -Steps $f -Log $log -GapMs $script:gap | Out-Null
  Say "drive $label rc $LASTEXITCODE"
}
$guard = '{"window":{"process":"notepad.exe","title":"Notepad$"}}'
$compose = "[$guard,{""click"":{""id"":""15""}},{""wait"":500},{""key"":""n"",""scan"":true},{""key"":""i"",""scan"":true},{""wait"":700},{""key"":""space"",""scan"":true},{""wait"":300},{""key"":""enter"",""scan"":true}]"
$ni = 'text: "' + [char]0x306b + '"'

$k = @{ n = '{"key":"n","scan":true}'; i = '{"key":"i","scan":true}'; s = '{"key":"space","scan":true}'; e = '{"key":"enter","scan":true}' }
function Keys([string]$which) { "[$guard," + (($which.Split(' ') | ForEach-Object { if ($k[$_]) { $k[$_] } elseif ($_ -eq 'c') { '{"click":{"id":"15"}}' } else { '{"wait":' + $_ + '}' } }) -join ',') + ']' }
$script:gap = 30
$ni = [string][char]0x306b
Helper 'ime.ps1' @('-Action', 'install') | Select-Object -SkipLast 1
$np = Start-Process notepad.exe -PassThru
Push-Location $bin; $tr = Start-Process "$bin\trace.exe" -ArgumentList $np.Id -PassThru -WindowStyle Hidden; Pop-Location
Helper 'answers.ps1' @('-Process', 'notepad') | Select-Object -SkipLast 1
Helper 'ime.ps1' @('-ProcessId', $np.Id, '-Action', 'japanese') | Select-Object -SkipLast 1
Helper 'ime.ps1' @('-ProcessId', $np.Id, '-Action', 'on') | Select-Object -SkipLast 1
function Until($want) {
  $sw = [Diagnostics.Stopwatch]::StartNew(); $want = 'text: "' + $want + '"'
  do { $script:last = @(Helper 'text.ps1' @('-ProcessId', $np.Id))[-1] } while ($script:last -ne $want -and $sw.ElapsedMilliseconds -lt 9000)
  $script:ok = $script:last -eq $want
}
Drive 'click' (Keys 'c 500')
Say 'WINDOWS before'; & "$here\windows.ps1"
Drive 'n' (Keys 'n 2500')
Say 'WINDOWS n'; & "$here\windows.ps1"
& powershell -NoProfile -ExecutionPolicy Bypass -File "$e2e\helpers\screen.ps1" -Png "$Out\n.png"
Drive 'i' (Keys 'i 1000')
Say 'WINDOWS ni'; & "$here\windows.ps1"
Drive 'rest' (Keys 's 1000')
Say 'WINDOWS space'; & "$here\windows.ps1"
Drive 'e' (Keys 'e'); Until $ni
Say "ROUND look committed=$script:ok $script:last"
taskkill /PID $np.Id /T /F | Out-Null; Stop-Process -Id $tr.Id -Force -ErrorAction SilentlyContinue
Copy-Item $trace "$Out\trace-r.txt"
exit 0
