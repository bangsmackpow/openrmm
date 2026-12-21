// Package software implements desired-state application management on the
// agent: detect, download, verify, install/update, and report progress.
// Installation and update are the same reconcile path; a newer desired version
// is simply an update.
package software

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"builtnetworks.com/rmm/agent/internal/apps"
	"builtnetworks.com/rmm/agent/internal/protocol"
)

const (
	userAgent           = "rmm-agent/0.1.0"
	reconcileInterval   = 10 * time.Minute
	downloadTimeout     = 25 * time.Minute
	installTimeout      = 25 * time.Minute
	maxDownloadBytes    = 800 << 20
	progressStepPercent = 8
)

// Sender writes protocol frames to the gateway. durable=true requests buffering
// while disconnected (final states); progress frames are best-effort.
type Sender func(message any, durable bool)

type installResult struct {
	InstalledVersion string
	RebootRequired   bool
	Message          string
}

type Manager struct {
	send   Sender
	logger *slog.Logger
	client *http.Client

	mu             sync.Mutex
	desired        map[string]protocol.SoftwareApp
	reported       map[string]string
	attemptedUntil map[string]time.Time
	wake           chan struct{}
}

func New(sender Sender, logger *slog.Logger) *Manager {
	if logger == nil {
		logger = slog.Default()
	}
	if sender == nil {
		sender = func(any, bool) {}
	}
	return &Manager{
		send:           sender,
		logger:         logger.With("component", "software"),
		client:         &http.Client{},
		desired:        make(map[string]protocol.SoftwareApp),
		reported:       make(map[string]string),
		attemptedUntil: make(map[string]time.Time),
		wake:           make(chan struct{}, 1),
	}
}

// SetDesired replaces the desired application set and wakes the reconciler.
// It clears per-app reporting/cooldown state so a reconnect or operator deploy
// immediately reports current status and can retry failures.
func (m *Manager) SetDesired(list []protocol.SoftwareApp) {
	next := make(map[string]protocol.SoftwareApp, len(list))
	for _, app := range list {
		if strings.TrimSpace(app.AppID) == "" || strings.TrimSpace(app.Version) == "" || strings.TrimSpace(app.DownloadURL) == "" {
			continue
		}
		next[app.AppID] = app
	}

	m.mu.Lock()
	m.desired = next
	m.reported = make(map[string]string)
	m.attemptedUntil = make(map[string]time.Time)
	m.mu.Unlock()

	select {
	case m.wake <- struct{}{}:
	default:
	}
}

// Run reconciles on every desired-state update and periodically thereafter.
func (m *Manager) Run(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-m.wake:
		case <-time.After(reconcileInterval):
		}
		m.reconcile(ctx)
	}
}

func (m *Manager) snapshot() []protocol.SoftwareApp {
	m.mu.Lock()
	defer m.mu.Unlock()
	list := make([]protocol.SoftwareApp, 0, len(m.desired))
	for _, app := range m.desired {
		list = append(list, app)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].AppID < list[j].AppID })
	return list
}

func (m *Manager) currentDesired(app protocol.SoftwareApp) (protocol.SoftwareApp, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	current, ok := m.desired[app.AppID]
	if !ok {
		return protocol.SoftwareApp{}, false
	}
	if current.Version != app.Version || current.DownloadURL != app.DownloadURL {
		return protocol.SoftwareApp{}, false
	}
	return current, true
}

func (m *Manager) reconcile(ctx context.Context) {
	for _, app := range m.snapshot() {
		if ctx.Err() != nil {
			return
		}
		m.reconcileApp(ctx, app)
	}
}

