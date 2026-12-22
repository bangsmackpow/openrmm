//go:build linux

package patch

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"

	"builtnetworks.com/rmm/agent/internal/protocol"
)

func linuxOSRelease() (string, string) {
	data, err := os.ReadFile("/etc/os-release")
	if err == nil {
		if caption, version := parseOSRelease(string(data)); caption != "" {
			return caption, version
		}
	}
	out, err := exec.Command("uname", "-sr").Output()
	if err == nil && strings.TrimSpace(string(out)) != "" {
		return strings.TrimSpace(string(out)), ""
	}
	return "Linux", ""
}

// readOnlyPlatformScan inventories available OS package updates on Linux without
// installing or changing anything (apt list --upgradable or dnf check-update).
func readOnlyPlatformScan(ctx context.Context, scannedAt, source string) protocol.PatchScanUpload {
	caption, version := linuxOSRelease()
	payload := protocol.PatchScanUpload{
		ScannedAt:       scannedAt,
		Source:          source,
		OK:              false,
		OSCaption:       caption,
		OSBuild:         version,
		Updates:         []protocol.PatchUpdate{},
		RecentInstalled: []protocol.PatchInstalled{},
	}
	runCtx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()

	if aptPath, err := exec.LookPath("apt"); err == nil {
		cmd := exec.CommandContext(runCtx, aptPath, "list", "--upgradable")
		cmd.Env = append(os.Environ(), "LC_ALL=C", "LANG=C")
		out, runErr := cmd.Output()
		if runErr != nil {
			detail := strings.TrimSpace(string(out))
			if exitErr, ok := runErr.(*exec.ExitError); ok {
				if stderr := strings.TrimSpace(string(exitErr.Stderr)); stderr != "" {
					detail = stderr
				}
			}
			payload.Error = "apt list --upgradable failed: " + clip(errorDetail(runErr, detail), 1000)
			return payload
		}
		payload.Updates = parseAptUpgradable(string(out))
		payload.OK = true
		return payload
	}

	if dnfPath, err := exec.LookPath("dnf"); err == nil {
		cmd := exec.CommandContext(runCtx, dnfPath, "-q", "check-update")
		cmd.Env = append(os.Environ(), "LC_ALL=C", "LANG=C")
		out, runErr := cmd.CombinedOutput()
		if runErr != nil {
			var exitErr *exec.ExitError
			if !errors.As(runErr, &exitErr) || exitErr.ExitCode() != 100 {
				payload.Error = "dnf check-update failed: " + clip(errorDetail(runErr, strings.TrimSpace(string(out))), 1000)
				return payload
			}
		}
		payload.Updates = parseDnfCheckUpdate(string(out))
		payload.OK = true
		return payload
	}

	payload.Error = fmt.Sprintf("neither apt nor dnf is available for read-only OS patch monitoring")
	return payload
}
