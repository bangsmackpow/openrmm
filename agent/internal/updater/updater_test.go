package updater

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"builtnetworks.com/rmm/agent/internal/signing"
)

var testSigningKey = ed25519.NewKeyFromSeed(bytes.Repeat([]byte{7}, ed25519.SeedSize))

func testSigningPublicKey() ed25519.PublicKey {
	return testSigningKey.Public().(ed25519.PublicKey)
}

func signedManifest(version, sha string, size int64) string {
	signature := base64.StdEncoding.EncodeToString(ed25519.Sign(testSigningKey, signing.AgentManifestPayload(version, sha, size)))
	return fmt.Sprintf(`{"version":%q,"sha256":%q,"size":%d,"signature":%q}`, version, sha, size, signature)
}

func TestCompareVersions(t *testing.T) {
	cases := []struct {
		left, right string
		want        int
	}{
		{"0.5.0", "0.5.0", 0},
		{"0.6.0", "0.5.0", 1},
		{"0.5.0", "0.6.0", -1},
		{"v1.0.0", "0.9.9", 1},
		{"0.5.0-beta", "0.5.0", 0},
		{"1.2.3", "1.2.10", -1},
	}
	for _, tc := range cases {
		if got := compareVersions(tc.left, tc.right); got != tc.want {
			t.Errorf("compareVersions(%q,%q) = %d, want %d", tc.left, tc.right, got, tc.want)
		}
	}
}

func TestParseManifestRejectsInvalidPayloads(t *testing.T) {
	valid := signedManifest("0.6.0", hex.EncodeToString(make([]byte, 32)), 123)
	if manifest, err := parseManifestWithKey([]byte(valid), testSigningPublicKey()); err != nil || manifest.Version != "0.6.0" {
		t.Fatalf("expected valid manifest, got %+v err=%v", manifest, err)
	}
	unsigned := `{"version":"0.6.0","sha256":"` + hex.EncodeToString(make([]byte, 32)) + `","size":123}`
	if _, err := parseManifestWithKey([]byte(unsigned), testSigningPublicKey()); err == nil {
		t.Errorf("expected unsigned manifest to fail")
	}
	tampered := signedManifest("0.6.1", hex.EncodeToString(make([]byte, 32)), 123)
	if _, err := parseManifestWithKey([]byte(tampered), testSigningPublicKey()); err != nil {
		t.Fatalf("expected correctly signed 0.6.1 manifest: %v", err)
	}
	for _, payload := range []string{
		`{`,
		`{"version":"","sha256":"` + hex.EncodeToString(make([]byte, 32)) + `"}`,
		`{"version":"0.6.0","sha256":"abc"}`,
		`{"version":"0.6.0","sha256":"` + hex.EncodeToString(make([]byte, 32)) + `","size":999999999}`,
	} {
		if _, err := parseManifestWithKey([]byte(payload), testSigningPublicKey()); err == nil {
			t.Errorf("expected invalid manifest to fail: %s", payload)
		}
	}
}

func newTestUpdater(t *testing.T, serverURL string) (*Updater, string) {
	t.Helper()
	stateDir := t.TempDir()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	updater := New(serverURL, "0.5.0", stateDir, logger)
	updater.client = &http.Client{}
	updater.manifestPublicKey = testSigningPublicKey()
	return updater, stateDir
}