func (m *Manager) reconcileApp(ctx context.Context, app protocol.SoftwareApp) {
	installed, found, err := detectInstalled(app)
	if err != nil {
		m.emitFinalOnce(app, "failed", "", "Detect installed version: "+err.Error())
		return
	}

	if found && compareVersions(installed, app.Version) >= 0 {
		m.emitFinalOnce(app, "installed", installed, "")
		return
	}

	if _, ok := m.currentDesired(app); !ok {
		return
	}

	attemptKey := app.AppID + "@" + app.Version
	m.mu.Lock()
	until, cooling := m.attemptedUntil[attemptKey]
	m.mu.Unlock()
	if cooling && time.Now().Before(until) {
		return
	}

	if err := ensureInstallerPrivileges(); err != nil {
		m.emitFinalOnce(app, "failed", installed, err.Error())
		m.mu.Lock()
		m.attemptedUntil[attemptKey] = time.Now().Add(reconcileInterval)
		m.mu.Unlock()
		return
	}

	label := "installer"
	if found {
		label = "update"
	}
	m.logger.Info("starting software "+label, "appId", app.AppID, "installed", installed, "target", app.Version)
	m.emit(app, "downloading", installed, intPointer(0), "Downloading installer…", false)

	result, installErr := m.install(ctx, app)
	if installErr != nil {
		m.logger.Warn("software install failed", "appId", app.AppID, "target", app.Version, "error", installErr)
		m.emitFinalOnce(app, "failed", installed, installErr.Error())
		m.mu.Lock()
		m.attemptedUntil[attemptKey] = time.Now().Add(reconcileInterval)
		m.mu.Unlock()
		return
	}

	if result.RebootRequired {
		m.logger.Info("software installed; reboot required", "appId", app.AppID, "installed", result.InstalledVersion)
		m.emitFinalOnce(app, "reboot_required", result.InstalledVersion, result.Message)
		return
	}
	m.logger.Info("software installed", "appId", app.AppID, "installed", result.InstalledVersion, "target", app.Version)
	m.emitFinalOnce(app, "installed", result.InstalledVersion, result.Message)
}

// emitFinalOnce avoids rebroadcasting an unchanged terminal state on every
// periodic reconcile. SetDesired clears the cache.
func (m *Manager) emitFinalOnce(app protocol.SoftwareApp, phase string, installed string, message string) {
	key := phase + "|" + installed + "|" + app.Version + "|" + message
	m.mu.Lock()
	if m.reported[app.AppID] == key {
		m.mu.Unlock()
		return
	}
	m.reported[app.AppID] = key
	m.mu.Unlock()
	m.emit(app, phase, installed, nil, message, true)
}

func (m *Manager) emit(app protocol.SoftwareApp, phase string, installed string, progress *int, message string, durable bool) {
	msg := protocol.SoftwareStatusMessage{
		Type:             "software_status",
		AppID:            app.AppID,
		TargetVersion:    app.Version,
		Phase:            phase,
		InstalledVersion: installed,
		Message:          message,
	}
	if progress != nil {
		msg.Progress = *progress
	}
	m.send(msg, durable)
}

