//go:build windows

package software

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"

	"builtnetworks.com/rmm/agent/internal/winenv"
)

const createNoWindow = 0x08000000

func configureCommand(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
}

func ensureInstallerPrivileges() error {
	if windows.GetCurrentProcessToken().IsElevated() {
		return nil
	}
	return errors.New("administrator rights are required to install or update software; run the OpenRMMAgent service or an elevated shell")
}

func detectInstalledMSI(pattern string) (string, bool, error) {
	matcher, err := regexp.Compile("(?i)" + pattern)
	if err != nil {
		return "", false, fmt.Errorf("invalid detection pattern: %w", err)
	}
	return detectInstalledMatching(matcher.MatchString)
}

// detectInstalledContaining supports tenant custom packages whose detection
// rule is a simple case-insensitive DisplayName substring.
func detectInstalledContaining(needle string) (string, bool, error) {
	normalized := strings.ToLower(strings.TrimSpace(needle))
	if normalized == "" {
		return "", false, errors.New("detection name is empty")
	}
	return detectInstalledMatching(func(displayName string) bool {
		return strings.Contains(strings.ToLower(displayName), normalized)
	})
}

func detectInstalledMatching(matches func(string) bool) (string, bool, error) {
	roots := []string{
		`SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall`,
		`SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall`,
	}
	bestVersion := ""
	found := false

	for _, root := range roots {
		rootKey, err := registry.OpenKey(registry.LOCAL_MACHINE, root, registry.ENUMERATE_SUB_KEYS|registry.QUERY_VALUE)
		if err != nil {
			if errors.Is(err, registry.ErrNotExist) {
				continue
			}
			return "", false, fmt.Errorf("open uninstall registry key: %w", err)
		}
		subkeys, readErr := rootKey.ReadSubKeyNames(-1)
		_ = rootKey.Close()
		if readErr != nil {
			return "", false, fmt.Errorf("enumerate uninstall entries: %w", readErr)
		}
		for _, subkey := range subkeys {
			child, err := registry.OpenKey(registry.LOCAL_MACHINE, root+`\`+subkey, registry.QUERY_VALUE)
			if err != nil {
				continue
			}
			displayName, _, nameErr := child.GetStringValue("DisplayName")
			displayVersion, _, versionErr := child.GetStringValue("DisplayVersion")
			_ = child.Close()
			if nameErr != nil || versionErr != nil {
				continue
			}
			displayName = strings.TrimSpace(displayName)
			displayVersion = strings.TrimSpace(displayVersion)
			if displayName == "" || displayVersion == "" || !matches(displayName) {
				continue
			}
			if !found || compareVersions(displayVersion, bestVersion) > 0 {
				bestVersion = displayVersion
				found = true
			}
		}
	}
	return bestVersion, found, nil
}

// verifyAuthenticode confirms the installer has a valid Authenticode signature
// from a publisher whose certificate subject contains signerContains.
func verifyAuthenticode(filePath string, signerContains string) error {
	powershell := filepath.Join(os.Getenv("SystemRoot"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
	if _, err := os.Stat(powershell); err != nil {
		powershell = "powershell.exe"
	}
	script := `$ErrorActionPreference = 'Stop'; $sig = Get-AuthenticodeSignature -LiteralPath $env:RMM_VERIFY_PATH; $subject = ''; if ($sig.SignerCertificate) { $subject = $sig.SignerCertificate.Subject }; [pscustomobject]@{ valid = ($sig.Status -eq 'Valid'); status = [string]$sig.Status; subject = $subject } | ConvertTo-Json -Compress`

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, powershell, "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script)
	cmd.Env = append(winenv.ForWindowsPowerShell(os.Environ()), "RMM_VERIFY_PATH="+filePath)
	configureCommand(cmd)
	output, err := cmd.Output()
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return fmt.Errorf("signature check failed: %s", strings.TrimSpace(string(exitErr.Stderr)))
		}
		return fmt.Errorf("signature check failed: %w", err)
	}

	var result struct {
		Valid   bool   `json:"valid"`
		Status  string `json:"status"`
		Subject string `json:"subject"`
	}
	if err := json.Unmarshal(output, &result); err != nil {
		return fmt.Errorf("parse signature check result: %w", err)
	}
	if !result.Valid {
		return fmt.Errorf("Authenticode status is %s", result.Status)
	}
	if signerContains != "" && !strings.Contains(strings.ToLower(result.Subject), strings.ToLower(signerContains)) {
		return fmt.Errorf("signer %q does not contain required publisher %q", result.Subject, signerContains)
	}
	return nil
}

// installMSI runs Windows Installer silently. 0 = success, 3010/1641 = success
// with reboot required. 1618 (another install in progress) is retried.
func installMSI(parent context.Context, msiPath string, extraArgs string) (bool, error) {
	args := []string{"/i", msiPath, "/qn", "/norestart"}
	if fields := ParseCommandLineArgs(extraArgs); len(fields) > 0 {
		args = append(args, fields...)
	}

	for attempt := 1; attempt <= 3; attempt++ {
		ctx, cancel := context.WithTimeout(context.Background(), installTimeout)
		cmd := exec.CommandContext(ctx, "msiexec.exe", args...)
		configureCommand(cmd)
		cmd.WaitDelay = 30 * time.Second
		err := cmd.Run()
		timedOut := errors.Is(ctx.Err(), context.DeadlineExceeded)
		cancel()

		code := 0
		if err != nil {
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) {
				code = exitErr.ExitCode()
			} else if timedOut {
				return false, errors.New("Windows Installer timed out")
			} else {
				return false, fmt.Errorf("run msiexec: %w", err)
			}
		}

		switch code {
		case 0:
			return false, nil
		case 3010, 1641:
			return true, nil
		case 1618:
			if attempt < 3 {
				select {
				case <-parent.Done():
					return false, parent.Err()
				case <-time.After(20 * time.Second):
				}
				continue
			}
		}
		return false, fmt.Errorf("msiexec exited with code %d", code)
	}
	return false, errors.New("Windows Installer is busy (1618) after retries")
}

// installEXE runs an uploaded executable installer with the administrator's
// configured silent arguments. 0 = success, 3010/1641 = success with reboot
// required. 1618 (another install in progress) is retried.
func installEXE(parent context.Context, exePath string, extraArgs string) (bool, error) {
	args := ParseCommandLineArgs(extraArgs)
	for attempt := 1; attempt <= 3; attempt++ {
		ctx, cancel := context.WithTimeout(context.Background(), installTimeout)
		cmd := exec.CommandContext(ctx, exePath, args...)
		cmd.Dir = filepath.Dir(exePath)
		configureCommand(cmd)
		cmd.WaitDelay = 30 * time.Second
		err := cmd.Run()
		timedOut := errors.Is(ctx.Err(), context.DeadlineExceeded)
		cancel()

		code := 0
		if err != nil {
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) {
				code = exitErr.ExitCode()
			} else if timedOut {
				return false, errors.New("installer timed out")
			} else {
				return false, fmt.Errorf("run installer: %w", err)
			}
		}
		switch code {
		case 0:
			return false, nil
		case 3010, 1641:
			return true, nil
		case 1618:
			if attempt < 3 {
				select {
				case <-parent.Done():
					return false, parent.Err()
				case <-time.After(20 * time.Second):
				}
				continue
			}
		}
		return false, fmt.Errorf("installer exited with code %d", code)
	}
	return false, errors.New("installer is busy (1618) after retries")
}
