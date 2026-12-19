// Package softwareinv collects full installed-software inventory from the
// Windows uninstall registry and executes verified uninstall operations for
// entries selected in the console. In RMM_SOFTWARE_TEST mode it returns
// deterministic fake inventory so local E2E tests never touch real software.
package softwareinv

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"builtnetworks.com/rmm/agent/internal/protocol"
	"builtnetworks.com/rmm/agent/internal/state"
)

const (
	scanInterval    = 12 * time.Hour
	scanRetryDelay  = 15 * time.Minute
	uploadTimeout   = 60 * time.Second
	uninstallLimit  = 20 * time.Minute
	verifyInterval  = 2 * time.Second
	verifyTimeout   = 60 * time.Second
	maxInventoryRow = 1500
)

type Manager struct {
	identity state.Identity
	logger   *slog.Logger
	client   *http.Client
	testMode bool
	onStatus func(protocol.SoftwareUninstallStatusMessage)

	ctxMu sync.RWMutex
	ctx   context.Context

	scanMu   sync.Mutex
	scanning bool

	uninstallMu     sync.Mutex
	activeOperation string
	cancelUninstall context.CancelFunc

	testMu        sync.Mutex
	testInstalled map[string]protocol.SoftwareInventoryItem
}

func New(
	identity state.Identity,
	logger *slog.Logger,
	onStatus func(protocol.SoftwareUninstallStatusMessage),
) *Manager {
	if logger == nil {
		logger = slog.Default()
	}
	testMode := os.Getenv("RMM_SOFTWARE_TEST") == "1"
	manager := &Manager{
		identity:      identity,
		logger:        logger.With("component", "software-inventory"),
		client:        &http.Client{Timeout: uploadTimeout},
		testMode:      testMode,
		onStatus:      onStatus,
		testInstalled: make(map[string]protocol.SoftwareInventoryItem),
	}
	if testMode {
		for _, item := range testCatalog() {
			manager.testInstalled[inventoryKey(item.RegistryScope, item.RegistryKey)] = item
		}
	}
	return manager
}

func (m *Manager) Run(ctx context.Context) {
	m.setContext(ctx)
	initial := 8*time.Second + time.Duration(time.Now().UnixNano()%int64(12*time.Second))
	if m.testMode {
		initial = 2 * time.Second
	}
	next := time.Now().Add(initial)
	for {
		if ctx.Err() != nil {
			return
		}
		wait := time.Until(next)
		if wait > 0 {
			timer := time.NewTimer(wait)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
		}
		uploaded := m.scanOnce(ctx, "scheduled")
		if uploaded {
			next = time.Now().Add(scanInterval)
		} else {
			next = time.Now().Add(scanRetryDelay)
		}
	}
}

func (m *Manager) setContext(ctx context.Context) {
	m.ctxMu.Lock()
	m.ctx = ctx
	m.ctxMu.Unlock()
}

func (m *Manager) baseContext() context.Context {
	m.ctxMu.RLock()
	defer m.ctxMu.RUnlock()
	if m.ctx != nil {
		return m.ctx
	}
	return context.Background()
}

// RequestScan runs an inventory scan and upload in the background.
func (m *Manager) RequestScan(source string) {
	go m.scanOnce(m.baseContext(), source)
}

// Uninstall executes one uninstall operation at a time and verifies removal.
func (m *Manager) Uninstall(msg protocol.SoftwareUninstallMessage) {
	m.uninstallMu.Lock()
	if m.activeOperation != "" {
		busy := m.activeOperation
		m.uninstallMu.Unlock()
		m.emitFinal(protocol.SoftwareUninstallStatusMessage{
			Type:        "software_uninstall_status",
			OperationID: msg.OperationID,
			Status:      "failed",
			Stage:       "failed",
			Message:     fmt.Sprintf("Another software uninstall (%s) is already running on this device.", busy),
		}, false, false)
		return
	}
	ctx, cancel := context.WithTimeout(m.baseContext(), uninstallLimit)
	m.activeOperation = msg.OperationID
	m.cancelUninstall = cancel
	m.uninstallMu.Unlock()

	go m.runUninstall(ctx, cancel, msg)
}

