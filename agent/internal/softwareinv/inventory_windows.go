//go:build windows

package softwareinv

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"

	"builtnetworks.com/rmm/agent/internal/executor"
	"builtnetworks.com/rmm/agent/internal/protocol"
)

const uninstallRoot64 = `SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall`
const uninstallRoot32 = `SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall`

var (
	productCodePattern  = regexp.MustCompile(`(?i)\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}`)
	msiProductCodeExact = regexp.MustCompile(`(?i)^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$`)
	uninstallKeyAllowed = regexp.MustCompile(`^[^\\\x00]{1,512}$`)
)

func uninstallRoot(scope string) (string, error) {
	switch scope {
	case "hklm64":
		return uninstallRoot64, nil
	case "hklm32":
		return uninstallRoot32, nil
	default:
		return "", fmt.Errorf("unsupported registry scope %q", scope)
	}
}

func truncateText(value string, maxRunes int) string {
	value = strings.TrimSpace(value)
	if utf8.RuneCountInString(value) <= maxRunes {
		return value
	}
	runes := []rune(value)
	return string(runes[:maxRunes])
}

func readStringValue(key registry.Key, name string, maxRunes int) string {
	value, _, err := key.GetStringValue(name)
	if err != nil {
		return ""
	}
	return truncateText(value, maxRunes)
}

func readDwordValue(key registry.Key, name string) (uint64, bool) {
	value, _, err := key.GetIntegerValue(name)
	if err != nil {
		return 0, false
	}
	return value, true
}