func TestCheckAndApplyStagesNewerVerifiedBuild(t *testing.T) {
	newBinary := []byte("new-agent-binary")
	sum := sha256.Sum256(newBinary)
	manifestBody := signedManifest("0.6.0", hex.EncodeToString(sum[:]), int64(len(newBinary)))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/download/rmm-agent.json":
			_, _ = io.WriteString(w, manifestBody)
		case "/download/rmm-agent.exe":
			_, _ = w.Write(newBinary)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	targetDir := t.TempDir()
	target := filepath.Join(targetDir, "rmm-agent.exe")
	if err := os.WriteFile(target, []byte("old-agent"), 0o700); err != nil {
		t.Fatal(err)
	}
	updater, stateDir := newTestUpdater(t, server.URL)
	updater.executablePath = target
	updater.verifyFn = func(context.Context, string, string) error { return nil }

	var appliedPath string
	var appliedTarget string
	var appliedStateDir string
	updater.applyFn = func(_ context.Context, stagedPath, targetPath, sd string) error {
		appliedPath = stagedPath
		appliedTarget = targetPath
		appliedStateDir = sd
		return nil
	}
	stopped := false
	applied, err := updater.CheckAndApply(context.Background(), func() { stopped = true })
	if err != nil {
		t.Fatalf("CheckAndApply: %v", err)
	}
	if !applied || !stopped {
		t.Fatalf("expected applied=%v stopped=%v", applied, stopped)
	}
	if appliedPath != filepath.Join(targetDir, stagedFilename) {
		t.Fatalf("unexpected staged path %q", appliedPath)
	}
	if appliedTarget != target || appliedStateDir != stateDir {
		t.Fatalf("unexpected apply args: target=%q stateDir=%q", appliedTarget, appliedStateDir)
	}
	stagedBytes, err := os.ReadFile(appliedPath)
	if err != nil {
		t.Fatalf("read staged file: %v", err)
	}
	if string(stagedBytes) != string(newBinary) {
		t.Fatalf("staged content mismatch: %q", stagedBytes)
	}
}

func TestRunReportsFailureAndRetriesBeforeNextSixHourCheck(t *testing.T) {
	var requests atomic.Int32
	manifestBody := signedManifest("0.5.0", hex.EncodeToString(make([]byte, 32)), 0)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if requests.Add(1) == 1 {
			http.Error(w, "temporary outage", http.StatusServiceUnavailable)
			return
		}
		if r.URL.Path == "/download/rmm-agent.json" {
			_, _ = io.WriteString(w, manifestBody)
			return
		}
		http.NotFound(w, r)
	}))
	defer server.Close()

	updater, _ := newTestUpdater(t, server.URL)
	updater.initialDelay = 0
	updater.checkInterval = time.Hour
	updater.retryInterval = 10 * time.Millisecond

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var mu sync.Mutex
	var states []Status
	updater.SetStatusCallback(func(status Status) {
		mu.Lock()
		states = append(states, status)
		mu.Unlock()
		if status.State == "up_to_date" {
			cancel()
		}
	})
	done := make(chan struct{})
	go func() {
		updater.Run(ctx, func() {})
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for updater retry")
	}
	mu.Lock()
	defer mu.Unlock()
	if len(states) < 2 || states[0].State != "failed" || states[1].State != "up_to_date" {
		t.Fatalf("unexpected status sequence: %+v", states)
	}
	if states[1].LatestVersion != "0.5.0" {
		t.Fatalf("expected latest version 0.5.0, got %q", states[1].LatestVersion)
	}
}

func TestCheckAndApplyNoopWhenNotNewer(t *testing.T) {
	manifestBody := signedManifest("0.5.0", hex.EncodeToString(make([]byte, 32)), 32)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/download/rmm-agent.json" {
			_, _ = io.WriteString(w, manifestBody)
			return
		}
		http.NotFound(w, r)
	}))
	defer server.Close()

	updater, _ := newTestUpdater(t, server.URL)
	applyCalled := false
	updater.applyFn = func(context.Context, string, string, string) error {
		applyCalled = true
		return nil
	}
	applied, err := updater.CheckAndApply(context.Background(), func() {})
	if err != nil {
		t.Fatalf("CheckAndApply: %v", err)
	}
	if applied || applyCalled {
		t.Fatalf("expected no update, applied=%v applyCalled=%v", applied, applyCalled)
	}
}

func TestCheckAndApplyRejectsChecksumMismatch(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/download/rmm-agent.json":
			_, _ = io.WriteString(w, signedManifest("0.6.0", hex.EncodeToString(make([]byte, 32)), 32))
		case "/download/rmm-agent.exe":
			_, _ = io.WriteString(w, "not-matching")
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	targetDir := t.TempDir()
	target := filepath.Join(targetDir, "rmm-agent.exe")
	if err := os.WriteFile(target, []byte("old"), 0o700); err != nil {
		t.Fatal(err)
	}
	updater, _ := newTestUpdater(t, server.URL)
	updater.executablePath = target
	updater.verifyFn = func(context.Context, string, string) error { return nil }
	applied := false
	updater.applyFn = func(context.Context, string, string, string) error {
		applied = true
		return nil
	}
	if _, err := updater.CheckAndApply(context.Background(), func() {}); err == nil {
		t.Fatal("expected checksum mismatch error")
	}
	if applied {
		t.Fatal("apply helper must not run after checksum mismatch")
	}
	if _, err := os.Stat(filepath.Join(targetDir, stagedFilename)); !os.IsNotExist(err) {
		t.Fatalf("expected no staged file after failed download, stat err=%v", err)
	}
}

