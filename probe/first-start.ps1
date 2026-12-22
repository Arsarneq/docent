param([string]$Variant)
$ErrorActionPreference='Continue'
$exe='C:\Program Files\Google\Chrome\Application\chrome.exe'
$app=Split-Path $exe
$dll=Get-ChildItem $app -Recurse -Filter chrome.dll | Select-Object -First 1
Write-Host "chrome $($dll.VersionInfo.FileVersion) dll $([int]($dll.Length/1MB)) MB; uptime $([int]((Get-Date)-(Get-CimInstance Win32_OperatingSystem).LastBootUpTime).TotalSeconds) s; cores $env:NUMBER_OF_PROCESSORS"
try{$m=Get-MpComputerStatus; Write-Host "defender service $($m.AMServiceEnabled) realtime $($m.RealTimeProtectionEnabled)"}catch{Write-Host "defender: $_"}
$rb=[Diagnostics.PerformanceCounter]::new('PhysicalDisk','Disk Read Bytes/sec','_Total')
$q=[Diagnostics.PerformanceCounter]::new('PhysicalDisk','Current Disk Queue Length','_Total')
$lat=[Diagnostics.PerformanceCounter]::new('PhysicalDisk','Avg. Disk sec/Read','_Total')
$cpu=[Diagnostics.PerformanceCounter]::new('Processor','% Processor Time','_Total')
$null=$rb.NextValue(),$q.NextValue(),$lat.NextValue(),$cpu.NextValue()
function Start-One($n){
  $dir=Join-Path $env:TEMP "probe-$n"; New-Item -ItemType Directory -Force $dir|Out-Null
  $page="$dir\page.html"; '<!doctype html><html><head><title>probe page</title></head><body>x</body></html>'|Set-Content $page
  $w=[Diagnostics.Stopwatch]::StartNew()
  $p=Start-Process $exe -PassThru -ArgumentList "--user-data-dir=$dir\profile","--no-first-run","--no-default-browser-check","--new-window","--window-position=0,0","--window-size=900,700","--enable-logging","file:///$($page.Replace('\','/'))"
  $dllAt=$null;$logAt=$null;$kids=$null;$win=$null;$next=0
  while($w.Elapsed.TotalSeconds -lt 150){
    $c=@(Get-Process chrome -EA 0)
    $me=$c|Where-Object Id -eq $p.Id
    $t=[math]::Round($w.Elapsed.TotalSeconds,2)
    if(!$dllAt -and $me){ try{ if($me.Modules.ModuleName -contains 'chrome.dll'){$dllAt=$t} }catch{} }
    if(!$logAt -and (Test-Path "$dir\profile\chrome_debug.log")){$logAt=$t}
    if(!$kids -and $c.Count -gt 2){$kids=$t}
    if($c|Where-Object {$_.MainWindowTitle -like 'probe page*'}){$win=$t;break}
    if($t -ge $next){ $next=$t+1
      Write-Host ("  {0,6} s  n={1} ws={2} KB cpu={3:n2}s  disk {4:n1} MB/s queue {5} {6:n1} ms/read  machine cpu {7:n0}%" -f $t,$c.Count,[int]($me.WorkingSet64/1KB),$me.CPU,($rb.NextValue()/1MB),$q.NextValue(),($lat.NextValue()*1000),$cpu.NextValue()) }
    Start-Sleep -Milliseconds 100 }
  Write-Host "RESULT variant=$Variant start=$n window=$win chrome_dll_loaded=$dllAt log=$logAt children=$kids"
  taskkill /F /T /PID $p.Id *>$null; Start-Sleep 2; Get-Process chrome -EA 0|Stop-Process -Force -EA 0 }
if($Variant -like 'read-first*'){
  $w=[Diagnostics.Stopwatch]::StartNew(); $sum=0; $buf=[byte[]]::new(1MB)
  foreach($f in Get-ChildItem $app -Recurse -File){ $s=[IO.File]::Open($f.FullName,'Open','Read','ReadWrite,Delete'); while(($k=$s.Read($buf,0,$buf.Length)) -gt 0){$sum+=$k}; $s.Dispose() }
  Write-Host "READ $([int]($sum/1MB)) MB in $([math]::Round($w.Elapsed.TotalSeconds,2)) s" }
Start-One 1
Start-One 2
