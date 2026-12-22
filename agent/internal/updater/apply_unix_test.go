//go:build !windows

package updater

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestSwapExecutableUnix(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "rmm-agent")
	staged := filepath.Join(dir, "rmm-agent.update")
	if err := os.WriteFile(target, []byte("old-agent"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(staged, []byte("new-agent"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := swapExecutable(staged, target); err != nil {
		t.Fatalf("swapExecutable: %v", err)
	}
	got, err := os.ReadFile(target)
	if err != nil || string(got) != "new-agent" {
		t.Fatalf("target content = %q err=%v", got, err)
	}
	backup, err := os.ReadFile(target + ".old")
	if err != nil || string(backup) != "old-agent" {
		t.Fatalf("backup content = %q err=%v", backup, err)
	}
	info, err := os.Stat(target)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm()&0o111 == 0 {
		t.Fatalf("target is not executable: %v", info.Mode())
	}
}

func TestVerifyStagedVersionUnix(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix shell script test")
	}
	dir := t.TempDir()
	staged := filepath.Join(dir, "staged-agent")
	script := "#!/bin/sh\necho 'rmm-agent 0.16.0 (" + runtime.GOOS + "/" + runtime.GOARCH + ")'\n"
	if err := os.WriteFile(staged, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := verifyStagedVersion(context.Background(), staged, "0.16.0"); err != nil {
		t.Fatalf("verifyStagedVersion: %v", err)
	}
	if err := verifyStagedVersion(context.Background(), staged, "0.17.0"); err == nil {
		t.Fatal("expected version mismatch error")
	}
}

func TestRunApplyUpdateWithoutService(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "rmm-agent")
	staged := filepath.Join(dir, "rmm-agent.update")
	logPath := filepath.Join(dir, "update.log")
	if err := os.WriteFile(target, []byte("old"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(staged, []byte("new"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := RunApplyUpdate([]string{
		"--wait-pid", "0",
		"--target", target,
		"--staged", staged,
		"--log", logPath,
	}); err != nil {
		t.Fatalf("RunApplyUpdate: %v", err)
	}
	got, err := os.ReadFile(target)
	if err != nil || string(got) != "new" {
		t.Fatalf("target content = %q err=%v", got, err)
	}
	logData, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(logData), "swap complete") {
		t.Fatalf("unexpected update log: %s", logData)
	}
}

func TestWaitForProcessExitUnix(t *testing.T) {
	cmd := exec.Command("sh", "-c", "exit 0")
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
	if err := waitForProcessExit(cmd.Process.Pid, time.Second); err != nil {
		t.Fatalf("waitForProcessExit: %v", err)
	}
	if err := waitForProcessExit(0, time.Second); err != nil {
		t.Fatalf("waitForProcessExit(0): %v", err)
	}
}
