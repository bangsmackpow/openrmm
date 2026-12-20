package remote

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestWaitForFingerprintReadsValidHashAndNormalizesCase(t *testing.T) {
	path := filepath.Join(t.TempDir(), "session.log.fingerprint")
	expected := strings.Repeat("A", 64)
	go func() {
		time.Sleep(30 * time.Millisecond)
		_ = os.WriteFile(path, []byte(expected), 0o600)
	}()
	got, ok := waitForFingerprint(context.Background(), path, make(chan struct{}), time.Second)
	if !ok {
		t.Fatal("expected fingerprint to be detected")
	}
	if got != strings.Repeat("a", 64) {
		t.Fatalf("fingerprint = %q, want normalized lowercase hash", got)
	}
}

func TestWaitForFingerprintStopsWhenProcessExitsOrContextCancels(t *testing.T) {
	path := filepath.Join(t.TempDir(), "missing.fingerprint")
	done := make(chan struct{})
	close(done)
	if _, ok := waitForFingerprint(context.Background(), path, done, time.Second); ok {
		t.Fatal("expected early process exit to stop fingerprint wait")
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, ok := waitForFingerprint(ctx, path, make(chan struct{}), time.Second); ok {
		t.Fatal("expected canceled context to stop fingerprint wait")
	}
}

func TestRemoteFailureReasonUsesLastFatalLine(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "session.log")
	content := "2026-12-20T00:00:00Z starting\n2026-12-20T00:00:01Z fatal: capture preflight failed: no active desktop\n"
	if err := os.WriteFile(logPath, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	reason := remoteFailureReason(logPath, errors.New("exit status 1"))
	if !strings.Contains(reason, "exit status 1") || !strings.Contains(reason, "capture preflight failed: no active desktop") {
		t.Fatalf("unexpected failure reason: %q", reason)
	}
}

func TestSessionLogNameSanitizesSessionID(t *testing.T) {
	if got := sessionLogName("../rem_123:abc"); got != ".._rem_123_abc.log" {
		t.Fatalf("sessionLogName = %q", got)
	}
	if got := sessionLogName(""); got != "session.log" {
		t.Fatalf("empty sessionLogName = %q", got)
	}
}
