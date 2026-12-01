# AI-authored: install the pinned official Pico/Pico H firmware, without sensor access.
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[A-Za-z]:\\$')]
    [string]$DriveRoot
)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$localFolder = Join-Path $projectRoot 'local\pico-usb-01'
$firmwareName = 'RPI_PICO-20260824-v1.29.0.uf2'
$firmwareUrl = 'https://micropython.org/resources/firmware/RPI_PICO-20260824-v1.29.0.uf2'
$infoPath = Join-Path $DriveRoot 'INFO_UF2.TXT'
function Assert-PicoBootDrive {
    if ([System.IO.DriveInfo]::new($DriveRoot).VolumeLabel -cne 'RPI-RP2') {
        throw 'The selected drive is not RPI-RP2. No firmware was copied.'
    }
    $info = Get-Content -LiteralPath $infoPath -Raw
    if ($info -notmatch '(?m)^Board-ID: RPI-RP2\s*$' -or $info -notmatch '(?m)^Model: Raspberry Pi RP2\s*$') {
        throw 'RP2040 boot metadata did not match. No firmware was copied.'
    }
    return $info
}
$bootInfo = Assert-PicoBootDrive
New-Item -ItemType Directory -Path $localFolder -Force | Out-Null
$firmwarePath = Join-Path $localFolder $firmwareName
if (-not (Test-Path -LiteralPath $firmwarePath)) {
    Invoke-WebRequest -Uri $firmwareUrl -OutFile $firmwarePath
}
$bytes = [System.IO.File]::ReadAllBytes($firmwarePath)
if ($bytes.Length -eq 0 -or $bytes.Length % 512 -ne 0) { throw 'Invalid UF2 length.' }
$blocks = [int]($bytes.Length / 512)
for ($index = 0; $index -lt $blocks; $index++) {
    $offset = $index * 512
    $flags = [BitConverter]::ToUInt32($bytes, $offset + 8)
    $address = [BitConverter]::ToUInt32($bytes, $offset + 12)
    $payload = [BitConverter]::ToUInt32($bytes, $offset + 16)
    if ([BitConverter]::ToUInt32($bytes, $offset) -ne 0x0A324655 -or
        [BitConverter]::ToUInt32($bytes, $offset + 4) -ne [uint32]2656915799 -or
        [BitConverter]::ToUInt32($bytes, $offset + 508) -ne 0x0AB16F30 -or
        ($flags -band 0x2000) -eq 0 -or ($flags -band 0x1) -ne 0 -or
        [BitConverter]::ToUInt32($bytes, $offset + 28) -ne [uint32]3834380118 -or
        $payload -eq 0 -or $payload -gt 476 -or
        $address -lt 0x10000000 -or ([uint64]$address + $payload) -gt 0x10200000 -or
        [BitConverter]::ToUInt32($bytes, $offset + 20) -ne $index -or
        [BitConverter]::ToUInt32($bytes, $offset + 24) -ne $blocks) {
        throw "Invalid or unexpected RP2040 UF2 block $index. No firmware was copied."
    }
}
$recordPath = Join-Path $localFolder ('install-' + (Get-Date -Format 'yyyyMMdd-HHmmssfff') + '.json')
$record = [ordered]@{
    operator = 'AI assistant'; startedAtUtc = [DateTime]::UtcNow.ToString('o')
    sourceUrl = $firmwareUrl; firmware = $firmwareName
    sha256 = (Get-FileHash -LiteralPath $firmwarePath -Algorithm SHA256).Hash.ToLowerInvariant()
    hashMeaning = 'Locally computed record identity; not an independently published vendor checksum'
    bytes = $bytes.Length; validatedBlocks = $blocks
    targetDrive = $DriveRoot; targetLabel = 'RPI-RP2'; bootMetadata = $bootInfo
    status = 'validated_before_copy'; limitations = 'USB firmware only; no sensor or biometric test'
}
$record | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $recordPath -Encoding utf8
$null = Assert-PicoBootDrive
Copy-Item -LiteralPath $firmwarePath -Destination (Join-Path $DriveRoot $firmwareName)
$record.status = 'copy_returned_successfully_reboot_not_yet_verified'
$record.completedAtUtc = [DateTime]::UtcNow.ToString('o')
$record | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $recordPath -Encoding utf8
[pscustomobject]$record | Select-Object firmware, sha256, bytes, validatedBlocks, status | ConvertTo-Json