func TestCheckAndStageUpdateStagesAndLaunchesDetachedHelper(t *testing.T) {
	newBinary := []byte("new-agent-binary")
	sum := sha256.Sum256(newBinary)
	manifestBody := signedManifest("0.10.0", hex.EncodeToString(sum[:]), int64(len(newBinary)))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/download/rmm-agent.json":
			_, _ = io.WriteString(w, manifestBody)
		case "/download/rmm-agent.exe":
			_, _ = w.Write(newBinary)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	targetDir := t.TempDir()
	target := filepath.Join(targetDir, "rmm-agent.exe")
	if err := os.WriteFile(target, []byte("old-agent"), 0o700); err != nil {
		t.Fatal(err)
	}
	updater, stateDir := newTestUpdater(t, server.URL)
	updater.executablePath = target
	updater.verifyFn = func(context.Context, string, string) error { return nil }

	var (
		called      bool
		gotStaged   string
		gotTarget   string
		gotStateDir string
		gotDelay    int
	)
	updater.applyDetachedFn = func(_ context.Context, stagedPath, targetPath, sd string, delaySeconds int) error {
		called = true
		gotStaged = stagedPath
		gotTarget = targetPath
		gotStateDir = sd
		gotDelay = delaySeconds
		return nil
	}

	result, err := updater.CheckAndStageUpdate(context.Background(), 8)
	if err != nil {
		t.Fatalf("CheckAndStageUpdate: %v", err)
	}
	if !result.UpdateAvailable || !result.Staged || result.LatestVersion != "0.10.0" {
		t.Fatalf("unexpected result: %+v", result)
	}
	if result.SHA256 != hex.EncodeToString(sum[:]) {
		t.Fatalf("unexpected sha256: %q", result.SHA256)
	}
	if !called || gotStaged != filepath.Join(targetDir, stagedFilename) || gotTarget != target || gotStateDir != stateDir || gotDelay != 8 {
		t.Fatalf("unexpected detached helper args: called=%v staged=%q target=%q stateDir=%q delay=%d", called, gotStaged, gotTarget, gotStateDir, gotDelay)
	}
	stagedBytes, err := os.ReadFile(gotStaged)
	if err != nil {
		t.Fatalf("read staged file: %v", err)
	}
	if string(stagedBytes) != string(newBinary) {
		t.Fatalf("staged content mismatch: %q", stagedBytes)
	}
}

func TestCheckAndStageUpdateNoopWhenCurrent(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/download/rmm-agent.json" {
			_, _ = io.WriteString(w, signedManifest("0.5.0", hex.EncodeToString(make([]byte, 32)), 32))
			return
		}
		http.NotFound(w, r)
	}))
	defer server.Close()

	updater, _ := newTestUpdater(t, server.URL)
	updater.executablePath = filepath.Join(t.TempDir(), "rmm-agent.exe")
	called := false
	updater.applyDetachedFn = func(context.Context, string, string, string, int) error {
		called = true
		return nil
	}
	result, err := updater.CheckAndStageUpdate(context.Background(), 8)
	if err != nil {
		t.Fatalf("CheckAndStageUpdate: %v", err)
	}
	if result.UpdateAvailable || result.Staged || result.LatestVersion != "0.5.0" || called {
		t.Fatalf("unexpected no-op result: %+v called=%v", result, called)
	}
}

func itoa(value int) string {
	if value == 0 {
		return "0"
	}
	digits := ""
	for value > 0 {
		digits = string(rune('0'+value%10)) + digits
		value /= 10
	}
	return digits
}
