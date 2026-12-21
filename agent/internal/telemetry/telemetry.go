// Package telemetry collects endpoint health (CPU, memory, fixed disks) and a
// curated set of major Windows events. Thresholds are evaluated locally with
// server-pushed policy; the agent uploads state transitions with recent
// evidence, 5-minute rollups, periodic latest-health heartbeats, and curated
// events over authenticated HTTPS. Failed uploads are buffered in memory and
// retried on the next cycle.
package telemetry

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"builtnetworks.com/rmm/agent/internal/netinfo"
	"builtnetworks.com/rmm/agent/internal/protocol"
	"builtnetworks.com/rmm/agent/internal/state"
)

const (
	defaultCollectionInterval = 60 * time.Second
	defaultRollupInterval     = 300 * time.Second
	maxPendingEvents          = 500
	maxPendingRollups         = 288
	maxPendingTransitions     = 128
	maxRingMetrics            = 30
	maxRingEvents             = 20
	maxEvidenceMetrics        = 20
	maxEvidenceEvents         = 20
	requestTimeout            = 30 * time.Second
	telemetryUserAgent        = "rmm-agent/0.4.0"
)

type Sender struct {
	identity state.Identity
	logger   *slog.Logger
	client   *http.Client
	cpu      cpuSampler

	policyMu sync.RWMutex
	policy   protocol.MonitoringPolicy

	pendingMetrics     []protocol.MetricSample
	pendingEvents      []protocol.EventRecord
	pendingEventSet    map[string]struct{}
	pendingRollups     []protocol.MetricRollup
	pendingTransitions []protocol.AlertTransition

	ringMetrics []protocol.MetricSample
	ringEvents  []protocol.EventRecord

	cpuStreak     int
	cpuAlertOpen  bool
	memStreak     int
	memAlertOpen  bool
	diskOpen      map[string]bool
	checkKnown    map[string]bool
	checkOpen     map[string]bool
	rollup        *rollupAggregate
	lastUpload    time.Time
	lastMetricErr string
	lastEventErr  string
}

func defaultPolicy() protocol.MonitoringPolicy {
	return protocol.MonitoringPolicy{
		Revision:                 1,
		CPUPercent:               90,
		MemoryPercent:            95,
		StreakSamples:            3,
		DiskFreePercent:          10,
		DiskFreeBytes:            5 * 1024 * 1024 * 1024,
		CollectSystemEvents:      true,
		CollectApplicationEvents: true,
		CollectSecurityEvents:    true,
		CollectDefenderEvents:    true,
		CollectionIntervalSecs:   60,
		RollupIntervalSecs:       300,
	}
}

func normalizePolicy(policy protocol.MonitoringPolicy) protocol.MonitoringPolicy {
	defaults := defaultPolicy()
	if policy.Revision <= 0 {
		policy.Revision = defaults.Revision
	}
	if policy.CPUPercent <= 0 || policy.CPUPercent > 100 {
		policy.CPUPercent = defaults.CPUPercent
	}
	if policy.MemoryPercent <= 0 || policy.MemoryPercent > 100 {
		policy.MemoryPercent = defaults.MemoryPercent
	}
	if policy.StreakSamples <= 0 {
		policy.StreakSamples = defaults.StreakSamples
	}
	if policy.DiskFreePercent < 0 || policy.DiskFreePercent > 100 {
		policy.DiskFreePercent = defaults.DiskFreePercent
	}
	if policy.CollectionIntervalSecs < 30 || policy.CollectionIntervalSecs > 300 {
		policy.CollectionIntervalSecs = defaults.CollectionIntervalSecs
	}
	if len(policy.Checks) > 50 {
		policy.Checks = policy.Checks[:50]
	}
	if policy.RollupIntervalSecs < 60 || policy.RollupIntervalSecs > 3600 {
		policy.RollupIntervalSecs = defaults.RollupIntervalSecs
	}
	return policy
}

func New(identity state.Identity, logger *slog.Logger) *Sender {
	if logger == nil {
		logger = slog.Default()
	}
	return &Sender{
		identity:        identity,
		logger:          logger.With("component", "telemetry"),
		client:          &http.Client{Timeout: requestTimeout},
		policy:          defaultPolicy(),
		pendingEventSet: make(map[string]struct{}),
		diskOpen:        make(map[string]bool),
		checkKnown:      make(map[string]bool),
		checkOpen:       make(map[string]bool),
	}
}

