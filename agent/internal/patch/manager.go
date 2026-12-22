// Package patch implements Windows patch inventory and update installation
// using the built-in Windows Update Agent COM API through embedded PowerShell
// scripts. In RMM_PATCH_TEST mode it returns deterministic fake data so local
// E2E tests never touch the real Windows Update service.
package patch

import (
	"bufio"
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"builtnetworks.com/rmm/agent/internal/executor"
	"builtnetworks.com/rmm/agent/internal/protocol"
	"builtnetworks.com/rmm/agent/internal/state"
	"builtnetworks.com/rmm/agent/internal/winenv"
)

//go:embed scripts/scan.ps1
var scanScript string

//go:embed scripts/install.ps1
var installScript string

const (
	scanInterval    = 12 * time.Hour
	scanRetryDelay  = 15 * time.Minute
	scanTimeout     = 20 * time.Minute
	installTimeout  = 3 * time.Hour
	uploadTimeout   = 60 * time.Second
	defaultRebootIn = 60
)

type Manager struct {
	identity state.Identity
	logger   *slog.Logger
	client   *http.Client
	testMode bool
	onStatus func(protocol.PatchOperationStatusMessage)

	ctxMu sync.RWMutex
	ctx   context.Context

	scanMu   sync.Mutex
	scanning bool

	installMu       sync.Mutex
	activeOperation string
	cancelInstall   context.CancelFunc

	testMu             sync.Mutex
	testInstalled      map[string]bool
	testRebootRequired bool
}

func New(identity state.Identity, logger *slog.Logger, onStatus func(protocol.PatchOperationStatusMessage)) *Manager {
	if logger == nil {
		logger = slog.Default()
	}
	return &Manager{
		identity:      identity,
		logger:        logger.With("component", "patch"),
		client:        &http.Client{Timeout: uploadTimeout},
		testMode:      os.Getenv("RMM_PATCH_TEST") == "1",
		onStatus:      onStatus,
		testInstalled: make(map[string]bool),
	}
}

