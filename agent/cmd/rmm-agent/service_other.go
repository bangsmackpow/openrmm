//go:build !windows

package main

import (
	"context"
	"os"
	"os/signal"
	"runtime"
	"syscall"
)

// runAsServiceIfNeeded detects systemd (INVOCATION_ID) or launchd/package
// service mode (RMM_SERVICE_MODE=1) on Unix. In service mode it logs to the
// state directory, enables auto-update, and lets the supervisor manage restarts.
// Interactive console runs return handled=false.
func runAsServiceIfNeeded(stateDir, serverOverride string) (bool, error) {
	if os.Getenv("INVOCATION_ID") == "" && os.Getenv("RMM_SERVICE_MODE") != "1" {
		return false, nil
	}
	logger, closeLog, err := newServiceLogger(stateDir)
	if err != nil {
		return true, err
	}
	defer closeLog()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	logger.Info("agent starting under service manager", "stateDir", stateDir, "serviceManager", serviceManagerLabel())
	return true, runDaemon(ctx, stateDir, serverOverride, logger, true)
}

func serviceManagerLabel() string {
	switch runtime.GOOS {
	case "linux":
		return "systemd"
	case "darwin":
		return "launchd"
	default:
		return "service"
	}
}
