package telemetry

import (
	"encoding/binary"
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// parseProcStatCPU parses the aggregate "cpu ..." line from Linux /proc/stat.
// It returns idle (idle+iowait) and total jiffies across the user..steal fields.
func parseProcStatCPU(line string) (idle uint64, total uint64, ok bool) {
	fields := strings.Fields(line)
	if len(fields) < 5 || fields[0] != "cpu" {
		return 0, 0, false
	}
	values := make([]uint64, 0, len(fields)-1)
	for _, field := range fields[1:] {
		value, err := strconv.ParseUint(field, 10, 64)
		if err != nil {
			return 0, 0, false
		}
		values = append(values, value)
	}
	// user nice system idle [iowait irq softirq steal guest guest_nice]
	limit := len(values)
	if limit > 8 {
		limit = 8
	}
	if limit < 4 {
		return 0, 0, false
	}
	for i := 0; i < limit; i++ {
		total += values[i]
	}
	idle = values[3]
	if limit > 4 {
		idle += values[4]
	}
	return idle, total, total > 0
}

// parseProcMeminfo parses Linux /proc/meminfo and returns total/available bytes.
func parseProcMeminfo(text string) (total uint64, available uint64, err error) {
	values := make(map[string]uint64)
	for _, rawLine := range strings.Split(text, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		key, rest, found := strings.Cut(line, ":")
		if !found {
			continue
		}
		fields := strings.Fields(rest)
		if len(fields) == 0 {
			continue
		}
		value, parseErr := strconv.ParseUint(fields[0], 10, 64)
		if parseErr != nil {
			continue
		}
		// Linux reports kB on these lines; scale to bytes.
		values[strings.TrimSpace(key)] = value * 1024
	}
	total = values["MemTotal"]
	if total == 0 {
		return 0, 0, errors.New("meminfo did not contain MemTotal")
	}
	available = values["MemAvailable"]
	if available == 0 {
		available = values["MemFree"] + values["Buffers"] + values["Cached"]
	}
	if available > total {
		available = total
	}
	return total, available, nil
}

type mountEntry struct {
	Device string
	Mount  string
	FSType string
}

var linuxRealFilesystems = map[string]bool{
	"ext2": true, "ext3": true, "ext4": true, "xfs": true, "btrfs": true,
	"f2fs": true, "zfs": true, "overlay": true,
}

func unescapeMountPath(value string) string {
	replacer := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)
	return replacer.Replace(value)
}

// parseProcMounts returns candidate local writable filesystems from /proc/mounts.
func parseProcMounts(text string) []mountEntry {
	entries := make([]mountEntry, 0)
	seenMounts := make(map[string]bool)
	for _, rawLine := range strings.Split(text, "\n") {
		fields := strings.Fields(rawLine)
		if len(fields) < 3 {
			continue
		}
		fstype := fields[2]
		if !linuxRealFilesystems[fstype] {
			continue
		}
		mount := unescapeMountPath(fields[1])
		if mount == "" || seenMounts[mount] {
			continue
		}
		// Snapshot mounts under /snap are read-only squashfs-like loops; skip if present.
		if strings.HasPrefix(mount, "/snap/") || strings.HasPrefix(mount, "/run/") {
			continue
		}
		seenMounts[mount] = true
		entries = append(entries, mountEntry{Device: unescapeMountPath(fields[0]), Mount: mount, FSType: fstype})
	}
	return entries
}

// parseDarwinVMStat parses `vm_stat` output into page size and page counts.
func parseDarwinVMStat(text string) (pageSize uint64, freePages, inactivePages, speculativePages uint64, err error) {
	for _, rawLine := range strings.Split(text, "\n") {
		line := strings.TrimSpace(rawLine)
		if strings.Contains(line, "page size of") {
			if start := strings.Index(line, "page size of "); start >= 0 {
				rest := line[start+len("page size of "):]
				if end := strings.Index(rest, " bytes"); end >= 0 {
					if parsed, parseErr := strconv.ParseUint(strings.TrimSpace(rest[:end]), 10, 64); parseErr == nil {
						pageSize = parsed
					}
				}
			}
			continue
		}
		key, rest, found := strings.Cut(line, ":")
		if !found {
			continue
		}
		valueText := strings.TrimSuffix(strings.TrimSpace(rest), ".")
		value, parseErr := strconv.ParseUint(valueText, 10, 64)
		if parseErr != nil {
			continue
		}
		switch strings.TrimSpace(key) {
		case "Pages free":
			freePages = value
		case "Pages inactive":
			inactivePages = value
		case "Pages speculative":
			speculativePages = value
		}
	}
	if pageSize == 0 || freePages+inactivePages+speculativePages == 0 {
		return pageSize, freePages, inactivePages, speculativePages, errors.New("vm_stat output did not contain expected page counters")
	}
	return pageSize, freePages, inactivePages, speculativePages, nil
}

// parseCPTimeFields parses the five kern.cp_time counters (user nice sys intr idle).
func parseCPTimeFields(text string) (idle uint64, total uint64, err error) {
	fields := strings.Fields(text)
	if len(fields) < 5 {
		return 0, 0, fmt.Errorf("expected 5 kern.cp_time counters, got %d", len(fields))
	}
	values := make([]uint64, 5)
	for i := 0; i < 5; i++ {
		value, parseErr := strconv.ParseUint(fields[i], 10, 64)
		if parseErr != nil {
			return 0, 0, fmt.Errorf("parse kern.cp_time counter: %w", parseErr)
		}
		values[i] = value
	}
	for _, value := range values {
		total += value
	}
	return values[4], total, nil
}

// parseCPTimeBytes decodes the raw sysctl kern.cp_time byte payload. Darwin
// exposes five native longs (uint64 on 64-bit, uint32 on 32-bit), little-endian.
func parseCPTimeBytes(raw []byte) (idle uint64, total uint64, err error) {
	values := make([]uint64, 5)
	switch {
	case len(raw) == 40:
		for i := 0; i < 5; i++ {
			values[i] = binary.LittleEndian.Uint64(raw[i*8 : i*8+8])
		}
	case len(raw) == 20:
		for i := 0; i < 5; i++ {
			values[i] = uint64(binary.LittleEndian.Uint32(raw[i*4 : i*4+4]))
		}
	default:
		return 0, 0, fmt.Errorf("unexpected kern.cp_time payload length %d", len(raw))
	}
	for _, value := range values {
		total += value
	}
	if total == 0 {
		return 0, 0, errors.New("kern.cp_time counters are empty")
	}
	return values[4], total, nil
}
