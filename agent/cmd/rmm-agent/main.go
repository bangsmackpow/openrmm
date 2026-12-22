package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"syscall"
	"time"

	"builtnetworks.com/rmm/agent/internal/agent"
	"builtnetworks.com/rmm/agent/internal/state"
	"builtnetworks.com/rmm/agent/internal/updater"
)

const usageText = `rmm-agent — BuiltNetwork RMM endpoint agent

Usage:
  rmm-agent enroll --server <url> --token <token> [--name <display name>] [--state-dir <dir>] [--force]
  rmm-agent run    [--server <url>] [--state-dir <dir>]
  rmm-agent update [--state-dir <dir>] [--delay-seconds <n>]
  rmm-agent status [--state-dir <dir>]
  rmm-agent version

"update" checks the server for a newer agent build for this OS/architecture,
verifies and stages it, and restarts the installed OpenRMMAgent service after a
short delay.

On Windows, "run" starts as a console process when launched from a terminal and
as the OpenRMMAgent Windows service when launched by the Service Control Manager.
On Linux, "run" detects systemd services (INVOCATION_ID); on macOS the packaged
LaunchDaemon sets RMM_SERVICE_MODE=1. In service mode the agent logs to
<state-dir>/agent.log and enables signed automatic updates.
On a fresh machine, "run" will enroll automatically from bootstrap.json if the
installer wrote one (server + one-time token).
`

func main() {
	if len(os.Args) < 2 {
		fmt.Fprint(os.Stderr, usageText)
		os.Exit(2)
	}

	var err error
	switch os.Args[1] {
	case "enroll":
		err = runEnroll(os.Args[2:])
	case "run":
		err = runAgent(os.Args[2:])
	case "update":
		err = runUpdate(os.Args[2:])
	case "status":
		err = runStatus(os.Args[2:])
	case "apply-update":
		// Hidden helper subcommand used by the auto-updater after it spawns the
		// staged binary and exits.
		err = updater.RunApplyUpdate(os.Args[2:])
	case "version":
		fmt.Printf("rmm-agent %s (%s/%s)\n", agent.AgentVersion, runtime.GOOS, runtime.GOARCH)
		return
	case "help", "-h", "--help":
		fmt.Print(usageText)
		return
	default:
		fmt.Fprintf(os.Stderr, "unknown command %q\n\n%s", os.Args[1], usageText)
		os.Exit(2)
	}

	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
}

