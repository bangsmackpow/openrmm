package main

import (
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
)

const serviceLogMaxSize = 5 * 1024 * 1024

// newServiceLogger opens the service log with a single-generation rotation at
// startup. Windows SCM and systemd/launchd service runs share this path.
func newServiceLogger(stateDir string) (*slog.Logger, func(), error) {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, nil, fmt.Errorf("create state directory: %w", err)
	}
	_ = os.Chmod(stateDir, 0o700)
	logPath := filepath.Join(stateDir, "agent.log")
	if info, err := os.Stat(logPath); err == nil && info.Size() > serviceLogMaxSize {
		// Single-generation rotation at startup keeps disk usage bounded without
		// adding a logging dependency. Failure to rotate must not block startup.
		_ = os.Remove(logPath + ".1")
		_ = os.Rename(logPath, logPath+".1")
	}
	file, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, nil, fmt.Errorf("open service log %s: %w", logPath, err)
	}
	logger := slog.New(slog.NewTextHandler(file, &slog.HandlerOptions{Level: slog.LevelInfo}))
	return logger, func() { _ = file.Close() }, nil
}
