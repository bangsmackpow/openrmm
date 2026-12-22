//go:build darwin

package telemetry

import (
	"context"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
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

func readCPTime() (idle uint64, total uint64, err error) {
	if raw, rawErr := unix.SysctlRaw("kern.cp_time"); rawErr == nil {
		if idle, total, parseErr := parseCPTimeBytes(raw); parseErr == nil {
			return idle, total, nil
		}
	}
	out, cmdErr := exec.Command("sysctl", "-n", "kern.cp_time").Output()
	if cmdErr != nil {
		return 0, 0, fmt.Errorf("read kern.cp_time: %w", cmdErr)
	}
	return parseCPTimeFields(string(out))
}

func (s *cpuSampler) sample() float64 {
	idle, total, err := readCPTime()
	if err != nil {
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

func darwinTotalMemory() (uint64, error) {
	if total, err := unix.SysctlUint64("hw.memsize"); err == nil && total > 0 {
		return total, nil
	}
	out, err := exec.Command("sysctl", "-n", "hw.memsize").Output()
	if err != nil {
		return 0, fmt.Errorf("read hw.memsize: %w", err)
	}
	total, parseErr := strconv.ParseUint(strings.TrimSpace(string(out)), 10, 64)
	if parseErr != nil || total == 0 {
		return 0, fmt.Errorf("parse hw.memsize %q", strings.TrimSpace(string(out)))
	}
	return total, nil
}

func memorySample() (total uint64, available uint64, err error) {
	total, err = darwinTotalMemory()
	if err != nil {
		return 0, 0, err
	}
	out, err := exec.Command("vm_stat").Output()
	if err != nil {
		return 0, 0, fmt.Errorf("run vm_stat: %w", err)
	}
	pageSize, freePages, inactivePages, speculativePages, err := parseDarwinVMStat(string(out))
	if err != nil {
		return 0, 0, err
	}
	if pageSize == 0 {
		pageSize = uint64(os.Getpagesize())
	}
	available = (freePages + inactivePages + speculativePages) * pageSize
	if available > total {
		available = total
	}
	return total, available, nil
}

func diskSamples() []protocol.DiskInfo {
	mounts := []string{"/"}
	if entries, err := os.ReadDir("/Volumes"); err == nil {
		for _, entry := range entries {
			if !entry.IsDir() || strings.HasPrefix(entry.Name(), ".") {
				continue
			}
			mounts = append(mounts, filepath.Join("/Volumes", entry.Name()))
		}
	}
	disks := make([]protocol.DiskInfo, 0, len(mounts))
	seen := make(map[string]bool)
	for _, mount := range mounts {
		if seen[mount] {
			continue
		}
		seen[mount] = true
		var stat unix.Statfs_t
		if err := unix.Statfs(mount, &stat); err != nil {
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
		disks = append(disks, protocol.DiskInfo{Mount: mount, TotalBytes: total, FreeBytes: free})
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
	// macOS unified-log collection is out of scope for Phase 1; metric alerts,
	// rollups, history and heartbeat upload continue normally.
	return nil, nil
}
