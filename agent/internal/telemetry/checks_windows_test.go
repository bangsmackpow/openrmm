//go:build windows

package telemetry

import (
	"os"
	"path/filepath"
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