// SetPolicy applies a monitoring policy pushed by the gateway. Safe to call
// from the control-connection reader goroutine while collection is running.
func (s *Sender) SetPolicy(policy protocol.MonitoringPolicy) {
	policy = normalizePolicy(policy)
	s.policyMu.Lock()
	previous := s.policy.Revision
	s.policy = policy
	s.policyMu.Unlock()
	if previous != policy.Revision {
		s.logger.Info("monitoring policy updated", "revision", policy.Revision,
			"collectionIntervalSeconds", policy.CollectionIntervalSecs,
			"rollupIntervalSeconds", policy.RollupIntervalSecs,
			"cpuPercent", policy.CPUPercent, "memoryPercent", policy.MemoryPercent,
			"streakSamples", policy.StreakSamples, "checks", len(policy.Checks))
	}
}

func (s *Sender) policySnapshot() protocol.MonitoringPolicy {
	s.policyMu.RLock()
	defer s.policyMu.RUnlock()
	return s.policy
}

func (s *Sender) collectionInterval() time.Duration {
	seconds := s.policySnapshot().CollectionIntervalSecs
	if seconds < 30 || seconds > 300 {
		return defaultCollectionInterval
	}
	return time.Duration(seconds) * time.Second
}

func (s *Sender) rollupInterval() time.Duration {
	seconds := s.policySnapshot().RollupIntervalSecs
	if seconds < 60 || seconds > 3600 {
		return defaultRollupInterval
	}
	return time.Duration(seconds) * time.Second
}

// Run collects immediately and then on the policy's collection interval until
// ctx is canceled.
func (s *Sender) Run(ctx context.Context) {
	s.cycle(ctx)
	for {
		timer := time.NewTimer(s.collectionInterval())
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
			s.cycle(ctx)
		}
	}
}

func (s *Sender) cycle(ctx context.Context) {
	if ctx.Err() != nil {
		return
	}
	policy := s.policySnapshot()
	rollupInterval := time.Duration(policy.RollupIntervalSecs) * time.Second
	if rollupInterval < 60*time.Second || rollupInterval > 3600*time.Second {
		rollupInterval = defaultRollupInterval
	}

	if sample, err := collectMetricSample(&s.cpu); err != nil {
		s.logCollectionError("metric", err)
	} else {
		s.lastMetricErr = ""
		// Only the latest heartbeat sample matters to the server's one-row
		// device_health table; older buffered samples are superseded.
		s.pendingMetrics = []protocol.MetricSample{sample}
		s.appendRingMetric(sample)

		if completed := s.addToRollup(sample, rollupInterval); completed != nil {
			s.pendingRollups = append(s.pendingRollups, *completed)
			if len(s.pendingRollups) > maxPendingRollups {
				s.pendingRollups = s.pendingRollups[len(s.pendingRollups)-maxPendingRollups:]
			}
		}

		for _, transition := range s.evaluateSample(policy, sample) {
			s.pendingTransitions = append(s.pendingTransitions, transition)
			if len(s.pendingTransitions) > maxPendingTransitions {
				s.pendingTransitions = s.pendingTransitions[len(s.pendingTransitions)-maxPendingTransitions:]
			}
			s.logger.Info("local monitoring transition", "ruleKey", transition.RuleKey, "status", transition.Status)
		}
	}

	if events, err := collectEvents(ctx, policy); err != nil {
		s.logCollectionError("event", err)
	} else {
		s.lastEventErr = ""
		for _, event := range events {
			s.appendRingEvent(event)
			key := fmt.Sprintf("%s|%d", event.Channel, event.RecordID)
			if _, exists := s.pendingEventSet[key]; exists {
				continue
			}
			s.pendingEventSet[key] = struct{}{}
			s.pendingEvents = append(s.pendingEvents, event)
		}
		if len(s.pendingEvents) > maxPendingEvents {
			drop := len(s.pendingEvents) - maxPendingEvents
			for _, event := range s.pendingEvents[:drop] {
				delete(s.pendingEventSet, fmt.Sprintf("%s|%d", event.Channel, event.RecordID))
			}
			s.pendingEvents = s.pendingEvents[drop:]
		}
	}

	for _, transition := range s.evaluateChecks(ctx, policy) {
		s.pendingTransitions = append(s.pendingTransitions, transition)
		if len(s.pendingTransitions) > maxPendingTransitions {
			s.pendingTransitions = s.pendingTransitions[len(s.pendingTransitions)-maxPendingTransitions:]
		}
		s.logger.Info("local check transition", "ruleKey", transition.RuleKey, "status", transition.Status)
	}

	now := time.Now()
	shouldUpload := len(s.pendingTransitions) > 0 ||
		len(s.pendingEvents) > 0 ||
		len(s.pendingRollups) > 0 ||
		s.lastUpload.IsZero() ||
		now.Sub(s.lastUpload) >= rollupInterval
	if shouldUpload {
		s.flush(ctx, policy)
	}
}

