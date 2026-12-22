# Keeps the disk busy: $Threads threads reading 1 MB pieces, past the file cache, from large files.
param([int]$Threads)
Add-Type -TypeDefinition @'
using System;using System.IO;using System.Threading;using System.Runtime.InteropServices;
public static class DiskLoad{
 [DllImport("kernel32",SetLastError=true)] static extern IntPtr VirtualAlloc(IntPtr a,UIntPtr s,uint t,uint p);
 [DllImport("kernel32",SetLastError=true,CharSet=CharSet.Unicode)] static extern IntPtr CreateFileW(string n,uint a,uint s,IntPtr q,uint c,uint f,IntPtr t);
 [DllImport("kernel32",SetLastError=true)] static extern bool ReadFile(IntPtr h,IntPtr b,uint n,out uint r,IntPtr o);
 [DllImport("kernel32",SetLastError=true)] static extern bool SetFilePointerEx(IntPtr h,long d,IntPtr n,uint m);
 public static long Bytes;
 public static void Run(string[] files,int threads){
  for(int i=0;i<threads;i++){int k=i;var t=new Thread(()=>{
   var rnd=new Random(k);string f=files[k%files.Length];long len=new FileInfo(f).Length/1048576;
   IntPtr h=CreateFileW(f,0x80000000,7,IntPtr.Zero,3,0x20000000,IntPtr.Zero);
   IntPtr b=VirtualAlloc(IntPtr.Zero,(UIntPtr)1048576,0x3000,4);uint r;
   while(true){SetFilePointerEx(h,(long)(rnd.NextDouble()*(len-1))*1048576,IntPtr.Zero,0); if(!ReadFile(h,b,1048576,out r,IntPtr.Zero)) Thread.Sleep(50); else Interlocked.Add(ref Bytes,r);}
  });t.IsBackground=true;t.Start();}}}
'@
$dir="$env:TEMP\load"; New-Item -ItemType Directory -Force $dir | Out-Null
$buf=[byte[]]::new(8MB); [Random]::new(1).NextBytes($buf)
$files=1..4 | ForEach-Object { $f="$dir\$_.bin"; $s=[IO.File]::Create($f); for($k=0;$k -lt 96;$k++){$s.Write($buf,0,$buf.Length)}; $s.Flush($true); $s.Dispose(); $f }
"load: $Threads threads over $($files.Count) files" | Set-Content "$env:TEMP\load.txt"
[DiskLoad]::Run($files,$Threads)
$last=0
while($true){ Start-Sleep 5; $b=[DiskLoad]::Bytes; "load $([int](($b-$last)/5MB)) MB/s" | Add-Content "$env:TEMP\load.txt"; $last=$b }
