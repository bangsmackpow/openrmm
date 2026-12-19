//go:build !windows

package telemetry

import (
	"context"
	"errors"

	"builtnetworks.com/rmm/agent/internal/protocol"
)

type cpuSampler struct{}

func collectMetricSample(*cpuSampler) (protocol.MetricSample, error) {
	return protocol.MetricSample{}, errors.New("telemetry collection is only supported on Windows agents")
}

func collectEvents(context.Context, protocol.MonitoringPolicy) ([]protocol.EventRecord, error) {
	return nil, nil
}