func scanRoot(root, scope string) ([]protocol.SoftwareInventoryItem, error) {
	rootKey, err := registry.OpenKey(registry.LOCAL_MACHINE, root, registry.ENUMERATE_SUB_KEYS|registry.QUERY_VALUE)
	if err != nil {
		if errors.Is(err, registry.ErrNotExist) {
			return nil, nil
		}
		return nil, fmt.Errorf("open uninstall registry key: %w", err)
	}
	subkeys, readErr := rootKey.ReadSubKeyNames(-1)
	_ = rootKey.Close()
	if readErr != nil {
		return nil, fmt.Errorf("enumerate uninstall entries: %w", readErr)
	}

	items := make([]protocol.SoftwareInventoryItem, 0, len(subkeys))
	for _, subkey := range subkeys {
		if len(subkey) > 512 {
			continue
		}
		child, openErr := registry.OpenKey(registry.LOCAL_MACHINE, root+`\`+subkey, registry.QUERY_VALUE)
		if openErr != nil {
			continue
		}
		displayName := readStringValue(child, "DisplayName", 300)
		if displayName == "" {
			_ = child.Close()
			continue
		}
		if systemComponent, ok := readDwordValue(child, "SystemComponent"); ok && systemComponent == 1 {
			_ = child.Close()
			continue
		}
		parentName := readStringValue(child, "ParentKeyName", 200)
		if parentName != "" {
			_ = child.Close()
			continue
		}

		item := protocol.SoftwareInventoryItem{
			RegistryScope:   scope,
			RegistryKey:     subkey,
			DisplayName:     displayName,
			DisplayVersion:  readStringValue(child, "DisplayVersion", 120),
			Publisher:       readStringValue(child, "Publisher", 300),
			InstallDate:     readStringValue(child, "InstallDate", 32),
			InstallLocation: readStringValue(child, "InstallLocation", 1000),
		}
		if size, ok := readDwordValue(child, "EstimatedSize"); ok && size <= 1<<40 {
			item.EstimatedSizeKb = int64(size)
		}
		_ = child.Close()
		items = append(items, item)
	}
	return items, nil
}

func scanInstalledSoftware() ([]protocol.SoftwareInventoryItem, error) {
	items64, err := scanRoot(uninstallRoot64, "hklm64")
	if err != nil {
		return nil, err
	}
	items32, err := scanRoot(uninstallRoot32, "hklm32")
	if err != nil {
		return nil, err
	}
	items := make([]protocol.SoftwareInventoryItem, 0, len(items64)+len(items32))
	items = append(items, items64...)
	items = append(items, items32...)
	sort.Slice(items, func(i, j int) bool {
		left := strings.ToLower(items[i].DisplayName)
		right := strings.ToLower(items[j].DisplayName)
		if left != right {
			return left < right
		}
		if items[i].RegistryScope != items[j].RegistryScope {
			return items[i].RegistryScope < items[j].RegistryScope
		}
		return items[i].RegistryKey < items[j].RegistryKey
	})
	return items, nil
}

type registryEntry struct {
	DisplayName          string
	QuietUninstallString string
	UninstallString      string
	InstallLocation      string
	WindowsInstaller     bool
}

func readEntry(scope, keyName string) (registryEntry, bool, error) {
	if !uninstallKeyAllowed.MatchString(keyName) {
		return registryEntry{}, false, errors.New("invalid registry key")
	}
	root, err := uninstallRoot(scope)
	if err != nil {
		return registryEntry{}, false, err
	}
	child, openErr := registry.OpenKey(registry.LOCAL_MACHINE, root+`\`+keyName, registry.QUERY_VALUE)
	if openErr != nil {
		if errors.Is(openErr, registry.ErrNotExist) {
			return registryEntry{}, false, nil
		}
		return registryEntry{}, false, fmt.Errorf("open uninstall entry: %w", openErr)
	}
	defer child.Close()
	displayName := readStringValue(child, "DisplayName", 300)
	if displayName == "" {
		return registryEntry{}, false, nil
	}
	entry := registryEntry{
		DisplayName:          displayName,
		QuietUninstallString: readStringValue(child, "QuietUninstallString", 2000),
		UninstallString:      readStringValue(child, "UninstallString", 2000),
		InstallLocation:      readStringValue(child, "InstallLocation", 1000),
	}
	if value, ok := readDwordValue(child, "WindowsInstaller"); ok && value == 1 {
		entry.WindowsInstaller = true
	}
	return entry, true, nil
}

func realUninstall(
	ctx context.Context,
	msg protocol.SoftwareUninstallMessage,
	emit func(protocol.SoftwareUninstallStatusMessage),
) uninstallOutcome {
	if windows.GetCurrentProcessToken().IsElevated() == false {
		return uninstallOutcome{
			Status:  "failed",
			Stage:   "failed",
			Message: "Administrator rights are required to uninstall software; run the OpenRMMAgent service or an elevated shell.",
		}
	}
	entry, present, err := readEntry(msg.RegistryScope, msg.RegistryKey)
	if err != nil {
		return uninstallOutcome{Status: "failed", Stage: "failed", Message: err.Error()}
	}
	if !present {
		return uninstallOutcome{
			Status:  "succeeded",
			Stage:   "verified",
			Message: "Application was already removed from the registry.",
			Removed: true,
		}
	}

	productCode := ""
	if msiProductCodeExact.MatchString(msg.RegistryKey) {
		productCode = strings.ToUpper(msg.RegistryKey)
	} else if entry.WindowsInstaller {
		source := entry.QuietUninstallString
		if source == "" {
			source = entry.UninstallString
		}
		productCode = strings.ToUpper(productCodePattern.FindString(source))
	}

	var rebootRequired bool
	if productCode != "" {
		emit(protocol.SoftwareUninstallStatusMessage{
			Type:        "software_uninstall_status",
			OperationID: msg.OperationID,
			Status:      "running",
			Stage:       "uninstalling",
			Message:     "Running the Windows Installer uninstall for " + entry.DisplayName + ".",
		})
		reboot, runErr := runMsiUninstall(ctx, productCode)
		if runErr != nil {
			return uninstallOutcome{Status: "failed", Stage: "failed", Message: runErr.Error()}
		}
		rebootRequired = reboot
	} else {
		commandLine := entry.QuietUninstallString
		if commandLine == "" {
			commandLine = entry.UninstallString
		}
		if commandLine == "" {
			return uninstallOutcome{
				Status:  "failed",
				Stage:   "failed",
				Message: "No uninstall command is registered for this application.",
			}
		}
		emit(protocol.SoftwareUninstallStatusMessage{
			Type:        "software_uninstall_status",
			OperationID: msg.OperationID,
			Status:      "running",
			Stage:       "uninstalling",
			Message:     "Running the registered uninstaller for " + entry.DisplayName + ".",
		})
		var runErr error
		rebootRequired, runErr = runCommandLineUninstall(ctx, commandLine, entry.InstallLocation)
		if runErr != nil {
			return uninstallOutcome{Status: "failed", Stage: "failed", Message: runErr.Error()}
		}
	}

	emit(protocol.SoftwareUninstallStatusMessage{
		Type:        "software_uninstall_status",
		OperationID: msg.OperationID,
		Status:      "running",
		Stage:       "verifying",
		Message:     "Verifying the application was removed from the Windows registry.",
	})
	removed, verifyErr := verifyRemoved(ctx, func() (bool, error) {
		_, stillPresent, entryErr := readEntry(msg.RegistryScope, msg.RegistryKey)
		return stillPresent, entryErr
	})
	if verifyErr != nil {
		if errors.Is(verifyErr, context.Canceled) {
			return uninstallOutcome{Status: "failed", Stage: "failed", Message: "Uninstall canceled because the agent stopped.", RebootRequired: rebootRequired}
		}
		if errors.Is(verifyErr, context.DeadlineExceeded) {
			return uninstallOutcome{Status: "failed", Stage: "failed", Message: "Uninstall timed out while waiting for the uninstaller.", RebootRequired: rebootRequired}
		}
		return uninstallOutcome{Status: "verification_failed", Stage: "verification_failed", Message: "Could not verify removal: " + verifyErr.Error(), RebootRequired: rebootRequired}
	}
	if !removed {
		message := "Uninstaller exited successfully, but the application is still listed in the Windows registry."
		if rebootRequired {
			message = "Uninstaller requested a restart; the application is still listed until the endpoint restarts."
		}
		return uninstallOutcome{Status: "verification_failed", Stage: "verification_failed", Message: message, RebootRequired: rebootRequired}
	}
	message := "Uninstall completed and removal was verified."
	if rebootRequired {
		message = "Uninstall completed and removal was verified; restart required to finish cleanup."
	}
	return uninstallOutcome{
		Status:         "succeeded",
		Stage:          "verified",
		Message:        message,
		Removed:        true,
		RebootRequired: rebootRequired,
	}
}

func runMsiUninstall(parent context.Context, productCode string) (bool, error) {
	for attempt := 1; attempt <= 3; attempt++ {
		ctx, cancel := context.WithTimeout(parent, uninstallLimit)
		cmd := exec.CommandContext(ctx, "msiexec.exe", "/x", productCode, "/qn", "/norestart")
		executor.ConfigureBackgroundCommand(cmd)
		cmd.Cancel = func() error {
			if cmd.Process == nil {
				return nil
			}
			return executor.KillProcessTree(cmd.Process)
		}
		cmd.WaitDelay = 15 * time.Second
		var output bytes.Buffer
		cmd.Stdout = &limitedBuffer{buf: &output, limit: 16 * 1024}
		cmd.Stderr = &limitedBuffer{buf: &output, limit: 16 * 1024}
		err := cmd.Run()
		timedOut := errors.Is(ctx.Err(), context.DeadlineExceeded)
		cancel()
		if err != nil && timedOut {
			return false, errors.New("Windows Installer uninstall timed out")
		}
		code := 0
		if err != nil {
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) {
				code = exitErr.ExitCode()
			} else {
				return false, fmt.Errorf("run msiexec: %w", err)
			}
		}
		switch code {
		case 0, 1605:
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
		detail := strings.TrimSpace(output.String())
		if detail != "" {
			return false, fmt.Errorf("msiexec exited with code %d: %s", code, truncateText(detail, 400))
		}
		return false, fmt.Errorf("msiexec exited with code %d", code)
	}
	return false, errors.New("Windows Installer is busy (1618) after retries")
}

// expandEnvironment expands %VAR% references in a registry command line.
func expandEnvironment(value string) string {
	src, err := windows.UTF16PtrFromString(value)
	if err != nil {
		return value
	}
	buf := make([]uint16, 32768)
	n, err := windows.ExpandEnvironmentStrings(src, &buf[0], uint32(len(buf)))
	if err != nil || n == 0 || n > uint32(len(buf)) {
		return value
	}
	return windows.UTF16ToString(buf[:n-1])
}

// firstCommandToken returns argv[0] parsed with the standard Windows command
// line rules (CommandLineToArgvW).
func firstCommandToken(commandLine string) (string, bool) {
	ptr, err := windows.UTF16PtrFromString(commandLine)
	if err != nil {
		return "", false
	}
	var argc int32
	argv, err := windows.CommandLineToArgv(ptr, &argc)
	if err != nil || argc < 1 || argv == nil {
		return "", false
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(argv)))
	return windows.UTF16PtrToString((*uint16)(unsafe.Pointer(argv[0]))), true
}

// resolveDirectUninstaller returns the executable to launch directly when a
// registry UninstallString/QuietUninstallString is a plain executable command.
// Running cmd.exe via exec.Command re-escapes embedded quotes (producing
// \"C:\Program Files\...\" which cmd does not recognize), so direct CreateProcess
// with the original command line is both more reliable and avoids shell parsing.
func resolveDirectUninstaller(commandLine string) (string, bool) {
	if strings.ContainsAny(commandLine, "&|<>^\r\n\x00") {
		return "", false
	}
	token, ok := firstCommandToken(commandLine)
	if !ok {
		return "", false
	}
	token = strings.TrimSpace(token)
	if token == "" {
		return "", false
	}
	lower := strings.ToLower(token)
	if strings.HasSuffix(lower, ".bat") || strings.HasSuffix(lower, ".cmd") {
		return "", false
	}
	if filepath.IsAbs(token) {
		info, err := os.Stat(token)
		if err != nil || info.IsDir() {
			return "", false
		}
		return token, true
	}
	if strings.ContainsAny(token, `\/`) {
		return "", false
	}
	if resolved, err := exec.LookPath(token); err == nil {
		return resolved, true
	}
	return "", false
}

func buildUninstallCommand(ctx context.Context, commandLine string) *exec.Cmd {
	expanded := expandEnvironment(strings.TrimSpace(commandLine))
	var cmd *exec.Cmd
	if exe, ok := resolveDirectUninstaller(expanded); ok {
		cmd = exec.CommandContext(ctx, exe)
		cmd.Args = nil
		executor.ConfigureBackgroundCommand(cmd)
		cmd.SysProcAttr.CmdLine = expanded
		return cmd
	}
	comspec := os.Getenv("ComSpec")
	if strings.TrimSpace(comspec) == "" {
		comspec = "cmd.exe"
	}
	cmd = exec.CommandContext(ctx, comspec)
	cmd.Args = nil
	executor.ConfigureBackgroundCommand(cmd)
	// cmd.exe /s strips the first and last quote and preserves the rest, which
	// handles quoted executable paths with spaces and arguments verbatim.
	cmd.SysProcAttr.CmdLine = fmt.Sprintf(`"%s" /d /s /c "%s"`, cmd.Path, expanded)
	return cmd
}

func runCommandLineUninstall(parent context.Context, commandLine, installLocation string) (bool, error) {
	ctx, cancel := context.WithTimeout(parent, uninstallLimit)
	defer cancel()
	cmd := buildUninstallCommand(ctx, commandLine)
	if strings.TrimSpace(installLocation) != "" {
		if info, err := os.Stat(installLocation); err == nil && info.IsDir() {
			cmd.Dir = filepath.Clean(installLocation)
		}
	}
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		return executor.KillProcessTree(cmd.Process)
	}
	cmd.WaitDelay = 15 * time.Second
	var output bytes.Buffer
	cmd.Stdout = &limitedBuffer{buf: &output, limit: 16 * 1024}
	cmd.Stderr = &limitedBuffer{buf: &output, limit: 16 * 1024}
	err := cmd.Run()
	timedOut := errors.Is(ctx.Err(), context.DeadlineExceeded)
	canceled := errors.Is(ctx.Err(), context.Canceled)
	if canceled {
		return false, context.Canceled
	}
	if timedOut {
		return false, errors.New("uninstaller timed out")
	}
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			detail := strings.TrimSpace(output.String())
			code := exitErr.ExitCode()
			if code == 3010 || code == 1641 {
				return true, nil
			}
			if detail != "" {
				return false, fmt.Errorf("uninstaller exited with code %d: %s", code, truncateText(detail, 400))
			}
			return false, fmt.Errorf("uninstaller exited with code %d", code)
		}
		return false, fmt.Errorf("run uninstaller: %w", err)
	}
	return false, nil
}

type limitedBuffer struct {
	buf   *bytes.Buffer
	limit int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if b.buf.Len() < b.limit {
		remaining := b.limit - b.buf.Len()
		chunk := p
		if len(chunk) > remaining {
			chunk = chunk[:remaining]
		}
		_, _ = b.buf.Write(chunk)
	}
	return len(p), nil
}