func (s *Sender) appendRingMetric(sample protocol.MetricSample) {
	s.ringMetrics = append(s.ringMetrics, sample)
	if len(s.ringMetrics) > maxRingMetrics {
		s.ringMetrics = s.ringMetrics[len(s.ringMetrics)-maxRingMetrics:]
	}
}

func (s *Sender) appendRingEvent(event protocol.EventRecord) {
	for _, existing := range s.ringEvents {
		if existing.Channel == event.Channel && existing.RecordID == event.RecordID {
			return
		}
	}
	s.ringEvents = append(s.ringEvents, event)
	if len(s.ringEvents) > maxRingEvents {
		s.ringEvents = s.ringEvents[len(s.ringEvents)-maxRingEvents:]
	}
}

func (s *Sender) snapshotEvidence() *protocol.TransitionEvidence {
	metrics := make([]protocol.MetricSample, 0, maxEvidenceMetrics)
	start := 0
	if len(s.ringMetrics) > maxEvidenceMetrics {
		start = len(s.ringMetrics) - maxEvidenceMetrics
	}
	metrics = append(metrics, s.ringMetrics[start:]...)

	events := make([]protocol.EventRecord, 0, maxEvidenceEvents)
	start = 0
	if len(s.ringEvents) > maxEvidenceEvents {
		start = len(s.ringEvents) - maxEvidenceEvents
	}
	events = append(events, s.ringEvents[start:]...)
	return &protocol.TransitionEvidence{Metrics: metrics, Events: events}
}

// evaluateSample updates local rule state machines and returns only state
// transitions. The server remains the alert lifecycle/notification authority.
func (s *Sender) evaluateSample(policy protocol.MonitoringPolicy, sample protocol.MetricSample) []protocol.AlertTransition {
	var transitions []protocol.AlertTransition

	// CPU: sustained threshold for StreakSamples consecutive samples; resolves
	// as soon as a sample is below the threshold.
	if sample.CPUPercent >= policy.CPUPercent {
		s.cpuStreak++
		if !s.cpuAlertOpen && s.cpuStreak >= policy.StreakSamples {
			s.cpuAlertOpen = true
			transitions = append(transitions, protocol.AlertTransition{
				TS:      sample.TS,
				RuleKey: "cpu_high",
				Status:  "open",
				Detail: fmt.Sprintf(
					"CPU usage has been at or above %.0f%% for %d consecutive samples (latest: %.1f%%).",
					policy.CPUPercent, s.cpuStreak, sample.CPUPercent,
				),
				Evidence: s.snapshotEvidence(),
			})
		}
	} else {
		s.cpuStreak = 0
		if s.cpuAlertOpen {
			s.cpuAlertOpen = false
			transitions = append(transitions, protocol.AlertTransition{
				TS:      sample.TS,
				RuleKey: "cpu_high",
				Status:  "resolved",
				Detail:  fmt.Sprintf("CPU usage returned below %.0f%% (latest: %.1f%%).", policy.CPUPercent, sample.CPUPercent),
			})
		}
	}

	// Memory: sustained high used percentage.
	usedPercent := memoryUsedPercent(sample)
	if usedPercent >= policy.MemoryPercent {
		s.memStreak++
		if !s.memAlertOpen && s.memStreak >= policy.StreakSamples {
			s.memAlertOpen = true
			transitions = append(transitions, protocol.AlertTransition{
				TS:      sample.TS,
				RuleKey: "memory_high",
				Status:  "open",
				Detail: fmt.Sprintf(
					"Memory usage has been at or above %.0f%% for %d consecutive samples (latest: %.1f%% used, %s available of %s).",
					policy.MemoryPercent, s.memStreak, usedPercent,
					formatBytes(sample.MemoryAvailableBytes), formatBytes(sample.MemoryTotalBytes),
				),
				Evidence: s.snapshotEvidence(),
			})
		}
	} else {
		s.memStreak = 0
		if s.memAlertOpen {
			s.memAlertOpen = false
			transitions = append(transitions, protocol.AlertTransition{
				TS:      sample.TS,
				RuleKey: "memory_high",
				Status:  "resolved",
				Detail:  fmt.Sprintf("Memory usage returned below %.0f%% (latest: %.1f%% used).", policy.MemoryPercent, usedPercent),
			})
		}
	}

	// Disks: immediate low-space alert per fixed volume, auto-resolving when
	// the volume recovers or is no longer reported.
	currentMounts := make(map[string]bool)
	for _, disk := range sample.Disks {
		if disk.TotalBytes == 0 {
			continue
		}
		ruleKey := "disk_low:" + disk.Mount
		currentMounts[ruleKey] = true
		freePercent := float64(disk.FreeBytes) * 100 / float64(disk.TotalBytes)
		low := freePercent < policy.DiskFreePercent || disk.FreeBytes < policy.DiskFreeBytes
		if low {
			if !s.diskOpen[ruleKey] {
				s.diskOpen[ruleKey] = true
				transitions = append(transitions, protocol.AlertTransition{
					TS:      sample.TS,
					RuleKey: ruleKey,
					Status:  "open",
					Detail: fmt.Sprintf(
						"%s has %s free of %s (%.1f%% free). Threshold: below %.0f%% free or under %s.",
						disk.Mount, formatBytes(disk.FreeBytes), formatBytes(disk.TotalBytes), freePercent,
						policy.DiskFreePercent, formatBytes(policy.DiskFreeBytes),
					),
					Evidence: s.snapshotEvidence(),
				})
			}
		} else if s.diskOpen[ruleKey] {
			delete(s.diskOpen, ruleKey)
			transitions = append(transitions, protocol.AlertTransition{
				TS:      sample.TS,
				RuleKey: ruleKey,
				Status:  "resolved",
				Detail: fmt.Sprintf(
					"%s has %s free of %s (%.1f%% free).",
					disk.Mount, formatBytes(disk.FreeBytes), formatBytes(disk.TotalBytes), freePercent,
				),
			})
		}
	}
	for ruleKey := range s.diskOpen {
		if currentMounts[ruleKey] {
			continue
		}
		delete(s.diskOpen, ruleKey)
		mount := strings.TrimPrefix(ruleKey, "disk_low:")
		transitions = append(transitions, protocol.AlertTransition{
			TS:      sample.TS,
			RuleKey: ruleKey,
			Status:  "resolved",
			Detail:  fmt.Sprintf("%s is no longer reported on this device.", mount),
		})
	}

	return transitions
}

