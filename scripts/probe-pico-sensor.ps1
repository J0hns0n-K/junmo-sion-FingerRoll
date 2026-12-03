# AI-authored bench tool. Runs a restricted MicroPython probe in RAM only.
# Interrupts any running board program. No flash/filesystem writes or biometrics.
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^COM[0-9]+$')]
    [string]$Port
)
$ErrorActionPreference = 'Stop'
$device = @(Get-CimInstance Win32_SerialPort | Where-Object {
    $_.DeviceID -ceq $Port -and $_.PNPDeviceID -match 'VID_2E8A'
})
if ($device.Count -ne 1) { throw 'Requested port is not a present Raspberry Pi USB serial device.' }
$projectRoot = Split-Path -Parent $PSScriptRoot
$sourcePath = Join-Path $projectRoot 'firmware\pico_sensor_probe.py'
$payload = [System.IO.File]::ReadAllText($sourcePath).Replace("`r`n", "`n")
$sourceHash = (Get-FileHash -LiteralPath $sourcePath -Algorithm SHA256).Hash.ToLowerInvariant()
$hostHash = (Get-FileHash -LiteralPath $PSCommandPath -Algorithm SHA256).Hash.ToLowerInvariant()
$revision = (git -C $projectRoot rev-parse HEAD).Trim()
$folder = Join-Path $projectRoot 'local\pico-sensor-01'
New-Item -ItemType Directory -Path $folder -Force | Out-Null
$runId = Get-Date -Format 'yyyyMMdd-HHmmssfff'
$serial = [System.IO.Ports.SerialPort]::new($Port, 115200, 'None', 8, 'One')
$serial.ReadTimeout = 1000
$serial.WriteTimeout = 2000
$serial.DtrEnable = $true
$serial.RtsEnable = $true
$raw = ''
$started = [DateTime]::UtcNow.ToString('o')
try {
    $serial.Open()
    $serial.Write(([string][char]3) + ([string][char]3) + "`r")
    Start-Sleep -Milliseconds 250
    $null = $serial.ReadExisting()
    $serial.Write([string][char]1)
    Start-Sleep -Milliseconds 250
    $banner = $serial.ReadExisting()
    if ($banner -notmatch 'raw REPL; CTRL-B to exit') { throw 'Raw REPL not confirmed; no sensor program sent.' }
    for ($offset = 0; $offset -lt $payload.Length; $offset += 128) {
        $serial.Write($payload.Substring($offset, [Math]::Min(128, $payload.Length - $offset)))
        Start-Sleep -Milliseconds 10
    }
    $serial.Write([string][char]4)
    $deadline = [DateTime]::UtcNow.AddSeconds(12)
    do {
        $raw += $serial.ReadExisting()
        if ($raw.Contains(([string][char]4) + ([string][char]4) + '>')) { break }
        Start-Sleep -Milliseconds 100
    } while ([DateTime]::UtcNow -lt $deadline)
} finally {
    if ($serial.IsOpen) {
        $serial.Write([string][char]2)
        $serial.Close()
    }
    $serial.Dispose()
    $raw | Set-Content -LiteralPath (Join-Path $folder "probe-$runId-raw.txt") -Encoding utf8
}
$stdout = if ($raw.StartsWith('OK')) { $raw.Substring(2) } else { '' }
$match = [regex]::Match($stdout, '(?m)^FR_SENSOR_RESULT=(\{[^\r\n]+\})\r?$')
if (-not $raw.StartsWith('OK') -or -not $match.Success -or
    $stdout -notmatch '(?m)^FR_SENSOR_DONE\r?$' -or
    -not $raw.Contains(([string][char]4) + ([string][char]4) + '>')) {
    throw 'Probe did not complete cleanly. Raw output preserved under ignored local/.'
}
$record = [pscustomobject]@{
    operator = 'AI assistant'; startedAtUtc = $started; completedAtUtc = [DateTime]::UtcNow.ToString('o')
    sourceRevisionBeforeChange = $revision; sourceSha256 = $sourceHash; hostScriptSha256 = $hostHash
    command = "./scripts/probe-pico-sensor.ps1 -Port $Port"
    inputs = @{ port = $Port; uart = 0; baud = 57600; txGpio = 0; rxGpio = 1; commands = @('0x13', '0x0F only after verification success') }
    result = ($match.Groups[1].Value | ConvertFrom-Json)
    limitations = @('User reported physical wiring; not independently inspected',
        'Electrical ratings and exact board/sensor variants not independently measured',
        'Default protocol settings only; no images, templates, identities or attendance processed',
        'Self-tests are synthetic parser checks, separate from actual UART outcome')
}
$record | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $folder "probe-$runId.json") -Encoding utf8
$record | ConvertTo-Json -Depth 8
