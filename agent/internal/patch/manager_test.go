package patch

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"builtnetworks.com/rmm/agent/internal/protocol"
	"builtnetworks.com/rmm/agent/internal/state"
)

type uploadRecorder struct {
	mu      sync.Mutex
	uploads []protocol.PatchScanUpload
	path    string
	auth    string
}

func (u *uploadRecorder) handler(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	var payload protocol.PatchScanUpload
	_ = json.Unmarshal(body, &payload)
	u.mu.Lock()
	u.path = r.URL.Path
	u.auth = r.Header.Get("Authorization")
	u.uploads = append(u.uploads, payload)
	u.mu.Unlock()
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(`{"ok":true}`))
}

func (u *uploadRecorder) count() int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return len(u.uploads)
}

func (u *uploadRecorder) latest() protocol.PatchScanUpload {
	u.mu.Lock()
	defer u.mu.Unlock()
	if len(u.uploads) == 0 {
		return protocol.PatchScanUpload{}
	}
	return u.uploads[len(u.uploads)-1]
}

func newTestManager(t *testing.T) (*Manager, *uploadRecorder) {
	t.Helper()
	t.Setenv("RMM_PATCH_TEST", "1")
	recorder := &uploadRecorder{}
	server := httptest.NewServer(http.HandlerFunc(recorder.handler))
	t.Cleanup(server.Close)
	manager := New(
		state.Identity{Server: server.URL, DeviceID: "dev_1", DeviceSecret: "secret"},
		slog.New(slog.NewTextHandler(io.Discard, nil)),
		nil,
	)
	return manager, recorder
}

func TestTestModeScanUploadsPayload(t *testing.T) {
	manager, recorder := newTestManager(t)
	ok := manager.scanOnce(context.Background(), "manual")
	if !ok {
		t.Fatal("expected test-mode scan upload to succeed")
	}
	if recorder.path != "/agent/v1/patches" {
		t.Fatalf("unexpected upload path %q", recorder.path)
	}
	if recorder.auth != "Bearer dev_1.secret" {
		t.Fatalf("unexpected authorization header %q", recorder.auth)
	}
	payload := recorder.latest()
	if !payload.OK || payload.Source != "manual" {
		t.Fatalf("unexpected scan payload: %+v", payload)
	}
	if payload.OSBuild == "" || len(payload.Updates) != 3 {
		t.Fatalf("expected 3 test updates and OS build, got build=%q updates=%d", payload.OSBuild, len(payload.Updates))
	}
	var drivers int
	for _, update := range payload.Updates {
		if update.IsDriver {
			drivers++
		}
		if update.KBIDs == nil || update.Categories == nil {
			t.Fatalf("expected non-nil slices for update %+v", update)
		}
	}
	if drivers != 1 {
		t.Fatalf("expected exactly one driver update, got %d", drivers)
	}
}

func TestTestModeInstallReportsStatusAndRescans(t *testing.T) {
	manager, recorder := newTestManager(t)
	statuses := make(chan protocol.PatchOperationStatusMessage, 8)
	manager.onStatus = func(msg protocol.PatchOperationStatusMessage) {
		statuses <- msg
	}

	manager.Install(protocol.PatchInstallMessage{
		Type:        "patch_install",
		OperationID: "pat_test",
		Updates: []protocol.PatchTarget{
			{UpdateID: testSecurityUpdate.UpdateID, RevisionNumber: 1},
			{UpdateID: testDefinitionUpdate.UpdateID, RevisionNumber: 1},
		},
		RebootMode: "if_required",
	})

	var terminal *protocol.PatchOperationStatusMessage
	deadline := time.After(15 * time.Second)
	for terminal == nil {
		select {
		case msg := <-statuses:
			if msg.Status != "running" {
				copyMsg := msg
				terminal = &copyMsg
			}
		case <-deadline:
			t.Fatal("timed out waiting for terminal patch operation status")
		}
	}
	if terminal.OperationID != "pat_test" || terminal.Status != "succeeded" {
		t.Fatalf("unexpected terminal status: %+v", terminal)
	}
	if terminal.RebootRequired == nil || !*terminal.RebootRequired {
		t.Fatalf("expected security update to require restart: %+v", terminal)
	}
	if terminal.RebootScheduledAt == "" {
		t.Fatalf("expected automatic restart to be scheduled with if_required mode")
	}
	if len(terminal.Results) != 2 {
		t.Fatalf("expected 2 results, got %d", len(terminal.Results))
	}

	// The post-install scan uploads the remaining missing driver and clears the
	// installed security/definition updates.
	deadline = time.After(15 * time.Second)
	for {
		if recorder.count() > 0 && recorder.latest().Source == "post_install" {
			break
		}
		select {
		case <-deadline:
			t.Fatal("timed out waiting for post-install scan upload")
		case <-time.After(50 * time.Millisecond):
		}
	}
	payload := recorder.latest()
	if !payload.RebootRequired {
		t.Fatal("expected post-install scan to still report reboot required")
	}
	if len(payload.Updates) != 1 || payload.Updates[0].UpdateID != testDriverUpdate.UpdateID {
		t.Fatalf("unexpected remaining updates after install: %+v", payload.Updates)
	}
}

func TestTestModeCancelInterruptsInstall(t *testing.T) {
	manager, _ := newTestManager(t)
	statuses := make(chan protocol.PatchOperationStatusMessage, 8)
	manager.onStatus = func(msg protocol.PatchOperationStatusMessage) {
		statuses <- msg
	}
	manager.Install(protocol.PatchInstallMessage{
		Type:        "patch_install",
		OperationID: "pat_cancel",
		Updates:     []protocol.PatchTarget{{UpdateID: testSecurityUpdate.UpdateID, RevisionNumber: 1}},
		RebootMode:  "never",
	})
	manager.Cancel("pat_cancel")

	deadline := time.After(10 * time.Second)
	for {
		select {
		case msg := <-statuses:
			if msg.Status == "cancelled" {
				if !strings.Contains(msg.Message, "Canceled") {
					t.Fatalf("expected canceled message, got %+v", msg)
				}
				return
			}
		case <-deadline:
			t.Fatal("timed out waiting for cancelled terminal status")
		}
	}
}

func TestTestModeRebootDoesNotRunShutdown(t *testing.T) {
	manager, _ := newTestManager(t)
	manager.Reboot(60)
	manager.CancelReboot()
}
