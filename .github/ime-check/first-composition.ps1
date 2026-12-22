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
Push-Location $bin; $tr = Start-Process "$bin\trace.exe" -ArgumentList '0' -PassThru -WindowStyle Hidden; Pop-Location
# The spec itself, with no build of the app: its set-up runs whole, and the
# test after it stops at the missing app.
Set-Location $e2e
& node node_modules\@playwright\test\cli.js test specs/ime-composition.spec.js --retries 0 -g 'few hundred' 2>&1 | ForEach-Object { "$_" } | Tee-Object "$Out\spec.txt" | Select-String 'rc \d|first composition|Error:'
$spec = Get-Content -Raw -Encoding UTF8 "$Out\spec.txt"
Say "ROUND spec committed=$($spec -match 'no app build at') "
Stop-Process -Id $tr.Id -Force -ErrorAction SilentlyContinue
if (Test-Path $trace) { Copy-Item $trace "$Out\trace-r.txt" }
exit 0
