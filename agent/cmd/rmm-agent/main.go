package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"syscall"
	"time"

	"builtnetwork.com/rmm/agent/internal/agent"
	"builtnetwork.com/rmm/agent/internal/executor"
	"builtnetwork.com/rmm/agent/internal/protocol"
	"builtnetwork.com/rmm/agent/internal/state"
)

const usageText = `rmm-agent — BuiltNetwork RMM endpoint agent

Usage:
  rmm-agent enroll --server <url> --token <token> [--name <display name>] [--state-dir <dir>] [--force]
  rmm-agent run    [--server <url>] [--state-dir <dir>]
  rmm-agent status [--state-dir <dir>]
  rmm-agent version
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
	case "status":
		err = runStatus(os.Args[2:])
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
	serverFlag := fs.String("server", "", "control-plane origin, e.g. https://rmm.builtnetwork.com")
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
		return errors.New("--token is required")
	}

	stateDir := state.ResolveStateDir(*stateDirFlag)
	if _, err := state.Load(stateDir); err == nil && !*force {
		return fmt.Errorf("this agent is already enrolled (%s); pass --force to replace the identity", state.IdentityPath(stateDir))
	}

	host, err := os.Hostname()
	if err != nil || strings.TrimSpace(host) == "" {
		host = "unknown-host"
	}
	displayName := strings.TrimSpace(*name)
	if displayName == "" {
		displayName = host
	}

	fmt.Fprintln(os.Stderr, "Probing PowerShell engines…")
	caps := executor.DetectCapabilities()
	request := protocol.EnrollRequest{
		Token:        strings.TrimSpace(*token),
		Name:         displayName,
		Hostname:     host,
		OS:           runtime.GOOS,
		Arch:         runtime.GOARCH,
		AgentVersion: agent.AgentVersion,
		Capabilities: caps,
	}
	body, err := json.Marshal(request)
	if err != nil {
		return err
	}

	httpClient := &http.Client{Timeout: 20 * time.Second}
	req, err := http.NewRequest(http.MethodPost, server+"/agent/v1/enroll", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "rmm-agent/"+agent.AgentVersion)

	resp, err := httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("enrollment request failed: %w", err)
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if resp.StatusCode != http.StatusCreated {
		var apiErr protocol.ErrorResponse
		_ = json.Unmarshal(respBody, &apiErr)
		if apiErr.Error != "" {
			return fmt.Errorf("enrollment rejected (%s): %s", resp.Status, apiErr.Error)
		}
		return fmt.Errorf("enrollment rejected (%s): %s", resp.Status, strings.TrimSpace(string(respBody)))
	}

	var enrolled protocol.EnrollResponse
	if err := json.Unmarshal(respBody, &enrolled); err != nil {
		return fmt.Errorf("decode enrollment response: %w", err)
	}
	if enrolled.DeviceID == "" || enrolled.DeviceSecret == "" || enrolled.TenantID == "" {
		return errors.New("enrollment response was missing device credentials")
	}

	identity := state.NewIdentity(server, enrolled.DeviceID, enrolled.DeviceSecret, enrolled.TenantID, displayName, time.Now())
	if err := state.Save(stateDir, identity); err != nil {
		return err
	}

	fmt.Printf("Enrolled as %s\n", enrolled.DeviceID)
	fmt.Printf("Tenant:   %s\n", enrolled.TenantID)
	fmt.Printf("Identity: %s\n", state.IdentityPath(stateDir))
	if caps.PwshVersion != "" {
		fmt.Printf("pwsh:     %s\n", caps.PwshVersion)
	} else {
		fmt.Println("pwsh:     not detected (auto engine will use Windows PowerShell 5.1)")
	}
	if caps.PowershellVersion != "" {
		fmt.Printf("Windows PowerShell: %s\n", caps.PowershellVersion)
	}
	fmt.Println("Next: rmm-agent run")
	return nil
}

func runAgent(args []string) error {
	fs := flag.NewFlagSet("run", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	serverFlag := fs.String("server", "", "override the server stored in the identity")
	stateDirFlag := fs.String("state-dir", "", "directory for agent identity")
	if err := fs.Parse(args); err != nil {
		return err
	}

	stateDir := state.ResolveStateDir(*stateDirFlag)
	identity, err := state.Load(stateDir)
	if err != nil {
		return err
	}
	if strings.TrimSpace(*serverFlag) != "" {
		server, err := state.NormalizeServerURL(*serverFlag)
		if err != nil {
			return err
		}
		identity.Server = server
	}

	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	client := agent.NewClient(identity, logger)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	logger.Info("starting agent",
		"agentVersion", agent.AgentVersion,
		"server", identity.Server,
		"deviceId", identity.DeviceID,
		"os", runtime.GOOS,
		"arch", runtime.GOARCH,
	)
	return client.Run(ctx)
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
