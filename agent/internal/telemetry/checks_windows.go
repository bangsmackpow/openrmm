//go:build windows

package telemetry

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"

	"builtnetworks.com/rmm/agent/internal/winenv"
)

func serviceStateName(state svc.State) string {
	switch state {
	case svc.Stopped:
		return "stopped"
	case svc.StartPending:
		return "start pending"
	case svc.StopPending:
		return "stop pending"
	case svc.Running:
		return "running"
	case svc.ContinuePending:
		return "continue pending"
	case svc.PausePending:
		return "pause pending"
	case svc.Paused:
		return "paused"
	default:
		return fmt.Sprintf("state %d", state)
	}
}

func probeService(name, expected string) checkObservation {
	expected = strings.ToLower(strings.TrimSpace(expected))
	if expected == "" {
		expected = "running"
	}
	manager, err := mgr.Connect()
	if err != nil {
		return failedCheck("Service %q check could not connect to the Service Control Manager: %v", name, err)
	}
	defer func() { _ = manager.Disconnect() }()
	service, err := manager.OpenService(name)
	if err != nil {
		return failedCheck("Service %q was not found: %v", name, err)
	}
	defer func() { _ = service.Close() }()
	status, err := service.Query()
	if err != nil {
		return failedCheck("Service %q status query failed: %v", name, err)
	}
	actual := serviceStateName(status.State)
	if expected == "stopped" {
		if status.State == svc.Stopped {
			return healthyCheck(fmt.Sprintf("Service %q is stopped.", name))
		}
		return failedCheck("Service %q is %s (expected stopped).", name, actual)
	}
	if status.State == svc.Running {
		return healthyCheck(fmt.Sprintf("Service %q is running.", name))
	}
	return failedCheck("Service %q is %s (expected running).", name, actual)
}

func probeProcess(target string) checkObservation {
	target = strings.TrimSpace(target)
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return failedCheck("Process %q check could not enumerate processes: %v", target, err)
	}
	defer func() { _ = windows.CloseHandle(snapshot) }()
	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Process32First(snapshot, &entry); err != nil {
		return failedCheck("Process %q check could not enumerate processes: %v", target, err)
	}
	for {
		exe := windows.UTF16ToString(entry.ExeFile[:])
		if processNameMatches(exe, target) {
			return healthyCheck(fmt.Sprintf("Process %q is running (PID %d).", target, entry.ProcessID))
		}
		if err := windows.Process32Next(snapshot, &entry); err != nil {
			break
		}
	}
	return failedCheck("Process %q is not running.", target)
}

