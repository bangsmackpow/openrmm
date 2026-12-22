// Package updater polls the server's staged agent manifest and, when a newer
// version is available, downloads and SHA-256 verifies the new binary and
// hands off replacement to a detached copy of the new agent (apply-update).
// Auto-update is enabled only for the installed Windows service.
package updater

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"builtnetworks.com/rmm/agent/internal/signing"
)

const (
	defaultCheckInterval = 6 * time.Hour
	defaultRetryInterval = 15 * time.Minute
	maxManifestBytes     = 32 * 1024
	maxBinaryBytes       = 64 * 1024 * 1024
	manifestPath         = "/download/rmm-agent.json"
	manifestV2Path       = "/download/rmm-agent-manifest-v2.json"
	legacyBinaryFile     = "rmm-agent.exe"
	stagedFilename       = "rmm-agent.update.exe"
)

var (
	sha256Pattern     = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)
	platformKeyRegexp = regexp.MustCompile(`^[a-z0-9]+-[a-z0-9_]+$`)
	artifactFileRegex = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
)

var errManifestV2Unavailable = errors.New("platform agent manifest unavailable")

type Manifest struct {
	Version   string `json:"version"`
	SHA256    string `json:"sha256"`
	Size      int64  `json:"size,omitempty"`
	Signature string `json:"signature"`
	File      string `json:"-"`
}

type manifestV2Artifact struct {
	File   string `json:"file"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size,omitempty"`
}

type manifestV2 struct {
	Schema    int                           `json:"schema"`
	Version   string                        `json:"version"`
	Platforms map[string]manifestV2Artifact `json:"platforms"`
	Signature string                        `json:"signature"`
}

type Updater struct {
	server            string
	currentVersion    string
	stateDir          string
	logger            *slog.Logger
	client            *http.Client
	manifestPublicKey ed25519.PublicKey
	platform          string

	checkInterval time.Duration
	retryInterval time.Duration
	initialDelay  time.Duration
	onStatus      func(Status)

	// Test seams.
	executablePath  string
	applyFn         func(ctx context.Context, stagedPath, targetPath, stateDir string) error
	applyDetachedFn func(ctx context.Context, stagedPath, targetPath, stateDir string, delaySeconds int) error
	verifyFn        func(ctx context.Context, stagedPath, expectedVersion string) error
}

// Status is the outcome of one automatic update check, reported over the
// control connection so operators can diagnose endpoints that fail to update.
type Status struct {
	State          string
	CurrentVersion string
	LatestVersion  string
	Message        string
	CheckedAt      time.Time
}

// SetStatusCallback registers a listener for update check outcomes. Call it
// before Run; the callback may be invoked from the updater goroutine.
func (u *Updater) SetStatusCallback(callback func(Status)) {
	u.onStatus = callback
}

func (u *Updater) reportStatus(state, latestVersion, message string) {
	if u.onStatus == nil {
		return
	}
	u.onStatus(Status{
		State:          state,
		CurrentVersion: u.currentVersion,
		LatestVersion:  latestVersion,
		Message:        message,
		CheckedAt:      time.Now().UTC(),
	})
}

// UpdateResult reports a one-shot update check triggered from the console.
type UpdateResult struct {
	CurrentVersion  string `json:"currentVersion"`
	LatestVersion   string `json:"latestVersion"`
	UpdateAvailable bool   `json:"updateAvailable"`
	Staged          bool   `json:"staged"`
	SHA256          string `json:"sha256,omitempty"`
}

func New(server, currentVersion, stateDir string, logger *slog.Logger) *Updater {
	if logger == nil {
		logger = slog.Default()
	}
	exe, _ := os.Executable()
	return &Updater{
		server:            strings.TrimRight(server, "/"),
		currentVersion:    currentVersion,
		stateDir:          stateDir,
		logger:            logger.With("component", "updater"),
		client:            &http.Client{Timeout: 60 * time.Second},
		manifestPublicKey: signing.DefaultPublicKey(),
		checkInterval:     defaultCheckInterval,
		retryInterval:     defaultRetryInterval,
		platform:          runtime.GOOS + "-" + runtime.GOARCH,
		// Spread fleet restarts and avoid competing with startup/enrollment.
		initialDelay:   60*time.Second + time.Duration(time.Now().UnixNano()%int64(5*time.Minute)),
		executablePath: exe,
	}
}

func (u *Updater) platformKey() string {
	if strings.TrimSpace(u.platform) != "" {
		return strings.TrimSpace(u.platform)
	}
	return runtime.GOOS + "-" + runtime.GOARCH
}

