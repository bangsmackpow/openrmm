[CmdletBinding()]
param(
    [string]$Server = 'https://openrmm.curtislamasters.workers.dev',
    [string]$Token = '',
    [string]$Name = $env:COMPUTERNAME,
    [switch]$Uninstall,
    [switch]$Purge,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
    # PowerShell 7 / .NET Core negotiates TLS automatically.
}

$ServiceName = 'OpenRMMAgent'
$programFiles = $env:ProgramW6432
if ([string]::IsNullOrWhiteSpace($programFiles)) { $programFiles = $env:ProgramFiles }
$InstallDir = Join-Path $programFiles 'OpenRMM'
$ExePath = Join-Path $InstallDir 'rmm-agent.exe'
$StateDir = Join-Path $env:ProgramData 'OpenRMM'
$IdentityPath = Join-Path $StateDir 'identity.json'
$BootstrapPath = Join-Path $StateDir 'bootstrap.json'
$LogPath = Join-Path $StateDir 'agent.log'

function Test-IsAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Assert-Administrator {
    if (-not (Test-IsAdministrator)) {
        throw 'Administrator rights are required. Open PowerShell with "Run as administrator" on this endpoint and run the install command again.'
    }
}

# --- Normalize and validate the control-plane origin -----------------------
$base = $Server.Trim().TrimEnd('/')
$uri = $null
if (-not [Uri]::TryCreate($base, [UriKind]::Absolute, [ref]$uri)) {
    throw "Invalid -Server value '$Server'. Expected an origin such as https://rmm.builtnetworks.com."
}
if (($uri.Scheme -ne 'https') -and -not (($uri.Scheme -eq 'http') -and $uri.IsLoopback)) {
    throw "Invalid -Server value '$Server'. Use https:// for remote servers; http:// is only allowed for localhost development."
}
if ([string]::IsNullOrWhiteSpace($uri.Host) -or ($uri.AbsolutePath.Trim('/') -ne '') -or -not [string]::IsNullOrEmpty($uri.Query) -or -not [string]::IsNullOrEmpty($uri.Fragment)) {
    throw "Invalid -Server value '$Server'. Use an origin without a path, query, or fragment."
}
$base = $uri.GetLeftPart([UriPartial]::Authority)

# --- Uninstall path ---------------------------------------------------------
if ($Uninstall) {
    if ($DryRun) {
        Write-Host "[dry-run] Would stop and delete service $ServiceName."
        Write-Host "[dry-run] Would remove $InstallDir."
        if ($Purge) { Write-Host "[dry-run] Would remove device identity and logs in $StateDir." }
        return
    }
    Assert-Administrator

    $service = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($service) {
        if ($service.Status -ne 'Stopped') {
            Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
            $deadline = (Get-Date).AddSeconds(20)
            while ((Get-Service -Name $ServiceName -ErrorAction SilentlyContinue).Status -ne 'Stopped' -and (Get-Date) -lt $deadline) {
                Start-Sleep -Milliseconds 300
            }
        }
        & sc.exe delete $ServiceName | Out-Null
        if ($LASTEXITCODE -ne 0) {
            Write-Warning "Service '$ServiceName' could not be deleted (sc.exe exit $LASTEXITCODE). It may be marked for deletion; close Services and retry."
        }
    } else {
        Write-Host "Service $ServiceName is not installed."
    }

    if (Test-Path $InstallDir) { Remove-Item -Path $InstallDir -Recurse -Force }
    if ($Purge -and (Test-Path $StateDir)) { Remove-Item -Path $StateDir -Recurse -Force }

    Write-Host 'OpenRMM agent uninstalled.'
    if (-not $Purge -and (Test-Path $StateDir)) {
        Write-Host "Device identity and logs were kept in $StateDir. Use -Uninstall -Purge to remove them."
    }
    return
}