const scheduledTaskCheckScript = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$raw = [string]$env:RMM_CHECK_TARGET
$taskPath = '\'
$taskName = $raw
if ($raw.StartsWith('\')) {
  $idx = $raw.LastIndexOf('\')
  if ($idx -ge 0) {
    $taskName = $raw.Substring($idx + 1)
    $taskPath = $raw.Substring(0, $idx + 1)
  }
}
if ([string]::IsNullOrWhiteSpace($taskName)) { throw 'Scheduled task target is empty.' }
$task = Get-ScheduledTask -TaskPath $taskPath -TaskName $taskName -ErrorAction Stop
$info = $task | Get-ScheduledTaskInfo -ErrorAction Stop
$lastRun = ''
if ($null -ne $info.LastRunTime) { $lastRun = $info.LastRunTime.ToUniversalTime().ToString('o') }
$nextRun = ''
if ($null -ne $info.NextRunTime) { $nextRun = $info.NextRunTime.ToUniversalTime().ToString('o') }
[pscustomobject]@{
  state = [string]$task.State
  lastRunTime = $lastRun
  lastTaskResult = [int64]$info.LastTaskResult
  nextRunTime = $nextRun
  numberOfMissedRuns = [int]$info.NumberOfMissedRuns
} | ConvertTo-Json -Compress
`

const defenderStatusScript = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$status = Get-MpComputerStatus -ErrorAction Stop
$updated = ''
if ($null -ne $status.AntivirusSignatureLastUpdated) {
  $updated = $status.AntivirusSignatureLastUpdated.ToUniversalTime().ToString('o')
}
[pscustomobject]@{
  antivirusEnabled = [bool]$status.AntivirusEnabled
  realTimeProtectionEnabled = [bool]$status.RealTimeProtectionEnabled
  behaviorMonitorEnabled = [bool]$status.BehaviorMonitorEnabled
  ioavProtectionEnabled = [bool]$status.IoavProtectionEnabled
  signatureAge = [int]$status.AntivirusSignatureAge
  signatureVersion = [string]$status.AntivirusSignatureVersion
  signatureUpdatedAt = $updated
} | ConvertTo-Json -Compress
`

type scheduledTaskStatus struct {
	State              string `json:"state"`
	LastRunTime        string `json:"lastRunTime"`
	LastTaskResult     int64  `json:"lastTaskResult"`
	NextRunTime        string `json:"nextRunTime"`
	NumberOfMissedRuns int    `json:"numberOfMissedRuns"`
}

type defenderStatus struct {
	AntivirusEnabled          bool   `json:"antivirusEnabled"`
	RealTimeProtectionEnabled bool   `json:"realTimeProtectionEnabled"`
	BehaviorMonitorEnabled    bool   `json:"behaviorMonitorEnabled"`
	IoavProtectionEnabled     bool   `json:"ioavProtectionEnabled"`
	SignatureAge              int    `json:"signatureAge"`
	SignatureVersion          string `json:"signatureVersion"`
	SignatureUpdatedAt        string `json:"signatureUpdatedAt"`
}

func checkPowerShellPath() string {
	powershell := filepath.Join(os.Getenv("SystemRoot"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
	if _, err := os.Stat(powershell); err != nil {
		return "powershell.exe"
	}
	return powershell
}

// encodePowerShellCommand encodes a script for -EncodedCommand (UTF-16LE
// base64). Feeding multi-line scripts via `-Command -` on stdin silently drops
// output on Windows PowerShell 5.1.
func encodePowerShellCommand(script string) string {
	units := utf16.Encode([]rune(script))
	buffer := make([]byte, 0, len(units)*2)
	for _, unit := range units {
		buffer = append(buffer, byte(unit), byte(unit>>8))
	}
	return base64.StdEncoding.EncodeToString(buffer)
}

func runCheckPowerShell(ctx context.Context, script string, extraEnv ...string) ([]byte, error) {
	runCtx, cancel := context.WithTimeout(ctx, checkPowerShellTimeout)
	defer cancel()
	cmd := exec.CommandContext(
		runCtx,
		checkPowerShellPath(),
		"-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
		"-EncodedCommand", encodePowerShellCommand(script),
	)
	env := winenv.ForWindowsPowerShell(os.Environ())
	if len(extraEnv) > 0 {
		env = append(env, extraEnv...)
	}
	cmd.Env = env
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	output, err := cmd.Output()
	trimmed := bytes.TrimSpace(output)
	if err != nil {
		message := strings.TrimSpace(stderr.String())
		if message == "" && len(trimmed) > 0 {
			message = string(trimmed)
		}
		if message == "" {
			return nil, err
		}
		if len(message) > 400 {
			message = message[:400]
		}
		return nil, fmt.Errorf("%w: %s", err, message)
	}
	return trimmed, nil
}

func probeScheduledTask(ctx context.Context, target, _ string) checkObservation {
	output, err := runCheckPowerShell(ctx, scheduledTaskCheckScript, "RMM_CHECK_TARGET="+target)
	if err != nil {
		return failedCheck("Scheduled task %q check failed: %v", target, err)
	}
	trimmed := bytes.TrimSpace(output)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return failedCheck("Scheduled task %q returned no status.", target)
	}
	var status scheduledTaskStatus
	if err := json.Unmarshal(trimmed, &status); err != nil {
		return failedCheck("Scheduled task %q status could not be decoded: %v", target, err)
	}
	return evaluateScheduledTaskStatus(target, status)
}

func evaluateScheduledTaskStatus(target string, status scheduledTaskStatus) checkObservation {
	state := strings.ToLower(strings.TrimSpace(status.State))
	lastRun := formatScheduledTaskLastRun(status.LastRunTime)
	switch {
	case state == "disabled":
		return failedCheck("Scheduled task %q is disabled.", target)
	case state == "running":
		return healthyCheck(fmt.Sprintf("Scheduled task %q is running.", target))
	case status.LastTaskResult == 0:
		return healthyCheck(fmt.Sprintf("Scheduled task %q last run succeeded%s.", target, lastRun))
	case status.LastTaskResult == 267009:
		// SCHED_S_TASK_RUNNING
		return healthyCheck(fmt.Sprintf("Scheduled task %q is running.", target))
	case status.LastTaskResult == 267011:
		// SCHED_S_TASK_HAS_NOT_RUN
		return healthyCheck(fmt.Sprintf("Scheduled task %q has not run yet (state %s).", target, status.State))
	default:
		return failedCheck(
			"Scheduled task %q last run failed with result 0x%X%s (state %s).",
			target, uint64(status.LastTaskResult), lastRun, status.State,
		)
	}
}

func formatScheduledTaskLastRun(value string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return ""
	}
	parsed, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		parsed, err = time.Parse(time.RFC3339, value)
		if err != nil {
			return " at " + value
		}
	}
	// Task Scheduler reports 1999-11-30 for tasks that have never run.
	if parsed.Year() <= 1999 {
		return ""
	}
	return " at " + parsed.UTC().Format(time.RFC3339)
}

func probeDefender(ctx context.Context, target, expected string) checkObservation {
	aspect := strings.ToLower(strings.TrimSpace(target))
	if aspect == "" {
		aspect = "full"
	}
	if aspect != "full" && aspect != "realtime" && aspect != "signatures" {
		return failedCheck("Defender check target %q must be full, realtime, or signatures.", target)
	}
	maxAgeDays := parseExpectedInt(expected, 7, 1, 365)
	output, err := runCheckPowerShell(ctx, defenderStatusScript)
	if err != nil {
		return failedCheck("Windows Defender status check failed: %v", err)
	}
	trimmed := bytes.TrimSpace(output)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return failedCheck("Windows Defender status returned no data (Get-MpComputerStatus is unavailable or Defender is disabled).")
	}
	var status defenderStatus
	if err := json.Unmarshal(trimmed, &status); err != nil {
		return failedCheck("Windows Defender status could not be decoded: %v", err)
	}
	return evaluateDefenderStatus(aspect, maxAgeDays, status)
}

