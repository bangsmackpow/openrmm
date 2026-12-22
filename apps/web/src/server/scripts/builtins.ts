import type { ScriptEngine } from "@rmm/protocol";

export type BuiltInScriptCategory = "diagnostics" | "maintenance";

export interface BuiltInScriptView {
  id: string;
  name: string;
  description: string;
  category: BuiltInScriptCategory;
  engine: ScriptEngine;
  timeoutSeconds: number;
  script: string;
  /** Optional Bash implementation for Linux/macOS endpoints (engine becomes bash). */
  unixScript?: string;
  /** True when the script changes endpoint state and the UI should confirm. */
  mutates: boolean;
}

/**
 * Curated, no-parameter PowerShell scripts that are broadly useful on managed
 * Windows endpoints. They run as LocalSystem via the normal job pipeline.
 */
export const BUILTIN_SCRIPTS: readonly BuiltInScriptView[] = [
  {
    id: "system-summary",
    name: "System summary",
    description: "OS version, build, uptime, last boot, domain/user, CPU load, and physical memory.",
    category: "diagnostics",
    engine: "auto",
    timeoutSeconds: 60,
    mutates: false,
    script: String.raw`$os = Get-CimInstance Win32_OperatingSystem
$cs = Get-CimInstance Win32_ComputerSystem
$uptime = (Get-Date) - $os.LastBootUpTime
$cpu = Get-CimInstance Win32_Processor | Measure-Object LoadPercentage -Average
[pscustomobject]@{
    Computer = $env:COMPUTERNAME
    User = "$($cs.Domain)\$($cs.UserName)"
    OS = $os.Caption
    Version = $os.Version
    Build = $os.BuildNumber
    LastBoot = $os.LastBootUpTime
    Uptime = "{0}d {1}h {2}m" -f $uptime.Days, $uptime.Hours, $uptime.Minutes
    CPUPercent = if ($null -ne $cpu.Average) { [math]::Round($cpu.Average, 1) } else { "unknown" }
    MemoryGB = [math]::Round($cs.TotalPhysicalMemory / 1GB, 1)
} | Format-List | Out-String -Width 200`,
  },
  {
    id: "network-config",
    name: "Network configuration",
    description: "Adapter IP addresses, gateways, DNS servers, MAC addresses, and DHCP state.",
    category: "diagnostics",
    engine: "auto",
    timeoutSeconds: 60,
    mutates: false,
    script: String.raw`ipconfig /all`,
  },
  {
    id: "disk-health",
    name: "Disk health and free space",
    description: "Volumes, free space, filesystem, and physical disk health/operational status.",
    category: "diagnostics",
    engine: "auto",
    timeoutSeconds: 60,
    mutates: false,
    script: String.raw`Get-Volume | Where-Object { $_.DriveLetter } |
    Select-Object DriveLetter, FileSystemLabel, FileSystem,
        @{Name='SizeGB'; Expression={ [math]::Round($_.Size / 1GB, 1) }},
        @{Name='FreeGB'; Expression={ [math]::Round($_.SizeRemaining / 1GB, 1) }},
        HealthStatus |
    Format-Table -AutoSize | Out-String -Width 200

Get-PhysicalDisk -ErrorAction SilentlyContinue |
    Select-Object FriendlyName, MediaType, HealthStatus, OperationalStatus,
        @{Name='SizeGB'; Expression={ [math]::Round($_.Size / 1GB, 1) }} |
    Format-Table -AutoSize | Out-String -Width 200`,
  },
  {
    id: "top-processes",
    name: "Top processes",
    description: "Top 15 processes by accumulated CPU time with working-set memory.",
    category: "diagnostics",
    engine: "auto",
    timeoutSeconds: 60,
    mutates: false,
    script: String.raw`Get-Process |
    Sort-Object CPU -Descending |
    Select-Object -First 15 Name, Id,
        @{Name='CPU'; Expression={ if ($null -ne $_.CPU) { [math]::Round($_.CPU, 1) } else { 0 } }},
        @{Name='MemMB'; Expression={ [math]::Round($_.WorkingSet64 / 1MB, 1) }} |
    Format-Table -AutoSize | Out-String -Width 200`,
  },
  {
    id: "logged-on-users",
    name: "Logged-on users",
    description: "Interactive sessions and the console user currently logged on.",
    category: "diagnostics",
    engine: "auto",
    timeoutSeconds: 60,
    mutates: false,
    script: String.raw`$sessions = & quser 2>$null
if ($LASTEXITCODE -eq 0 -and $sessions) { $sessions } else { 'No interactive sessions reported by quser.' }
''
$cs = Get-CimInstance Win32_ComputerSystem
"Console user: $($cs.UserName)"`,
  },
  {
    id: "installed-software",
    name: "Installed software inventory",
    description: "Installed applications from the 64-bit and 32-bit uninstall registry keys.",
    category: "diagnostics",
    engine: "auto",
    timeoutSeconds: 60,
    mutates: false,
    script: String.raw`$paths = @(
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
)
Get-ItemProperty $paths -ErrorAction SilentlyContinue |
    Where-Object { $_.DisplayName } |
    Select-Object DisplayName, DisplayVersion, Publisher |
    Sort-Object DisplayName -Unique |
    Format-Table -AutoSize | Out-String -Width 200`,
  },
  {
    id: "pending-reboot",
    name: "Pending reboot check",
    description: "Checks common reboot-pending indicators (CBS, Windows Update, pending file renames).",
    category: "diagnostics",
    engine: "auto",
    timeoutSeconds: 60,
    mutates: false,
    script: String.raw`$reasons = @()
if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending') {
    $reasons += 'Component Based Servicing'
}
if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired') {
    $reasons += 'Windows Update'
}
$pending = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager' -Name PendingFileRenameOperations -ErrorAction SilentlyContinue).PendingFileRenameOperations
if ($pending) { $reasons += 'Pending file renames' }
if ($reasons.Count -eq 0) {
    'No pending reboot indicators found.'
} else {
    $reasons | ForEach-Object { "Pending reboot: $_" }
}`,
  },
  {
    id: "windows-update-status",
    name: "Windows Update status",
    description: "Recent hotfixes, update services state, and last Windows Update run time.",
    category: "diagnostics",
    engine: "auto",
    timeoutSeconds: 60,
    mutates: false,
    script: String.raw`Get-HotFix |
    Sort-Object InstalledOn -Descending |
    Select-Object -First 10 HotFixID, Description, InstalledOn |
    Format-Table -AutoSize | Out-String -Width 200
Get-Service wuauserv, bits -ErrorAction SilentlyContinue |
    Select-Object Name, Status, StartType |
    Format-Table -AutoSize | Out-String -Width 200
$lastRun = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\Results\Detect' -ErrorAction SilentlyContinue).LastSuccessTime
"Last update detection: $(if ($lastRun) { $lastRun } else { 'unknown' })"`,
  },
  {
    id: "defender-status",
    name: "Defender status",
    description: "Microsoft Defender protection state, signature age, and recent threat detections.",
    category: "diagnostics",
    engine: "auto",
    timeoutSeconds: 60,
    mutates: false,
    script: String.raw`try {
    Get-MpComputerStatus |
        Select-Object AntivirusEnabled, RealTimeProtectionEnabled,
            AntivirusSignatureVersion, AntivirusSignatureLastUpdated,
            QuickScanAge, FullScanAge |
        Format-List | Out-String -Width 200
} catch {
    "Defender status unavailable: $($_.Exception.Message)"
}
try {
    Get-MpThreatDetection -ErrorAction Stop |
        Sort-Object InitialDetectionTime -Descending |
        Select-Object -First 10 ThreatID, InitialDetectionTime, ActionSuccess |
        Format-Table -AutoSize | Out-String -Width 200
} catch {
    'No recent Defender threat detections reported.'
}`,
  },
  {
    id: "recent-errors",
    name: "Recent critical/error events",
    description: "Latest 20 System/Application critical or error events from the last 24 hours.",
    category: "diagnostics",
    engine: "auto",
    timeoutSeconds: 90,
    mutates: false,
    script: String.raw`$since = (Get-Date).AddHours(-24)
$events = Get-WinEvent -FilterHashtable @{ LogName = 'System', 'Application'; Level = 1, 2; StartTime = $since } -ErrorAction SilentlyContinue |
    Select-Object -First 20 TimeCreated, ProviderName, Id, LevelDisplayName,
        @{Name='Message'; Expression={
            $text = ($_.Message -replace '\s+', ' ').Trim()
            if ($text.Length -gt 180) { $text.Substring(0, 180) } else { $text }
        }}
if ($events) {
    $events | Format-Table -AutoSize -Wrap | Out-String -Width 200
} else {
    'No critical/error events in the last 24 hours.'
}`,
  },
  {
    id: "stopped-auto-services",
    name: "Stopped automatic services",
    description: "Services configured to start automatically that are not currently running.",
    category: "diagnostics",
    engine: "auto",
    timeoutSeconds: 60,
    mutates: false,
    script: String.raw`Get-CimInstance Win32_Service |
    Where-Object { $_.StartMode -eq 'Auto' -and $_.State -ne 'Running' } |
    Select-Object Name, DisplayName, State, StartMode, StartName |
    Format-Table -AutoSize | Out-String -Width 200`,
  },
  {
    id: "connectivity-test",
    name: "Connectivity test",
    description: "Default gateway, ping to gateway/public DNS, DNS resolution, and TCP 443 reachability.",
    category: "diagnostics",
    engine: "auto",
    timeoutSeconds: 90,
    mutates: false,
    script: String.raw`$gateway = (Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue |
    Sort-Object RouteMetric | Select-Object -First 1).NextHop
"Default gateway: $gateway"
if ($gateway) {
    $gwOk = Test-Connection -ComputerName $gateway -Count 2 -Quiet -ErrorAction SilentlyContinue
    "Gateway $($gateway) reachable: $gwOk"
}
$icmp = Test-Connection -ComputerName 1.1.1.1 -Count 2 -Quiet -ErrorAction SilentlyContinue
"ICMP 1.1.1.1 reachable: $icmp"
try {
    $dns = Resolve-DnsName 'www.microsoft.com' -ErrorAction Stop | Select-Object -First 1
    "DNS resolution OK: $($dns.IPAddress)"
} catch {
    "DNS resolution FAILED: $($_.Exception.Message)"
}
try {
    $tcp = Test-NetConnection -ComputerName 1.1.1.1 -Port 443 -InformationLevel Quiet -WarningAction SilentlyContinue
    "TCP 1.1.1.1:443 reachable: $tcp"
} catch {
    'TCP reachability test unavailable.'
}`,
  },
  {
    id: "flush-dns",
    name: "Flush DNS cache",
    description: "Clears the local DNS client resolver cache.",
    category: "maintenance",
    engine: "auto",
    timeoutSeconds: 60,
    mutates: false,
    script: String.raw`Clear-DnsClientCache -ErrorAction SilentlyContinue
ipconfig /flushdns
"DNS cache flushed."`,
  },
  {
    id: "clear-temp",
    name: "Clear temp files",
    description: "Deletes files from Windows Temp and per-user Temp folders; locked files are skipped.",
    category: "maintenance",
    engine: "auto",
    timeoutSeconds: 300,
    mutates: true,
    script: String.raw`$targets = @("$env:windir\Temp")
Get-ChildItem "$env:SystemDrive\Users" -Directory -ErrorAction SilentlyContinue |
    ForEach-Object { $targets += (Join-Path $_.FullName 'AppData\Local\Temp') }

$removed = 0
$failed = 0
$freed = 0
foreach ($dir in ($targets | Select-Object -Unique)) {
    if (-not (Test-Path -LiteralPath $dir)) { continue }
    $files = Get-ChildItem -LiteralPath $dir -Recurse -Force -File -ErrorAction SilentlyContinue
    foreach ($file in $files) {
        $length = $file.Length
        try {
            Remove-Item -LiteralPath $file.FullName -Force -ErrorAction Stop
            $removed++
            $freed += $length
        } catch {
            $failed++
        }
    }
}
"Removed $removed file(s), skipped $failed locked/in-use file(s), freed $([math]::Round($freed / 1MB, 1)) MB."`,
  },
  {
    id: "backup-registry",
    name: "Backup registry hives",
    description: "Exports HKLM SAM, SYSTEM, and SOFTWARE to C:\\ProgramData\\OpenRMM\\backups\\registry-<timestamp>.",
    category: "maintenance",
    engine: "auto",
    timeoutSeconds: 300,
    mutates: true,
    script: String.raw`$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$dir = Join-Path $env:ProgramData "OpenRMM\backups\registry-$stamp"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
foreach ($key in @('HKLM\SAM', 'HKLM\SYSTEM', 'HKLM\SOFTWARE')) {
    $name = ($key -replace '[\\]', '-') + '.reg'
    $file = Join-Path $dir $name
    & reg.exe export $key $file /y | Out-Null
    if (Test-Path -LiteralPath $file) {
        $size = (Get-Item -LiteralPath $file).Length / 1MB
        "{0}: {1:N1} MB -> {2}" -f $key, $size, $file
    } else {
        "$key export failed (reg.exe exit $LASTEXITCODE)"
    }
}`,
  },
  {
    id: "chkdsk-scan",
    name: "Check disk (online scan)",
    description: "Runs chkdsk /scan on the system drive without taking it offline.",
    category: "maintenance",
    engine: "auto",
    timeoutSeconds: 600,
    mutates: false,
    script: String.raw`chkdsk.exe "$env:SystemDrive" /scan
"chkdsk exit code: $LASTEXITCODE"`,
  },
  {
    id: "sfc-scannow",
    name: "System File Checker (sfc /scannow)",
    description: "Scans and repairs protected Windows system files.",
    category: "maintenance",
    engine: "auto",
    timeoutSeconds: 600,
    mutates: true,
    script: String.raw`sfc.exe /scannow
"sfc exit code: $LASTEXITCODE"`,
  },
  {
    id: "dism-restore-health",
    name: "DISM RestoreHealth",
    description: "Repairs the Windows component store using DISM /Online /Cleanup-Image /RestoreHealth.",
    category: "maintenance",
    engine: "auto",
    timeoutSeconds: 600,
    mutates: true,
    script: String.raw`& DISM.exe /Online /Cleanup-Image /RestoreHealth
"DISM exit code: $LASTEXITCODE"`,
  },
  {
    id: "spooler-restart",
    name: "Restart Print Spooler",
    description: "Restarts the Windows Print Spooler service.",
    category: "maintenance",
    engine: "auto",
    timeoutSeconds: 120,
    mutates: true,
    script: String.raw`try {
    Restart-Service -Name Spooler -Force -ErrorAction Stop
    Get-Service Spooler | Select-Object Name, Status | Format-Table -AutoSize
} catch {
    "Failed to restart Spooler: $($_.Exception.Message)"
}`,
  },
  {
    id: "update-rmm-agent",
    name: "Update RMM agent",
    description:
      "Checks the server for a newer agent build, downloads and SHA-256-verifies it, then swaps the installed binary and restarts OpenRMMAgent after a short delay (about 8 seconds). Any other job running on this endpoint may be interrupted.",
    category: "maintenance",
    engine: "auto",
    timeoutSeconds: 180,
    mutates: true,
    script: String.raw`$ErrorActionPreference = 'Stop'
$serviceName = 'OpenRMMAgent'
$stateDir = if ($env:RMM_STATE_DIR) { $env:RMM_STATE_DIR } else { Join-Path $env:ProgramData 'OpenRMM' }
$exe = $env:RMM_AGENT_PATH
if ([string]::IsNullOrWhiteSpace($exe)) {
    $imagePath = (Get-ItemProperty -Path "HKLM:\SYSTEM\CurrentControlSet\Services\$serviceName" -Name ImagePath -ErrorAction SilentlyContinue).ImagePath
    if ($imagePath -match '^\s*"([^"]+)"') {
        $exe = $Matches[1]
    } elseif ($imagePath) {
        $exe = ($imagePath -split '\s+')[0]
    } else {
        $programFiles = $env:ProgramW6432
        if ([string]::IsNullOrWhiteSpace($programFiles)) { $programFiles = $env:ProgramFiles }
        $exe = Join-Path (Join-Path $programFiles 'OpenRMM') 'rmm-agent.exe'
    }
}
if (-not (Test-Path -LiteralPath $exe)) {
    throw "Installed rmm-agent.exe was not found at $exe. Reinstall the agent from the console."
}
if ($env:RMM_AGENT_SERVICE_MODE -ne '0' -and -not (Get-Service -Name $serviceName -ErrorAction SilentlyContinue)) {
    throw "The $serviceName Windows service is not installed. Reinstall the agent from the console first."
}
$installed = (& $exe version 2>&1 | Out-String).Trim()
"Installed agent: $installed"
$output = & $exe update --state-dir $stateDir --delay-seconds 8 2>&1
$code = $LASTEXITCODE
$output | ForEach-Object { "$_" }
if ($code -ne 0) {
    if (($output | Out-String) -match 'unknown command') {
        throw 'This endpoint agent is older than 0.10.0 and does not include the update command yet. Wait for the automatic 6-hour update poll or reinstall the agent, then retry.'
    }
    throw "rmm-agent update exited with code $code."
}
"The update check finished. If a newer agent build was staged, $serviceName restarts in about 8 seconds and reconnects with the new version."`,
    unixScript: String.raw`set -eu
exe="\${RMM_AGENT_PATH:-}"
if [ -z "$exe" ]; then
  exe="$(command -v rmm-agent || true)"
fi
if [ -z "$exe" ] || [ ! -x "$exe" ]; then
  echo "Installed rmm-agent was not found. Reinstall the agent from the console." >&2
  exit 1
fi
echo "Installed agent: $("$exe" version)"
if [ -n "\${RMM_STATE_DIR:-}" ]; then
  "$exe" update --state-dir "$RMM_STATE_DIR" --delay-seconds 8
else
  "$exe" update --delay-seconds 8
fi
echo "The update check finished. If a newer agent build was staged, the service restarts in about 8 seconds and reconnects with the new version."`,
  },
  {
    id: "spooler-clear-restart",
    name: "Clear print queue and restart Spooler",
    description: "Stops the Print Spooler, deletes queued jobs, and starts the service again.",
    category: "maintenance",
    engine: "auto",
    timeoutSeconds: 120,
    mutates: true,
    script: String.raw`try {
    Stop-Service -Name Spooler -Force -ErrorAction Stop
    Start-Sleep -Seconds 2
    $queue = Join-Path $env:windir 'System32\spool\PRINTERS'
    $removed = 0
    if (Test-Path -LiteralPath $queue) {
        Get-ChildItem -LiteralPath $queue -File -Force -ErrorAction SilentlyContinue | ForEach-Object {
            try {
                Remove-Item -LiteralPath $_.FullName -Force -ErrorAction Stop
                $removed++
            } catch { }
        }
    }
    Start-Service -Name Spooler -ErrorAction Stop
    "Removed $removed queued print file(s)."
    Get-Service Spooler | Select-Object Name, Status | Format-Table -AutoSize
} catch {
    "Failed to clear print queue: $($_.Exception.Message)"
}`,
  },
];

export function getBuiltInScript(id: string): BuiltInScriptView | undefined {
  return BUILTIN_SCRIPTS.find((script) => script.id === id);
}

/** Picks the platform-appropriate implementation for a built-in script. */
export function getBuiltInScriptForOs(id: string, os: string | null | undefined): BuiltInScriptView | undefined {
  const script = getBuiltInScript(id);
  if (!script) return undefined;
  if (os && os !== "windows" && script.unixScript) {
    return { ...script, engine: "bash", script: script.unixScript };
  }
  return script;
}
