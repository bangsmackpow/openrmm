//go:build windows

package updater

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

const (
	applyHelperServiceName = "OpenRMMAgent"
	createNoWindow         = 0x08000000
	createNewProcessGroup  = 0x00000200
)

func verifyStagedVersion(ctx context.Context, stagedPath, expectedVersion string) error {
	runCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(runCtx, stagedPath, "version")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
	output, err := cmd.Output()
	if err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			return fmt.Errorf("staged agent exited with error: %w (%s)", err, strings.TrimSpace(string(exitErr.Stderr)))
		}
		return err
	}
	fields := strings.Fields(string(output))
	if len(fields) < 2 {
		return fmt.Errorf("unexpected version output %q", strings.TrimSpace(string(output)))
	}
	if fields[1] != strings.TrimSpace(expectedVersion) {
		return fmt.Errorf("downloaded version %q does not match manifest %q", fields[1], expectedVersion)
	}
	return nil
}

// launchApplyHelper starts the staged (new) agent binary as a detached helper
// that waits for this process to exit, swaps the executable, and restarts the
// Windows service. The new process is spawned without tying it to the service
// lifetime; the caller cancels the agent context immediately afterward.
func launchApplyHelper(ctx context.Context, stagedPath, targetPath, stateDir string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	logPath := filepath.Join(stateDir, "update.log")
	args := []string{
		"apply-update",
		"--wait-pid", fmt.Sprintf("%d", os.Getpid()),
		"--target", targetPath,
		"--staged", stagedPath,
		"--service", applyHelperServiceName,
		"--log", logPath,
	}
	cmd := exec.Command(stagedPath, args...)
	cmd.Stdin = nil
	cmd.Stdout = nil
	cmd.Stderr = nil
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: createNoWindow | createNewProcessGroup,
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	_ = cmd.Process.Release()
	return nil
}

// launchStandaloneUpdateHelper starts the staged agent binary as a detached
// helper for the one-shot `rmm-agent update` command. The helper waits for the
// one-shot process to exit, delays briefly (so the console job can report its
// result), stops OpenRMMAgent, swaps the binary, and starts the service again.
func launchStandaloneUpdateHelper(ctx context.Context, stagedPath, targetPath, stateDir string, delaySeconds int) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	manager, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connect to service manager: %w", err)
	}
	defer manager.Disconnect()
	service, err := manager.OpenService(applyHelperServiceName)
	if err != nil {
		return fmt.Errorf("open service %s (install the agent service first): %w", applyHelperServiceName, err)
	}
	_ = service.Close()

	logPath := filepath.Join(stateDir, "update.log")
	args := []string{
		"apply-update",
		"--wait-pid", fmt.Sprintf("%d", os.Getpid()),
		"--target", targetPath,
		"--staged", stagedPath,
		"--service", applyHelperServiceName,
		"--log", logPath,
		"--stop-service",
		"--delay-seconds", fmt.Sprintf("%d", delaySeconds),
	}
	cmd := exec.Command(stagedPath, args...)
	cmd.Stdin = nil
	cmd.Stdout = nil
	cmd.Stderr = nil
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: createNoWindow | createNewProcessGroup,
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	_ = cmd.Process.Release()
	return nil
}