// Run starts the periodic patch scan loop and blocks until ctx is canceled.
func (m *Manager) Run(ctx context.Context) {
	m.setContext(ctx)
	initial := 15*time.Second + time.Duration(time.Now().UnixNano()%int64(15*time.Second))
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

// RequestScan runs an on-demand scan and upload. Concurrent scans are skipped.
func (m *Manager) RequestScan(source string) {
	go m.scanOnce(m.baseContext(), source)
}

// Install runs one update installation operation at a time.
func (m *Manager) Install(msg protocol.PatchInstallMessage) {
	if runtime.GOOS != "windows" && !m.testMode {
		m.emitStatus(protocol.PatchOperationStatusMessage{
			Type:        "patch_operation_status",
			OperationID: msg.OperationID,
			Status:      "failed",
			Stage:       "failed",
			Error:       "Patch installation is only supported on Windows endpoints.",
		})
		return
	}
	m.installMu.Lock()
	if m.activeOperation != "" {
		busy := m.activeOperation
		m.installMu.Unlock()
		m.emitStatus(protocol.PatchOperationStatusMessage{
			Type:        "patch_operation_status",
			OperationID: msg.OperationID,
			Status:      "failed",
			Stage:       "failed",
			Error:       fmt.Sprintf("Another patch operation (%s) is already running on this device.", busy),
		})
		return
	}
	ctx, cancel := context.WithCancel(m.baseContext())
	m.activeOperation = msg.OperationID
	m.cancelInstall = cancel
	m.installMu.Unlock()

	go m.runInstall(ctx, cancel, msg)
}

// Cancel stops the active install operation when the id matches.
func (m *Manager) Cancel(operationID string) {
	m.installMu.Lock()
	cancel := m.cancelInstall
	active := m.activeOperation
	m.installMu.Unlock()
	if active == operationID && cancel != nil {
		cancel()
	}
}

// Reboot schedules a Windows restart with a visible countdown.
func (m *Manager) Reboot(delaySeconds int) {
	if delaySeconds <= 0 || delaySeconds > 300 {
		delaySeconds = defaultRebootIn
	}
	if _, err := m.scheduleRestart(delaySeconds); err != nil {
		m.logger.Warn("patch restart failed", "error", err)
	} else {
		m.logger.Info("patch restart scheduled", "delaySeconds", delaySeconds)
	}
}

// CancelReboot aborts a pending restart countdown.
func (m *Manager) CancelReboot() {
	if err := m.cancelRestart(); err != nil {
		m.logger.Warn("patch restart cancel failed", "error", err)
	} else {
		m.logger.Info("patch restart canceled")
	}
}

func (m *Manager) emitStatus(msg protocol.PatchOperationStatusMessage) {
	if m.onStatus != nil {
		m.onStatus(msg)
	}
}

func (m *Manager) scanOnce(ctx context.Context, source string) bool {
	m.installMu.Lock()
	busy := m.activeOperation != ""
	m.installMu.Unlock()
	if busy {
		m.logger.Debug("skipping patch scan while install is running", "source", source)
		return false
	}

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
	var payload protocol.PatchScanUpload
	if m.testMode {
		payload = m.testScan(scannedAt, source)
	} else if runtime.GOOS != "windows" {
		payload = readOnlyPlatformScan(ctx, scannedAt, source)
	} else {
		payload = m.realScan(ctx, scannedAt, source)
	}
	if ctx.Err() != nil {
		return false
	}
	if err := m.uploadScan(ctx, payload); err != nil {
		m.logger.Warn("patch scan upload failed", "source", source, "error", err)
		return false
	}
	m.logger.Info("patch scan uploaded", "source", source, "missing", len(payload.Updates), "ok", payload.OK)
	return true
}

func (m *Manager) realScan(ctx context.Context, scannedAt, source string) protocol.PatchScanUpload {
	payload := protocol.PatchScanUpload{
		ScannedAt:       scannedAt,
		Source:          source,
		OK:              false,
		Updates:         []protocol.PatchUpdate{},
		RecentInstalled: []protocol.PatchInstalled{},
	}
	runCtx, cancel := context.WithTimeout(ctx, scanTimeout)
	defer cancel()

	var lines []string
	run := runPowerShellScript(runCtx, scanScript, nil, func(line string) {
		lines = append(lines, line)
	})
	if run.StartErr != nil {
		payload.Error = "start patch scan: " + run.StartErr.Error()
		return payload
	}
	if run.Canceled {
		payload.Error = "Patch scan was canceled."
		return payload
	}
	if run.TimedOut {
		payload.Error = "Patch scan timed out."
		return payload
	}

	var output *scriptScanOutput
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if !strings.HasPrefix(line, "{") {
			continue
		}
		var candidate scriptScanOutput
		if err := json.Unmarshal([]byte(line), &candidate); err == nil {
			output = &candidate
			break
		}
	}
	if output == nil {
		detail := strings.TrimSpace(run.Stderr)
		if detail == "" && run.ExitErr != nil {
			detail = run.ExitErr.Error()
		}
		if detail == "" {
			detail = "Windows Update scan returned no result."
		}
		payload.Error = detail
		return payload
	}
	if !output.OK {
		msg := strings.TrimSpace(output.Error)
		if msg == "" {
			msg = "Windows Update scan failed."
		}
		payload.Error = msg
		return payload
	}
	payload.OK = true
	payload.OSCaption = output.OSCaption
	payload.OSBuild = output.OSBuild
	payload.RebootRequired = output.RebootRequired
	payload.Updates = normalizeUpdates(output.Updates)
	payload.RecentInstalled = normalizeInstalled(output.RecentInstalled)
	return payload
}

