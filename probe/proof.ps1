param([string]$Variant,[int]$Threads)
$log="$env:TEMP\load.txt"
if($Threads -gt 0){
  $l=Start-Process pwsh -PassThru -WindowStyle Hidden -ArgumentList '-File','probe/load.ps1','-Threads',$Threads
  $w=[Diagnostics.Stopwatch]::StartNew()
  while(!((Test-Path $log) -and @(Get-Content $log).Count -ge 2)){ Start-Sleep 1; if($w.Elapsed.TotalSeconds -gt 240){"RESULT load never started";exit 1} }
}
$w=[Diagnostics.Stopwatch]::StartNew()
$out=& "tests/$Variant.exe" scroll_in_a_web_page --nocapture --test-threads=1 2>&1 | ForEach-Object {"$_"}
$ok=$LASTEXITCODE -eq 0
$out | Select-Object -First 60
$app=($out | Select-String 'appeared after|never appeared within').Line -join ' '
$read=($out | Select-String 'read the browser').Line
"RESULT $Variant threads=$Threads ok=$ok took=$([int]$w.Elapsed.TotalSeconds)s | $app | $read"
if($Threads -gt 0){ Get-Content $log | Select-Object -First 12; Stop-Process -Id $l.Id -Force }
exit 0