func (m *Manager) install(ctx context.Context, app protocol.SoftwareApp) (installResult, error) {
	downloadURL, err := validateDownloadURL(app.DownloadURL)
	if err != nil {
		return installResult{}, err
	}

	tmpDir, err := os.MkdirTemp("", "openrmm-software-*")
	if err != nil {
		return installResult{}, fmt.Errorf("create temp directory: %w", err)
	}
	defer func() { _ = os.RemoveAll(tmpDir) }()

	extension := ".bin"
	switch app.InstallerType {
	case "msi":
		extension = ".msi"
	case "exe":
		extension = ".exe"
	case "zip":
		extension = ".zip"
	default:
		return installResult{}, fmt.Errorf("unsupported installer type %q", app.InstallerType)
	}
	installerPath := filepath.Join(tmpDir, "installer"+extension)

	digest, err := m.download(ctx, app, downloadURL.String(), installerPath)
	if err != nil {
		return installResult{}, err
	}

	m.emit(app, "verifying", "", nil, "Verifying installer…", false)
	hasSHA := strings.TrimSpace(app.SHA256) != ""
	hasSigner := strings.TrimSpace(app.SignerContains) != ""
	if !hasSHA && !hasSigner {
		return installResult{}, errors.New("refusing to install: manifest has no SHA-256 or signer requirement")
	}
	if hasSHA {
		expected := strings.ToLower(strings.TrimSpace(app.SHA256))
		if len(expected) != 64 {
			return installResult{}, errors.New("manifest SHA-256 is malformed")
		}
		if digest != expected {
			return installResult{}, fmt.Errorf("SHA-256 mismatch: expected %s, downloaded %s", expected, digest)
		}
	}
	if (app.InstallerType == "msi" || app.InstallerType == "exe") && hasSigner {
		if err := verifyAuthenticode(installerPath, app.SignerContains); err != nil {
			return installResult{}, fmt.Errorf("signature verification failed: %w", err)
		}
	}

	if _, ok := m.currentDesired(app); !ok {
		return installResult{}, errors.New("desired state changed before installation")
	}

	m.emit(app, "installing", "", nil, "Installing…", false)
	var rebootRequired bool
	switch app.InstallerType {
	case "msi":
		rebootRequired, err = installMSI(ctx, installerPath, app.InstallArgs)
	case "exe":
		rebootRequired, err = installEXE(ctx, installerPath, app.InstallArgs)
	case "zip":
		err = installZip(installerPath, app)
		if err == nil {
			removed, pruneErr := apps.PruneInstalledVersions(app.AppID)
			if pruneErr != nil {
				m.logger.Warn("could not prune old app versions", "appId", app.AppID, "error", pruneErr)
			} else if len(removed) > 0 {
				m.logger.Info("pruned old app versions", "appId", app.AppID, "removed", len(removed))
			}
		}
	}
	if err != nil {
		return installResult{}, err
	}

	detected, found, detectErr := detectInstalled(app)
	if detectErr != nil {
		return installResult{}, fmt.Errorf("verify installed version: %w", detectErr)
	}
	// Some EXE bootstrappers exit before their installer finishes writing the
	// uninstall registry entry; poll briefly unless a reboot is required.
	if !rebootRequired && (!found || compareVersions(detected, app.Version) < 0) {
		deadline := time.Now().Add(30 * time.Second)
		for (!found || compareVersions(detected, app.Version) < 0) && time.Now().Before(deadline) && ctx.Err() == nil {
			select {
			case <-ctx.Done():
			case <-time.After(time.Second):
				detected, found, detectErr = detectInstalled(app)
				if detectErr != nil {
					return installResult{}, fmt.Errorf("verify installed version: %w", detectErr)
				}
			}
		}
	}
	if !found {
		if rebootRequired {
			return installResult{
				InstalledVersion: "",
				RebootRequired:   true,
				Message:          "Installer requested a reboot; the new version is not detectable until Windows restarts.",
			}, nil
		}
		return installResult{}, errors.New("installer finished successfully but the application was not detected")
	}
	if compareVersions(detected, app.Version) < 0 {
		if rebootRequired {
			return installResult{
				InstalledVersion: detected,
				RebootRequired:   true,
				Message:          fmt.Sprintf("Installer requested a reboot; detected v%s before restart (target v%s).", detected, app.Version),
			}, nil
		}
		return installResult{}, fmt.Errorf("installer completed but detected version v%s is older than target v%s", detected, app.Version)
	}

	message := ""
	if rebootRequired {
		message = "Installed; reboot required to finish."
	}
	return installResult{InstalledVersion: detected, RebootRequired: rebootRequired, Message: message}, nil
}

