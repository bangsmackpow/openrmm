package updater

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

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
	valid := `{"version":"0.6.0","sha256":"` + hex.EncodeToString(make([]byte, 32)) + `","size":123}`
	if manifest, err := parseManifest([]byte(valid)); err != nil || manifest.Version != "0.6.0" {
		t.Fatalf("expected valid manifest, got %+v err=%v", manifest, err)
	}
	for _, payload := range []string{
		`{`,
		`{"version":"","sha256":"` + hex.EncodeToString(make([]byte, 32)) + `"}`,
		`{"version":"0.6.0","sha256":"abc"}`,
		`{"version":"0.6.0","sha256":"` + hex.EncodeToString(make([]byte, 32)) + `","size":999999999}`,
	} {
		if _, err := parseManifest([]byte(payload)); err == nil {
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
	return updater, stateDir
}

func TestCheckAndApplyStagesNewerVerifiedBuild(t *testing.T) {
	newBinary := []byte("new-agent-binary")
	sum := sha256.Sum256(newBinary)
	manifestBody := `{"version":"0.6.0","sha256":"` + hex.EncodeToString(sum[:]) + `","size":` +
		itoa(len(newBinary)) + `}`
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

func TestCheckAndApplyNoopWhenNotNewer(t *testing.T) {
	manifestBody := `{"version":"0.5.0","sha256":"` + hex.EncodeToString(make([]byte, 32)) + `"}`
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
			_, _ = io.WriteString(w, `{"version":"0.6.0","sha256":"`+hex.EncodeToString(make([]byte, 32))+`"}`)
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
	manifestBody := `{"version":"0.10.0","sha256":"` + hex.EncodeToString(sum[:]) + `","size":` +
		itoa(len(newBinary)) + `}`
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
			_, _ = io.WriteString(w, `{"version":"0.5.0","sha256":"`+hex.EncodeToString(make([]byte, 32))+`"}`)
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
