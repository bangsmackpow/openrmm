package filetransfer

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
	"strings"
	"sync"
	"testing"

	"builtnetworks.com/rmm/agent/internal/protocol"
	"builtnetworks.com/rmm/agent/internal/state"
)

type statusRecorder struct {
	mu       sync.Mutex
	statuses []protocol.DeviceFileTransferStatusMessage
}

func (r *statusRecorder) record(msg protocol.DeviceFileTransferStatusMessage) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.statuses = append(r.statuses, msg)
}

func (r *statusRecorder) all() []protocol.DeviceFileTransferStatusMessage {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]protocol.DeviceFileTransferStatusMessage(nil), r.statuses...)
}

func (r *statusRecorder) terminal() protocol.DeviceFileTransferStatusMessage {
	statuses := r.all()
	if len(statuses) == 0 {
		return protocol.DeviceFileTransferStatusMessage{}
	}
	return statuses[len(statuses)-1]
}

func TestValidateFileName(t *testing.T) {
	valid := []string{"report.txt", "  quarterly numbers.pdf  ", "installer.msi", ".env"}
	for _, value := range valid {
		if _, err := ValidateFileName(value); err != nil {
			t.Fatalf("ValidateFileName(%q) unexpected error: %v", value, err)
		}
	}
	invalid := []string{"", "  ", "..", ".", "folder/file.txt", `C:\Windows\win.ini`, `bad"name.txt`, "trailing.", "CON", "con.txt", "LPT1.log", ".rmm-tmp-1", "control\x07char"}
	for _, value := range invalid {
		if _, err := ValidateFileName(value); err == nil {
			t.Fatalf("ValidateFileName(%q) expected error", value)
		}
	}
}

func TestListOnlyReturnsRegularFiles(t *testing.T) {
	root := t.TempDir()
	t.Setenv("RMM_FILES_DIR", root)
	manager := New(state.Identity{}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	if err := os.WriteFile(filepath.Join(root, "zeta.txt"), []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "alpha.log"), []byte("log"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".rmm-tmp-hidden"), []byte("temp"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "subdir"), 0o755); err != nil {
		t.Fatal(err)
	}
	files, err := manager.List()
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 2 || files[0].Name != "alpha.log" || files[1].Name != "zeta.txt" {
		t.Fatalf("unexpected list: %+v", files)
	}
	if files[1].SizeBytes != 5 || files[1].ModifiedAt == "" {
		t.Fatalf("unexpected metadata: %+v", files[1])
	}
}

func TestUploadDownloadDeleteRoundTrip(t *testing.T) {
	root := t.TempDir()
	t.Setenv("RMM_FILES_DIR", root)
	uploadBody := []byte("remote payload 123")
	uploadHash := sha256.Sum256(uploadBody)
	uploadHex := hex.EncodeToString(uploadHash[:])

	var mu sync.Mutex
	var received []byte
	var receivedAuth string
	var receivedLength int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/agent/v1/files/transfers/xfr_1/content" && r.URL.Path != "/agent/v1/files/transfers/xfr_down/content" {
			t.Errorf("unexpected path %s", r.URL.Path)
		}
		mu.Lock()
		receivedAuth = r.Header.Get("Authorization")
		mu.Unlock()
		switch r.Method {
		case http.MethodGet:
			_, _ = w.Write(uploadBody)
		case http.MethodPut:
			body, _ := io.ReadAll(r.Body)
			mu.Lock()
			received = append([]byte(nil), body...)
			receivedLength = r.ContentLength
			mu.Unlock()
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))
	defer server.Close()

	recorder := &statusRecorder{}
	manager := New(
		state.Identity{Server: server.URL, DeviceID: "dev_1", DeviceSecret: "secret"},
		slog.New(slog.NewTextHandler(io.Discard, nil)),
		recorder.record,
	)

	manager.Transfer(context.Background(), protocol.DeviceFileTransferMessage{
		Type: "file_transfer", TransferID: "xfr_1", Direction: "upload", FileName: "report.txt",
		SizeBytes: int64(len(uploadBody)), SHA256: uploadHex,
	})
	if status := recorder.terminal(); status.Status != "succeeded" || status.SHA256 != uploadHex || status.SizeBytes != int64(len(uploadBody)) {
		t.Fatalf("unexpected upload status: %+v", status)
	}
	data, err := os.ReadFile(filepath.Join(root, "report.txt"))
	if err != nil || string(data) != string(uploadBody) {
		t.Fatalf("uploaded file mismatch: data=%q err=%v", data, err)
	}
	mu.Lock()
	auth := receivedAuth
	mu.Unlock()
	if auth != "Bearer dev_1.secret" {
		t.Fatalf("unexpected auth header %q", auth)
	}

	// A second upload with the same filename replaces the existing file atomically.
	replacement := []byte("replacement payload")
	replacementHash := sha256.Sum256(replacement)
	replacementHex := hex.EncodeToString(replacementHash[:])
	uploadBody = replacement
	recorder.statuses = nil
	manager.Transfer(context.Background(), protocol.DeviceFileTransferMessage{
		Type: "file_transfer", TransferID: "xfr_1", Direction: "upload", FileName: "report.txt",
		SizeBytes: int64(len(replacement)), SHA256: replacementHex,
	})
	if status := recorder.terminal(); status.Status != "succeeded" || status.SHA256 != replacementHex {
		t.Fatalf("unexpected replacement upload status: %+v", status)
	}
	data, err = os.ReadFile(filepath.Join(root, "report.txt"))
	if err != nil || string(data) != string(replacement) {
		t.Fatalf("replacement file mismatch: data=%q err=%v", data, err)
	}

	// Download sends the exact stored bytes and reports the hash.
	recorder.statuses = nil
	manager.Transfer(context.Background(), protocol.DeviceFileTransferMessage{
		Type: "file_transfer", TransferID: "xfr_down", Direction: "download", FileName: "report.txt",
	})
	if status := recorder.terminal(); status.Status != "succeeded" || status.SHA256 != replacementHex || status.SizeBytes != int64(len(replacement)) {
		t.Fatalf("unexpected download status: %+v", status)
	}
	mu.Lock()
	got := append([]byte(nil), received...)
	gotLength := receivedLength
	mu.Unlock()
	if string(got) != string(replacement) || gotLength != int64(len(replacement)) {
		t.Fatalf("server received mismatch: %q length=%d", got, gotLength)
	}

	// Delete removes the file.
	recorder.statuses = nil
	manager.Transfer(context.Background(), protocol.DeviceFileTransferMessage{
		Type: "file_transfer", TransferID: "xfr_del", Direction: "delete", FileName: "report.txt",
	})
	if status := recorder.terminal(); status.Status != "succeeded" {
		t.Fatalf("unexpected delete status: %+v", status)
	}
	if _, err := os.Stat(filepath.Join(root, "report.txt")); !os.IsNotExist(err) {
		t.Fatalf("file still exists after delete: %v", err)
	}
}

