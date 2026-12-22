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

$k = @{ n = '{"key":"n","scan":true}'; i = '{"key":"i","scan":true}'; s = '{"key":"space","scan":true}'; e = '{"key":"enter","scan":true}'; w = '{"wait":700}'; v = '{"wait":300}' }
function Keys([string]$which) { "[$guard," + (($which.ToCharArray() | ForEach-Object { $k["$_"] }) -join ',') + ']' }
# One Notepad per case. 'hold' cases: the keys after the bar reach a Notepad
# that is held (all its threads stopped) and let go once they are all sent.
function Case($label, [string]$keys, [int]$gap) {
  if (Test-Path $trace) { Remove-Item $trace -Force }
  $np = Start-Process notepad.exe -PassThru
  Push-Location $bin; $tr = Start-Process "$bin\trace.exe" -ArgumentList $np.Id -PassThru -WindowStyle Hidden; Pop-Location
  $null = Helper 'answers.ps1' @('-Process', 'notepad')
  $null = Helper 'ime.ps1' @('-ProcessId', $np.Id, '-Action', 'japanese')
  $null = Helper 'ime.ps1' @('-ProcessId', $np.Id, '-Action', 'on')
  $script:gap = $gap
  $before, $after = $keys.Split('|')
  if ($before) { $null = Drive "$label-a" (Keys $before) }
  if ($after) {
    $null = Helper 'hold.ps1' @('-ProcessId', $np.Id, '-Action', 'hold')
    $null = Drive "$label-b" (Keys $after)
    $null = Helper 'hold.ps1' @('-ProcessId', $np.Id, '-Action', 'release')
  }
  Start-Sleep -Milliseconds 1500
  $t = @(Helper 'text.ps1' @('-ProcessId', $np.Id))[-1]
  Say "CASE $($label.Split('.')[0]) $keys gap=$gap $t"
  taskkill /PID $np.Id /T /F | Out-Null; Stop-Process -Id $tr.Id -Force -ErrorAction SilentlyContinue
  if (Test-Path $trace) { Copy-Item $trace "$Out\trace-$label.txt" }
}
Helper 'ime.ps1' @('-Action', 'install') | Select-Object -SkipLast 1
Case 'cold.0' 'niwsve' 30
$all = [Diagnostics.Stopwatch]::StartNew()
for ($n = 1; $all.Elapsed.TotalSeconds -lt 75; $n++) {
  Case "queued.$n" 'n|ise' 30
  Case "queuedall.$n" '|nise' 30
  Case "fast.$n" 'nise' 0
  Case "noSpaceQueued.$n" 'n|ie' 30
}
exit 0
