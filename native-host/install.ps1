param(
    [Parameter(Mandatory = $true)]
    [string]$ExtensionId
)

$ErrorActionPreference = 'Stop'
$HostName = 'com.trackerpath.opener'
$InstallDir = Join-Path $env:LOCALAPPDATA 'TrackerPath\NativeHost'
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

$SrcDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Copy-Item -Force (Join-Path $SrcDir 'trackerpath_host.ps1') (Join-Path $InstallDir 'trackerpath_host.ps1')
Copy-Item -Force (Join-Path $SrcDir 'trackerpath_host.cmd') (Join-Path $InstallDir 'trackerpath_host.cmd')

$ManifestPath = Join-Path $InstallDir "$HostName.json"
$CmdPath = Join-Path $InstallDir 'trackerpath_host.cmd'

$Manifest = @{
    name            = $HostName
    description     = 'TrackerPath Windows Explorer Folder Opener'
    path            = $CmdPath
    type            = 'stdio'
    allowed_origins = @("chrome-extension://$($ExtensionId.Trim())/")
} | ConvertTo-Json -Depth 4

[System.IO.File]::WriteAllText($ManifestPath, $Manifest, (New-Object System.Text.UTF8Encoding($false)))

$RegPaths = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName",
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Vivaldi\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Chromium\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Yandex\YandexBrowser\NativeMessagingHosts\$HostName"
)

foreach ($RegPath in $RegPaths) {
    New-Item -Path $RegPath -Force | Out-Null
    Set-ItemProperty -Path $RegPath -Name '(Default)' -Value $ManifestPath
}

Write-Host "Installed TrackerPath Native Host to $InstallDir for extension $ExtensionId"
