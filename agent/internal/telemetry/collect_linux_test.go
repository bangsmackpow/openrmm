//go:build linux

package telemetry

import (
	"testing"
	"time"
)

func TestLinuxCollectMetricSampleLive(t *testing.T) {
	var sampler cpuSampler
	first, err := collectMetricSample(&sampler)
	if err != nil {
		t.Skipf("live /proc metric collection unavailable in this environment: %v", err)
	}
	if first.MemoryTotalBytes == 0 || first.MemoryAvailableBytes > first.MemoryTotalBytes {
		t.Fatalf("invalid memory sample: %+v", first)
	}
	if len(first.Disks) == 0 {
		t.Fatalf("expected at least one real disk mount in /proc/mounts: %+v", first)
	}
	if first.CPUPercent < 0 || first.CPUPercent > 100 {
		t.Fatalf("CPU out of range: %v", first.CPUPercent)
	}
	time.Sleep(50 * time.Millisecond)
	second, err := collectMetricSample(&sampler)
	if err != nil {
		t.Fatalf("second metric sample: %v", err)
	}
	if second.CPUPercent < 0 || second.CPUPercent > 100 {
		t.Fatalf("second CPU out of range: %v", second.CPUPercent)
	}
	if _, _, err := parseProcMeminfo("MemTotal: 1 kB\n"); err != nil {
		t.Fatalf("sanity parse meminfo: %v", err)
	}
}
