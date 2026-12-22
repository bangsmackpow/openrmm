//go:build linux

package updater

import (
	"fmt"
	"os/exec"
	"strings"
	"time"
)

const linuxServiceName = "openrmm-agent"

func unixServiceName() string { return linuxServiceName }

func serviceInstalled(name string) error {
	if _, err := exec.LookPath("systemctl"); err != nil {
		return fmt.Errorf("systemctl is required to update the %s service: %w", name, err)
	}
	if err := exec.Command("systemctl", "cat", name).Run(); err != nil {
		return fmt.Errorf("systemd service %s is not installed: %w", name, err)
	}
	return nil
}

func systemdState(name string) string {
	out, _ := exec.Command("systemctl", "is-active", name).Output()
	return strings.TrimSpace(string(out))
}

func stopServiceAndWait(name string, timeout time.Duration) error {
	if err := exec.Command("systemctl", "stop", name).Run(); err != nil {
		return fmt.Errorf("stop service %s: %w", name, err)
	}
	deadline := time.Now().Add(timeout)
	for {
		state := systemdState(name)
		if state == "" || state == "inactive" || state == "failed" || state == "unknown" {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("service %s did not stop within %s", name, timeout)
		}
		time.Sleep(300 * time.Millisecond)
	}
}

func startAndWaitService(name string, timeout time.Duration) error {
	if err := exec.Command("systemctl", "start", name).Run(); err != nil {
		return fmt.Errorf("start service %s: %w", name, err)
	}
	deadline := time.Now().Add(timeout)
	for {
		if systemdState(name) == "active" {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("service %s did not become active within %s", name, timeout)
		}
		time.Sleep(300 * time.Millisecond)
	}
}
