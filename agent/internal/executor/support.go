package executor

import (
	"os/exec"
	"regexp"
	"runtime"
	"strings"
)

var windowsVersionPattern = regexp.MustCompile(`(?i)Version\s+([0-9][0-9.]*)`)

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
