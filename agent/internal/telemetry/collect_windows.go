//go:build windows

package telemetry

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"builtnetworks.com/rmm/agent/internal/protocol"
	"builtnetworks.com/rmm/agent/internal/winenv"
)

const (
	driveFixed        = 3 // DRIVE_FIXED
	createNoWindow    = 0x08000000
	eventCollectLimit = 45 * time.Second
)

var (
	kernel32                 = windows.NewLazySystemDLL("kernel32.dll")
	procGetSystemTimes       = kernel32.NewProc("GetSystemTimes")
	procGlobalMemoryStatusEx = kernel32.NewProc("GlobalMemoryStatusEx")
)

type cpuSampler struct {
	initialized bool
	prevIdle    uint64
	prevKernel  uint64
	prevUser    uint64
}

type fileTime struct {
	LowDateTime  uint32
	HighDateTime uint32
}

func (f fileTime) value() uint64 {
	return uint64(f.HighDateTime)<<32 | uint64(f.LowDateTime)
}

// sample returns CPU usage since the previous call. Kernel time includes idle
// time, so busy = (kernelDelta + userDelta) - idleDelta.
func (s *cpuSampler) sample() float64 {
	var idle, kernel, user fileTime
	result, _, _ := procGetSystemTimes.Call(
		uintptr(unsafe.Pointer(&idle)),
		uintptr(unsafe.Pointer(&kernel)),
		uintptr(unsafe.Pointer(&user)),
	)
	if result == 0 {
		return 0
	}
	idleValue, kernelValue, userValue := idle.value(), kernel.value(), user.value()
	if !s.initialized {
		s.initialized = true
		s.prevIdle, s.prevKernel, s.prevUser = idleValue, kernelValue, userValue
		return 0
	}
	idleDelta := idleValue - s.prevIdle
	kernelDelta := kernelValue - s.prevKernel
	userDelta := userValue - s.prevUser
	s.prevIdle, s.prevKernel, s.prevUser = idleValue, kernelValue, userValue

	total := kernelDelta + userDelta
	if total == 0 || idleDelta > total {
		return 0
	}
	percent := float64(total-idleDelta) * 100 / float64(total)
	if percent < 0 {
		percent = 0
	}
	if percent > 100 {
		percent = 100
	}
	return math.Round(percent*10) / 10
}

type memoryStatusEx struct {
	Length               uint32
	MemoryLoad           uint32
	TotalPhys            uint64
	AvailPhys            uint64
	TotalPageFile        uint64
	AvailPageFile        uint64
	TotalVirtual         uint64
	AvailVirtual         uint64
	AvailExtendedVirtual uint64
}

func memorySample() (total uint64, available uint64, err error) {
	status := memoryStatusEx{Length: uint32(unsafe.Sizeof(memoryStatusEx{}))}
	result, _, callErr := procGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&status)))
	if result == 0 {
		return 0, 0, fmt.Errorf("GlobalMemoryStatusEx failed: %v", callErr)
	}
	return status.TotalPhys, status.AvailPhys, nil
}

