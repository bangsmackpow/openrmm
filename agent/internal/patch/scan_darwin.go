//go:build darwin

package patch

import (
	"context"
	"os"
	"os/exec"
	"strings"
	"time"

	"builtnetworks.com/rmm/agent/internal/protocol"
)

func darwinOSVersion() (caption, build string) {
	caption = "macOS"
	if out, err := exec.Command("sw_vers", "-productName").Output(); err == nil {
		if name := strings.TrimSpace(string(out)); name != "" {
			caption = name
		}
	}
	versionOut, versionErr := exec.Command("sw_vers", "-productVersion").Output()
	buildOut, buildErr := exec.Command("sw_vers", "-buildVersion").Output()
	if versionErr == nil {
		if version := strings.TrimSpace(string(versionOut)); version != "" {
			caption += " " + version
		}
	}
	if buildErr == nil {
		build = strings.TrimSpace(string(buildOut))
	}
	return caption, build
}

// readOnlyPlatformScan inventories available macOS software updates without
// installing them. Modern macOS `softwareupdate --list` reports recommended
// OS updates and labels; no package changes are made.
func readOnlyPlatformScan(ctx context.Context, scannedAt, source string) protocol.PatchScanUpload {
	caption, build := darwinOSVersion()
	payload := protocol.PatchScanUpload{
		ScannedAt:       scannedAt,
		Source:          source,
		OK:              false,
		OSCaption:       caption,
		OSBuild:         build,
		Updates:         []protocol.PatchUpdate{},
		RecentInstalled: []protocol.PatchInstalled{},
	}
	if _, err := os.Stat("/usr/sbin/softwareupdate"); err != nil {
		if _, lookErr := exec.LookPath("softwareupdate"); lookErr != nil {
			payload.Error = "softwareupdate is not available for read-only OS patch monitoring"
			return payload
		}
	}
	runCtx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	path := "/usr/sbin/softwareupdate"
	if _, err := os.Stat(path); err != nil {
		path = "softwareupdate"
	}
	cmd := exec.CommandContext(runCtx, path, "--list")
	cmd.Env = append(os.Environ(), "LC_ALL=C", "LANG=C")
	out, err := cmd.CombinedOutput()
	if err != nil {
		payload.Error = "softwareupdate --list failed: " + clip(errorDetail(err, strings.TrimSpace(string(out))), 1000)
		return payload
	}
	payload.Updates = parseSoftwareUpdateList(string(out))
	payload.OK = true
	return payload
}
