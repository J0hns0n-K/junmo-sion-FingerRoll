# AI-authored personal bench trial launcher. No biometric export or public log.
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^COM[0-9]+$')][string]$Port,
    [ValidateSet('Preflight', 'Trial')][string]$Mode = 'Preflight',
    [switch]$PersonalTrialConfirmed
)
$ErrorActionPreference = 'Stop'
if ($Mode -eq 'Trial' -and -not $PersonalTrialConfirmed) {
    throw 'Personal one-finger temporary trial scope must be confirmed before capture.'
}
$device = @(Get-CimInstance Win32_SerialPort | Where-Object {
    $_.DeviceID -ceq $Port -and $_.PNPDeviceID -match 'VID_2E8A'
})
if ($device.Count -ne 1) { throw 'Requested port is not a present Raspberry Pi USB serial device.' }
$projectRoot = Split-Path -Parent $PSScriptRoot
$protocolPath = Join-Path $projectRoot 'firmware\pico_sensor_probe.py'
$trialPath = Join-Path $projectRoot 'firmware\pico_personal_trial.py'
$protocol = [System.IO.File]::ReadAllText($protocolPath).Replace("`r`n", "`n")
$trial = [System.IO.File]::ReadAllText($trialPath).Replace("`r`n", "`n")
$pythonMode = $Mode.ToLowerInvariant()
$payload = "_fr_scope = {'__name__': 'fr_readonly_protocol'}`nexec(" +
    ($protocol | ConvertTo-Json -Compress) + ", _fr_scope)`ndecode_ack = _fr_scope['decode_ack']`n" +
    $trial + "`nmain('$pythonMode')`n"
$folder = Join-Path $projectRoot 'local\personal-trial-01'
New-Item -ItemType Directory -Path $folder -Force | Out-Null
$runId = Get-Date -Format 'yyyyMMdd-HHmmssfff'
$recordPath = Join-Path $folder "$runId.json"
$record = [ordered]@{
    operator = 'AI assistant'; mode = $Mode; startedAtUtc = [DateTime]::UtcNow.ToString('o')
    command = "./scripts/personal-fingerprint-trial.ps1 -Port $Port -Mode $Mode"
    sourceRevisionBeforeChange = (git -C $projectRoot rev-parse HEAD).Trim()
    sourceSha256 = (Get-FileHash -LiteralPath $trialPath).Hash.ToLowerInvariant()
    protocolSha256 = (Get-FileHash -LiteralPath $protocolPath).Hash.ToLowerInvariant()
    hostSha256 = (Get-FileHash -LiteralPath $PSCommandPath).Hash.ToLowerInvariant()
    inputs = @{ port = $Port; baud = 57600; slot = 1; personalTrialConfirmed = [bool]$PersonalTrialConfirmed }
    stages = @(); result = $null; completed = $false
    limitations = @('Private local metadata only; not a consent form or school approval',
        'Logical slot deletion is not forensic secure-erasure verification',
        'No biometric images/templates exported; no attendance or identity mapping')
}
# Save the intended single slot before any capture/store; this is not proof of store.
$record | ConvertTo-Json -Depth 7 | Set-Content -LiteralPath $recordPath -Encoding utf8
$serial = [System.IO.Ports.SerialPort]::new($Port, 115200, 'None', 8, 'One')
$serial.ReadTimeout = 1000
$serial.WriteTimeout = 2000
$serial.DtrEnable = $true
$serial.RtsEnable = $true
$raw = ''
$finished = $false
try {
    $serial.Open()
    $serial.Write(([string][char]3) + ([string][char]3) + "`r")
    Start-Sleep -Milliseconds 250
    $null = $serial.ReadExisting()
    $serial.Write([string][char]1)
    Start-Sleep -Milliseconds 250
    if ($serial.ReadExisting() -notmatch 'raw REPL; CTRL-B to exit') { throw 'Raw REPL was not confirmed.' }
    for ($offset = 0; $offset -lt $payload.Length; $offset += 128) {
        $serial.Write($payload.Substring($offset, [Math]::Min(128, $payload.Length - $offset)))
        Start-Sleep -Milliseconds 10
    }
    $serial.Write([string][char]4)
    $deadline = [DateTime]::UtcNow.AddSeconds($(if ($Mode -eq 'Trial') { 390 } else { 25 }))
    do {
        $raw += $serial.ReadExisting()
        foreach ($eventMatch in [regex]::Matches($raw, '(?m)(?:^|OK)FR_TRIAL_EVENT=([A-Z_]+)\r?$')) {
            $stage = $eventMatch.Groups[1].Value
            if ($record.stages -notcontains $stage) {
                $record.stages += $stage
                $record | ConvertTo-Json -Depth 7 | Set-Content -LiteralPath $recordPath -Encoding utf8
                Write-Output "STAGE=$stage"
            }
        }
        if ($raw.Contains(([string][char]4) + ([string][char]4) + '>')) { $finished = $true; break }
        if ($raw.Length -gt 65536) { throw 'Unexpected output limit.' }
        Start-Sleep -Milliseconds 100
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $finished) { throw 'Trial did not finish in its bounded interval; deletion is not confirmed.' }
    $stdout = if ($raw.StartsWith('OK')) { $raw.Substring(2) } else { '' }
    $match = [regex]::Match($stdout, '(?m)^FR_TRIAL_RESULT=(\{[^\r\n]+\})\r?$')
    if (-not $match.Success -or $stdout -notmatch '(?m)^FR_TRIAL_DONE\r?$') { throw 'Complete result not received.' }
    $record.result = $match.Groups[1].Value | ConvertFrom-Json
    $record.completed = $true
    $record.result | ConvertTo-Json -Depth 5
} catch {
    $record.error = $_.Exception.Message
    throw
} finally {
    if ($serial.IsOpen) {
        if (-not $finished) {
            # A single interruption permits the Python finally cleanup to run.
            $serial.Write([string][char]3)
            $cleanupDeadline = [DateTime]::UtcNow.AddSeconds(5)
            do {
                Start-Sleep -Milliseconds 100
                $raw += $serial.ReadExisting()
                if ($raw.Contains(([string][char]4) + ([string][char]4) + '>')) { $finished = $true; break }
            } while ([DateTime]::UtcNow -lt $cleanupDeadline)
            # Preserve any cleanup outcome, without assuming success.
            $cleanupMatch = [regex]::Match($raw, '(?m)(?:^|OK)FR_TRIAL_RESULT=(\{[^\r\n]+\})\r?$')
            if ($cleanupMatch.Success) { $record.result = $cleanupMatch.Groups[1].Value | ConvertFrom-Json }
        }
        if ($finished) { $serial.Write([string][char]2) }
        $serial.Close()
    }
    $serial.Dispose()
    $record.completedAtUtc = [DateTime]::UtcNow.ToString('o')
    $record | ConvertTo-Json -Depth 7 | Set-Content -LiteralPath $recordPath -Encoding utf8
    $raw | Set-Content -LiteralPath (Join-Path $folder "$runId-raw.txt") -Encoding utf8
}
