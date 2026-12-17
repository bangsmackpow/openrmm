// Package telemetry collects endpoint health (CPU, memory, fixed disks) and a
// curated set of major Windows events, then uploads them to the control plane
// over authenticated HTTPS. Failed uploads are buffered in memory and retried
// on the next 60-second cycle (bounded to avoid unbounded memory use).
package telemetry

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"builtnetwork.com/rmm/agent/internal/protocol"
	"builtnetwork.com/rmm/agent/internal/state"
)

const (
	collectInterval    = 60 * time.Second
	maxPendingMetrics  = 180
	maxPendingEvents   = 500
	requestTimeout     = 30 * time.Second
	telemetryUserAgent = "rmm-agent/0.1.0"
)

type Sender struct {
	identity state.Identity
	logger   *slog.Logger
	client   *http.Client
	cpu      cpuSampler

	pendingMetrics  []protocol.MetricSample
	pendingEvents   []protocol.EventRecord
	pendingEventSet map[string]struct{}

	lastMetricError string
	lastEventError  string
}

func New(identity state.Identity, logger *slog.Logger) *Sender {
	if logger == nil {
		logger = slog.Default()
	}
	return &Sender{
		identity:        identity,
		logger:          logger.With("component", "telemetry"),
		client:          &http.Client{Timeout: requestTimeout},
		pendingEventSet: make(map[string]struct{}),
	}
}

// Run collects immediately and then every 60 seconds until ctx is canceled.
func (s *Sender) Run(ctx context.Context) {
	s.cycle(ctx)
	ticker := time.NewTicker(collectInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.cycle(ctx)
		}
	}
}

func (s *Sender) cycle(ctx context.Context) {
	if ctx.Err() != nil {
		return
	}

	if sample, err := collectMetricSample(&s.cpu); err != nil {
		s.logCollectionError("metric", err)
	} else {
		s.lastMetricError = ""
		s.pendingMetrics = append(s.pendingMetrics, sample)
		if len(s.pendingMetrics) > maxPendingMetrics {
			s.pendingMetrics = s.pendingMetrics[len(s.pendingMetrics)-maxPendingMetrics:]
		}
	}

	if events, err := collectEvents(ctx); err != nil {
		s.logCollectionError("event", err)
	} else {
		s.lastEventError = ""
		for _, event := range events {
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

	s.flush(ctx)
}

func (s *Sender) logCollectionError(kind string, err error) {
	message := err.Error()
	if kind == "metric" {
		if s.lastMetricError == message {
			return
		}
		s.lastMetricError = message
	} else {
		if s.lastEventError == message {
			return
		}
		s.lastEventError = message
	}
	s.logger.Warn("telemetry collection failed", "kind", kind, "error", message)
}

func (s *Sender) flush(ctx context.Context) {
	if len(s.pendingMetrics) == 0 && len(s.pendingEvents) == 0 {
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
	batch := protocol.TelemetryBatch{Metrics: metrics, Events: events}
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
		s.logger.Warn("telemetry upload failed; batch buffered", "metrics", len(s.pendingMetrics), "events", len(s.pendingEvents), "error", err)
		return
	}
	defer response.Body.Close()
	responseBody, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		s.logger.Warn("telemetry upload rejected; batch buffered", "status", response.StatusCode, "body", strings.TrimSpace(string(responseBody)))
		return
	}

	s.logger.Debug("telemetry uploaded", "metrics", len(s.pendingMetrics), "events", len(s.pendingEvents))
	s.pendingMetrics = nil
	s.pendingEvents = nil
	s.pendingEventSet = make(map[string]struct{})
}