func TestUploadHashMismatchKeepsExistingFileAndCleansTemp(t *testing.T) {
	root := t.TempDir()
	t.Setenv("RMM_FILES_DIR", root)
	existing := filepath.Join(root, "report.txt")
	if err := os.WriteFile(existing, []byte("original"), 0o644); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("tampered"))
	}))
	defer server.Close()
	recorder := &statusRecorder{}
	manager := New(
		state.Identity{Server: server.URL, DeviceID: "dev_1", DeviceSecret: "secret"},
		slog.New(slog.NewTextHandler(io.Discard, nil)),
		recorder.record,
	)
	manager.Transfer(context.Background(), protocol.DeviceFileTransferMessage{
		Type: "file_transfer", TransferID: "xfr_bad", Direction: "upload", FileName: "report.txt",
		SHA256: strings.Repeat("0", 64),
	})
	if status := recorder.terminal(); status.Status != "failed" || !strings.Contains(status.Message, "SHA-256") {
		t.Fatalf("expected hash failure, got %+v", status)
	}
	data, err := os.ReadFile(existing)
	if err != nil || string(data) != "original" {
		t.Fatalf("existing file changed: %q err=%v", data, err)
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".rmm-tmp-") {
			t.Fatalf("temp file leaked: %s", entry.Name())
		}
	}
}

func TestDownloadRejectsOversizedFileAndMissingFile(t *testing.T) {
	root := t.TempDir()
	t.Setenv("RMM_FILES_DIR", root)
	path := filepath.Join(root, "huge.bin")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Truncate(MaxFileBytes + 1); err != nil {
		_ = file.Close()
		t.Fatal(err)
	}
	_ = file.Close()
	recorder := &statusRecorder{}
	manager := New(state.Identity{Server: "http://127.0.0.1:1"}, slog.New(slog.NewTextHandler(io.Discard, nil)), recorder.record)
	manager.Transfer(context.Background(), protocol.DeviceFileTransferMessage{
		Type: "file_transfer", TransferID: "xfr_big", Direction: "download", FileName: "huge.bin",
	})
	if status := recorder.terminal(); status.Status != "failed" || !strings.Contains(status.Message, "exceeds") {
		t.Fatalf("expected size failure, got %+v", status)
	}
	recorder.statuses = nil
	manager.Transfer(context.Background(), protocol.DeviceFileTransferMessage{
		Type: "file_transfer", TransferID: "xfr_missing", Direction: "download", FileName: "missing.txt",
	})
	if status := recorder.terminal(); status.Status != "failed" || !strings.Contains(status.Message, "not found") {
		t.Fatalf("expected missing failure, got %+v", status)
	}
}
