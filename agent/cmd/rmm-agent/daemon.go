package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"runtime"
	"strings"
	"time"

	"builtnetworks.com/rmm/agent/internal/agent"
	"builtnetworks.com/rmm/agent/internal/protocol"
	"builtnetworks.com/rmm/agent/internal/state"
	"builtnetworks.com/rmm/agent/internal/updater"
)

// runDaemon loads the device identity (or consumes bootstrap.json once) and
// then runs the persistent control-plane client until ctx is canceled. When
// autoUpdate is true (Windows service), a background goroutine polls the
// server's agent manifest and restarts into newer verified builds.
func runDaemon(ctx context.Context, stateDir, serverOverride string, logger *slog.Logger, autoUpdate bool) error {
	identity, err := loadOrEnroll(ctx, stateDir, serverOverride, logger)
	if err != nil {
		return err
	}

	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	client := agent.NewClient(identity, stateDir, autoUpdate, logger)
	if autoUpdate && runtime.GOOS == "windows" {
		client.SetUpdateStatus(protocol.UpdateStatusMessage{
			Type:           "agent_update_status",
			Status:         "pending",
			CurrentVersion: agent.AgentVersion,
			Message:        "Automatic update check runs shortly after startup and every 6 hours.",
		})
		updateRunner := updater.New(identity.Server, agent.AgentVersion, stateDir, logger)
		updateRunner.SetStatusCallback(func(status updater.Status) {
			client.SetUpdateStatus(protocol.UpdateStatusMessage{
				Type:           "agent_update_status",
				Status:         status.State,
				CurrentVersion: status.CurrentVersion,
				LatestVersion:  status.LatestVersion,
				Message:        status.Message,
				CheckedAt:      status.CheckedAt.UTC().Format(time.RFC3339),
			})
		})
		go updateRunner.Run(runCtx, cancel)
	} else {
		client.SetUpdateStatus(protocol.UpdateStatusMessage{
			Type:           "agent_update_status",
			Status:         "disabled",
			CurrentVersion: agent.AgentVersion,
			Message:        "Automatic updates are only enabled when the agent runs as the Windows service.",
		})
	}
	logger.Info("starting agent",
		"agentVersion", agent.AgentVersion,
		"server", identity.Server,
		"deviceId", identity.DeviceID,
		"os", runtime.GOOS,
		"arch", runtime.GOARCH,
	)
	return client.Run(runCtx)
}

func loadOrEnroll(ctx context.Context, stateDir, serverOverride string, logger *slog.Logger) (state.Identity, error) {
	identity, err := state.Load(stateDir)
	if err == nil {
		if strings.TrimSpace(serverOverride) != "" {
			server, normErr := state.NormalizeServerURL(serverOverride)
			if normErr != nil {
				return state.Identity{}, normErr
			}
			identity.Server = server
		}
		return identity, nil
	}
	if !errors.Is(err, state.ErrNotEnrolled) {
		return state.Identity{}, err
	}

	bootstrap, bootstrapErr := state.LoadBootstrap(stateDir)
	if bootstrapErr != nil {
		return state.Identity{}, fmt.Errorf("%w; no bootstrap configuration at %s (%v)", state.ErrNotEnrolled, state.BootstrapPath(stateDir), bootstrapErr)
	}

	server := bootstrap.Server
	if strings.TrimSpace(serverOverride) != "" {
		server = serverOverride
	}
	logger.Info("no identity yet; enrolling with bootstrap token", "server", server, "name", bootstrap.Name)

	enrollCtx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	result, enrollErr := agent.Enroll(enrollCtx, server, bootstrap.Token, bootstrap.Name)
	if enrollErr != nil {
		return state.Identity{}, fmt.Errorf("bootstrap enrollment failed: %w", enrollErr)
	}
	if err := state.Save(stateDir, result.Identity); err != nil {
		return state.Identity{}, fmt.Errorf("save identity: %w", err)
	}
	if err := state.RemoveBootstrap(stateDir); err != nil {
		logger.Warn("enrolled, but could not remove bootstrap file", "error", err)
	}
	logger.Info("bootstrap enrollment succeeded", "deviceId", result.Identity.DeviceID, "tenantId", result.Identity.TenantID)
	return result.Identity, nil
}