// Run checks for updates until ctx is canceled. If an update is staged, it
// calls stop so the current process can exit and the detached helper can swap
// the binary and restart the service.
func (u *Updater) Run(ctx context.Context, stop func()) {
	if u.initialDelay > 0 {
		timer := time.NewTimer(u.initialDelay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
	for {
		applied, manifest, err := u.checkAndApply(ctx, stop)
		if err != nil {
			u.logger.Warn("agent update check failed", "error", err, "latestVersion", manifest.Version)
			u.reportStatus("failed", manifest.Version, err.Error())
		} else if applied {
			u.logger.Info("agent update check", "currentVersion", u.currentVersion, "latestVersion", manifest.Version, "updateAvailable", true)
			u.reportStatus("staged", manifest.Version, "Update staged; restarting into the new version.")
		} else {
			u.logger.Info("agent update check", "currentVersion", u.currentVersion, "latestVersion", manifest.Version, "updateAvailable", false)
			u.reportStatus("up_to_date", manifest.Version, "")
		}
		if applied {
			return
		}
		interval := u.checkInterval
		if interval <= 0 {
			interval = defaultCheckInterval
		}
		if err != nil {
			retry := u.retryInterval
			if retry <= 0 {
				retry = defaultRetryInterval
			}
			interval = retry
		}
		timer := time.NewTimer(interval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

// CheckAndApply performs one manifest check. It returns applied=true when a
// newer build was staged and the apply helper was launched.
func (u *Updater) CheckAndApply(ctx context.Context, stop func()) (bool, error) {
	applied, _, err := u.checkAndApply(ctx, stop)
	return applied, err
}

func (u *Updater) checkAndApply(ctx context.Context, stop func()) (bool, Manifest, error) {
	if u.server == "" {
		return false, Manifest{}, errors.New("updater: server URL is empty")
	}
	manifest, err := u.fetchManifest(ctx)
	if err != nil {
		return false, Manifest{}, err
	}
	if compareVersions(manifest.Version, u.currentVersion) <= 0 {
		return false, manifest, nil
	}

	target := u.executablePath
	if target == "" {
		exe, exeErr := os.Executable()
		if exeErr != nil {
			return false, manifest, fmt.Errorf("resolve executable path: %w", exeErr)
		}
		target = exe
	}
	if abs, absErr := filepath.Abs(target); absErr == nil {
		target = abs
	}
	staged := filepath.Join(filepath.Dir(target), stagedFilename)

	if err := u.downloadBinary(ctx, manifest, staged); err != nil {
		return false, manifest, err
	}
	verify := u.verifyFn
	if verify == nil {
		verify = verifyStagedVersion
	}
	if err := verify(ctx, staged, manifest.Version); err != nil {
		_ = os.Remove(staged)
		return false, manifest, fmt.Errorf("verify downloaded agent version: %w", err)
	}

	apply := u.applyFn
	if apply == nil {
		apply = launchApplyHelper
	}
	if err := apply(ctx, staged, target, u.stateDir); err != nil {
		_ = os.Remove(staged)
		return false, manifest, fmt.Errorf("launch update helper: %w", err)
	}

	u.logger.Info("agent update staged; restarting into new version",
		"currentVersion", u.currentVersion,
		"nextVersion", manifest.Version,
		"sha256", manifest.SHA256,
	)
	if stop != nil {
		stop()
	}
	return true, manifest, nil
}

// CheckAndStageUpdate performs a one-shot manifest check from a separate CLI
// process. When a newer build is available it downloads, verifies, and stages
// it, then launches the detached helper that waits (delaySeconds) and stops the
// OpenRMMAgent service, swaps the binary, and starts the service again. It does
// not cancel the caller, so the job that invoked it can report its result first.
func (u *Updater) CheckAndStageUpdate(ctx context.Context, delaySeconds int) (UpdateResult, error) {
	result := UpdateResult{CurrentVersion: u.currentVersion}
	if u.server == "" {
		return result, errors.New("updater: server URL is empty")
	}
	manifest, err := u.fetchManifest(ctx)
	if err != nil {
		return result, err
	}
	result.LatestVersion = manifest.Version
	result.SHA256 = manifest.SHA256
	if compareVersions(manifest.Version, u.currentVersion) <= 0 {
		return result, nil
	}
	result.UpdateAvailable = true

	target := u.executablePath
	if target == "" {
		exe, exeErr := os.Executable()
		if exeErr != nil {
			return result, fmt.Errorf("resolve executable path: %w", exeErr)
		}
		target = exe
	}
	if abs, absErr := filepath.Abs(target); absErr == nil {
		target = abs
	}
	staged := filepath.Join(filepath.Dir(target), stagedFilename)

	if err := u.downloadBinary(ctx, manifest, staged); err != nil {
		return result, err
	}
	verify := u.verifyFn
	if verify == nil {
		verify = verifyStagedVersion
	}
	if err := verify(ctx, staged, manifest.Version); err != nil {
		_ = os.Remove(staged)
		return result, fmt.Errorf("verify downloaded agent version: %w", err)
	}

	apply := u.applyDetachedFn
	if apply == nil {
		apply = launchStandaloneUpdateHelper
	}
	if delaySeconds < 0 {
		delaySeconds = 0
	}
	if delaySeconds > 120 {
		delaySeconds = 120
	}
	if err := apply(ctx, staged, target, u.stateDir, delaySeconds); err != nil {
		_ = os.Remove(staged)
		return result, fmt.Errorf("launch update helper: %w", err)
	}

	u.logger.Info("agent update staged via update command",
		"currentVersion", u.currentVersion,
		"nextVersion", manifest.Version,
		"sha256", manifest.SHA256,
		"delaySeconds", delaySeconds,
	)
	result.Staged = true
	return result, nil
}

func (u *Updater) fetchManifest(ctx context.Context) (Manifest, error) {
	publicKey := u.manifestPublicKey
	if len(publicKey) != ed25519.PublicKeySize {
		publicKey = signing.DefaultPublicKey()
	}
	manifest, err := u.fetchManifestV2(ctx, publicKey)
	if err == nil {
		return manifest, nil
	}
	// Legacy Windows agents and older staged assets only have the v1 manifest.
	// Other platforms require the signed platform-aware manifest so a Windows
	// binary can never be selected on Linux/macOS.
	if errors.Is(err, errManifestV2Unavailable) && u.platformKey() == "windows-amd64" {
		return u.fetchLegacyManifest(ctx, publicKey)
	}
	return Manifest{}, err
}

func (u *Updater) getManifestBytes(ctx context.Context, path string) ([]byte, int, error) {
	url := fmt.Sprintf("%s%s?ts=%d", u.server, path, time.Now().UnixNano())
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, 0, err
	}
	request.Header.Set("User-Agent", "rmm-agent/"+u.currentVersion)
	request.Header.Set("Cache-Control", "no-cache")
	response, err := u.client.Do(request)
	if err != nil {
		return nil, 0, fmt.Errorf("fetch update manifest: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, response.StatusCode, fmt.Errorf("fetch update manifest: HTTP %d", response.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, maxManifestBytes+1))
	if err != nil {
		return nil, response.StatusCode, fmt.Errorf("read update manifest: %w", err)
	}
	if len(body) > maxManifestBytes {
		return nil, response.StatusCode, errors.New("update manifest is too large")
	}
	return body, response.StatusCode, nil
}

func (u *Updater) fetchManifestV2(ctx context.Context, publicKey ed25519.PublicKey) (Manifest, error) {
	body, status, err := u.getManifestBytes(ctx, manifestV2Path)
	if err != nil {
		if status == http.StatusNotFound {
			return Manifest{}, fmt.Errorf("%w for %s", errManifestV2Unavailable, u.platformKey())
		}
		return Manifest{}, err
	}
	return parseManifestV2WithKey(body, publicKey, u.platformKey())
}

func (u *Updater) fetchLegacyManifest(ctx context.Context, publicKey ed25519.PublicKey) (Manifest, error) {
	body, _, err := u.getManifestBytes(ctx, manifestPath)
	if err != nil {
		return Manifest{}, err
	}
	return parseManifestWithKey(body, publicKey)
}

func parseManifest(body []byte) (Manifest, error) {
	return parseManifestWithKey(body, signing.DefaultPublicKey())
}

func parseManifestWithKey(body []byte, publicKey ed25519.PublicKey) (Manifest, error) {
	var manifest Manifest
	if err := json.Unmarshal(body, &manifest); err != nil {
		return Manifest{}, fmt.Errorf("parse update manifest: %w", err)
	}
	manifest.Version = strings.TrimSpace(manifest.Version)
	manifest.SHA256 = strings.ToLower(strings.TrimSpace(manifest.SHA256))
	if manifest.Version == "" || len(manifest.Version) > 64 {
		return Manifest{}, errors.New("update manifest has an invalid version")
	}
	if !sha256Pattern.MatchString(manifest.SHA256) {
		return Manifest{}, errors.New("update manifest has an invalid sha256")
	}
	if manifest.Size < 0 || manifest.Size > maxBinaryBytes {
		return Manifest{}, errors.New("update manifest has an invalid size")
	}
	payload := signing.AgentManifestPayload(manifest.Version, manifest.SHA256, manifest.Size)
	if err := signing.VerifyWithKey(publicKey, payload, manifest.Signature); err != nil {
		return Manifest{}, fmt.Errorf("update manifest signature: %w", err)
	}
	manifest.File = legacyBinaryFile
	return manifest, nil
}

func parseManifestV2WithKey(body []byte, publicKey ed25519.PublicKey, platform string) (Manifest, error) {
	var raw manifestV2
	if err := json.Unmarshal(body, &raw); err != nil {
		return Manifest{}, fmt.Errorf("parse platform update manifest: %w", err)
	}
	if raw.Schema != 2 {
		return Manifest{}, fmt.Errorf("unsupported platform update manifest schema %d", raw.Schema)
	}
	raw.Version = strings.TrimSpace(raw.Version)
	if raw.Version == "" || len(raw.Version) > 64 {
		return Manifest{}, errors.New("update manifest has an invalid version")
	}
	if len(raw.Platforms) == 0 || len(raw.Platforms) > 32 {
		return Manifest{}, errors.New("platform update manifest has no platforms")
	}
	artifacts := make(map[string]signing.AgentArtifact, len(raw.Platforms))
	for key, entry := range raw.Platforms {
		if !platformKeyRegexp.MatchString(key) {
			return Manifest{}, fmt.Errorf("update manifest has an invalid platform key %q", key)
		}
		file := strings.TrimSpace(entry.File)
		if !artifactFileRegex.MatchString(file) {
			return Manifest{}, fmt.Errorf("update manifest has an invalid artifact file %q", file)
		}
		digest := strings.ToLower(strings.TrimSpace(entry.SHA256))
		if !sha256Pattern.MatchString(digest) {
			return Manifest{}, fmt.Errorf("update manifest has an invalid sha256 for %s", key)
		}
		if entry.Size < 0 || entry.Size > maxBinaryBytes {
			return Manifest{}, fmt.Errorf("update manifest has an invalid size for %s", key)
		}
		artifacts[key] = signing.AgentArtifact{File: file, SHA256: digest, Size: entry.Size}
	}
	selected, ok := artifacts[platform]
	if !ok {
		return Manifest{}, fmt.Errorf("update manifest has no artifact for platform %s", platform)
	}
	payload := signing.AgentManifestV2Payload(raw.Version, artifacts)
	if err := signing.VerifyWithKey(publicKey, payload, raw.Signature); err != nil {
		return Manifest{}, fmt.Errorf("update manifest signature: %w", err)
	}
	return Manifest{
		Version:   raw.Version,
		SHA256:    selected.SHA256,
		Size:      selected.Size,
		Signature: raw.Signature,
		File:      selected.File,
	}, nil
}

func (u *Updater) downloadBinary(ctx context.Context, manifest Manifest, stagedPath string) error {
	artifactFile := manifest.File
	if !artifactFileRegex.MatchString(artifactFile) {
		return fmt.Errorf("update manifest has an invalid artifact file %q", artifactFile)
	}
	url := fmt.Sprintf("%s/download/%s?sha256=%s", u.server, artifactFile, manifest.SHA256)
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	request.Header.Set("User-Agent", "rmm-agent/"+u.currentVersion)
	// Cloudflare's default cache key ignores query strings; ask the edge to
	// revalidate so a new release is not shadowed by a cached older binary.
	request.Header.Set("Cache-Control", "no-cache")
	response, err := u.client.Do(request)
	if err != nil {
		return fmt.Errorf("download agent update: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("download agent update: HTTP %d", response.StatusCode)
	}

	tempPath := stagedPath + ".part"
	if err := os.MkdirAll(filepath.Dir(stagedPath), 0o755); err != nil {
		return fmt.Errorf("create update directory: %w", err)
	}
	file, err := os.OpenFile(tempPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o700)
	if err != nil {
		return fmt.Errorf("create staged update file: %w", err)
	}
	cleanup := func() {
		_ = file.Close()
		_ = os.Remove(tempPath)
	}

	hasher := sha256.New()
	written, copyErr := io.Copy(io.MultiWriter(file, hasher), io.LimitReader(response.Body, maxBinaryBytes+1))
	if copyErr != nil {
		cleanup()
		return fmt.Errorf("download agent update: %w", copyErr)
	}
	if written > maxBinaryBytes {
		cleanup()
		return errors.New("agent update binary is too large")
	}
	if manifest.Size > 0 && written != manifest.Size {
		cleanup()
		return fmt.Errorf("agent update size mismatch: expected %d bytes, got %d", manifest.Size, written)
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(tempPath)
		return err
	}
	digest := hex.EncodeToString(hasher.Sum(nil))
	if digest != manifest.SHA256 {
		_ = os.Remove(tempPath)
		return fmt.Errorf("agent update checksum mismatch: expected %s, got %s", manifest.SHA256, digest)
	}
	if err := os.Rename(tempPath, stagedPath); err != nil {
		_ = os.Remove(tempPath)
		return fmt.Errorf("stage agent update: %w", err)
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

// UpdatePIDArg is used by tests and the apply helper argument parser.
func UpdatePIDArg(pid int) string { return strconv.Itoa(pid) }