# --- Validate install inputs ------------------------------------------------
$alreadyEnrolled = Test-Path $IdentityPath
$cleanToken = $Token.Trim()
if (-not $alreadyEnrolled) {
    if ([string]::IsNullOrWhiteSpace($cleanToken)) {
        throw 'A one-time enrollment token is required. Generate one in the console under Devices -> Enroll device.'
    }
    if (-not $cleanToken.StartsWith('rmm_enr_')) {
        throw 'The enrollment token does not look valid. Copy the full rmm_enr_... value from the console and try again.'
    }
}
if ([string]::IsNullOrWhiteSpace($Name)) { $Name = [Environment]::MachineName }
$Name = $Name.Trim()

if ($DryRun) {
    Write-Host '[dry-run] No changes were made.'
    Write-Host "  Server:           $base"
    Write-Host "  Install dir:      $InstallDir"
    Write-Host "  State dir:        $StateDir"
    Write-Host "  Device name:      $Name"
    Write-Host "  Already enrolled: $alreadyEnrolled"
    Write-Host "  Enrollment token: $(if ($alreadyEnrolled) { 'not needed (identity exists)' } elseif ($cleanToken) { 'provided' } else { 'MISSING' })"
    Write-Host ("  Agent URL:        {0}/download/rmm-agent.exe" -f $base)
    return
}

Assert-Administrator
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
    throw 'This installer only supports Windows.'
}

