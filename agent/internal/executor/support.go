package executor

import (
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
)

var windowsVersionPattern = regexp.MustCompile(`(?i)Version\s+([0-9][0-9.]*)`)

// detectServiceManager reports how this process is supervised. systemd sets
// INVOCATION_ID on services; launchd units packaged by OpenRMM set
// RMM_SERVICE_MODE=1. Console runs report "console".
func detectServiceManager(serviceMode bool) string {
	switch runtime.GOOS {
	case "windows":
		if serviceMode {
			return "windows-service"
		}
		return "console"
	case "linux":
		if os.Getenv("INVOCATION_ID") != "" || os.Getenv("RMM_SERVICE_MODE") == "1" {
			return "systemd"
		}
	case "darwin":
		if os.Getenv("RMM_SERVICE_MODE") == "1" || (serviceMode && os.Getppid() == 1) {
			return "launchd"
		}
	}
	if serviceMode {
		return "service"
	}
	return "console"
}

func detectOSVersion() string {
	if runtime.GOOS == "windows" {
		out, err := exec.Command("cmd", "/c", "ver").Output()
		if err == nil {
			if match := windowsVersionPattern.FindStringSubmatch(string(out)); len(match) == 2 {
				return match[1]
			}
			return strings.TrimSpace(string(out))
		}
		return "Windows"
	}
	out, err := exec.Command("uname", "-sr").Output()
	if err != nil {
		return runtime.GOOS
	}
	return strings.TrimSpace(string(out))
}