func (m *Manager) runInstall(ctx context.Context, cancel context.CancelFunc, msg protocol.PatchInstallMessage) {
	defer func() {
		cancel()
		m.installMu.Lock()
		if m.activeOperation == msg.OperationID {
			m.activeOperation = ""
			m.cancelInstall = nil
		}
		m.installMu.Unlock()
	}()

	m.logger.Info("patch install starting", "operationId", msg.OperationID, "targets", len(msg.Updates), "rebootMode", msg.RebootMode)

	var outcome installOutcome
	if m.testMode {
		outcome = m.testInstall(ctx, msg)
	} else {
		outcome = m.realInstall(ctx, msg, func(status protocol.PatchOperationStatusMessage) {
			m.emitStatus(status)
		})
	}

	if ctx.Err() != nil && outcome.status == "" {
		outcome = installOutcome{
			status:  "cancelled",
			stage:   "cancelled",
			message: "Canceled by operator.",
		}
	}
	if outcome.status == "" {
		outcome.status = "failed"
		outcome.stage = "failed"
		outcome.errorText = "Patch installation did not return a result."
	}

	rebootRequired := outcome.rebootRequired
	statusMsg := protocol.PatchOperationStatusMessage{
		Type:           "patch_operation_status",
		OperationID:    msg.OperationID,
		Status:         outcome.status,
		Stage:          outcome.stage,
		Message:        outcome.message,
		Error:          outcome.errorText,
		RebootRequired: &rebootRequired,
		Results:        outcome.results,
	}

	if msg.RebootMode == "if_required" && outcome.rebootRequired && (outcome.status == "succeeded" || outcome.status == "partial") {
		rebootAt, err := m.scheduleRestart(defaultRebootIn)
		if err != nil {
			m.logger.Warn("automatic patch restart failed", "operationId", msg.OperationID, "error", err)
			if statusMsg.Error == "" {
				statusMsg.Error = "Updates installed, but scheduling the restart failed: " + err.Error()
			}
		} else {
			statusMsg.RebootScheduledAt = rebootAt.UTC().Format(time.RFC3339)
		}
	}

	m.emitStatus(statusMsg)
	m.logger.Info("patch install finished", "operationId", msg.OperationID, "status", outcome.status, "rebootRequired", outcome.rebootRequired)

	// Release the busy slot before the post-install scan.
	cancel()
	m.installMu.Lock()
	if m.activeOperation == msg.OperationID {
		m.activeOperation = ""
		m.cancelInstall = nil
	}
	m.installMu.Unlock()
	if outcome.status != "cancelled" && m.baseContext().Err() == nil {
		go m.scanOnce(m.baseContext(), "post_install")
	}
}

type installOutcome struct {
	status         string
	stage          string
	message        string
	errorText      string
	rebootRequired bool
	results        []protocol.PatchUpdateResult
}

func (m *Manager) realInstall(ctx context.Context, msg protocol.PatchInstallMessage, emit func(protocol.PatchOperationStatusMessage)) installOutcome {
	targetsJSON, err := json.Marshal(msg.Updates)
	if err != nil {
		return installOutcome{status: "failed", stage: "failed", errorText: "encode patch targets: " + err.Error()}
	}
	runCtx, cancel := context.WithTimeout(ctx, installTimeout)
	defer cancel()

	env := []string{"RMM_PATCH_TARGETS_JSON=" + string(targetsJSON)}
	var outcome installOutcome
	resultReceived := false

	run := runPowerShellScript(runCtx, installScript, env, func(line string) {
		trimmed := strings.TrimSpace(line)
		if !strings.HasPrefix(trimmed, "{") {
			return
		}
		var event installScriptEvent
		if err := json.Unmarshal([]byte(trimmed), &event); err != nil {
			return
		}
		switch event.Event {
		case "stage":
			if event.Stage != "" && !resultReceived {
				emit(protocol.PatchOperationStatusMessage{
					Type:        "patch_operation_status",
					OperationID: msg.OperationID,
					Status:      "running",
					Stage:       event.Stage,
					Progress:    event.Progress,
					Message:     event.Message,
				})
			}
		case "result":
			resultReceived = true
			outcome = installOutcome{
				status:         normalizeScriptStatus(event.Status),
				stage:          normalizeScriptStatus(event.Status),
				message:        event.Message,
				errorText:      event.Error,
				rebootRequired: event.RebootRequired != nil && *event.RebootRequired,
				results:        event.Results,
			}
		}
	})

	if ctx.Err() != nil {
		return installOutcome{status: "cancelled", stage: "cancelled", message: "Canceled by operator."}
	}
	if run.StartErr != nil {
		return installOutcome{status: "failed", stage: "failed", errorText: "start patch install: " + run.StartErr.Error()}
	}
	if run.TimedOut {
		return installOutcome{
			status:         "failed",
			stage:          "failed",
			message:        "Patch installation timed out.",
			errorText:      "Patch installation exceeded the maximum allowed time.",
			rebootRequired: outcome.rebootRequired,
			results:        outcome.results,
		}
	}
	if resultReceived {
		return outcome
	}
	detail := strings.TrimSpace(run.Stderr)
	if detail == "" && run.ExitErr != nil {
		detail = run.ExitErr.Error()
	}
	if detail == "" {
		detail = "Windows Update install returned no result."
	}
	return installOutcome{
		status:         "failed",
		stage:          "failed",
		errorText:      detail,
		rebootRequired: outcome.rebootRequired,
		results:        outcome.results,
	}
}