func evaluateDefenderStatus(aspect string, maxAgeDays int, status defenderStatus) checkObservation {
	signatureSummary := fmt.Sprintf("signature age %d day(s)", status.SignatureAge)
	if status.SignatureVersion != "" {
		signatureSummary = fmt.Sprintf("signatures %s, age %d day(s)", status.SignatureVersion, status.SignatureAge)
	}
	switch aspect {
	case "realtime":
		if status.RealTimeProtectionEnabled {
			return healthyCheck("Windows Defender real-time protection is enabled.")
		}
		return failedCheck("Windows Defender real-time protection is disabled.")
	case "signatures":
		if status.SignatureAge <= maxAgeDays {
			return healthyCheck(fmt.Sprintf("Windows Defender %s (threshold %d day(s)).", signatureSummary, maxAgeDays))
		}
		return failedCheck("Windows Defender %s is older than the %d day(s) threshold.", signatureSummary, maxAgeDays)
	default:
		var problems []string
		if !status.AntivirusEnabled {
			problems = append(problems, "antivirus is disabled")
		}
		if !status.RealTimeProtectionEnabled {
			problems = append(problems, "real-time protection is disabled")
		}
		if status.SignatureAge > maxAgeDays {
			problems = append(problems, fmt.Sprintf("signatures are %d day(s) old (threshold %d)", status.SignatureAge, maxAgeDays))
		}
		if len(problems) > 0 {
			return failedCheck("Windows Defender is unhealthy: %s (%s).", strings.Join(problems, ", "), signatureSummary)
		}
		return healthyCheck(fmt.Sprintf("Windows Defender is healthy (%s; threshold %d day(s)).", signatureSummary, maxAgeDays))
	}
}
