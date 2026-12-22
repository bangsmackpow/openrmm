//go:build windows

package state

import (
	"os"
	"path/filepath"
)

func defaultStateDir() string {
	if programData := os.Getenv("ProgramData"); programData != "" {
		return filepath.Join(programData, "OpenRMM")
	}
	return ""
}