func runEnroll(args []string) error {
	fs := flag.NewFlagSet("enroll", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	serverFlag := fs.String("server", "", "control-plane origin, e.g. https://rmm.builtnetworks.com")
	token := fs.String("token", "", "one-time enrollment token")
	name := fs.String("name", "", "display name for this device (defaults to hostname)")
	stateDirFlag := fs.String("state-dir", "", "directory for agent identity")
	force := fs.Bool("force", false, "overwrite an existing identity")
	if err := fs.Parse(args); err != nil {
		return err
	}

	server, err := state.NormalizeServerURL(*serverFlag)
	if err != nil {
		return err
	}
	if strings.TrimSpace(*token) == "" {
		return fmt.Errorf("--token is required")
	}

	stateDir := state.ResolveStateDir(*stateDirFlag)
	if _, err := state.Load(stateDir); err == nil && !*force {
		return fmt.Errorf("this agent is already enrolled (%s); pass --force to replace the identity", state.IdentityPath(stateDir))
	}

	fmt.Fprintln(os.Stderr, "Enrolling and probing agent capabilities…")
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	result, err := agent.Enroll(ctx, server, *token, *name)
	if err != nil {
		return err
	}
	if err := state.Save(stateDir, result.Identity); err != nil {
		return err
	}

	fmt.Printf("Enrolled as %s\n", result.Identity.DeviceID)
	fmt.Printf("Tenant:   %s\n", result.Identity.TenantID)
	fmt.Printf("Identity: %s\n", state.IdentityPath(stateDir))
	if result.Capabilities.PwshVersion != "" {
		fmt.Printf("pwsh:     %s\n", result.Capabilities.PwshVersion)
	} else if runtime.GOOS == "windows" {
		fmt.Println("pwsh:     not detected (auto engine will use Windows PowerShell 5.1)")
	}
	if result.Capabilities.PowershellVersion != "" {
		fmt.Printf("Windows PowerShell: %s\n", result.Capabilities.PowershellVersion)
	}
	if result.Capabilities.BashVersion != "" {
		fmt.Printf("bash:     %s\n", result.Capabilities.BashVersion)
	}
	fmt.Printf("OS:       %s/%s (%s)\n", runtime.GOOS, runtime.GOARCH, result.Capabilities.ServiceManager)
	fmt.Println("Next: rmm-agent run")
	return nil
}

func runAgent(args []string) error {
	fs := flag.NewFlagSet("run", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	serverFlag := fs.String("server", "", "override the server stored in the identity or bootstrap file")
	stateDirFlag := fs.String("state-dir", "", "directory for agent identity and logs")
	if err := fs.Parse(args); err != nil {
		return err
	}
	stateDir := state.ResolveStateDir(*stateDirFlag)

	// Under the Service Control Manager, log to a file and let SCM manage the
	// process lifecycle. In a terminal, fall through to the interactive path.
	if handled, err := runAsServiceIfNeeded(stateDir, *serverFlag); handled {
		return err
	}

	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	logger.Info("starting agent in console mode", "agentVersion", agent.AgentVersion, "os", runtime.GOOS, "arch", runtime.GOARCH)
	// Auto-update applies only to installed service runs; console runs
	// (development, E2E) should not replace the local test binary.
	return runDaemon(ctx, stateDir, *serverFlag, logger, false)
}

func runUpdate(args []string) error {
	fs := flag.NewFlagSet("update", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	stateDirFlag := fs.String("state-dir", "", "directory for agent identity")
	delaySeconds := fs.Int("delay-seconds", 8, "seconds to wait before stopping the service")
	if err := fs.Parse(args); err != nil {
		return err
	}
	stateDir := state.ResolveStateDir(*stateDirFlag)
	identity, err := state.Load(stateDir)
	if err != nil {
		return fmt.Errorf("load agent identity: %w", err)
	}
	delay := *delaySeconds
	if delay < 0 {
		delay = 0
	}
	if delay > 120 {
		delay = 120
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	result, err := updater.New(identity.Server, agent.AgentVersion, stateDir, logger).CheckAndStageUpdate(ctx, delay)
	if err != nil {
		return err
	}
	fmt.Printf("Current version: %s\n", result.CurrentVersion)
	fmt.Printf("Latest version:  %s\n", result.LatestVersion)
	if !result.UpdateAvailable {
		fmt.Println("Agent is already up to date.")
		return nil
	}
	if result.Staged {
		fmt.Printf("Staged agent %s (sha256 %s).\n", result.LatestVersion, result.SHA256)
		fmt.Printf("OpenRMMAgent will restart in about %d seconds to finish the update.\n", delay)
	}
	return nil
}

func runStatus(args []string) error {
	fs := flag.NewFlagSet("status", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	stateDirFlag := fs.String("state-dir", "", "directory for agent identity")
	if err := fs.Parse(args); err != nil {
		return err
	}
	stateDir := state.ResolveStateDir(*stateDirFlag)
	identity, err := state.Load(stateDir)
	if err != nil {
		return err
	}
	fmt.Printf("Server:   %s\n", identity.Server)
	fmt.Printf("Device:   %s (%s)\n", identity.DeviceID, identity.Name)
	fmt.Printf("Tenant:   %s\n", identity.TenantID)
	fmt.Printf("Enrolled: %s\n", identity.EnrolledAt)
	fmt.Printf("Identity: %s\n", state.IdentityPath(stateDir))
	return nil
}
