export const NATIVE_HOST_NAME = 'com.trackerpath.opener';

const HOST_PS1_SOURCE = `$ErrorActionPreference = 'Stop'

function Read-NativeMessage {
    $stdin = [Console]::OpenStandardInput()
    $lenBuf = New-Object byte[] 4
    $read = 0
    while ($read -lt 4) {
        $n = $stdin.Read($lenBuf, $read, 4 - $read)
        if ($n -le 0) { return $null }
        $read += $n
    }
    $len = [BitConverter]::ToInt32($lenBuf, 0)
    if ($len -le 0 -or $len -gt 1048576) { return $null }
    $msgBuf = New-Object byte[] $len
    $read = 0
    while ($read -lt $len) {
        $n = $stdin.Read($msgBuf, $read, $len - $read)
        if ($n -le 0) { return $null }
        $read += $n
    }
    $json = [System.Text.Encoding]::UTF8.GetString($msgBuf)
    return $json | ConvertFrom-Json
}

function Write-NativeMessage([hashtable]$Obj) {
    $json = $Obj | ConvertTo-Json -Compress -Depth 5
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    $lenBytes = [BitConverter]::GetBytes([int]$bytes.Length)
    $stdout = [Console]::OpenStandardOutput()
    $stdout.Write($lenBytes, 0, 4)
    $stdout.Write($bytes, 0, $bytes.Length)
    $stdout.Flush()
}

function Resolve-ExistingExplorerTarget([string]$RawPath) {
    if ([string]::IsNullOrWhiteSpace($RawPath)) {
        return @{ ok = $false; error = 'Empty path' }
    }
    $clean = $RawPath.Trim().Replace('/', '\\')
    if ($clean.Length -gt 3 -and -not $clean.EndsWith(':\\')) {
        $clean = $clean.TrimEnd('\\')
    }

    $minDepth = 0
    if ($clean -match '^\\\\\\\\[^\\\\]+\\\\[^\\\\]+') {
        $minDepth = 2
    } elseif ($clean -match '^[A-Za-z]:\\\\') {
        $minDepth = 1
    } else {
        return @{ ok = $false; error = "Unsupported Windows path: $clean" }
    }

    $cur = $clean
    while ($cur) {
        if (Test-Path -LiteralPath $cur) {
            $isFile = Test-Path -LiteralPath $cur -PathType Leaf
            return @{
                ok = $true
                target = $cur
                isFile = $isFile
                fallbackParent = ($cur -ne $clean)
            }
        }
        $parent = Split-Path -LiteralPath $cur -Parent
        if ([string]::IsNullOrEmpty($parent) -or $parent -eq $cur) { break }
        if ($minDepth -eq 2 -and ($parent -notmatch '^\\\\\\\\[^\\\\]+\\\\[^\\\\]+')) { break }
        $cur = $parent
    }

    return @{ ok = $false; error = "Path not found: $clean" }
}

try {
    $msg = Read-NativeMessage
    if ($null -eq $msg) { exit 0 }
    $action = [string]$msg.action

    if ($action -eq 'ping') {
        Write-NativeMessage @{ ok = $true; version = '1.0.0' }
        exit 0
    }

    if ($action -eq 'open') {
        $res = Resolve-ExistingExplorerTarget ([string]$msg.path)
        if (-not $res.ok) {
            Write-NativeMessage @{ ok = $false; error = $res.error }
            exit 0
        }
        $target = [string]$res.target
        if ($res.isFile) {
            [void][System.Diagnostics.Process]::Start('explorer.exe', "/select,\`"$target\`"")
        } else {
            [void][System.Diagnostics.Process]::Start('explorer.exe', "\`"$target\`"")
        }
        Write-NativeMessage @{
            ok = $true
            openedPath = $target
            fallbackParent = [bool]$res.fallbackParent
        }
        exit 0
    }

    Write-NativeMessage @{ ok = $false; error = "Unknown action: $action" }
} catch {
    Write-NativeMessage @{ ok = $false; error = $_.Exception.Message }
}
`;

function toBase64Utf8(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function buildWindowsInstallerBat(extensionId: string): string {
  const safeId = extensionId.replace(/[^a-zA-Z0-9._-]/g, '');
  const ps1B64 = toBase64Utf8(HOST_PS1_SOURCE);
  const setupScript = `
$ErrorActionPreference = 'Stop'
$HostName = '${NATIVE_HOST_NAME}'
$InstallDir = Join-Path $env:LOCALAPPDATA 'TrackerPath\\NativeHost'
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

$Ps1Path = Join-Path $InstallDir 'trackerpath_host.ps1'
$Ps1Text = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${ps1B64}'))
[System.IO.File]::WriteAllText($Ps1Path, $Ps1Text, (New-Object System.Text.UTF8Encoding($false)))

$CmdPath = Join-Path $InstallDir 'trackerpath_host.cmd'
$CmdText = "@echo off\`r\`npowershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \`"%~dp0trackerpath_host.ps1\`"\`r\`n"
[System.IO.File]::WriteAllText($CmdPath, $CmdText, [System.Text.Encoding]::ASCII)

$ManifestPath = Join-Path $InstallDir "$HostName.json"
$Manifest = @{
    name            = $HostName
    description     = 'TrackerPath Windows Explorer Folder Opener'
    path            = $CmdPath
    type            = 'stdio'
    allowed_origins = @("chrome-extension://${safeId}/")
} | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText($ManifestPath, $Manifest, (New-Object System.Text.UTF8Encoding($false)))

$RegPaths = @(
    "HKCU:\\Software\\Google\\Chrome\\NativeMessagingHosts\\$HostName",
    "HKCU:\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\$HostName",
    "HKCU:\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\$HostName",
    "HKCU:\\Software\\Vivaldi\\NativeMessagingHosts\\$HostName",
    "HKCU:\\Software\\Chromium\\NativeMessagingHosts\\$HostName",
    "HKCU:\\Software\\Yandex\\YandexBrowser\\NativeMessagingHosts\\$HostName"
)
foreach ($RegPath in $RegPaths) {
    New-Item -Path $RegPath -Force | Out-Null
    Set-ItemProperty -Path $RegPath -Name '(Default)' -Value $ManifestPath
}
Write-Host "TrackerPath Explorer host installed for extension: ${safeId}"
`.trim();

  const setupB64 = toBase64Utf8(setupScript);
  return [
    '@echo off',
    `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${setupB64}')) | Invoke-Expression"`,
    'if %ERRORLEVEL% NEQ 0 (',
    '  echo Installation failed.',
    '  pause',
    '  exit /b %ERRORLEVEL%',
    ')',
    'echo.',
    'echo Done! You can now click folder paths in TrackerPath to open them in Windows Explorer.',
    'timeout /t 4 >nul',
    '',
  ].join('\r\n');
}
