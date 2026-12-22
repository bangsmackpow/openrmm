//go:build darwin

package updater

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

const darwinServiceName = "com.builtnetwork.openrmm.agent"

func unixServiceName() string { return darwinServiceName }

func launchDaemonPlist(name string) string {
	return filepath.Join("/Library/LaunchDaemons", name+".plist")
}

func describedService(name string) string { return "system/" + name }

func serviceInstalled(name string) error {
	if _, err := os.Stat(launchDaemonPlist(name)); err != nil {
		return fmt.Errorf("LaunchDaemon %s is not installed: %w", name, err)
	}
	if _, err := exec.LookPath("launchctl"); err != nil {
		return fmt.Errorf("launchctl is required to update the %s service: %w", name, err)
	}
	return nil
}

func launchdLoaded(name string) bool {
	return exec.Command("launchctl", "print", describedService(name)).Run() == nil
}

func stopServiceAndWait(name string, timeout time.Duration) error {
	if !launchdLoaded(name) {
		return nil
	}
	if err := exec.Command("launchctl", "bootout", describedService(name)).Run(); err != nil {
		return fmt.Errorf("stop service %s: %w", name, err)
	}
	deadline := time.Now().Add(timeout)
	for {
		if !launchdLoaded(name) {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("service %s did not stop within %s", name, timeout)
		}
		time.Sleep(300 * time.Millisecond)
	}
}

func startAndWaitService(name string, timeout time.Duration) error {
	// Kickstart works for an already-loaded job (service self-update); fall
	// back to bootstrap after a standalone update booted the job out.
	if err := exec.Command("launchctl", "kickstart", "-k", describedService(name)).Run(); err != nil {
		plist := launchDaemonPlist(name)
		if bootstrapErr := exec.Command("launchctl", "bootstrap", "system", plist).Run(); bootstrapErr != nil {
			return fmt.Errorf("start service %s: %v (bootstrap: %v)", name, err, bootstrapErr)
		}
	}
	deadline := time.Now().Add(timeout)
	for {
		if launchdLoaded(name) {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("service %s did not load within %s", name, timeout)
		}
		time.Sleep(300 * time.Millisecond)
	}
}