$tempDir = Join-Path ([IO.Path]::GetTempPath()) ('openrmm-install-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tempDir | Out-Null

try {
    # --- Download and verify the agent binary -------------------------------
    $agentUrl = '{0}/download/rmm-agent.exe' -f $base
    $hashUrl = '{0}.sha256' -f $agentUrl
    $agentTemp = Join-Path $tempDir 'rmm-agent.exe'
    $hashTemp = Join-Path $tempDir 'rmm-agent.exe.sha256'

    Write-Host "Downloading OpenRMM agent from $agentUrl ..."
    try {
        Invoke-WebRequest -Uri $hashUrl -OutFile $hashTemp -UseBasicParsing
    } catch {
        throw "Could not download the agent checksum from $hashUrl. $($_.Exception.Message)"
    }
    $expectedHash = ([IO.File]::ReadAllText($hashTemp).Trim() -split '\s+')[0]
    if ($expectedHash -notmatch '^[0-9a-fA-F]{64}$') {
        throw 'The agent checksum file was not in the expected SHA-256 format.'
    }

    Invoke-WebRequest -Uri $agentUrl -OutFile $agentTemp -UseBasicParsing
    $actualHash = (Get-FileHash -Path $agentTemp -Algorithm SHA256).Hash
    if ($actualHash.ToLowerInvariant() -ne $expectedHash.ToLowerInvariant()) {
        throw "Agent checksum verification failed. Expected $expectedHash but downloaded $actualHash. Installation was aborted."
    }
    Write-Host 'Agent checksum verified.'

    if (Get-Command Unblock-File -ErrorAction SilentlyContinue) {
        Unblock-File -Path $agentTemp -ErrorAction SilentlyContinue
    }

    # --- Prepare directories and lock down the state directory ---------------
    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
    New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
    # Only SYSTEM and local Administrators may read identity/token/log files.
    & icacls.exe $StateDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' /Q | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "Could not tighten permissions on $StateDir (icacls exit $LASTEXITCODE)."
    }

    # --- Stop and remove an existing service before replacing the binary -----
    $existing = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($existing) {
        if ($existing.Status -ne 'Stopped') {
            Write-Host 'Stopping existing OpenRMMAgent service...'
            Stop-Service -Name $ServiceName -Force
            $deadline = (Get-Date).AddSeconds(25)
            while ((Get-Date) -lt $deadline) {
                $current = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
                if (-not $current -or $current.Status -eq 'Stopped') { break }
                Start-Sleep -Milliseconds 300
            }
            $current = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
            if ($current -and $current.Status -ne 'Stopped') {
                throw 'The existing OpenRMMAgent service did not stop in time. Stop it manually and rerun the installer.'
            }
        }
        # Recreating the service via New-Service avoids sc.exe binPath quoting
        # pitfalls when paths contain spaces.
        & sc.exe delete $ServiceName | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw "Could not remove the existing OpenRMMAgent service (sc.exe exit $LASTEXITCODE). Close Services/Event Viewer and retry."
        }
        $deadline = (Get-Date).AddSeconds(15)
        while ((Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) {
            Start-Sleep -Milliseconds 300
        }
        if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
            throw 'The existing OpenRMMAgent service is still marked for deletion. Close Services/Event Viewer, wait a moment, and rerun the installer.'
        }
        $existing = $null
    }

    try {
        Copy-Item -Path $agentTemp -Destination $ExePath -Force
    } catch {
        throw "Could not replace $ExePath. Make sure no rmm-agent.exe process is running, then retry. $($_.Exception.Message)"
    }

    # --- Bootstrap enrollment on a fresh endpoint ----------------------------
    if (-not $alreadyEnrolled) {
        $payload = @{ server = $base; token = $cleanToken; name = $Name } | ConvertTo-Json -Compress
        [IO.File]::WriteAllText($BootstrapPath, $payload, (New-Object System.Text.UTF8Encoding($false)))
    } else {
        Remove-Item -Path $BootstrapPath -Force -ErrorAction SilentlyContinue
    }

    # --- Register and start the Windows service -----------------------------
    $binPath = '"{0}" run --state-dir "{1}"' -f $ExePath, $StateDir
    New-Service -Name $ServiceName -BinaryPathName $binPath -DisplayName 'OpenRMM Agent' -Description 'BuiltNetwork RMM endpoint agent. Receives and runs authorized PowerShell commands from the RMM console.' -StartupType Automatic | Out-Null
    & sc.exe failure $ServiceName reset= 86400 actions= restart/5000/restart/15000/restart/60000 | Out-Null
    & sc.exe failureflag $ServiceName 1 | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Warning 'Could not configure automatic service recovery.'
    }

    try {
        Start-Service -Name $ServiceName -ErrorAction Stop
    } catch {
        $tail = ''
        if (Test-Path $LogPath) {
            $tail = (Get-Content -Path $LogPath -Tail 12 -ErrorAction SilentlyContinue) -join [Environment]::NewLine
        }
        throw "The OpenRMMAgent service could not start. $($_.Exception.Message)`n$tail"
    }

    # --- Verify the agent is running / has enrolled ---------------------------
    if (-not $alreadyEnrolled) {
        Write-Host 'Waiting for the service to enroll this endpoint...'
        $deadline = (Get-Date).AddSeconds(35)
        $enrolled = $false
        while ((Get-Date) -lt $deadline) {
            if (Test-Path $IdentityPath) { $enrolled = $true; break }
            $current = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
            if ($current -and $current.Status -eq 'Stopped') { break }
            Start-Sleep -Milliseconds 500
        }
        if (-not $enrolled) {
            $tail = ''
            if (Test-Path $LogPath) {
                $tail = (Get-Content -Path $LogPath -Tail 12 -ErrorAction SilentlyContinue) -join [Environment]::NewLine
            }
            throw "The service started but did not enroll within 35 seconds.`n$tail`nCheck that the enrollment token is still valid (one-time use, 24-hour expiry) and that this endpoint can reach $base."
        }
    } else {
        Start-Sleep -Seconds 2
        $current = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
        if (-not $current -or $current.Status -ne 'Running') {
            throw "The OpenRMMAgent service is not running after the upgrade. Check $LogPath."
        }
    }

    Write-Host ''
    Write-Host 'OpenRMM agent installed and running.' -ForegroundColor Green
    Write-Host "  Service:  $ServiceName (LocalSystem, automatic start)"
    Write-Host "  Server:   $base"
    Write-Host "  Log file: $LogPath"
    if ($alreadyEnrolled) {
        Write-Host '  Existing device identity was preserved; no re-enrollment was needed.'
    } else {
        Write-Host '  The endpoint should appear Online in Devices within a few seconds.'
    }
} finally {
    if (Test-Path $tempDir) {
        Remove-Item -Path $tempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