func (m *Manager) runUninstall(
	ctx context.Context,
	cancel context.CancelFunc,
	msg protocol.SoftwareUninstallMessage,
) {
	m.emit(protocol.SoftwareUninstallStatusMessage{
		Type:        "software_uninstall_status",
		OperationID: msg.OperationID,
		Status:      "running",
		Stage:       "starting",
		Message:     "Preparing to uninstall the application.",
	})

	var outcome uninstallOutcome
	if m.testMode {
		outcome = m.testUninstall(ctx, msg)
	} else {
		outcome = realUninstall(ctx, msg, m.emit)
	}

	removed := outcome.Removed
	rebootRequired := outcome.RebootRequired
	m.emitFinal(protocol.SoftwareUninstallStatusMessage{
		Type:           "software_uninstall_status",
		OperationID:    msg.OperationID,
		Status:         outcome.Status,
		Stage:          outcome.Stage,
		Message:        outcome.Message,
		Removed:        &removed,
		RebootRequired: &rebootRequired,
	}, removed, rebootRequired)

	m.logger.Info("software uninstall finished",
		"operationId", msg.OperationID,
		"registryScope", msg.RegistryScope,
		"status", outcome.Status,
		"removed", outcome.Removed,
		"rebootRequired", outcome.RebootRequired,
	)

	cancel()
	m.uninstallMu.Lock()
	if m.activeOperation == msg.OperationID {
		m.activeOperation = ""
		m.cancelUninstall = nil
	}
	m.uninstallMu.Unlock()

	if m.baseContext().Err() == nil {
		go m.scanOnce(m.baseContext(), "post_uninstall")
	}
}

type uninstallOutcome struct {
	Status         string
	Stage          string
	Message        string
	Removed        bool
	RebootRequired bool
}

func (m *Manager) emit(msg protocol.SoftwareUninstallStatusMessage) {
	if m.onStatus != nil {
		m.onStatus(msg)
	}
}

func (m *Manager) emitFinal(msg protocol.SoftwareUninstallStatusMessage, removed bool, rebootRequired bool) {
	m.emit(msg)
	m.logger.Debug("software uninstall status", "status", msg.Status, "removed", removed, "rebootRequired", rebootRequired)
}

func (m *Manager) scanOnce(ctx context.Context, source string) bool {
	m.scanMu.Lock()
	if m.scanning {
		m.scanMu.Unlock()
		return false
	}
	m.scanning = true
	m.scanMu.Unlock()
	defer func() {
		m.scanMu.Lock()
		m.scanning = false
		m.scanMu.Unlock()
	}()

	if ctx.Err() != nil {
		return false
	}
	scannedAt := time.Now().UTC().Format(time.RFC3339)
	payload := protocol.SoftwareInventoryUpload{
		ScannedAt: scannedAt,
		Source:    source,
		OK:        true,
		Items:     []protocol.SoftwareInventoryItem{},
	}
	var items []protocol.SoftwareInventoryItem
	var err error
	if m.testMode {
		items = m.testInventory()
	} else {
		items, err = scanInstalledSoftware()
	}
	if err != nil {
		payload.OK = false
		payload.Error = err.Error()
	} else {
		if len(items) > maxInventoryRow {
			items = items[:maxInventoryRow]
		}
		if items == nil {
			items = []protocol.SoftwareInventoryItem{}
		}
		payload.Items = items
	}

	if uploadErr := m.uploadInventory(ctx, payload); uploadErr != nil {
		m.logger.Warn("software inventory upload failed", "source", source, "error", uploadErr)
		return false
	}
	m.logger.Info("software inventory uploaded", "source", source, "ok", payload.OK, "items", len(payload.Items))
	return payload.OK
}

