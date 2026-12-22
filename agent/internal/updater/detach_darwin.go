//go:build darwin

package updater

import (
	"fmt"
	"os"
	"os/exec"
)

// launchDetachedApplyHelper submits the updater helper as its own launchd job
// so booting out the main LaunchDaemon service does not kill the helper before
// it swaps the binary and reloads the service.
func launchDetachedApplyHelper(executable string, args []string) error {
	launchctlPath := "/bin/launchctl"
	if _, err := os.Stat(launchctlPath); err != nil {
		if resolved, lookErr := exec.LookPath("launchctl"); lookErr == nil {
			launchctlPath = resolved
		} else {
			return launchSetsidApplyHelper(executable, args)
		}
	}
	label := fmt.Sprintf("com.builtnetwork.openrmm.agent-updater.%d", os.Getpid())
	launchctlArgs := []string{
		"submit",
		"-l", label,
		"-o", "/dev/null",
		"-e", "/dev/null",
		"--",
		executable,
	}
	launchctlArgs = append(launchctlArgs, args...)
	cmd := exec.Command(launchctlPath, launchctlArgs...)
	cmd.Stdin = nil
	cmd.Stdout = nil
	cmd.Stderr = nil
	if err := cmd.Run(); err == nil {
		return nil
	}
	return launchSetsidApplyHelper(executable, args)
}