func (m *Manager) download(ctx context.Context, app protocol.SoftwareApp, rawURL string, destination string) (string, error) {
	downloadCtx, cancel := context.WithTimeout(ctx, downloadTimeout)
	defer cancel()

	request, err := http.NewRequestWithContext(downloadCtx, http.MethodGet, rawURL, nil)
	if err != nil {
		return "", fmt.Errorf("build download request: %w", err)
	}
	request.Header.Set("User-Agent", userAgent)
	response, err := m.client.Do(request)
	if err != nil {
		return "", fmt.Errorf("download failed: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return "", fmt.Errorf("download returned HTTP %d", response.StatusCode)
	}
	if response.ContentLength > maxDownloadBytes {
		return "", fmt.Errorf("installer is too large (%d bytes)", response.ContentLength)
	}

	file, err := os.Create(destination)
	if err != nil {
		return "", fmt.Errorf("create installer file: %w", err)
	}
	hasher := sha256.New()
	buffer := make([]byte, 64*1024)
	var written int64
	lastPercent := -progressStepPercent
	for {
		read, readErr := response.Body.Read(buffer)
		if read > 0 {
			written += int64(read)
			if written > maxDownloadBytes {
				_ = file.Close()
				return "", fmt.Errorf("installer exceeds the %d MiB limit", maxDownloadBytes>>20)
			}
			if _, err := hasher.Write(buffer[:read]); err != nil {
				_ = file.Close()
				return "", err
			}
			if _, err := file.Write(buffer[:read]); err != nil {
				_ = file.Close()
				return "", fmt.Errorf("write installer: %w", err)
			}
			if response.ContentLength > 0 {
				percent := int(written * 100 / response.ContentLength)
				if percent >= 100 {
					percent = 100
				}
				if percent >= lastPercent+progressStepPercent || percent == 100 {
					lastPercent = percent
					m.emit(app, "downloading", "", intPointer(percent), fmt.Sprintf("Downloading installer… %d%%", percent), false)
				}
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			_ = file.Close()
			return "", fmt.Errorf("download interrupted: %w", readErr)
		}
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return "", err
	}
	if err := file.Close(); err != nil {
		return "", err
	}
	return hex.EncodeToString(hasher.Sum(nil)), nil
}

func validateDownloadURL(raw string) (*url.URL, error) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return nil, fmt.Errorf("invalid download URL: %w", err)
	}
	if parsed.Host == "" {
		return nil, errors.New("download URL has no host")
	}
	host := strings.ToLower(parsed.Hostname())
	isLocal := host == "localhost" || host == "127.0.0.1" || host == "::1"
	if parsed.Scheme != "https" && !(parsed.Scheme == "http" && isLocal) {
		return nil, fmt.Errorf("refusing non-HTTPS download URL %q", raw)
	}
	return parsed, nil
}

func detectInstalled(app protocol.SoftwareApp) (string, bool, error) {
	if strings.TrimSpace(app.DetectionNameContains) != "" {
		return detectInstalledContaining(app.DetectionNameContains)
	}
	switch app.InstallerType {
	case "zip":
		pointer, err := apps.ReadPointer(app.AppID)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return "", false, nil
			}
			return "", false, err
		}
		return pointer.Version, true, nil
	case "msi":
		if strings.TrimSpace(app.DetectionPattern) == "" {
			return "", false, errors.New("MSI manifest is missing detectionPattern")
		}
		return detectInstalledMSI(app.DetectionPattern)
	case "exe":
		return "", false, errors.New("EXE manifest is missing detectionNameContains")
	default:
		return "", false, fmt.Errorf("unsupported installer type %q", app.InstallerType)
	}
}

