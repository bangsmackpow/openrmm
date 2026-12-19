package telemetry

import (
	"testing"
	"time"

	"builtnetworks.com/rmm/agent/internal/protocol"
	"builtnetworks.com/rmm/agent/internal/state"
)

func stateIdentityForTest() state.Identity {
	return state.Identity{Server: "https://example.test", DeviceID: "dev_test", DeviceSecret: "secret"}
}

func testSample(ts string, cpu float64, freeBytes uint64) protocol.MetricSample {
	const gib = uint64(1024 * 1024 * 1024)
	return protocol.MetricSample{
		TS:                   ts,
		CPUPercent:           cpu,
		MemoryTotalBytes:     16 * gib,
		MemoryAvailableBytes: 8 * gib,
		Disks: []protocol.DiskInfo{
			{Mount: "C:", TotalBytes: 100 * gib, FreeBytes: freeBytes},
		},
	}
}

func TestCPUTransitionsOpenAfterStreakAndResolve(t *testing.T) {
	sender := New(stateIdentityForTest(), nil)
	policy := defaultPolicy()
	var transitions []protocol.AlertTransition
	for i := 0; i < 4; i++ {
		sample := testSample(time.Date(2026, 12, 17, 12, i, 0, 0, time.UTC).Format(time.RFC3339Nano), 95, 50*1024*1024*1024)
		sender.appendRingMetric(sample)
		transitions = append(transitions, sender.evaluateSample(policy, sample)...)
	}
	if len(transitions) != 1 {
		t.Fatalf("expected exactly 1 transition for a 4-sample high streak, got %d: %+v", len(transitions), transitions)
	}
	if transitions[0].RuleKey != "cpu_high" || transitions[0].Status != "open" {
		t.Fatalf("unexpected transition: %+v", transitions[0])
	}
	if transitions[0].Evidence == nil || len(transitions[0].Evidence.Metrics) == 0 {
		t.Fatalf("expected open transition to carry metric evidence: %+v", transitions[0])
	}

	low := testSample("2026-12-17T12:10:00Z", 25, 50*1024*1024*1024)
	sender.appendRingMetric(low)
	resolved := sender.evaluateSample(policy, low)
	if len(resolved) != 1 || resolved[0].RuleKey != "cpu_high" || resolved[0].Status != "resolved" {
		t.Fatalf("expected resolved transition, got %+v", resolved)
	}
}

func TestMemoryTransitionsUseUsedPercent(t *testing.T) {
	sender := New(stateIdentityForTest(), nil)
	policy := defaultPolicy()
	const gib = uint64(1024 * 1024 * 1024)
	high := protocol.MetricSample{
		TS:                   "2026-12-17T12:00:00Z",
		CPUPercent:           5,
		MemoryTotalBytes:     16 * gib,
		MemoryAvailableBytes: 512 * 1024 * 1024, // 96.9% used
		Disks:                []protocol.DiskInfo{{Mount: "C:", TotalBytes: 100 * gib, FreeBytes: 50 * gib}},
	}
	var transitions []protocol.AlertTransition
	for i := 0; i < 3; i++ {
		high.TS = time.Date(2026, 12, 17, 12, i, 0, 0, time.UTC).Format(time.RFC3339Nano)
		transitions = append(transitions, sender.evaluateSample(policy, high)...)
	}
	if len(transitions) != 1 || transitions[0].RuleKey != "memory_high" || transitions[0].Status != "open" {
		t.Fatalf("expected memory_high open, got %+v", transitions)
	}

	low := high
	low.TS = "2026-12-17T12:05:00Z"
	low.MemoryAvailableBytes = 8 * gib
	resolved := sender.evaluateSample(policy, low)
	if len(resolved) != 1 || resolved[0].RuleKey != "memory_high" || resolved[0].Status != "resolved" {
		t.Fatalf("expected memory_high resolved, got %+v", resolved)
	}
}

