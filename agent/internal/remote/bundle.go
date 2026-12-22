package remote

import (
	"archive/zip"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
)

const maxBundleUncompressedBytes int64 = 128 * 1024 * 1024

func regularFileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}

// extractMacAppBundle extracts a macOS .app zip into targetParent atomically
// and verifies that every required relative path exists inside appName.
func extractMacAppBundle(zipPath, targetParent, appName string, requiredRel []string) error {
	if appName == "" || strings.ContainsAny(appName, `/\`) || appName == "." || appName == ".." {
		return fmt.Errorf("invalid app bundle name %q", appName)
	}
	if err := os.MkdirAll(targetParent, 0o755); err != nil {
		return fmt.Errorf("create app install directory: %w", err)
	}
	staging, err := os.MkdirTemp(targetParent, ".openrmm-app-")
	if err != nil {
		return fmt.Errorf("create app staging directory: %w", err)
	}
	defer os.RemoveAll(staging)

	archive, err := zip.OpenReader(zipPath)
	if err != nil {
		return fmt.Errorf("open macOS app bundle zip: %w", err)
	}
	defer archive.Close()

	var total int64
	var totalWritten int64
	for _, entry := range archive.File {
		clean := path.Clean(strings.ReplaceAll(entry.Name, "\\", "/"))
		if clean == "." || clean == "" {
			continue
		}
		if strings.HasPrefix(clean, "/") || clean == ".." || strings.HasPrefix(clean, "../") {
			return fmt.Errorf("unsafe path in macOS app bundle: %s", entry.Name)
		}
		if entry.FileInfo().Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("symlink not allowed in macOS app bundle: %s", entry.Name)
		}
		if entry.UncompressedSize64 > uint64(maxBundleUncompressedBytes) {
			return errors.New("macOS app bundle exceeds size limit")
		}
		total += int64(entry.UncompressedSize64)
		if total > maxBundleUncompressedBytes {
			return errors.New("macOS app bundle exceeds size limit")
		}
		target := filepath.Join(staging, filepath.FromSlash(clean))
		rel, relErr := filepath.Rel(staging, target)
		if relErr != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return fmt.Errorf("unsafe path in macOS app bundle: %s", entry.Name)
		}
		if entry.FileInfo().IsDir() {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		src, err := entry.Open()
		if err != nil {
			return fmt.Errorf("read macOS app bundle entry %s: %w", entry.Name, err)
		}
		mode := os.FileMode(0o644)
		if entry.FileInfo().Mode()&0o111 != 0 || strings.Contains(filepath.ToSlash(clean), "/Contents/MacOS/") {
			mode = 0o755
		}
		dst, err := os.OpenFile(target, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, mode)
		if err != nil {
			_ = src.Close()
			return err
		}
		remaining := maxBundleUncompressedBytes - totalWritten
		written, copyErr := io.Copy(dst, io.LimitReader(src, remaining+1))
		closeErr := dst.Close()
		_ = src.Close()
		if copyErr != nil {
			return fmt.Errorf("extract macOS app bundle entry %s: %w", entry.Name, copyErr)
		}
		if written > remaining {
			return errors.New("macOS app bundle exceeds size limit")
		}
		totalWritten += written
		if closeErr != nil {
			return closeErr
		}
		if err := os.Chmod(target, mode); err != nil {
			return err
		}
	}

	stagedApp := filepath.Join(staging, appName)
	info, err := os.Stat(stagedApp)
	if err != nil || !info.IsDir() {
		return fmt.Errorf("macOS app bundle zip did not contain %s", appName)
	}
	for _, rel := range requiredRel {
		full := filepath.Join(stagedApp, filepath.FromSlash(rel))
		info, statErr := os.Stat(full)
		if statErr != nil || info.IsDir() {
			return fmt.Errorf("macOS app bundle is missing %s", rel)
		}
		if err := os.Chmod(full, 0o755); err != nil {
			return err
		}
	}

	target := filepath.Join(targetParent, appName)
	backup := target + ".old"
	_ = os.RemoveAll(backup)
	hadExisting := false
	if _, statErr := os.Stat(target); statErr == nil {
		if err := os.Rename(target, backup); err != nil {
			return fmt.Errorf("replace existing macOS app bundle: %w", err)
		}
		hadExisting = true
	}
	if err := os.Rename(stagedApp, target); err != nil {
		if hadExisting {
			_ = os.Rename(backup, target)
		}
		return fmt.Errorf("install macOS app bundle: %w", err)
	}
	if err := os.RemoveAll(backup); err != nil {
		// Stale backup cleanup is best-effort; the new bundle is installed.
		_ = err
	}
	return nil
}