// installZip extracts the archive into a versioned directory and atomically
// activates it through the app pointer.
func installZip(archivePath string, app protocol.SoftwareApp) error {
	executable := strings.TrimSpace(app.Executable)
	if executable == "" {
		return errors.New("zip manifest is missing executable")
	}
	versionDir := apps.VersionDir(app.AppID, app.Version)
	if err := os.MkdirAll(filepath.Dir(versionDir), 0o755); err != nil {
		return fmt.Errorf("create app directory: %w", err)
	}

	// If the same version was extracted previously, just activate it.
	existingExe := filepath.Join(versionDir, filepath.FromSlash(executable))
	if info, err := os.Stat(existingExe); err == nil && !info.IsDir() {
		if signerContains := strings.TrimSpace(app.SignerContains); signerContains != "" {
			if err := verifyAuthenticode(existingExe, signerContains); err != nil {
				return fmt.Errorf("signature verification failed for existing %s: %w", executable, err)
			}
		}
		return apps.WritePointer(apps.Pointer{AppID: app.AppID, Version: app.Version, Path: existingExe})
	}

	staging, err := os.MkdirTemp(filepath.Dir(versionDir), ".staging-*")
	if err != nil {
		return fmt.Errorf("create staging directory: %w", err)
	}
	defer func() { _ = os.RemoveAll(staging) }()

	if err := extractZip(archivePath, staging); err != nil {
		return fmt.Errorf("extract archive: %w", err)
	}
	stagedExe := filepath.Join(staging, filepath.FromSlash(executable))
	if info, err := os.Stat(stagedExe); err != nil || info.IsDir() {
		return fmt.Errorf("archive does not contain %s", executable)
	}
	if signerContains := strings.TrimSpace(app.SignerContains); signerContains != "" {
		if err := verifyAuthenticode(stagedExe, signerContains); err != nil {
			return fmt.Errorf("signature verification failed for %s: %w", executable, err)
		}
	}

	// A leftover partial directory at this version is removed before activation.
	if _, err := os.Stat(versionDir); err == nil {
		if err := os.RemoveAll(versionDir); err != nil {
			return fmt.Errorf("replace existing version directory: %w", err)
		}
	}
	if err := os.Rename(staging, versionDir); err != nil {
		return fmt.Errorf("activate extracted version: %w", err)
	}
	finalExe := filepath.Join(versionDir, filepath.FromSlash(executable))
	if err := apps.WritePointer(apps.Pointer{AppID: app.AppID, Version: app.Version, Path: finalExe}); err != nil {
		return fmt.Errorf("activate app pointer: %w", err)
	}
	return nil
}

func extractZip(archivePath, destination string) error {
	reader, err := zip.OpenReader(archivePath)
	if err != nil {
		return err
	}
	defer reader.Close()

	cleanDestination := filepath.Clean(destination) + string(os.PathSeparator)
	for _, entry := range reader.File {
		if entry.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("archive contains unsupported symlink %q", entry.Name)
		}
		target := filepath.Join(destination, filepath.FromSlash(entry.Name))
		if !strings.HasPrefix(filepath.Clean(target)+string(os.PathSeparator), cleanDestination) && filepath.Clean(target) != filepath.Clean(destination) {
			return fmt.Errorf("archive entry escapes destination: %q", entry.Name)
		}
		if entry.FileInfo().IsDir() {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		source, err := entry.Open()
		if err != nil {
			return err
		}
		mode := entry.Mode().Perm()
		if mode == 0 {
			mode = 0o644
		}
		output, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
		if err != nil {
			_ = source.Close()
			return err
		}
		_, copyErr := io.Copy(output, source)
		closeErr := output.Close()
		_ = source.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
	}
	return nil
}

func compareVersions(left, right string) int {
	a := versionSegments(left)
	b := versionSegments(right)
	length := len(a)
	if len(b) > length {
		length = len(b)
	}
	for index := 0; index < length; index++ {
		av, bv := 0, 0
		if index < len(a) {
			av = a[index]
		}
		if index < len(b) {
			bv = b[index]
		}
		if av != bv {
			if av < bv {
				return -1
			}
			return 1
		}
	}
	return 0
}

func versionSegments(version string) []int {
	core := strings.TrimSpace(version)
	core = strings.TrimPrefix(strings.TrimPrefix(core, "v"), "V")
	if cut := strings.IndexAny(core, "-+ "); cut >= 0 {
		core = core[:cut]
	}
	parts := strings.Split(core, ".")
	segments := make([]int, 0, len(parts))
	for _, part := range parts {
		value := 0
		for _, char := range part {
			if char < '0' || char > '9' {
				break
			}
			value = value*10 + int(char-'0')
		}
		segments = append(segments, value)
	}
	return segments
}

func intPointer(value int) *int {
	return &value
}
