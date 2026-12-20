// Package apps locates software installed and managed by OpenRMM. Zip-based
// apps (currently PowerShell 7) are extracted into versioned directories and
// activated through a small pointer file. This keeps upgrades atomic and lets
// an in-use old version keep running until its processes exit.
package apps

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"time"
)

const pointerFilename = "current.json"

var unsafePathChars = regexp.MustCompile(`[^A-Za-z0-9._-]+`)

// Pointer describes the active extracted version of an app.
type Pointer struct {
	AppID       string `json:"appId"`
	Version     string `json:"version"`
	Path        string `json:"path"`
	InstalledAt string `json:"installedAt"`
}

// RootDir is the base directory for OpenRMM-managed portable apps. An operator
// or test can override it with RMM_APPS_DIR.
func RootDir() string {
	if override := strings.TrimSpace(os.Getenv("RMM_APPS_DIR")); override != "" {
		return override
	}
	if runtime.GOOS == "windows" {
		base := os.Getenv("ProgramW6432")
		if base == "" {
			base = os.Getenv("ProgramFiles")
		}
		if base == "" {
			base = `C:\Program Files`
		}
		return filepath.Join(base, "OpenRMM", "apps")
	}
	base, err := os.UserCacheDir()
	if err != nil || base == "" {
		base = os.TempDir()
	}
	return filepath.Join(base, "openrmm", "apps")
}

func safeSegment(value string) string {
	cleaned := unsafePathChars.ReplaceAllString(strings.TrimSpace(value), "_")
	cleaned = strings.Trim(cleaned, ".")
	if cleaned == "" {
		cleaned = "app"
	}
	return cleaned
}

// AppDir is the parent directory for all versions of an app.
func AppDir(appID string) string {
	return filepath.Join(RootDir(), safeSegment(appID))
}

// VersionDir is the extraction directory for one app version.
func VersionDir(appID, version string) string {
	return filepath.Join(AppDir(appID), safeSegment(version))
}

// PointerPath is the activation pointer for an app.
func PointerPath(appID string) string {
	return filepath.Join(AppDir(appID), pointerFilename)
}

// ReadPointer loads the active pointer and confirms its executable still exists.
// A missing pointer or missing executable returns an error wrapping os.ErrNotExist.
func ReadPointer(appID string) (Pointer, error) {
	data, err := os.ReadFile(PointerPath(appID))
	if err != nil {
		if os.IsNotExist(err) {
			return Pointer{}, fmt.Errorf("no managed install for %s: %w", appID, os.ErrNotExist)
		}
		return Pointer{}, err
	}
	var pointer Pointer
	if err := json.Unmarshal(data, &pointer); err != nil {
		return Pointer{}, fmt.Errorf("parse %s pointer: %w", appID, err)
	}
	if pointer.AppID != appID || strings.TrimSpace(pointer.Version) == "" || strings.TrimSpace(pointer.Path) == "" {
		return Pointer{}, fmt.Errorf("invalid %s pointer", appID)
	}
	if info, err := os.Stat(pointer.Path); err != nil || info.IsDir() {
		return Pointer{}, fmt.Errorf("managed %s executable is missing at %s: %w", appID, pointer.Path, os.ErrNotExist)
	}
	return pointer, nil
}

// WritePointer atomically activates an extracted version.
func WritePointer(pointer Pointer) error {
	if strings.TrimSpace(pointer.AppID) == "" || strings.TrimSpace(pointer.Version) == "" || strings.TrimSpace(pointer.Path) == "" {
		return errors.New("incomplete app pointer")
	}
	if pointer.InstalledAt == "" {
		pointer.InstalledAt = time.Now().UTC().Format(time.RFC3339)
	}
	if err := os.MkdirAll(AppDir(pointer.AppID), 0o755); err != nil {
		return fmt.Errorf("create app directory: %w", err)
	}
	data, err := json.MarshalIndent(pointer, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	path := PointerPath(pointer.AppID)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// ManagedPowerShell returns the active OpenRMM-managed PowerShell 7 binary.
func ManagedPowerShell() (path string, version string, ok bool) {
	pointer, err := ReadPointer("powershell7")
	if err != nil {
		return "", "", false
	}
	return pointer.Path, pointer.Version, true
}

// PruneInstalledVersions keeps the active extracted version and one most
// recently modified previous version directory as a fallback, best-effort
// removing older version directories. A directory that appears to be in use
// (for example by a running script) is left intact for a later attempt.
func PruneInstalledVersions(appID string) ([]string, error) {
	pointer, err := ReadPointer(appID)
	if err != nil {
		return nil, err
	}
	appDir := AppDir(appID)
	entries, err := os.ReadDir(appDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	activeDir := filepath.Clean(VersionDir(appID, pointer.Version))
	activeExeDir := filepath.Clean(filepath.Dir(pointer.Path))
	type candidate struct {
		path    string
		modTime time.Time
	}
	var others []candidate
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		name := entry.Name()
		if strings.HasPrefix(name, ".") {
			continue
		}
		path := filepath.Join(appDir, name)
		cleaned := filepath.Clean(path)
		if cleaned == activeDir || cleaned == activeExeDir {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		others = append(others, candidate{path: path, modTime: info.ModTime()})
	}
	if len(others) <= 1 {
		return nil, nil
	}
	sort.Slice(others, func(i, j int) bool {
		if !others[i].modTime.Equal(others[j].modTime) {
			return others[i].modTime.After(others[j].modTime)
		}
		return others[i].path > others[j].path
	})
	var removed []string
	for _, old := range others[1:] {
		// Rename first so a directory held open by a running process is left
		// untouched rather than partially deleted.
		quarantine := filepath.Join(
			appDir,
			fmt.Sprintf(".prune-%s-%d", safeSegment(filepath.Base(old.path)), time.Now().UnixNano()),
		)
		if err := os.Rename(old.path, quarantine); err != nil {
			continue
		}
		if err := os.RemoveAll(quarantine); err != nil {
			_ = os.Rename(quarantine, old.path)
			continue
		}
		removed = append(removed, old.path)
	}
	return removed, nil
}
