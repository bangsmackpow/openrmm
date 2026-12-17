//go:build windows

package main

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/windows/svc"
)

const (
	serviceName       = "OpenRMMAgent"
	serviceLogMaxSize = 5 * 1024 * 1024
)

// runAsServiceIfNeeded detects whether this process was started by the Windows
// Service Control Manager. If so, it owns the process lifecycle and returns
// handled=true. When launched from a terminal it returns handled=false so the
// normal console path runs.
func runAsServiceIfNeeded(stateDir, serverOverride string) (bool, error) {
	isService, err := svc.IsWindowsService()
	if err != nil {
		return false, fmt.Errorf("detect Windows service context: %w", err)
	}
	if !isService {
		return false, nil
	}

	logger, closeLog, err := newServiceLogger(stateDir)
	if err != nil {
		return true, err
	}
	defer closeLog()

	handler := &rmmService{stateDir: stateDir, serverOverride: serverOverride, logger: logger}
	return true, svc.Run(serviceName, handler)
}

func newServiceLogger(stateDir string) (*slog.Logger, func(), error) {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, nil, fmt.Errorf("create state directory: %w", err)
	}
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

type rmmService struct {
	stateDir       string
	serverOverride string
	logger         *slog.Logger
}

// Execute implements svc.Handler. It runs the agent in a goroutine and reports
// state changes to the Service Control Manager until stopped or the agent
// exits unexpectedly (for example, an enrollment token was rejected).
func (s *rmmService) Execute(_ []string, requests <-chan svc.ChangeRequest, changes chan<- svc.Status) (bool, uint32) {
	const accepts = svc.AcceptStop | svc.AcceptShutdown

	changes <- svc.Status{State: svc.StartPending}
	s.logger.Info("Windows service starting", "service", serviceName, "stateDir", s.stateDir)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	done := make(chan error, 1)
	go func() {
		done <- runDaemon(ctx, s.stateDir, s.serverOverride, s.logger, true)
	}()

	changes <- svc.Status{State: svc.Running, Accepts: accepts}

	for {
		select {
		case err := <-done:
			if err != nil {
				s.logger.Error("agent stopped with error", "error", err)
				return false, 1
			}
			s.logger.Info("agent stopped")
			return false, 0
		case request := <-requests:
			switch request.Cmd {
			case svc.Interrogate:
				changes <- request.CurrentStatus
			case svc.Stop, svc.Shutdown:
				s.logger.Info("service stop requested")
				changes <- svc.Status{State: svc.StopPending}
				cancel()
				select {
				case <-done:
				case <-time.After(15 * time.Second):
					s.logger.Warn("service stop timed out waiting for agent shutdown")
				}
				return false, 0
			}
		}
	}
}
