# AI-authored private USB JSON relay. No device/user data written to Git or stdout logs.
param([Parameter(Mandatory=$true)][ValidatePattern('^COM[0-9]+$')][string]$Port)
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.Collections.Concurrent;
using System.Threading;
public sealed class FingerRollInput {
 public readonly ConcurrentQueue<string> Lines = new ConcurrentQueue<string>();
 public volatile bool Ended;
 public FingerRollInput() { var t = new Thread(Read); t.IsBackground = true; t.Start(); }
 private void Read() { try { string s; while ((s = Console.In.ReadLine()) != null) Lines.Enqueue(s); } finally { Ended = true; } }
}
'@
$devices=@(Get-CimInstance Win32_SerialPort | Where-Object { $_.DeviceID -ceq $Port -and $_.PNPDeviceID -match 'VID_2E8A' })
if($devices.Count -ne 1){throw 'Pico USB serial device not found'}
$root=Split-Path -Parent $PSScriptRoot
$protocol=[System.IO.File]::ReadAllText((Join-Path $root 'firmware\pico_sensor_probe.py')).Replace("`r`n","`n")
$agent=[System.IO.File]::ReadAllText((Join-Path $root 'firmware\device_agent.py')).Replace("`r`n","`n")
$payload="_fr_scope={'__name__':'fr_protocol'}`nexec("+($protocol|ConvertTo-Json -Compress)+",_fr_scope)`ndecode_ack=_fr_scope['decode_ack']`n"+$agent+"`nmain()`n"
$serial=[System.IO.Ports.SerialPort]::new($Port,115200,'None',8,'One')
$serial.ReadTimeout=1000; $serial.WriteTimeout=2000
$serial.DtrEnable=$true; $serial.RtsEnable=$true
try {
 $serial.Open()
 $serial.Write(([string][char]3)+([string][char]3)+"`r")
 Start-Sleep -Milliseconds 250
 $null=$serial.ReadExisting()
 $serial.Write([string][char]1)
 Start-Sleep -Milliseconds 250
 if($serial.ReadExisting() -notmatch 'raw REPL; CTRL-B to exit'){throw 'Raw REPL not available'}
 for($offset=0;$offset -lt $payload.Length;$offset+=128){
  $serial.Write($payload.Substring($offset,[Math]::Min(128,$payload.Length-$offset)))
  Start-Sleep -Milliseconds 10
 }
 $serial.Write([string][char]4)
 $reader=[FingerRollInput]::new()
 $buffer=''; $first=$true; $readySent=$false
 while($true){
  $line=$null
  while($reader.Lines.TryDequeue([ref]$line)){
   if($line.Length -gt 2048){throw 'Input limit'}
   $serial.Write($line+"`n")
  }
  if($reader.Ended -and $reader.Lines.IsEmpty){break}
  $buffer+=$serial.ReadExisting()
  if($first -and $buffer.Length -ge 2){
   if(-not $buffer.StartsWith('OK')){throw 'Device program did not start'}
   $buffer=$buffer.Substring(2); $first=$false
  }
  while($buffer.Contains("`n")){
   $split=$buffer.IndexOf("`n")
   $output=$buffer.Substring(0,$split).Trim()
   $buffer=$buffer.Substring($split+1)
   if($output.StartsWith('{')){if($output -match '"event"\s*:\s*"ready"'){$readySent=$true}; [Console]::Out.WriteLine($output)}
   elseif($output){throw 'Unexpected device output'}
  }
  if($buffer.Contains([string][char]4)){if(-not $readySent){[Console]::Error.WriteLine($buffer);throw 'Device agent stopped before readiness'};break}
  if($buffer.Length -gt 8192){throw 'Device output limit'}
  Start-Sleep -Milliseconds 20
 }
} catch {
 [Console]::Error.WriteLine($_.Exception.Message)
 [Console]::Out.WriteLine('{"event":"bridgeError","error":"device_connection_failed"}')
 exit 1
} finally {
 if($serial.IsOpen){
  # Let firmware cleanup run after a host interruption before leaving raw mode.
  $serial.Write([string][char]3)
  Start-Sleep -Milliseconds 500
  $serial.Write([string][char]2)
  $serial.Close()
 }
 $serial.Dispose()
}
