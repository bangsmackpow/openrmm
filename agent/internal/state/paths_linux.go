//go:build linux

package state

import (
	"os"
	"path/filepath"
)

func defaultStateDir() string {
	if os.Geteuid() == 0 {
		return "/var/lib/openrmm"
	}
	if stateHome := os.Getenv("XDG_STATE_HOME"); stateHome != "" {
		return filepath.Join(stateHome, "openrmm")
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return filepath.Join(home, ".local", "state", "openrmm")
	}
	return ""
}
