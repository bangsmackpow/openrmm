# Builds GoVNC.exe (single portable EXE) using the C# compiler that ships with
# .NET Framework 4.x. No SDK, NuGet packages, or admin rights are required.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File build.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File build.ps1 -Tests
param(
    [switch]$Tests
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

$cscCandidates = @(
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
)
$csc = $cscCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $csc) {
    throw 'Could not find csc.exe from .NET Framework 4.x. On Windows 10/11 it is part of the built-in .NET Framework.'
}

function Invoke-Csc {
    param([string[]]$CompilerArguments)
    & $csc @CompilerArguments
    if ($LASTEXITCODE -ne 0) { throw "csc.exe failed with exit code $LASTEXITCODE" }
}

New-Item -ItemType Directory -Force (Join-Path $root 'dist'), (Join-Path $root 'tests\bin') | Out-Null

$appSources = @(Get-ChildItem -Path (Join-Path $root 'src') -Filter '*.cs' | Sort-Object Name | ForEach-Object { $_.FullName })
$appOut = Join-Path $root 'dist\GoVNC.exe'
$appArgs = @(
    '/nologo', '/target:winexe', '/platform:anycpu', '/optimize+', '/warn:4', '/codepage:65001',
    ('/win32manifest:' + (Join-Path $root 'app.manifest')),
    ('/win32icon:' + (Join-Path $root 'assets\govnc.ico')),
    ('/out:' + $appOut),
    '/reference:System.dll', '/reference:System.Drawing.dll', '/reference:System.Windows.Forms.dll'
) + $appSources
Invoke-Csc $appArgs

$appInfo = Get-Item $appOut
Write-Output ("Built {0} ({1:N0} bytes)" -f $appInfo.FullName, $appInfo.Length)

$serverOut = Join-Path $root 'dist\GoVNCServer.exe'
$serverArgs = @(
    '/nologo', '/target:winexe', '/platform:anycpu', '/optimize+', '/unsafe', '/warn:4', '/codepage:65001',
    ('/win32manifest:' + (Join-Path $root 'app.manifest')),
    ('/win32icon:' + (Join-Path $root 'assets\govnc.ico')),
    ('/out:' + $serverOut),
    '/reference:System.dll', '/reference:System.Core.dll', '/reference:System.Drawing.dll',
    '/reference:System.Windows.Forms.dll', '/reference:System.Security.dll',
    (Join-Path $root 'src\WsStream.cs'),
    (Join-Path $root 'server\ZrleEncoder.cs'),
    (Join-Path $root 'server\CursorCapture.cs'),
    (Join-Path $root 'server\GoVncServer.cs')
)
Invoke-Csc $serverArgs
$serverInfo = Get-Item $serverOut
Write-Output ("Built {0} ({1:N0} bytes)" -f $serverInfo.FullName, $serverInfo.Length)

if ($Tests) {
    # The TLS mock tests need a throwaway self-signed localhost certificate. It is
    # generated locally into the git-ignored tests\TestCert.cs by Windows PowerShell.
    $testCertSource = Join-Path $root 'tests\TestCert.cs'
    if (-not (Test-Path $testCertSource)) {
        Write-Output 'Generating local TLS test certificate (tests\TestCert.cs, git-ignored)...'
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'tools\make-test-cert.ps1')
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path $testCertSource)) {
            throw 'Could not generate tests\TestCert.cs. Run tools\make-test-cert.ps1 with Windows PowerShell 5.1 (PKI module required).'
        }
    }

    $protoOut = Join-Path $root 'tests\bin\ProtocolTests.exe'
    Invoke-Csc @(
        '/nologo', '/target:exe', '/optimize+', '/warn:4', '/codepage:65001', ('/out:' + $protoOut),
        '/reference:System.IO.Compression.dll',
        (Join-Path $root 'src\DeflateDecoder.cs'), (Join-Path $root 'src\ZrleDecoder.cs'),
        (Join-Path $root 'src\RfbReader.cs'), (Join-Path $root 'src\VncAuth.cs'),
        (Join-Path $root 'src\WsStream.cs'), (Join-Path $root 'src\ClientLog.cs'),
        (Join-Path $root 'src\RfbClient.cs'), (Join-Path $root 'tests\TestCert.cs'),
        (Join-Path $root 'tests\ProtocolTests.cs')
    )
    Write-Output ("Built {0}" -f $protoOut)

    $cursorOut = Join-Path $root 'tests\bin\CursorBuilderTests.exe'
    Invoke-Csc @(
        '/nologo', '/target:exe', '/optimize+', '/warn:4', '/codepage:65001', ('/out:' + $cursorOut),
        '/reference:System.Drawing.dll', '/reference:System.Windows.Forms.dll',
        (Join-Path $root 'src\DeflateDecoder.cs'), (Join-Path $root 'src\ZrleDecoder.cs'),
        (Join-Path $root 'src\RfbReader.cs'), (Join-Path $root 'src\VncAuth.cs'),
        (Join-Path $root 'src\WsStream.cs'), (Join-Path $root 'src\ClientLog.cs'),
        (Join-Path $root 'src\RfbClient.cs'), (Join-Path $root 'src\CursorBuilder.cs'),
        (Join-Path $root 'tests\CursorBuilderTests.cs')
    )
    Write-Output ("Built {0}" -f $cursorOut)

    $mockOut = Join-Path $root 'tests\bin\GoVncMockServer.exe'
    Invoke-Csc @(
        '/nologo', '/target:exe', '/optimize+', '/warn:4', '/codepage:65001', ('/out:' + $mockOut),
        '/reference:System.Drawing.dll',
        (Join-Path $root 'src\RfbReader.cs'), (Join-Path $root 'tests\TestCert.cs'),
        (Join-Path $root 'tests\VisualMockServer.cs')
    )
    Write-Output ("Built {0}" -f $mockOut)
}