func diskSamples() []protocol.DiskInfo {
	buffer := make([]uint16, 1024)
	length, err := windows.GetLogicalDriveStrings(uint32(len(buffer)), &buffer[0])
	if err != nil || length == 0 {
		return []protocol.DiskInfo{}
	}
	disks := make([]protocol.DiskInfo, 0, 4)
	start := 0
	for index := 0; index < int(length); index++ {
		if buffer[index] != 0 {
			continue
		}
		if index > start {
			root := windows.UTF16ToString(buffer[start:index])
			rootPtr, ptrErr := windows.UTF16PtrFromString(root)
			if ptrErr == nil && windows.GetDriveType(rootPtr) == driveFixed {
				var freeAvailable, totalBytes, totalFree uint64
				if freeErr := windows.GetDiskFreeSpaceEx(rootPtr, &freeAvailable, &totalBytes, &totalFree); freeErr == nil && totalBytes > 0 {
					free := totalFree
					if free == 0 {
						free = freeAvailable
					}
					disks = append(disks, protocol.DiskInfo{
						Mount:      strings.TrimSuffix(root, `\`),
						TotalBytes: totalBytes,
						FreeBytes:  free,
					})
				}
			}
		}
		start = index + 1
	}
	return disks
}

func collectMetricSample(sampler *cpuSampler) (protocol.MetricSample, error) {
	totalMemory, availableMemory, err := memorySample()
	if err != nil {
		return protocol.MetricSample{}, err
	}
	return protocol.MetricSample{
		TS:                   time.Now().UTC().Format(time.RFC3339Nano),
		CPUPercent:           sampler.sample(),
		MemoryTotalBytes:     totalMemory,
		MemoryAvailableBytes: availableMemory,
		Disks:                diskSamples(),
	}, nil
}

// The event collector script is fed to Windows PowerShell 5.1 over stdin. It
// returns a JSON array of events from the last 150 seconds. The 150-second
// lookback overlaps the 60-second poll interval intentionally; the server
// deduplicates by device/channel/record id.
const eventCollectorHeader = `[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$since = [DateTime]::UtcNow.AddSeconds(-150)
$out = New-Object System.Collections.Generic.List[object]
function Add-CollectedEvents {
    param([string]$LogName, [hashtable]$Filter, [object]$Predicate)
    try {
        $events = Get-WinEvent -FilterHashtable $Filter -ErrorAction Stop
        foreach ($e in $events) {
            if ($null -ne $Predicate -and -not (& $Predicate $e)) { continue }
            $message = ''
            try {
                if ($e.Message) {
                    $message = ($e.Message -replace '\s+', ' ').Trim()
                    if ($message.Length -gt 700) { $message = $message.Substring(0, 700) }
                }
            } catch { }
            $out.Add([pscustomobject]@{
                ts = $e.TimeCreated.ToUniversalTime().ToString('o')
                channel = $LogName
                provider = [string]$e.ProviderName
                eventId = [int]$e.Id
                level = [int]$e.Level
                recordId = [long]$e.RecordId
                message = $message
            })
        }
    } catch { }
}
`

const eventCollectorSystem = `Add-CollectedEvents -LogName 'System' -Filter @{ LogName = 'System'; StartTime = $since; Level = 1,2,3 } -Predicate { param($e) ($e.Level -eq 1 -or $e.Level -eq 2 -or ($e.Level -eq 3 -and @(7,11,51,153,129,17,18,19,47) -contains [int]$e.Id)) }
`
const eventCollectorApplication = `Add-CollectedEvents -LogName 'Application' -Filter @{ LogName = 'Application'; StartTime = $since; Level = 1,2 } -Predicate $null
`
const eventCollectorSecurity = `Add-CollectedEvents -LogName 'Security' -Filter @{ LogName = 'Security'; StartTime = $since; Id = 4740,1102 } -Predicate $null
`
const eventCollectorDefender = `Add-CollectedEvents -LogName 'Microsoft-Windows-Windows Defender/Operational' -Filter @{ LogName = 'Microsoft-Windows-Windows Defender/Operational'; StartTime = $since; Id = 1116,1117,5001,5007 } -Predicate $null
`
const eventCollectorFooter = `ConvertTo-Json -InputObject @($out.ToArray()) -Compress -Depth 4
`

func buildEventCollectorScript(policy protocol.MonitoringPolicy) string {
	var builder strings.Builder
	builder.WriteString(eventCollectorHeader)
	if policy.CollectSystemEvents {
		builder.WriteString(eventCollectorSystem)
	}
	if policy.CollectApplicationEvents {
		builder.WriteString(eventCollectorApplication)
	}
	if policy.CollectSecurityEvents {
		builder.WriteString(eventCollectorSecurity)
	}
	if policy.CollectDefenderEvents {
		builder.WriteString(eventCollectorDefender)
	}
	builder.WriteString(eventCollectorFooter)
	return builder.String()
}

func collectEvents(ctx context.Context, policy protocol.MonitoringPolicy) ([]protocol.EventRecord, error) {
	runCtx, cancel := context.WithTimeout(ctx, eventCollectLimit)
	defer cancel()

	powershell := filepath.Join(os.Getenv("SystemRoot"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
	if _, err := os.Stat(powershell); err != nil {
		powershell = "powershell.exe"
	}
	// Multi-line scripts fed via `-Command -` on stdin are not executed
	// reliably by Windows PowerShell 5.1 (stdout is silently dropped), so pass
	// the collector as an encoded command instead.
	script := buildEventCollectorScript(policy)
	cmd := exec.CommandContext(
		runCtx, powershell,
		"-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
		"-EncodedCommand", encodePowerShellCommand(script),
	)
	cmd.Env = winenv.ForWindowsPowerShell(os.Environ())
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
	output, err := cmd.Output()
	trimmed := bytes.TrimSpace(output)
	if len(trimmed) == 0 {
		if err != nil {
			return nil, fmt.Errorf("event collector failed: %w", err)
		}
		return nil, nil
	}
	if bytes.Equal(trimmed, []byte("null")) {
		return nil, nil
	}
	var records []protocol.EventRecord
	if jsonErr := json.Unmarshal(trimmed, &records); jsonErr != nil {
		if err != nil {
			return nil, fmt.Errorf("event collector failed: %w (output starts: %.160s)", err, trimmed)
		}
		return nil, fmt.Errorf("decode event collector output: %w (starts: %.160s)", jsonErr, trimmed)
	}
	cleaned := make([]protocol.EventRecord, 0, len(records))
	for _, record := range records {
		if strings.TrimSpace(record.Channel) == "" || strings.TrimSpace(record.Provider) == "" {
			continue
		}
		if record.EventID <= 0 || record.EventID > 65535 || record.Level < 0 || record.Level > 5 || record.RecordID < 0 {
			continue
		}
		if len(record.Channel) > 160 {
			record.Channel = record.Channel[:160]
		}
		if len(record.Provider) > 200 {
			record.Provider = record.Provider[:200]
		}
		if len(record.Message) > 1000 {
			record.Message = record.Message[:1000]
		}
		cleaned = append(cleaned, record)
	}
	return cleaned, nil
}
