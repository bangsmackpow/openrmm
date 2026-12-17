//go:build windows

package telemetry

import (
	"context"
	"testing"
	"time"
)

func TestCollectMetricSampleWindows(t *testing.T) {
	var sampler cpuSampler
	first, err := collectMetricSample(&sampler)
	if err != nil {
		t.Fatalf("first sample: %v", err)
	}
	if first.TS == "" {
		t.Fatal("missing timestamp")
	}
	if first.MemoryTotalBytes == 0 || first.MemoryAvailableBytes > first.MemoryTotalBytes {
		t.Fatalf("unexpected memory values: total=%d available=%d", first.MemoryTotalBytes, first.MemoryAvailableBytes)
	}
	if len(first.Disks) == 0 {
		t.Fatal("expected at least one fixed disk")
	}
	for _, disk := range first.Disks {
		if disk.Mount == "" || disk.TotalBytes == 0 || disk.FreeBytes > disk.TotalBytes {
			t.Fatalf("unexpected disk sample: %+v", disk)
		}
	}

	time.Sleep(150 * time.Millisecond)
	second, err := collectMetricSample(&sampler)
	if err != nil {
		t.Fatalf("second sample: %v", err)
	}
	if second.CPUPercent < 0 || second.CPUPercent > 100 {
		t.Fatalf("CPU percent out of range: %v", second.CPUPercent)
	}
	t.Logf("sample: cpu=%.1f%% memTotal=%d disks=%d", second.CPUPercent, second.MemoryTotalBytes, len(second.Disks))
}

func TestCollectEventsWindows(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	events, err := collectEvents(ctx, defaultPolicy())
	if err != nil {
		t.Fatalf("collectEvents: %v", err)
	}
	for _, event := range events {
		if event.Channel == "" || event.Provider == "" || event.EventID <= 0 || event.EventID > 65535 {
			t.Fatalf("invalid event record: %+v", event)
		}
		if _, parseErr := time.Parse(time.RFC3339Nano, event.TS); parseErr != nil {
			t.Fatalf("event timestamp %q is not RFC3339: %v", event.TS, parseErr)
		}
	}
	t.Logf("collected %d event(s) from the last 150 seconds", len(events))
}