func (m *Manager) uploadScan(ctx context.Context, payload protocol.PatchScanUpload) error {
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	url := strings.TrimRight(m.identity.Server, "/") + "/agent/v1/patches"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+m.identity.DeviceID+"."+m.identity.DeviceSecret)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "rmm-agent/patch")
	response, err := m.client.Do(req)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		responseBody, _ := io.ReadAll(io.LimitReader(response.Body, 1024))
		return fmt.Errorf("patch upload HTTP %d: %s", response.StatusCode, strings.TrimSpace(string(responseBody)))
	}
	return nil
}

func (m *Manager) scheduleRestart(delaySeconds int) (time.Time, error) {
	rebootAt := time.Now().UTC().Add(time.Duration(delaySeconds) * time.Second)
	if m.testMode {
		return rebootAt, nil
	}
	if runtime.GOOS != "windows" {
		return time.Time{}, errors.New("restart is only supported on Windows")
	}
	ctx, cancel := context.WithTimeout(m.baseContext(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "shutdown.exe", "/r", "/t", strconv.Itoa(delaySeconds), "/c", "OpenRMM patch restart requested by an administrator.")
	executor.ConfigureBackgroundCommand(cmd)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return time.Time{}, fmt.Errorf("shutdown.exe: %w (%s)", err, strings.TrimSpace(string(out)))
	}
	return rebootAt, nil
}

func (m *Manager) cancelRestart() error {
	if m.testMode {
		return nil
	}
	if runtime.GOOS != "windows" {
		return errors.New("restart cancel is only supported on Windows")
	}
	ctx, cancel := context.WithTimeout(m.baseContext(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "shutdown.exe", "/a")
	executor.ConfigureBackgroundCommand(cmd)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("shutdown.exe /a: %w", err)
	}
	message := strings.TrimSpace(string(out))
	if message != "" {
		return errors.New(message)
	}
	return nil
}

type scriptScanOutput struct {
	OK              bool                      `json:"ok"`
	Error           string                    `json:"error"`
	OSCaption       string                    `json:"osCaption"`
	OSBuild         string                    `json:"osBuild"`
	RebootRequired  bool                      `json:"rebootRequired"`
	Updates         []protocol.PatchUpdate    `json:"updates"`
	RecentInstalled []protocol.PatchInstalled `json:"recentInstalled"`
}

type installScriptEvent struct {
	Event          string                       `json:"event"`
	Stage          string                       `json:"stage"`
	Progress       *int                         `json:"progress"`
	Message        string                       `json:"message"`
	Status         string                       `json:"status"`
	RebootRequired *bool                        `json:"rebootRequired"`
	Results        []protocol.PatchUpdateResult `json:"results"`
	Error          string                       `json:"error"`
}

func normalizeUpdates(input []protocol.PatchUpdate) []protocol.PatchUpdate {
	out := make([]protocol.PatchUpdate, 0, len(input))
	for _, update := range input {
		if update.KBIDs == nil {
			update.KBIDs = []string{}
		}
		if update.Categories == nil {
			update.Categories = []string{}
		}
		out = append(out, update)
	}
	return out
}

func normalizeInstalled(input []protocol.PatchInstalled) []protocol.PatchInstalled {
	out := make([]protocol.PatchInstalled, 0, len(input))
	out = append(out, input...)
	return out
}

func normalizeScriptStatus(status string) string {
	switch status {
	case "succeeded", "partial", "failed", "cancelled", "interrupted":
		return status
	default:
		return "failed"
	}
}

type scriptRunResult struct {
	ExitErr  error
	Stderr   string
	StartErr error
	Canceled bool
	TimedOut bool
}

