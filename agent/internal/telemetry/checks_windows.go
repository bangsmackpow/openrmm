//go:build windows

package telemetry

import (
	"fmt"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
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
