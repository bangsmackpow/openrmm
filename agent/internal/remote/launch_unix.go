//go:build linux || darwin

package remote

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func defaultUnixPath() string {
	return "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
}

// parseEnviron parses NUL-separated /proc/<pid>/environ data.
func parseEnviron(data []byte) map[string]string {
	values := make(map[string]string)
	for _, entry := range strings.Split(string(data), "\x00") {
		key, value, ok := strings.Cut(entry, "=")
		if !ok || key == "" {
			continue
		}
		values[key] = value
	}
	return values
}

// mergeUnixEnv returns base overridden by overrides (case-sensitive, preserving
// the override's ordering).
func mergeUnixEnv(base []string, overrides []string) []string {
	merged := make([]string, 0, len(base)+len(overrides))
	index := make(map[string]int, len(base)+len(overrides))
	put := func(entry string) {
		key, _, ok := strings.Cut(entry, "=")
		if !ok || key == "" {
			return
		}
		if pos, exists := index[key]; exists {
			merged[pos] = entry
			return
		}
		index[key] = len(merged)
		merged = append(merged, entry)
	}
	for _, entry := range base {
		put(entry)
	}
	for _, entry := range overrides {
		put(entry)
	}
	return merged
}

func searchPath(name, pathEnv string) string {
	if strings.ContainsRune(name, os.PathSeparator) {
		info, err := os.Stat(name)
		if err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			return name
		}
		return ""
	}
	for _, dir := range filepath.SplitList(pathEnv) {
		if dir == "" {
			continue
		}
		candidate := filepath.Join(dir, name)
		info, err := os.Stat(candidate)
		if err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			return candidate
		}
	}
	return ""
}

func normalizeUnixPath(raw string) string {
	parts := make([]string, 0, 8)
	seen := make(map[string]bool)
	add := func(list string) {
		for _, dir := range filepath.SplitList(list) {
			dir = strings.TrimSpace(dir)
			if dir == "" || seen[dir] {
				continue
			}
			seen[dir] = true
			parts = append(parts, dir)
		}
	}
	add(raw)
	add(defaultUnixPath())
	add("/opt/homebrew/bin")
	add("/usr/local/bin")
	return strings.Join(parts, ":")
}

func startUnixProcess(cmd *exec.Cmd) (*processHandle, error) {
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	handle := &processHandle{pidValue: cmd.Process.Pid, doneCh: make(chan struct{})}
	go func() {
		handle.waitErr = cmd.Wait()
		close(handle.doneCh)
	}()
	pid := handle.pidValue
	done := handle.doneCh
	handle.killFn = func() error {
		return terminateUnixProcess(pid, done)
	}
	return handle, nil
}

func terminateUnixProcess(pid int, done <-chan struct{}) error {
	if pid <= 0 {
		return nil
	}
	// The server is started in its own process group so helper/grandchild
	// processes (macOS su/launchctl wrappers, xclip/xsel, govnc-helper) are
	// cleaned up with it.
	_ = syscall.Kill(-pid, syscall.SIGTERM)
	_ = syscall.Kill(pid, syscall.SIGTERM)
	go func() {
		select {
		case <-done:
			return
		case <-time.After(2 * time.Second):
			_ = syscall.Kill(-pid, syscall.SIGKILL)
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	}()
	return nil
}

func uniqueUint32(values []uint32) []uint32 {
	seen := make(map[uint32]bool, len(values))
	out := make([]uint32, 0, len(values))
	for _, value := range values {
		if seen[value] {
			continue
		}
		seen[value] = true
		out = append(out, value)
	}
	return out
}

func parseIDList(raw string) []uint32 {
	fields := strings.Fields(raw)
	out := make([]uint32, 0, len(fields))
	for _, field := range fields {
		value, err := strconv.Atoi(field)
		if err != nil || value < 0 {
			continue
		}
		out = append(out, uint32(value))
	}
	return out
}

func shellSingleQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", `'\''`) + "'"
}
