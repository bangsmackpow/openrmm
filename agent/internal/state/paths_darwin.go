//go:build darwin

package state

import (
	"os"
	"path/filepath"
)

func defaultStateDir() string {
	if os.Geteuid() == 0 {
		return "/Library/Application Support/OpenRMM"
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return filepath.Join(home, "Library", "Application Support", "OpenRMM")
	}
	return ""
}