func TestDiskTransitionsAndMissingMountResolution(t *testing.T) {
	sender := New(stateIdentityForTest(), nil)
	policy := defaultPolicy()
	const gib = uint64(1024 * 1024 * 1024)

	lowDisk := testSample("2026-12-17T12:00:00Z", 5, 2*gib) // 2% free and under 5 GiB
	transitions := sender.evaluateSample(policy, lowDisk)
	if len(transitions) != 1 || transitions[0].RuleKey != "disk_low:C:" || transitions[0].Status != "open" {
		t.Fatalf("expected disk_low:C: open, got %+v", transitions)
	}
	// Repeated low samples do not re-emit the transition.
	if again := sender.evaluateSample(policy, lowDisk); len(again) != 0 {
		t.Fatalf("expected no duplicate open transition, got %+v", again)
	}

	healthy := testSample("2026-12-17T12:01:00Z", 5, 50*gib)
	resolved := sender.evaluateSample(policy, healthy)
	if len(resolved) != 1 || resolved[0].RuleKey != "disk_low:C:" || resolved[0].Status != "resolved" {
		t.Fatalf("expected disk_low:C: resolved, got %+v", resolved)
	}

	// A volume that disappears also resolves.
	sender.evaluateSample(policy, lowDisk)
	gone := healthy
	gone.TS = "2026-12-17T12:03:00Z"
	gone.Disks = nil
	missing := sender.evaluateSample(policy, gone)
	if len(missing) != 1 || missing[0].RuleKey != "disk_low:C:" || missing[0].Status != "resolved" {
		t.Fatalf("expected missing mount resolve, got %+v", missing)
	}
}

func TestRollupAggregationAndBuckets(t *testing.T) {
	sender := New(stateIdentityForTest(), nil)
	const gib = uint64(1024 * 1024 * 1024)
	interval := 5 * time.Minute

	if completed := sender.addToRollup(testSample("2026-12-17T12:00:10Z", 10, 60*gib), interval); completed != nil {
		t.Fatalf("did not expect a completed rollup yet: %+v", completed)
	}
	if completed := sender.addToRollup(testSample("2026-12-17T12:02:10Z", 30, 40*gib), interval); completed != nil {
		t.Fatalf("did not expect a completed rollup yet: %+v", completed)
	}
	completed := sender.addToRollup(testSample("2026-12-17T12:05:05Z", 50, 20*gib), interval)
	if completed == nil {
		t.Fatal("expected previous bucket to complete when the 5-minute boundary crossed")
	}
	if completed.BucketStart != "2026-12-17T12:00:00Z" || completed.Samples != 2 {
		t.Fatalf("unexpected rollup identity: %+v", completed)
	}
	if completed.CPUAvg != 20 || completed.CPUMin != 10 || completed.CPUMax != 30 {
		t.Fatalf("unexpected CPU rollup: %+v", completed)
	}
	if completed.MemoryUsedAvgPercent != 50 || completed.MemoryUsedMaxPercent != 50 {
		t.Fatalf("unexpected memory rollup: %+v", completed)
	}
	if len(completed.Disks) != 1 || completed.Disks[0].Mount != "C:" || completed.Disks[0].FreeBytesMin != 40*gib {
		t.Fatalf("unexpected disk rollup: %+v", completed.Disks)
	}
}

func TestSetPolicyNormalizesOutOfRangeValues(t *testing.T) {
	sender := New(stateIdentityForTest(), nil)
	sender.SetPolicy(protocol.MonitoringPolicy{
		Revision:               7,
		CPUPercent:             0,
		MemoryPercent:          200,
		StreakSamples:          0,
		CollectionIntervalSecs: 5,
		RollupIntervalSecs:     99999,
	})
	policy := sender.policySnapshot()
	defaults := defaultPolicy()
	if policy.Revision != 7 {
		t.Fatalf("expected revision 7, got %d", policy.Revision)
	}
	if policy.CPUPercent != defaults.CPUPercent || policy.MemoryPercent != defaults.MemoryPercent ||
		policy.StreakSamples != defaults.StreakSamples ||
		policy.CollectionIntervalSecs != defaults.CollectionIntervalSecs ||
		policy.RollupIntervalSecs != defaults.RollupIntervalSecs {
		t.Fatalf("expected out-of-range values to fall back to defaults, got %+v", policy)
	}
}
