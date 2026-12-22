//go:build linux

package updater

import (
	"fmt"
	"os"
	"os/exec"
)

// launchDetachedApplyHelper starts the updater helper in a transient systemd
// unit so stopping the main agent service does not kill the helper before it
// swaps the binary and starts the service again.
func launchDetachedApplyHelper(executable string, args []string) error {
	if _, err := exec.LookPath("systemd-run"); err == nil {
		unit := fmt.Sprintf("openrmm-agent-updater-%d", os.Getpid())
		systemdArgs := append([]string{
			"--quiet",
			"--collect",
			"--unit=" + unit,
			executable,
		}, args...)
		cmd := exec.Command("systemd-run", systemdArgs...)
		cmd.Stdin = nil
		cmd.Stdout = nil
		cmd.Stderr = nil
		if err := cmd.Run(); err == nil {
			return nil
		}
	}
	return launchSetsidApplyHelper(executable, args)
}
