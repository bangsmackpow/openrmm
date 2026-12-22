//go:build linux

package patch

import (
	"context"
	"os/exec"
	"testing"
	"time"
)

func TestReadOnlyPlatformScanLinux(t *testing.T) {
	_, aptErr := exec.LookPath("apt")
	_, dnfErr := exec.LookPath("dnf")
	if aptErr != nil && dnfErr != nil {
		t.Skip("neither apt nor dnf is installed")
	}
	payload := readOnlyPlatformScan(context.Background(), time.Now().UTC().Format(time.RFC3339), "manual")
	if !payload.OK {
		t.Fatalf("read-only scan failed: %q", payload.Error)
	}
	if payload.OSCaption == "" {
		t.Fatal("expected OS caption from /etc/os-release or uname")
	}
	if payload.Updates == nil {
		t.Fatal("updates slice should be initialized")
	}
	t.Logf("read-only scan: os=%q build=%q updates=%d", payload.OSCaption, payload.OSBuild, len(payload.Updates))
}