func (m *Manager) uploadInventory(ctx context.Context, payload protocol.SoftwareInventoryUpload) error {
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	url := strings.TrimRight(m.identity.Server, "/") + "/agent/v1/software/inventory"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+m.identity.DeviceID+"."+m.identity.DeviceSecret)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "rmm-agent/software-inventory")
	response, err := m.client.Do(req)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		responseBody, _ := io.ReadAll(io.LimitReader(response.Body, 1024))
		return fmt.Errorf("software inventory upload HTTP %d: %s", response.StatusCode, strings.TrimSpace(string(responseBody)))
	}
	return nil
}

func inventoryKey(scope, registryKey string) string {
	return scope + "\x00" + registryKey
}

func testCatalog() []protocol.SoftwareInventoryItem {
	return []protocol.SoftwareInventoryItem{
		{
			RegistryScope:   "hklm64",
			RegistryKey:     "{11111111-1111-1111-1111-111111111111}",
			DisplayName:     "OpenRMM Test App",
			DisplayVersion:  "1.2.3",
			Publisher:       "BuiltNetwork QA",
			InstallDate:     "2026-01-15",
			EstimatedSizeKb: 20480,
			InstallLocation: `C:\Program Files\OpenRMM Test App`,
		},
		{
			RegistryScope:   "hklm32",
			RegistryKey:     "{22222222-2222-2222-2222-222222222222}",
			DisplayName:     "OpenRMM Legacy Helper",
			DisplayVersion:  "4.0.1",
			Publisher:       "BuiltNetwork QA",
			InstallDate:     "2025-11-02",
			EstimatedSizeKb: 4096,
			InstallLocation: `C:\Program Files (x86)\OpenRMM Legacy Helper`,
		},
	}
}

func (m *Manager) testInventory() []protocol.SoftwareInventoryItem {
	m.testMu.Lock()
	defer m.testMu.Unlock()
	items := make([]protocol.SoftwareInventoryItem, 0, len(m.testInstalled))
	for _, item := range m.testInstalled {
		items = append(items, item)
	}
	sort.Slice(items, func(i, j int) bool {
		left := strings.ToLower(items[i].DisplayName)
		right := strings.ToLower(items[j].DisplayName)
		if left != right {
			return left < right
		}
		return items[i].RegistryKey < items[j].RegistryKey
	})
	return items
}

func (m *Manager) testUninstall(ctx context.Context, msg protocol.SoftwareUninstallMessage) uninstallOutcome {
	select {
	case <-ctx.Done():
		return uninstallOutcome{Status: "failed", Stage: "failed", Message: "Uninstall canceled because the agent stopped."}
	case <-time.After(400 * time.Millisecond):
	}
	key := inventoryKey(msg.RegistryScope, msg.RegistryKey)
	m.testMu.Lock()
	_, present := m.testInstalled[key]
	if present {
		delete(m.testInstalled, key)
	}
	m.testMu.Unlock()
	if !present {
		return uninstallOutcome{
			Status:  "succeeded",
			Stage:   "verified",
			Message: "Application was already removed from the inventory.",
			Removed: true,
		}
	}
	m.emit(protocol.SoftwareUninstallStatusMessage{
		Type:        "software_uninstall_status",
		OperationID: msg.OperationID,
		Status:      "running",
		Stage:       "verifying",
		Message:     "Verifying the application was removed from the inventory.",
	})
	return uninstallOutcome{
		Status:  "succeeded",
		Stage:   "verified",
		Message: "Uninstall completed and removal was verified by the inventory rescan.",
		Removed: true,
	}
}

// VerifyUninstallPolling waits until an inventory entry disappears or times out.
// It is shared by platform implementations and kept here so the polling timing
// and error behavior are easy to test.
func verifyRemoved(ctx context.Context, isPresent func() (bool, error)) (bool, error) {
	deadline := time.Now().Add(verifyTimeout)
	for {
		present, err := isPresent()
		if err != nil {
			return false, err
		}
		if !present {
			return true, nil
		}
		if time.Now().After(deadline) {
			return false, nil
		}
		select {
		case <-ctx.Done():
			return false, ctx.Err()
		case <-time.After(verifyInterval):
		}
	}
}

// IsUnsupportedError is used by platform stubs to classify non-Windows agents.
var ErrUnsupported = errors.New("software inventory is only supported on Windows agents")
