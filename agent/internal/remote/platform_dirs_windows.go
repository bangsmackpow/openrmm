//go:build windows

package remote

import (
	"os"
	"path/filepath"
)

func platformServerDirs(stateDir string) []string {
	return []string{filepath.Join(stateDir, "remote")}
}

func createRemoteRuntimeDir(sessionID string) (string, error) {
	safe := sessionIDPattern.ReplaceAllString(sessionID, "_")
	if safe == "" {
		safe = "session"
	}
	return os.MkdirTemp("", "openrmm-remote-"+safe+"-")
}
