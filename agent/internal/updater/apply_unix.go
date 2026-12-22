//go:build !windows

package updater

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func verifyStagedVersion(ctx context.Context, stagedPath, expectedVersion string) error {
	runCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	output, err := exec.CommandContext(runCtx, stagedPath, "version").Output()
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

func launchUnixApplyHelper(stagedPath, targetPath, stateDir string, delaySeconds int, stopService bool) error {
	logPath := filepath.Join(stateDir, "update.log")
	args := []string{
		"apply-update",
		"--wait-pid", strconv.Itoa(os.Getpid()),
		"--target", targetPath,
		"--staged", stagedPath,
		"--service", unixServiceName(),
		"--log", logPath,
	}
	if stopService {
		args = append(args,
			"--stop-service",
			"--delay-seconds", strconv.Itoa(delaySeconds),
		)
	}
	return launchSetsidApplyHelper(stagedPath, args)
}

func launchSetsidApplyHelper(executable string, args []string) error {
	cmd := exec.Command(executable, args...)
	cmd.Stdin = nil
	cmd.Stdout = nil
	cmd.Stderr = nil
	// Fallback: start a new session so the helper survives agent shutdown.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return err
	}
	_ = cmd.Process.Release()
	return nil
}

// launchApplyHelper starts the staged agent as a detached helper for service
// self-update. systemd Restart=always / launchd KeepAlive restart the service
// after this process exits; the helper swaps the binary in place first.
func launchApplyHelper(ctx context.Context, stagedPath, targetPath, stateDir string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return launchUnixApplyHelper(stagedPath, targetPath, stateDir, 0, false)
}

// launchStandaloneUpdateHelper starts the detached helper for the one-shot
// `rmm-agent update` command. It waits for the CLI process to exit, stops the
// installed service, swaps the binary, and starts the service again.
func launchStandaloneUpdateHelper(ctx context.Context, stagedPath, targetPath, stateDir string, delaySeconds int) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	name := unixServiceName()
	if err := serviceInstalled(name); err != nil {
		return err
	}
	return launchUnixApplyHelper(stagedPath, targetPath, stateDir, delaySeconds, true)
}

func RunApplyUpdate(args []string) error {
	fs := flag.NewFlagSet("apply-update", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	waitPID := fs.Int("wait-pid", 0, "parent process id to wait for")
	target := fs.String("target", "", "installed executable path")
	staged := fs.String("staged", "", "staged executable path")
	service := fs.String("service", "", "service name to restart")
	logPath := fs.String("log", "", "update log file")
	stopService := fs.Bool("stop-service", false, "stop the service before swapping (one-shot update)")
	delaySeconds := fs.Int("delay-seconds", 0, "seconds to wait before stopping the service")
	detached := fs.Bool("detached", false, "already running outside the agent service cgroup/session")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if strings.TrimSpace(*target) == "" || strings.TrimSpace(*staged) == "" {
		return fmt.Errorf("--target and --staged are required")
	}
	if !*detached {
		executable, err := os.Executable()
		if err != nil {
			return fmt.Errorf("resolve updater helper executable: %w", err)
		}
		fullArgs := append([]string{"apply-update"}, args...)
		fullArgs = append(fullArgs, "--detached")
		return launchDetachedApplyHelper(executable, fullArgs)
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
		if *stopService && *service != "" {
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
		_ = os.Chmod(*target, 0o755)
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
	deadline := time.Now().Add(timeout)
	for {
		if !processAlive(pid) {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("timed out waiting for process %d to exit", pid)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func processAlive(pid int) bool {
	err := syscall.Kill(pid, 0)
	if err != nil {
		return errors.Is(err, syscall.EPERM)
	}
	// A zombie has exited but has not been reaped by its supervisor yet.
	if data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid)); err == nil {
		text := string(data)
		if idx := strings.LastIndexByte(text, ')'); idx >= 0 {
			fields := strings.Fields(text[idx+1:])
			if len(fields) > 0 && fields[0] == "Z" {
				return false
			}
		}
	}
	return true
}

// swapExecutable atomically replaces target with staged, keeping a .old backup
// and restoring the previous binary if the move fails.
func swapExecutable(stagedPath, targetPath string) error {
	backup := targetPath + ".old"
	if err := os.Remove(backup); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("remove old backup: %w", err)
	}
	if err := os.Chmod(stagedPath, 0o755); err != nil {
		return fmt.Errorf("mark staged executable: %w", err)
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
	if err := os.Chmod(targetPath, 0o755); err != nil {
		return fmt.Errorf("chmod new executable: %w", err)
	}
	return nil
}
