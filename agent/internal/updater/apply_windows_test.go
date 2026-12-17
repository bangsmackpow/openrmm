//go:build windows

package updater

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSwapExecutableSuccess(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "rmm-agent.exe")
	staged := filepath.Join(dir, stagedFilename)
	if err := os.WriteFile(target, []byte("old"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(staged, []byte("new"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := swapExecutable(staged, target); err != nil {
		t.Fatalf("swapExecutable: %v", err)
	}
	if content, _ := os.ReadFile(target); string(content) != "new" {
		t.Fatalf("expected target to contain new binary, got %q", content)
	}
	if content, _ := os.ReadFile(target + ".old"); string(content) != "old" {
		t.Fatalf("expected backup to contain old binary, got %q", content)
	}
	if _, err := os.Stat(staged); !os.IsNotExist(err) {
		t.Fatalf("expected staged file to be moved, stat err=%v", err)
	}
}

func TestSwapExecutableFailureRestoresOldBinary(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "rmm-agent.exe")
	staged := filepath.Join(dir, "missing-update.exe")
	if err := os.WriteFile(target, []byte("old"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := swapExecutable(staged, target); err == nil {
		t.Fatal("expected swapExecutable to fail when staged binary is missing")
	}
	if content, err := os.ReadFile(target); err != nil || string(content) != "old" {
		t.Fatalf("expected old target restored, content=%q err=%v", content, err)
	}
	if _, err := os.Stat(target + ".old"); !os.IsNotExist(err) {
		t.Fatalf("expected no backup after restore, stat err=%v", err)
	}
}

func TestRunApplyUpdateSwapWithoutService(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "rmm-agent.exe")
	staged := filepath.Join(dir, stagedFilename)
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
	if content, _ := os.ReadFile(target); string(content) != "new" {
		t.Fatalf("expected target new content, got %q", content)
	}
	if _, err := os.Stat(logPath); err != nil {
		t.Fatalf("expected update log written: %v", err)
	}
}
