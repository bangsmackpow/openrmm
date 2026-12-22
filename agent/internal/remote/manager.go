// Package remote manages on-demand GoVNC server sessions requested from the
// portal. A server process is never started unless an authenticated session
// request arrives over the agent control socket; it is killed on session end
// or expiry.
package remote

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"builtnetworks.com/rmm/agent/internal/protocol"
	"builtnetworks.com/rmm/agent/internal/signing"
	"builtnetworks.com/rmm/agent/internal/state"
)

const sasEventName = `Global\OpenRMM-GoVNC-SAS`

const (
	manifestTimeout    = 20 * time.Second
	binaryTimeout      = 60 * time.Second
	fingerprintTimeout = 15 * time.Second
	maxServerBytes     = 64 * 1024 * 1024
	maxSessionSecond   = 3600
	statusStarted      = "started"
	statusFailed       = "failed"
)

var sha256Pattern = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)

type govncArtifact struct {
	File   string `json:"file"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

type govncPlatformArtifacts struct {
	Client govncArtifact `json:"client"`
	Server govncArtifact `json:"server"`
}

type govncManifest struct {
	Version   string                            `json:"version"`
	Signature string                            `json:"signature"`
	Schema    int                               `json:"schema"`
	Server    govncArtifact                     `json:"server"`
	Client    govncArtifact                     `json:"client"`
	Platforms map[string]govncPlatformArtifacts `json:"platforms"`
}

type Manager struct {
	identity    state.Identity
	stateDir    string
	serviceMode bool
	logger      *slog.Logger
	client      *http.Client
	onStatus    func(status, sessionID, message, fingerprint string)

	mu       sync.Mutex
	active   context.CancelFunc
	activeID string
}

func New(
	identity state.Identity,
	stateDir string,
	serviceMode bool,
	logger *slog.Logger,
	onStatus func(status, sessionID, message, fingerprint string),
) *Manager {
	if logger == nil {
		logger = slog.Default()
	}
	return &Manager{
		identity:    identity,
		stateDir:    stateDir,
		serviceMode: serviceMode,
		logger:      logger.With("component", "remote"),
		client:      &http.Client{Timeout: 30 * time.Second},
		onStatus:    onStatus,
	}
}

// Start launches (or replaces) the on-demand VNC server for one session.
func (m *Manager) Start(parent context.Context, session protocol.RemoteSessionStart) {
	if strings.TrimSpace(session.ID) == "" || strings.TrimSpace(session.RelayURL) == "" || strings.TrimSpace(session.Token) == "" {
		m.logger.Warn("ignoring incomplete remote session request")
		return
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, session.ExpiresAt)
	if err != nil {
		expiresAt, err = time.Parse(time.RFC3339, session.ExpiresAt)
	}
	if err != nil {
		m.logger.Warn("remote session has invalid expiry", "sessionId", session.ID, "error", err)
		if m.onStatus != nil {
			m.onStatus(statusFailed, session.ID, "Invalid remote session expiry.", "")
		}
		return
	}
	remaining := time.Until(expiresAt)
	if remaining <= 0 {
		m.logger.Warn("ignoring expired remote session request", "sessionId", session.ID)
		if m.onStatus != nil {
			m.onStatus(statusFailed, session.ID, "Remote session request had already expired.", "")
		}
		return
	}
	if remaining > maxSessionSecond*time.Second {
		remaining = maxSessionSecond * time.Second
	}

	m.mu.Lock()
	if m.active != nil {
		m.active()
	}
	ctx, cancel := context.WithCancel(parent)
	m.active = cancel
	m.activeID = session.ID
	m.mu.Unlock()

	go m.run(ctx, session, remaining)
}

func (m *Manager) finish(sessionID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.activeID == sessionID {
		m.active = nil
		m.activeID = ""
	}
}

func (m *Manager) run(ctx context.Context, session protocol.RemoteSessionStart, lifetime time.Duration) {
	defer m.finish(session.ID)
	logger := m.logger.With("sessionId", session.ID)
	logger.Info("starting on-demand remote VNC server", "lifetime", lifetime.Round(time.Second))

	serverPath, err := m.ensureServerBinary(ctx)
	if err != nil {
		logger.Warn("remote VNC server download failed", "error", err)
		if m.onStatus != nil {
			m.onStatus(statusFailed, session.ID, truncate(err.Error(), 300), "")
		}
		return
	}

	maxSeconds := int(lifetime.Round(time.Second).Seconds()) + 2
	if maxSeconds < 5 {
		maxSeconds = 5
	}
	// Give GoVNC an explicit log path the agent can read even when the server
	// runs in another user session, so an early exit can be explained to the
	// operator. On Unix the session user writes into a private runtime
	// directory which is archived into <state-dir>/remote/logs afterwards.
	var logPath, fingerprintPath, runtimeDir string
	if runtime.GOOS == "windows" {
		logDir := filepath.Join(m.stateDir, "remote", "logs")
		logPath = filepath.Join(logDir, sessionLogName(session.ID))
		fingerprintPath = logPath + ".fingerprint"
		_ = os.MkdirAll(logDir, 0o700)
		_ = os.Remove(logPath)
		_ = os.Remove(fingerprintPath)
		m.pruneLogs(logDir, 30)
	} else {
		runtimeDir, err = createRemoteRuntimeDir(session.ID)
		if err != nil {
			logger.Warn("remote session runtime directory setup failed", "error", err)
			if m.onStatus != nil {
				m.onStatus(statusFailed, session.ID, truncate(err.Error(), 300), "")
			}
			return
		}
		logPath = filepath.Join(runtimeDir, sessionLogName(session.ID))
		fingerprintPath = logPath + ".fingerprint"
		_ = os.Remove(logPath)
		_ = os.Remove(fingerprintPath)
		defer func() {
			m.archiveSessionLog(logPath, session.ID)
			_ = os.RemoveAll(runtimeDir)
		}()
	}

	env := []string{
		"GOVNC_RELAY_URL=" + session.RelayURL,
		"GOVNC_RELAY_AUTH=" + session.Token,
		"GOVNC_SESSION_ID=" + session.ID,
		"GOVNC_MAX_SECONDS=" + fmt.Sprintf("%d", maxSeconds),
		"GOVNC_LOG=" + logPath,
		"GOVNC_TLS_FINGERPRINT_FILE=" + fingerprintPath,
		"GOVNC_SAS_EVENT=" + sasEventName,
	}
	// Keep the SYSTEM Session-0 SAS bridge alive for the lifetime of this
	// session so Ctrl+Alt+Del reaches the logon/lock screen.
	releaseSAS := AcquireSASListener(logger)
	defer releaseSAS()
	workDir := m.launchWorkDir()
	handle, err := launchProcess(serverPath, env, workDir, m.serviceMode, runtimeDir)
	if err != nil {
		logger.Warn("failed to launch remote VNC server", "error", err)
		if m.onStatus != nil {
			m.onStatus(statusFailed, session.ID, truncate(err.Error(), 300), "")
		}
		return
	}
	logger.Info("remote VNC server process launched", "pid", handle.pid())
	fingerprint, ok := waitForFingerprint(ctx, fingerprintPath, handle.done(), fingerprintTimeout)
	started := false
	select {
	case <-handle.done():
		// The process exited early; the main select below records its reason.
	default:
		if !ok && ctx.Err() == nil {
			_ = handle.kill()
			_ = handle.wait()
			logger.Warn("remote VNC server did not generate a TLS fingerprint")
			if m.onStatus != nil {
				m.onStatus(statusFailed, session.ID, "GoVNC server did not generate a TLS certificate for this session.", "")
			}
		}
	}
	if ok && ctx.Err() == nil {
		started = true
		if m.onStatus != nil {
			m.onStatus(statusStarted, session.ID, "", fingerprint)
		}
	}

	timeout := time.NewTimer(lifetime)
	defer timeout.Stop()
	select {
	case <-ctx.Done():
		logger.Info("stopping remote VNC server (agent shutting down or replaced)")
		_ = handle.kill()
		_ = handle.wait()
	case <-timeout.C:
		logger.Info("remote session lifetime elapsed; killing VNC server")
		_ = handle.kill()
		_ = handle.wait()
	case <-handle.done():
		logger.Info("remote VNC server exited", "error", handle.waitErr)
		// With the macOS LaunchServices launcher, `open -W` may return a zero
		// status even when the app exited before generating a fingerprint.
		// Report early exits using the fatal line from the server log too.
		if ctx.Err() == nil && m.onStatus != nil && (!started || handle.waitErr != nil) {
			reason := remoteFailureReason(logPath, handle.waitErr)
			logger.Warn("remote VNC server failed", "reason", reason)
			m.onStatus(statusFailed, session.ID, truncate(reason, 300), "")
		}
	}
}

func waitForFingerprint(ctx context.Context, path string, done <-chan struct{}, timeout time.Duration) (string, bool) {
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	ticker := time.NewTicker(50 * time.Millisecond)
	defer ticker.Stop()
	for {
		if data, err := os.ReadFile(path); err == nil {
			value := strings.ToLower(strings.TrimSpace(string(data)))
			if sha256Pattern.MatchString(value) {
				return value, true
			}
		}
		select {
		case <-ctx.Done():
			return "", false
		case <-done:
			return "", false
		case <-deadline.C:
			return "", false
		case <-ticker.C:
		}
	}
}

// pruneLogs keeps the newest keep files in dir and removes older session logs.
func (m *Manager) pruneLogs(dir string, keep int) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	type logFile struct {
		name    string
		modTime time.Time
	}
	files := make([]logFile, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(strings.ToLower(entry.Name()), ".log") {
			continue
		}
		info, infoErr := entry.Info()
		if infoErr != nil {
			continue
		}
		files = append(files, logFile{name: entry.Name(), modTime: info.ModTime()})
	}
	if len(files) <= keep {
		return
	}
	sort.Slice(files, func(i, j int) bool { return files[i].modTime.Before(files[j].modTime) })
	for _, file := range files[:len(files)-keep] {
		_ = os.Remove(filepath.Join(dir, file.name))
	}
}

var sessionIDPattern = regexp.MustCompile(`[^A-Za-z0-9_.-]`)

func sessionLogName(sessionID string) string {
	name := sessionIDPattern.ReplaceAllString(sessionID, "_")
	if name == "" {
		name = "session"
	}
	return name + ".log"
}

// remoteFailureReason combines the process exit status with the first "fatal:"
// line GoVNCServer wrote to its log (for example a screen-capture failure).
func remoteFailureReason(logPath string, waitErr error) string {
	base := "GoVNCServer exited"
	if waitErr != nil {
		base += " (" + waitErr.Error() + ")"
	}
	data, err := os.ReadFile(logPath)
	if err != nil {
		return base
	}
	lines := strings.Split(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n")
	for idx := len(lines) - 1; idx >= 0; idx-- {
		line := strings.TrimSpace(lines[idx])
		if pos := strings.Index(line, " fatal: "); pos >= 0 {
			detail := strings.TrimSpace(line[pos+len(" fatal: "):])
			if detail != "" {
				return base + ": " + detail
			}
		}
	}
	return base
}

func (m *Manager) launchWorkDir() string {
	if m.serviceMode {
		if exe, err := os.Executable(); err == nil {
			return filepath.Dir(exe)
		}
	}
	return filepath.Join(m.stateDir, "remote")
}

func (m *Manager) ensureServerBinary(ctx context.Context) (string, error) {
	manifest, err := m.fetchManifest(ctx)
	if err != nil {
		return "", err
	}
	sha := strings.ToLower(strings.TrimSpace(manifest.Server.SHA256))
	if !sha256Pattern.MatchString(sha) {
		return "", errors.New("remote manifest has an invalid server sha256")
	}
	if manifest.Server.Size <= 0 || manifest.Server.Size > maxServerBytes {
		return "", errors.New("remote manifest has an invalid server size")
	}
	if path, handled, platformErr := platformEnsureServer(ctx, m, manifest, sha); handled {
		return path, platformErr
	}
	remoteFile := safeServerArtifactName(manifest.Server.File)
	localName := serverBinaryName()

	dirs := make([]string, 0, 3)
	if runtime.GOOS == "windows" && m.serviceMode {
		if exe, err := os.Executable(); err == nil {
			dirs = append(dirs, filepath.Dir(exe))
		}
	}
	dirs = append(dirs, platformServerDirs(m.stateDir)...)

	var lastErr error
	for _, dir := range dirs {
		target := filepath.Join(dir, localName)
		if matchesHash(target, sha) {
			if runtime.GOOS != "windows" {
				_ = os.Chmod(target, 0o755)
			}
			return target, nil
		}
		if err := os.MkdirAll(dir, 0o755); err != nil {
			lastErr = err
			continue
		}
		if err := m.downloadBinary(ctx, remoteFile, sha, manifest.Server.Size, target); err != nil {
			lastErr = err
			continue
		}
		if runtime.GOOS != "windows" {
			if err := os.Chmod(target, 0o755); err != nil {
				lastErr = err
				continue
			}
		}
		return target, nil
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("could not stage %s", localName)
	}
	return "", lastErr
}

func serverBinaryName() string {
	if runtime.GOOS == "windows" {
		return "GoVNCServer.exe"
	}
	return "govnc-server"
}

func safeServerArtifactName(raw string) string {
	file := path.Base(strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/"))
	if file == "" || file == "." || file == "/" || strings.Contains(file, "..") {
		return serverBinaryName()
	}
	return file
}

func matchesHash(path, expected string) bool {
	file, err := os.Open(path)
	if err != nil {
		return false
	}
	defer file.Close()
	hasher := sha256.New()
	if _, err := io.Copy(hasher, file); err != nil {
		return false
	}
	return hex.EncodeToString(hasher.Sum(nil)) == expected
}

func (m *Manager) fetchManifest(ctx context.Context) (govncManifest, error) {
	body, status, err := m.fetchManifestBody(ctx, "/govnc/manifest-v2.json")
	if err != nil {
		return govncManifest{}, err
	}
	if status == http.StatusOK {
		return parseGovncManifestV2(body, runtime.GOOS+"-"+runtime.GOARCH, signing.Verify)
	}
	if status != http.StatusNotFound {
		return govncManifest{}, fmt.Errorf("fetch govnc manifest-v2: HTTP %d", status)
	}
	if runtime.GOOS != "windows" {
		return govncManifest{}, errors.New("govnc platform manifest-v2 is not published yet for this server")
	}

	// Legacy fallback for Workers that only serve the v1 Windows manifest.
	body, status, err = m.fetchManifestBody(ctx, "/govnc/manifest.json")
	if err != nil {
		return govncManifest{}, err
	}
	if status != http.StatusOK {
		return govncManifest{}, fmt.Errorf("fetch govnc manifest: HTTP %d", status)
	}
	return parseGovncManifestV1(body)
}

func (m *Manager) fetchManifestBody(ctx context.Context, path string) ([]byte, int, error) {
	runCtx, cancel := context.WithTimeout(ctx, manifestTimeout)
	defer cancel()
	targetURL := strings.TrimRight(m.identity.Server, "/") + path + "?ts=" + fmt.Sprintf("%d", time.Now().UnixNano())
	request, err := http.NewRequestWithContext(runCtx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, 0, err
	}
	request.Header.Set("User-Agent", "rmm-agent/remote")
	request.Header.Set("Cache-Control", "no-cache")
	response, err := m.client.Do(request)
	if err != nil {
		return nil, 0, fmt.Errorf("fetch govnc manifest: %w", err)
	}
	defer response.Body.Close()
	body, readErr := io.ReadAll(io.LimitReader(response.Body, 64*1024))
	if readErr != nil {
		return nil, response.StatusCode, readErr
	}
	return body, response.StatusCode, nil
}

func parseGovncManifestV1(body []byte) (govncManifest, error) {
	var manifest govncManifest
	if err := json.Unmarshal(body, &manifest); err != nil {
		return govncManifest{}, fmt.Errorf("parse govnc manifest: %w", err)
	}
	payload := signing.GovncManifestPayload(
		strings.TrimSpace(manifest.Version),
		strings.TrimSpace(manifest.Server.File),
		strings.ToLower(strings.TrimSpace(manifest.Server.SHA256)),
		manifest.Server.Size,
	)
	if err := signing.Verify(payload, manifest.Signature); err != nil {
		return govncManifest{}, fmt.Errorf("verify govnc manifest signature: %w", err)
	}
	manifest.Schema = 1
	return manifest, nil
}

func parseGovncManifestV2(
	body []byte,
	platform string,
	verify func([]byte, string) error,
) (govncManifest, error) {
	var manifest govncManifest
	if err := json.Unmarshal(body, &manifest); err != nil {
		return govncManifest{}, fmt.Errorf("parse govnc manifest-v2: %w", err)
	}
	if manifest.Schema != 2 {
		return govncManifest{}, fmt.Errorf("unsupported govnc manifest schema %d", manifest.Schema)
	}
	if len(manifest.Platforms) == 0 {
		return govncManifest{}, errors.New("govnc manifest-v2 has no platform artifacts")
	}
	platformList := make([]signing.GovncPlatform, 0, len(manifest.Platforms))
	for name, artifacts := range manifest.Platforms {
		platformList = append(platformList, signing.GovncPlatform{
			Name: name,
			Client: signing.GovncArtifact{
				File:   strings.TrimSpace(artifacts.Client.File),
				SHA256: strings.ToLower(strings.TrimSpace(artifacts.Client.SHA256)),
				Size:   artifacts.Client.Size,
			},
			Server: signing.GovncArtifact{
				File:   strings.TrimSpace(artifacts.Server.File),
				SHA256: strings.ToLower(strings.TrimSpace(artifacts.Server.SHA256)),
				Size:   artifacts.Server.Size,
			},
		})
	}
	payload := signing.GovncManifestV2Payload(strings.TrimSpace(manifest.Version), platformList)
	if err := verify(payload, manifest.Signature); err != nil {
		return govncManifest{}, fmt.Errorf("verify govnc manifest-v2 signature: %w", err)
	}
	selected, ok := manifest.Platforms[platform]
	if !ok {
		return govncManifest{}, fmt.Errorf("govnc manifest-v2 has no server for %s", platform)
	}
	manifest.Client = selected.Client
	manifest.Server = selected.Server
	return manifest, nil
}

func (m *Manager) downloadBinary(ctx context.Context, remoteFile, sha string, size int64, target string) error {
	runCtx, cancel := context.WithTimeout(ctx, binaryTimeout)
	defer cancel()
	targetURL := strings.TrimRight(m.identity.Server, "/") + "/govnc/" + url.PathEscape(remoteFile) + "?sha256=" + sha
	request, err := http.NewRequestWithContext(runCtx, http.MethodGet, targetURL, nil)
	if err != nil {
		return err
	}
	request.Header.Set("User-Agent", "rmm-agent/remote")
	request.Header.Set("Cache-Control", "no-cache")
	response, err := m.client.Do(request)
	if err != nil {
		return fmt.Errorf("download %s: %w", remoteFile, err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("download %s: HTTP %d", remoteFile, response.StatusCode)
	}
	tempPath := target + ".part"
	file, err := os.OpenFile(tempPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o700)
	if err != nil {
		return err
	}
	hasher := sha256.New()
	written, copyErr := io.Copy(io.MultiWriter(file, hasher), io.LimitReader(response.Body, maxServerBytes+1))
	closeErr := file.Close()
	if copyErr != nil {
		_ = os.Remove(tempPath)
		return copyErr
	}
	if closeErr != nil {
		_ = os.Remove(tempPath)
		return closeErr
	}
	if written > maxServerBytes || (size > 0 && written != size) {
		_ = os.Remove(tempPath)
		return fmt.Errorf("%s size mismatch (got %d, expected %d)", remoteFile, written, size)
	}
	digest := hex.EncodeToString(hasher.Sum(nil))
	if digest != sha {
		_ = os.Remove(tempPath)
		return fmt.Errorf("%s checksum mismatch", remoteFile)
	}
	if err := os.Rename(tempPath, target); err != nil {
		_ = os.Remove(tempPath)
		return err
	}
	return nil
}

func (m *Manager) archiveSessionLog(logPath, sessionID string) {
	if strings.TrimSpace(logPath) == "" {
		return
	}
	data, err := os.ReadFile(logPath)
	if err != nil || len(data) == 0 {
		return
	}
	logDir := filepath.Join(m.stateDir, "remote", "logs")
	if err := os.MkdirAll(logDir, 0o700); err != nil {
		return
	}
	destination := filepath.Join(logDir, sessionLogName(sessionID))
	if err := os.WriteFile(destination, data, 0o600); err != nil {
		return
	}
	_ = os.Chmod(destination, 0o600)
	m.pruneLogs(logDir, 30)
}

func truncate(value string, max int) string {
	if len(value) <= max {
		return value
	}
	return value[:max]
}