func runPowerShellScript(ctx context.Context, script string, extraEnv []string, onStdoutLine func(string)) scriptRunResult {
	engine, err := executor.ResolveEngine("auto")
	if err != nil {
		return scriptRunResult{StartErr: err}
	}
	tmpDir, err := os.MkdirTemp("", "rmm-patch-*")
	if err != nil {
		return scriptRunResult{StartErr: fmt.Errorf("prepare patch directory: %w", err)}
	}
	defer os.RemoveAll(tmpDir)

	scriptPath := filepath.Join(tmpDir, "patch.ps1")
	// Windows PowerShell 5.1 needs a BOM to decode non-ASCII script text as UTF-8.
	data := append([]byte{0xEF, 0xBB, 0xBF}, []byte(script)...)
	if err := os.WriteFile(scriptPath, data, 0o600); err != nil {
		return scriptRunResult{StartErr: fmt.Errorf("write patch script: %w", err)}
	}

	args := []string{"-NoLogo", "-NoProfile", "-NonInteractive"}
	if runtime.GOOS == "windows" {
		args = append(args, "-ExecutionPolicy", "Bypass")
	}
	args = append(args, "-File", scriptPath)

	cmd := exec.CommandContext(ctx, engine.Path, args...)
	cmd.Dir = tmpDir
	baseEnv := os.Environ()
	if engine.Kind == "powershell" && runtime.GOOS == "windows" {
		baseEnv = winenv.ForWindowsPowerShell(baseEnv)
	}
	cmd.Env = append(baseEnv, extraEnv...)
	executor.ConfigureBackgroundCommand(cmd)
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		return executor.KillProcessTree(cmd.Process)
	}
	cmd.WaitDelay = 5 * time.Second

	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		return scriptRunResult{StartErr: fmt.Errorf("stdout pipe: %w", err)}
	}
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		return scriptRunResult{StartErr: fmt.Errorf("stderr pipe: %w", err)}
	}
	if err := cmd.Start(); err != nil {
		return scriptRunResult{StartErr: err}
	}

	stderrBuf := &cappedBuffer{limit: 8192}
	var readers sync.WaitGroup
	readers.Add(2)
	go func() {
		defer readers.Done()
		scanner := bufio.NewScanner(stdoutPipe)
		scanner.Buffer(make([]byte, 64*1024), 2*1024*1024)
		for scanner.Scan() {
			if onStdoutLine != nil {
				onStdoutLine(scanner.Text())
			}
		}
	}()
	go func() {
		defer readers.Done()
		_, _ = io.Copy(stderrBuf, stderrPipe)
	}()

	waitErr := cmd.Wait()
	readers.Wait()

	result := scriptRunResult{ExitErr: waitErr, Stderr: strings.TrimSpace(stderrBuf.String())}
	if waitErr != nil {
		if errors.Is(ctx.Err(), context.Canceled) {
			result.Canceled = true
		} else if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			result.TimedOut = true
		}
	}
	return result
}

type cappedBuffer struct {
	buf   bytes.Buffer
	limit int
}

func (c *cappedBuffer) Write(p []byte) (int, error) {
	if c.buf.Len() < c.limit {
		remaining := c.limit - c.buf.Len()
		chunk := p
		if len(chunk) > remaining {
			chunk = chunk[:remaining]
		}
		_, _ = c.buf.Write(chunk)
	}
	return len(p), nil
}

func (c *cappedBuffer) String() string {
	return c.buf.String()
}

// --- deterministic test backend for local E2E runs -------------------------

var (
	testSecurityUpdate = protocol.PatchUpdate{
		UpdateID:       "11111111-1111-1111-1111-111111111111",
		RevisionNumber: 1,
		KBIDs:          []string{"KB5030001"},
		Title:          "Security Update for Windows (test)",
		Categories:     []string{"Security Updates", "Updates"},
		Severity:       "Critical",
		SizeBytes:      134217728,
		RebootBehavior: "CanRequestReboot",
	}
	testDefinitionUpdate = protocol.PatchUpdate{
		UpdateID:       "22222222-2222-2222-2222-222222222222",
		RevisionNumber: 1,
		KBIDs:          []string{"KB5030002"},
		Title:          "Definition Update for Microsoft Defender (test)",
		Categories:     []string{"Definition Updates", "Updates"},
		SizeBytes:      25165824,
		RebootBehavior: "Never",
	}
	testDriverUpdate = protocol.PatchUpdate{
		UpdateID:       "33333333-3333-3333-3333-333333333333",
		RevisionNumber: 1,
		KBIDs:          []string{"KB5030003"},
		Title:          "Network Adapter Driver (test)",
		Categories:     []string{"Drivers"},
		SizeBytes:      52428800,
		RebootBehavior: "CanRequestReboot",
		IsDriver:       true,
	}
)

func (m *Manager) testCatalog() []protocol.PatchUpdate {
	return []protocol.PatchUpdate{testSecurityUpdate, testDefinitionUpdate, testDriverUpdate}
}

