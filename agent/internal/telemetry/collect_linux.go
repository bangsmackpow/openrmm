//go:build linux

package telemetry

import (
	"context"
	"fmt"
	"math"
	"os"
	"sort"
	"strings"
	"time"

	"golang.org/x/sys/unix"

	"builtnetworks.com/rmm/agent/internal/protocol"
)

type cpuSampler struct {
	initialized bool
	prevIdle    uint64
	prevTotal   uint64
}

func (s *cpuSampler) sample() float64 {
	data, err := os.ReadFile("/proc/stat")
	if err != nil {
		return 0
	}
	idle, total, ok := uint64(0), uint64(0), false
	for _, line := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(line, "cpu ") {
			idle, total, ok = parseProcStatCPU(line)
			break
		}
	}
	if !ok {
		return 0
	}
	if !s.initialized {
		s.initialized = true
		s.prevIdle, s.prevTotal = idle, total
		return 0
	}
	idleDelta := idle - s.prevIdle
	totalDelta := total - s.prevTotal
	s.prevIdle, s.prevTotal = idle, total
	if totalDelta == 0 || idleDelta > totalDelta {
		return 0
	}
	percent := float64(totalDelta-idleDelta) * 100 / float64(totalDelta)
	if percent < 0 {
		percent = 0
	}
	if percent > 100 {
		percent = 100
	}
	return math.Round(percent*10) / 10
}

func memorySample() (total uint64, available uint64, err error) {
	data, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0, 0, fmt.Errorf("read /proc/meminfo: %w", err)
	}
	return parseProcMeminfo(string(data))
}

func diskSamples() []protocol.DiskInfo {
	data, err := os.ReadFile("/proc/mounts")
	if err != nil {
		data, err = os.ReadFile("/proc/self/mounts")
		if err != nil {
			return []protocol.DiskInfo{}
		}
	}
	entries := parseProcMounts(string(data))
	disks := make([]protocol.DiskInfo, 0, len(entries))
	for _, entry := range entries {
		var stat unix.Statfs_t
		if err := unix.Statfs(entry.Mount, &stat); err != nil {
			continue
		}
		blockSize := uint64(stat.Bsize)
		total := stat.Blocks * blockSize
		if total == 0 {
			continue
		}
		free := stat.Bavail * blockSize
		if free > total {
			free = total
		}
		disks = append(disks, protocol.DiskInfo{Mount: entry.Mount, TotalBytes: total, FreeBytes: free})
	}
	sort.Slice(disks, func(i, j int) bool { return disks[i].Mount < disks[j].Mount })
	return disks
}

func collectMetricSample(sampler *cpuSampler) (protocol.MetricSample, error) {
	totalMemory, availableMemory, err := memorySample()
	if err != nil {
		return protocol.MetricSample{}, err
	}
	return protocol.MetricSample{
		TS:                   time.Now().UTC().Format(time.RFC3339Nano),
		CPUPercent:           sampler.sample(),
		MemoryTotalBytes:     totalMemory,
		MemoryAvailableBytes: availableMemory,
		Disks:                diskSamples(),
	}, nil
}

func collectEvents(context.Context, protocol.MonitoringPolicy) ([]protocol.EventRecord, error) {
	// Linux event-log collection is out of scope for Phase 1; metric alerts,
	// rollups, history and heartbeat upload continue normally.
	return nil, nil
}
