//go:build !windows

package remote

import (
	"os"
	"path/filepath"
	"runtime"
)

func platformServerDirs(stateDir string) []string {
	if runtime.GOOS == "linux" && os.Geteuid() == 0 {
		// The Linux server runs as the logged-in desktop user, so it must live
		// outside the root-only agent state directory.
		return []string{"/usr/local/lib/openrmm/remote"}
	}
	return []string{filepath.Join(stateDir, "remote")}
}

func createRemoteRuntimeDir(sessionID string) (string, error) {
	safe := sessionIDPattern.ReplaceAllString(sessionID, "_")
	if safe == "" {
		safe = "session"
	}
	base := "/tmp"
	if info, err := os.Stat(base); err != nil || !info.IsDir() {
		base = os.TempDir()
	}
	return os.MkdirTemp(base, "openrmm-remote-"+safe+"-")
}
