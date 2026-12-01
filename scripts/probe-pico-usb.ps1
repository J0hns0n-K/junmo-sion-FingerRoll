# AI-authored USB REPL check. Does not access GPIO, fingerprints or the sensor.
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^COM[0-9]+$')]
    [string]$Port
)
$ErrorActionPreference = 'Stop'
$device = @(Get-CimInstance Win32_SerialPort | Where-Object {
    $_.DeviceID -ceq $Port -and $_.PNPDeviceID -match 'VID_2E8A'
})
if ($device.Count -ne 1) { throw 'The requested port is not a present Raspberry Pi USB serial device.' }
$projectRoot = Split-Path -Parent $PSScriptRoot
$localFolder = Join-Path $projectRoot 'local\pico-usb-01'
New-Item -ItemType Directory -Path $localFolder -Force | Out-Null
$runId = Get-Date -Format 'yyyyMMdd-HHmmssfff'
$serial = [System.IO.Ports.SerialPort]::new($Port, 115200, 'None', 8, 'One')
$serial.ReadTimeout = 1000
$serial.WriteTimeout = 2000
$serial.DtrEnable = $true
$serial.RtsEnable = $true
$command = "import sys, json; print('FR_USB_RESULT=' + json.dumps({'runtime': sys.implementation.name, 'version': list(sys.implementation.version[:3]), 'firmwareTarget': sys.implementation._machine})); print('FR_USB_DONE')"
$raw = ''
$started = [DateTime]::UtcNow.ToString('o')
try {
    $serial.Open()
    $serial.Write(([string][char]3) + ([string][char]3) + "`r")
    Start-Sleep -Milliseconds 300
    $null = $serial.ReadExisting()
    $serial.Write($command + "`r")
    $deadline = [DateTime]::UtcNow.AddSeconds(8)
    do {
        $raw += $serial.ReadExisting()
        if ($raw -match '(?m)^FR_USB_DONE\r?$') { break }
        Start-Sleep -Milliseconds 100
    } while ([DateTime]::UtcNow -lt $deadline)
} finally {
    if ($serial.IsOpen) { $serial.Close() }
    $serial.Dispose()
    $raw | Set-Content -LiteralPath (Join-Path $localFolder "probe-$runId-raw.txt") -Encoding utf8
}
$match = [regex]::Match($raw, '(?m)^FR_USB_RESULT=(\{[^\r\n]+\})\r?$')
if (-not $match.Success -or $raw -notmatch '(?m)^FR_USB_DONE\r?$') { throw 'The Pico did not return a complete USB REPL result. Raw reply remains in ignored local/.' }
$reply = $match.Groups[1].Value | ConvertFrom-Json
$passed = $reply.runtime -ceq 'micropython' -and ($reply.version -join '.') -ceq '1.29.0' -and $reply.firmwareTarget -match 'Pico.*RP2040'
$record = [pscustomobject]@{
    operator = 'AI assistant'; startedAtUtc = $started; completedAtUtc = [DateTime]::UtcNow.ToString('o')
    port = $Port; baudRateSetting = 115200; probeCommand = $command
    runtime = $reply.runtime; version = $reply.version; firmwareTarget = $reply.firmwareTarget
    passed = $passed
    limitations = @('Firmware target string is not independent physical model identification',
        'USB firmware response only; no GPIO, UART sensor, biometrics, attendance or school deployment tested')
}
$record | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $localFolder "probe-$runId.json") -Encoding utf8
$record | ConvertTo-Json -Depth 5
if (-not $passed) { throw 'Unexpected runtime response; see the local probe record.' }