func memoryUsedPercent(sample protocol.MetricSample) float64 {
	if sample.MemoryTotalBytes == 0 {
		return 0
	}
	if sample.MemoryAvailableBytes >= sample.MemoryTotalBytes {
		return 0
	}
	used := float64(sample.MemoryTotalBytes-sample.MemoryAvailableBytes) * 100 / float64(sample.MemoryTotalBytes)
	return math.Max(0, math.Min(100, used))
}

func formatBytes(value uint64) string {
	const (
		gib = 1024 * 1024 * 1024
		mib = 1024 * 1024
	)
	if value >= gib {
		return fmt.Sprintf("%.1f GiB", float64(value)/gib)
	}
	if value >= mib {
		return fmt.Sprintf("%.0f MiB", float64(value)/mib)
	}
	return fmt.Sprintf("%d B", value)
}

func round2(value float64) float64 {
	return math.Round(value*100) / 100
}

type diskAggregate struct {
	mount        string
	totalBytes   uint64
	freeBytesMin uint64
}

type rollupAggregate struct {
	bucketStart string
	samples     int
	cpuSum      float64
	cpuMin      float64
	cpuMax      float64
	memUsedSum  float64
	memUsedMax  float64
	disks       map[string]*diskAggregate
}

func newRollupAggregate(bucketStart string) *rollupAggregate {
	return &rollupAggregate{
		bucketStart: bucketStart,
		cpuMin:      math.Inf(1),
		cpuMax:      math.Inf(-1),
		disks:       make(map[string]*diskAggregate),
	}
}

func (r *rollupAggregate) add(sample protocol.MetricSample) {
	used := memoryUsedPercent(sample)
	r.samples++
	r.cpuSum += sample.CPUPercent
	if sample.CPUPercent < r.cpuMin {
		r.cpuMin = sample.CPUPercent
	}
	if sample.CPUPercent > r.cpuMax {
		r.cpuMax = sample.CPUPercent
	}
	r.memUsedSum += used
	if used > r.memUsedMax {
		r.memUsedMax = used
	}
	for _, disk := range sample.Disks {
		if disk.TotalBytes == 0 {
			continue
		}
		existing, ok := r.disks[disk.Mount]
		if !ok {
			r.disks[disk.Mount] = &diskAggregate{
				mount:        disk.Mount,
				totalBytes:   disk.TotalBytes,
				freeBytesMin: disk.FreeBytes,
			}
			continue
		}
		if disk.FreeBytes < existing.freeBytesMin {
			existing.freeBytesMin = disk.FreeBytes
		}
		if disk.TotalBytes > 0 {
			existing.totalBytes = disk.TotalBytes
		}
	}
}

