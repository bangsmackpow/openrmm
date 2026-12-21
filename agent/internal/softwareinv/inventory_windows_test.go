//go:build windows

package softwareinv

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestFirstCommandTokenHandlesQuotedPathWithSpaces(t *testing.T) {
	token, ok := firstCommandToken(`"C:\Program Files (x86)\WinSCP\unins000.exe" /SILENT`)
	if !ok {
		t.Fatal("expected command token to parse")
	}
	if token != `C:\Program Files (x86)\WinSCP\unins000.exe` {
		t.Fatalf("unexpected token %q", token)
	}
}

func TestResolveDirectUninstallerRejectsShellAndMissingCommands(t *testing.T) {
	if _, ok := resolveDirectUninstaller(`"C:\missing-dir-rmm\unins000.exe" /SILENT`); ok {
		t.Fatal("missing executable should fall back to cmd.exe")
	}
	if _, ok := resolveDirectUninstaller(`"C:\missing-dir-rmm\unins.cmd" /SILENT`); ok {
		t.Fatal("batch scripts must run through cmd.exe")
	}
	if _, ok := resolveDirectUninstaller(`"C:\windows\system32\cmd.exe" /c echo hi & whoami`); ok {
		t.Fatal("shell metacharacters must be handled by cmd.exe")
	}
}

func TestRunCommandLineUninstallDirectQuotedExecutablePathWithSpaces(t *testing.T) {
	dir := t.TempDir()
	exe := filepath.Join(dir, "fake uninstaller.exe")
	cmdExe, err := os.ReadFile(filepath.Join(os.Getenv("SystemRoot"), "System32", "cmd.exe"))
	if err != nil {
		t.Fatalf("read cmd.exe: %v", err)
	}
	if err := os.WriteFile(exe, cmdExe, 0o700); err != nil {
		t.Fatalf("write fake uninstaller: %v", err)
	}
	commandLine := `"` + exe + `" /c exit 0`
	if _, err := runCommandLineUninstall(context.Background(), commandLine, dir); err != nil {
		t.Fatalf("direct uninstaller failed: %v", err)
	}
}

func TestRunCommandLineUninstallCmdFallbackPreservesQuotedBatchPath(t *testing.T) {
	dir := t.TempDir()
	batch := filepath.Join(dir, "unins test.cmd")
	if err := os.WriteFile(batch, []byte("@echo off\r\nexit /b 0\r\n"), 0o600); err != nil {
		t.Fatalf("write batch uninstaller: %v", err)
	}
	commandLine := `"` + batch + `" /SILENT`
	if _, err := runCommandLineUninstall(context.Background(), commandLine, dir); err != nil {
		t.Fatalf("batch uninstaller through cmd fallback failed: %v", err)
	}
}
