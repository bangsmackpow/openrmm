//go:build windows

package telemetry

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestProbeProcessWindows(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	name := filepath.Base(exe)
	obs := probeProcess(name)
	if !obs.Healthy {
		t.Fatalf("expected current test process %q to be detected: %+v", name, obs)
	}
	missing := probeProcess("openrmm-definitely-not-running.exe")
	if missing.Healthy {
		t.Fatalf("expected missing process to report unhealthy: %+v", missing)
	}
}

func TestRunCheckPowerShellEncodedCommand(t *testing.T) {
	output, err := runCheckPowerShell(context.Background(), "Write-Output 'ok'")
	if err != nil {
		t.Fatalf("runCheckPowerShell: %v", err)
	}
	if string(output) != "ok" {
		t.Fatalf("expected encoded command output %q, got %q", "ok", string(output))
	}
}

func TestEvaluateScheduledTaskStatus(t *testing.T) {
	healthy := evaluateScheduledTaskStatus("\\Backup\\Nightly", scheduledTaskStatus{
		State:          "Ready",
		LastRunTime:    "2026-12-22T12:00:00.0000000Z",
		LastTaskResult: 0,
	})
	if !healthy.Healthy || !strings.Contains(healthy.Detail, "succeeded") {
		t.Fatalf("expected ready task with zero result to be healthy: %+v", healthy)
	}
	disabled := evaluateScheduledTaskStatus("\\Backup\\Nightly", scheduledTaskStatus{State: "Disabled"})
	if disabled.Healthy {
		t.Fatalf("expected disabled task to fail: %+v", disabled)
	}
	running := evaluateScheduledTaskStatus("\\Backup\\Nightly", scheduledTaskStatus{State: "Running", LastTaskResult: 267009})
	if !running.Healthy {
		t.Fatalf("expected running task to be healthy: %+v", running)
	}
	neverRun := evaluateScheduledTaskStatus("\\Backup\\Nightly", scheduledTaskStatus{State: "Ready", LastTaskResult: 267011})
	if !neverRun.Healthy || !strings.Contains(neverRun.Detail, "has not run yet") {
		t.Fatalf("expected never-run task to be healthy: %+v", neverRun)
	}
	failed := evaluateScheduledTaskStatus("\\Backup\\Nightly", scheduledTaskStatus{
		State:          "Ready",
		LastRunTime:    "2026-12-22T12:00:00.0000000Z",
		LastTaskResult: 1,
	})
	if failed.Healthy || !strings.Contains(failed.Detail, "0x1") {
		t.Fatalf("expected failed task result to fail with code: %+v", failed)
	}
}

func TestEvaluateDefenderStatus(t *testing.T) {
	healthyStatus := defenderStatus{
		AntivirusEnabled:          true,
		RealTimeProtectionEnabled: true,
		SignatureAge:              1,
		SignatureVersion:          "1.0.0.0",
	}
	if observation := evaluateDefenderStatus("full", 7, healthyStatus); !observation.Healthy {
		t.Fatalf("expected healthy Defender status: %+v", observation)
	}
	if observation := evaluateDefenderStatus("realtime", 7, healthyStatus); !observation.Healthy {
		t.Fatalf("expected realtime check to pass: %+v", observation)
	}
	if observation := evaluateDefenderStatus("signatures", 7, healthyStatus); !observation.Healthy {
		t.Fatalf("expected signature age check to pass: %+v", observation)
	}

	disabledRealtime := healthyStatus
	disabledRealtime.RealTimeProtectionEnabled = false
	if observation := evaluateDefenderStatus("full", 7, disabledRealtime); observation.Healthy {
		t.Fatalf("expected full check to fail without real-time protection: %+v", observation)
	}
	if observation := evaluateDefenderStatus("realtime", 7, disabledRealtime); observation.Healthy {
		t.Fatalf("expected realtime check to fail without real-time protection: %+v", observation)
	}
	// The signatures aspect intentionally ignores protection state.
	if observation := evaluateDefenderStatus("signatures", 7, disabledRealtime); !observation.Healthy {
		t.Fatalf("expected signatures check to ignore protection state: %+v", observation)
	}

	staleSignatures := healthyStatus
	staleSignatures.SignatureAge = 10
	if observation := evaluateDefenderStatus("signatures", 7, staleSignatures); observation.Healthy {
		t.Fatalf("expected stale signature check to fail: %+v", observation)
	}
	if observation := evaluateDefenderStatus("full", 7, staleSignatures); observation.Healthy {
		t.Fatalf("expected full check to fail with stale signatures: %+v", observation)
	}
}