func (r *rollupAggregate) finish() *protocol.MetricRollup {
	if r == nil || r.samples == 0 {
		return nil
	}
	count := float64(r.samples)
	disks := make([]protocol.DiskRollup, 0, len(r.disks))
	for _, disk := range r.disks {
		disks = append(disks, protocol.DiskRollup{
			Mount:        disk.mount,
			TotalBytes:   disk.totalBytes,
			FreeBytesMin: disk.freeBytesMin,
		})
	}
	sort.Slice(disks, func(i, j int) bool { return disks[i].Mount < disks[j].Mount })
	return &protocol.MetricRollup{
		BucketStart:          r.bucketStart,
		Samples:              r.samples,
		CPUAvg:               round2(r.cpuSum / count),
		CPUMin:               round2(r.cpuMin),
		CPUMax:               round2(r.cpuMax),
		MemoryUsedAvgPercent: round2(r.memUsedSum / count),
		MemoryUsedMaxPercent: round2(r.memUsedMax),
		Disks:                disks,
	}
}

func (s *Sender) addToRollup(sample protocol.MetricSample, interval time.Duration) *protocol.MetricRollup {
	if interval <= 0 {
		interval = defaultRollupInterval
	}
	ts, err := time.Parse(time.RFC3339Nano, sample.TS)
	if err != nil {
		ts = time.Now().UTC()
	}
	bucketStart := ts.UTC().Truncate(interval).Format(time.RFC3339)
	var completed *protocol.MetricRollup
	if s.rollup == nil {
		s.rollup = newRollupAggregate(bucketStart)
	} else if s.rollup.bucketStart != bucketStart {
		completed = s.rollup.finish()
		s.rollup = newRollupAggregate(bucketStart)
	}
	s.rollup.add(sample)
	return completed
}

func (s *Sender) logCollectionError(kind string, err error) {
	message := err.Error()
	if kind == "metric" {
		if s.lastMetricErr == message {
			return
		}
		s.lastMetricErr = message
	} else {
		if s.lastEventErr == message {
			return
		}
		s.lastEventErr = message
	}
	s.logger.Warn("telemetry collection failed", "kind", kind, "error", message)
}

func (s *Sender) flush(ctx context.Context, policy protocol.MonitoringPolicy) {
	if len(s.pendingMetrics) == 0 && len(s.pendingEvents) == 0 && len(s.pendingRollups) == 0 && len(s.pendingTransitions) == 0 {
		return
	}
	metrics := s.pendingMetrics
	if metrics == nil {
		metrics = []protocol.MetricSample{}
	}
	events := s.pendingEvents
	if events == nil {
		events = []protocol.EventRecord{}
	}
	rollups := s.pendingRollups
	if rollups == nil {
		rollups = []protocol.MetricRollup{}
	}
	transitions := s.pendingTransitions
	if transitions == nil {
		transitions = []protocol.AlertTransition{}
	}
	batch := protocol.TelemetryBatch{
		Metrics:        metrics,
		Events:         events,
		Rollups:        rollups,
		Transitions:    transitions,
		LanIP:          netinfo.PrimaryLANIPv4(),
		PolicyRevision: policy.Revision,
	}
	body, err := json.Marshal(batch)
	if err != nil {
		s.logger.Warn("telemetry encode failed", "error", err)
		return
	}

	url := strings.TrimRight(s.identity.Server, "/") + "/agent/v1/telemetry"
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		s.logger.Warn("telemetry request build failed", "error", err)
		return
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("User-Agent", telemetryUserAgent)
	request.Header.Set("Authorization", "Bearer "+s.identity.DeviceID+"."+s.identity.DeviceSecret)

	response, err := s.client.Do(request)
	if err != nil {
		s.logger.Warn("telemetry upload failed; batch buffered", "metrics", len(metrics), "events", len(events),
			"rollups", len(rollups), "transitions", len(transitions), "error", err)
		return
	}
	defer response.Body.Close()
	responseBody, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		s.logger.Warn("telemetry upload rejected; batch buffered", "status", response.StatusCode,
			"body", strings.TrimSpace(string(responseBody)))
		return
	}

	s.logger.Debug("telemetry uploaded", "metrics", len(metrics), "events", len(events),
		"rollups", len(rollups), "transitions", len(transitions), "policyRevision", policy.Revision)
	s.pendingMetrics = nil
	s.pendingEvents = nil
	s.pendingEventSet = make(map[string]struct{})
	s.pendingRollups = nil
	s.pendingTransitions = nil
	s.lastUpload = time.Now()
}