// RunApplyUpdate implements the hidden `apply-update` subcommand executed by
// the staged helper binary. All arguments are treated as paths/literals from
// the parent agent; no shell is involved.
func RunApplyUpdate(args []string) error {
	fs := flag.NewFlagSet("apply-update", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	waitPID := fs.Int("wait-pid", 0, "parent process id to wait for")
	target := fs.String("target", "", "installed executable path")
	staged := fs.String("staged", "", "staged executable path")
	service := fs.String("service", "", "Windows service name to restart")
	logPath := fs.String("log", "", "update log file")
	stopService := fs.Bool("stop-service", false, "stop the service before swapping (one-shot update)")
	delaySeconds := fs.Int("delay-seconds", 0, "seconds to wait before stopping the service")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if strings.TrimSpace(*target) == "" || strings.TrimSpace(*staged) == "" {
		return fmt.Errorf("--target and --staged are required")
	}
	logLine := func(format string, values ...any) {
		message := fmt.Sprintf(format, values...)
		if *logPath == "" {
			return
		}
		_ = os.MkdirAll(filepath.Dir(*logPath), 0o700)
		file, err := os.OpenFile(*logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			return
		}
		defer file.Close()
		_, _ = fmt.Fprintf(file, "%s apply-update: %s\n", time.Now().UTC().Format(time.RFC3339), message)
	}

	logLine("waiting for parent pid %d to exit", *waitPID)
	if err := waitForProcessExit(*waitPID, 120*time.Second); err != nil {
		logLine("parent wait failed: %v", err)
		return err
	}
	if *delaySeconds > 0 {
		delay := *delaySeconds
		if delay > 120 {
			delay = 120
		}
		logLine("delaying service stop/swap by %d seconds", delay)
		time.Sleep(time.Duration(delay) * time.Second)
	}
	if *stopService && *service != "" {
		logLine("stopping service %s before swap", *service)
		if err := stopServiceAndWait(*service, 30*time.Second); err != nil {
			logLine("stop service failed: %v", err)
			return err
		}
	}
	logLine("swapping %s -> %s", *staged, *target)
	if err := swapExecutable(*staged, *target); err != nil {
		logLine("swap failed: %v", err)
		if *service != "" {
			_ = startAndWaitService(*service, 20*time.Second)
		}
		return err
	}
	if *service == "" {
		logLine("swap complete (no service configured)")
		return nil
	}
	if err := startAndWaitService(*service, 30*time.Second); err != nil {
		logLine("new service start failed: %v; rolling back", err)
		backup := *target + ".old"
		failed := *target + ".failed"
		_ = os.Remove(failed)
		if moveErr := os.Rename(*target, failed); moveErr != nil {
			logLine("rollback move failed target: %v", moveErr)
			return err
		}
		if restoreErr := os.Rename(backup, *target); restoreErr != nil {
			logLine("rollback restore failed: %v", restoreErr)
			return err
		}
		if restartErr := startAndWaitService(*service, 30*time.Second); restartErr != nil {
			logLine("rollback service restart failed: %v", restartErr)
		} else {
			logLine("rolled back to previous agent version")
		}
		return err
	}
	logLine("update applied and service %s is running", *service)
	return nil
}

func waitForProcessExit(pid int, timeout time.Duration) error {
	if pid <= 0 {
		return nil
	}
	handle, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		// The old process already exited.
		return nil
	}
	defer windows.CloseHandle(handle)
	event, err := windows.WaitForSingleObject(handle, uint32(timeout/time.Millisecond))
	if err != nil {
		return err
	}
	if event != 0 { // WAIT_OBJECT_0
		return fmt.Errorf("timed out waiting for process %d to exit", pid)
	}
	return nil
}

// swapExecutable renames the running target to <target>.old and moves the
// staged binary into place. On failure it restores the previous target.
func swapExecutable(stagedPath, targetPath string) error {
	backup := targetPath + ".old"
	if err := os.Remove(backup); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("remove old backup: %w", err)
	}
	if err := os.Rename(targetPath, backup); err != nil {
		return fmt.Errorf("move current executable aside: %w", err)
	}
	if err := os.Rename(stagedPath, targetPath); err != nil {
		if restoreErr := os.Rename(backup, targetPath); restoreErr != nil {
			return fmt.Errorf("move staged executable into place: %v (restore failed: %v)", err, restoreErr)
		}
		return fmt.Errorf("move staged executable into place: %w", err)
	}
	return nil
}

func stopServiceAndWait(name string, timeout time.Duration) error {
	manager, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connect to service manager: %w", err)
	}
	defer manager.Disconnect()
	service, err := manager.OpenService(name)
	if err != nil {
		return fmt.Errorf("open service %s: %w", name, err)
	}
	defer service.Close()

	status, err := service.Query()
	if err != nil {
		return fmt.Errorf("query service %s: %w", name, err)
	}
	if status.State == svc.Stopped {
		return nil
	}
	if _, err := service.Control(svc.Stop); err != nil {
		status, queryErr := service.Query()
		if queryErr != nil || (status.State != svc.StopPending && status.State != svc.Stopped) {
			return fmt.Errorf("stop service %s: %w", name, err)
		}
	}
	deadline := time.Now().Add(timeout)
	for {
		status, queryErr := service.Query()
		if queryErr == nil && status.State == svc.Stopped {
			// Let SCM finish releasing the old executable before swapping it.
			time.Sleep(500 * time.Millisecond)
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("service %s did not stop within %s", name, timeout)
		}
		time.Sleep(300 * time.Millisecond)
	}
}

func startAndWaitService(name string, timeout time.Duration) error {
	manager, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connect to service manager: %w", err)
	}
	defer manager.Disconnect()
	service, err := manager.OpenService(name)
	if err != nil {
		return fmt.Errorf("open service %s: %w", name, err)
	}
	defer service.Close()

	deadline := time.Now().Add(timeout)
	var lastErr error
	for {
		status, queryErr := service.Query()
		if queryErr == nil {
			if status.State == svc.Running {
				return nil
			}
			if status.State == svc.Stopped {
				if startErr := service.Start(); startErr != nil {
					lastErr = startErr
				}
			}
		} else {
			lastErr = queryErr
		}
		if time.Now().After(deadline) {
			if lastErr != nil {
				return fmt.Errorf("service %s did not reach Running: %w", name, lastErr)
			}
			return fmt.Errorf("service %s did not reach Running", name)
		}
		time.Sleep(500 * time.Millisecond)
	}
}