func (m *Manager) testScan(scannedAt, source string) protocol.PatchScanUpload {
	m.testMu.Lock()
	installed := make(map[string]bool, len(m.testInstalled))
	for id, value := range m.testInstalled {
		installed[id] = value
	}
	rebootRequired := m.testRebootRequired
	m.testMu.Unlock()

	updates := make([]protocol.PatchUpdate, 0)
	for _, update := range m.testCatalog() {
		if !installed[update.UpdateID] {
			updates = append(updates, update)
		}
	}
	recent := make([]protocol.PatchInstalled, 0)
	for _, update := range m.testCatalog() {
		if installed[update.UpdateID] && len(update.KBIDs) > 0 {
			recent = append(recent, protocol.PatchInstalled{KBID: update.KBIDs[0], Title: update.Title, InstalledOn: "2026-12-18"})
		}
	}
	return protocol.PatchScanUpload{
		ScannedAt:       scannedAt,
		Source:          source,
		OK:              true,
		OSCaption:       "Windows 11 Pro (test)",
		OSBuild:         "10.0.26100.9999",
		RebootRequired:  rebootRequired,
		Updates:         updates,
		RecentInstalled: recent,
	}
}

func (m *Manager) testInstall(ctx context.Context, msg protocol.PatchInstallMessage) installOutcome {
	emit := func(status, stage, message string, progress *int) {
		m.emitStatus(protocol.PatchOperationStatusMessage{
			Type:        "patch_operation_status",
			OperationID: msg.OperationID,
			Status:      status,
			Stage:       stage,
			Progress:    progress,
			Message:     message,
		})
	}
	progress := func(value int) *int { return &value }

	emit("running", "downloading", fmt.Sprintf("Downloading %d update(s)…", len(msg.Updates)), progress(15))
	if !sleepContext(ctx, 250*time.Millisecond) {
		return installOutcome{status: "cancelled", stage: "cancelled", message: "Canceled by operator."}
	}
	emit("running", "installing", fmt.Sprintf("Installing %d update(s)…", len(msg.Updates)), progress(65))
	if !sleepContext(ctx, 300*time.Millisecond) {
		return installOutcome{status: "cancelled", stage: "cancelled", message: "Canceled by operator."}
	}

	results := make([]protocol.PatchUpdateResult, 0, len(msg.Updates))
	installedCount := 0
	var requiresReboot bool
	for _, target := range msg.Updates {
		var matched *protocol.PatchUpdate
		for _, update := range m.testCatalog() {
			if strings.EqualFold(update.UpdateID, target.UpdateID) {
				copyUpdate := update
				matched = &copyUpdate
				break
			}
		}
		if matched == nil {
			results = append(results, protocol.PatchUpdateResult{
				UpdateID:       target.UpdateID,
				RevisionNumber: target.RevisionNumber,
				KBIDs:          []string{},
				Result:         "skipped",
				Error:          "Update is no longer applicable or is already installed.",
			})
			continue
		}
		m.testMu.Lock()
		already := m.testInstalled[matched.UpdateID]
		m.testInstalled[matched.UpdateID] = true
		if matched.UpdateID == testSecurityUpdate.UpdateID {
			m.testRebootRequired = true
		}
		m.testMu.Unlock()
		if already {
			results = append(results, protocol.PatchUpdateResult{
				UpdateID:       matched.UpdateID,
				RevisionNumber: matched.RevisionNumber,
				KBIDs:          matched.KBIDs,
				Title:          matched.Title,
				ResultCode:     2,
				Result:         "skipped",
				Error:          "Update is already installed.",
			})
			continue
		}
		installedCount++
		if matched.UpdateID == testSecurityUpdate.UpdateID {
			requiresReboot = true
		}
		results = append(results, protocol.PatchUpdateResult{
			UpdateID:       matched.UpdateID,
			RevisionNumber: matched.RevisionNumber,
			KBIDs:          matched.KBIDs,
			Title:          matched.Title,
			ResultCode:     2,
			Result:         "succeeded",
		})
	}
	status := "succeeded"
	message := fmt.Sprintf("Installed %d update(s).", installedCount)
	if installedCount == 0 {
		message = "Selected updates were already installed or are no longer applicable."
	}
	emit("running", "rescanning", "Refreshing update inventory…", progress(90))
	return installOutcome{
		status:         status,
		stage:          status,
		message:        message,
		rebootRequired: requiresReboot,
		results:        results,
	}
}

func sleepContext(ctx context.Context, duration time.Duration) bool {
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}
