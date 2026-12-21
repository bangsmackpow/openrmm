// Package filetransfer implements the endpoint side of the fixed C:\rmm drop
// folder. Only direct child regular files are listed, overwritten, uploaded, or
// deleted; the transfer payload moves over HTTPS to/from R2-backed Worker
// routes, not over the control WebSocket.
package filetransfer

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"builtnetworks.com/rmm/agent/internal/protocol"
	"builtnetworks.com/rmm/agent/internal/state"
)

const (
	MaxFileBytes     int64 = 100 * 1024 * 1024
	maxFileNameRunes       = 180
	transferTimeout        = 10 * time.Minute
)

type Manager struct {
	identity state.Identity
	root     string
	logger   *slog.Logger
	client   *http.Client
	onStatus func(protocol.DeviceFileTransferStatusMessage)
}

func defaultRoot() string {
	if runtime.GOOS == "windows" {
		drive := strings.TrimSpace(os.Getenv("SystemDrive"))
		if drive == "" {
			drive = "C:"
		}
		return filepath.Join(drive+string(filepath.Separator), "rmm")
	}
	return filepath.Join(os.TempDir(), "rmm")
}

func New(
	identity state.Identity,
	logger *slog.Logger,
	onStatus func(protocol.DeviceFileTransferStatusMessage),
) *Manager {
	if logger == nil {
		logger = slog.Default()
	}
	root := strings.TrimSpace(os.Getenv("RMM_FILES_DIR"))
	if root == "" {
		root = defaultRoot()
	}
	return &Manager{
		identity: identity,
		root:     filepath.Clean(root),
		logger:   logger.With("component", "filetransfer"),
		client:   &http.Client{Timeout: transferTimeout},
		onStatus: onStatus,
	}
}

func (m *Manager) Root() string {
	return m.root
}

// ensureRoot creates the drop folder if needed and refuses to follow a
// symlink/reparse-point root.
func (m *Manager) ensureRoot() error {
	if err := os.MkdirAll(m.root, 0o755); err != nil {
		return fmt.Errorf("create drop folder: %w", err)
	}
	info, err := os.Lstat(m.root)
	if err != nil {
		return fmt.Errorf("inspect drop folder: %w", err)
	}
	if info.Mode()&os.ModeSymlink != 0 || isReparsePoint(m.root) {
		return errors.New("drop folder is a symlink or reparse point")
	}
	if !info.IsDir() {
		return errors.New("drop folder path is not a directory")
	}
	return nil
}

// ValidateFileName mirrors the server's Windows-safe flat filename rules so
// a compromised/buggy server still cannot escape C:\rmm.
func ValidateFileName(value string) (string, error) {
	name := strings.TrimSpace(value)
	if name == "" {
		return "", errors.New("file name is required")
	}
	if utf8.RuneCountInString(name) > maxFileNameRunes {
		return "", fmt.Errorf("file name must be at most %d characters", maxFileNameRunes)
	}
	for _, ch := range name {
		if ch == '<' || ch == '>' || ch == ':' || ch == '"' || ch == '/' || ch == '\\' || ch == '|' || ch == '?' || ch == '*' || unicode.IsControl(ch) {
			return "", errors.New("file name contains characters that are not allowed on Windows")
		}
	}
	if name == "." || name == ".." || strings.HasSuffix(name, ".") {
		return "", errors.New("file name cannot be '.' or '..' or end with a dot")
	}
	if strings.HasPrefix(strings.ToLower(name), ".rmm-") {
		return "", errors.New("file name uses a reserved OpenRMM prefix")
	}
	base := name
	if idx := strings.IndexByte(name, '.'); idx >= 0 {
		base = name[:idx]
	}
	switch strings.ToUpper(base) {
	case "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
		"LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9":
		return "", fmt.Errorf("file name %q uses a reserved Windows device name", name)
	}
	return name, nil
}

func (m *Manager) safePath(name string) (string, error) {
	clean, err := ValidateFileName(name)
	if err != nil {
		return "", err
	}
	if err := m.ensureRoot(); err != nil {
		return "", err
	}
	path := filepath.Join(m.root, clean)
	if filepath.Dir(path) != m.root || filepath.Base(path) != clean {
		return "", errors.New("file name escapes the drop folder")
	}
	return path, nil
}

func (m *Manager) List() ([]protocol.DeviceFileEntry, error) {
	if err := m.ensureRoot(); err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(m.root)
	if err != nil {
		return nil, fmt.Errorf("read drop folder: %w", err)
	}
	files := make([]protocol.DeviceFileEntry, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(strings.ToLower(name), ".rmm-") {
			continue
		}
		path := filepath.Join(m.root, name)
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 || isReparsePoint(path) {
			continue
		}
		files = append(files, protocol.DeviceFileEntry{
			Name:       name,
			SizeBytes:  info.Size(),
			ModifiedAt: info.ModTime().UTC().Format(time.RFC3339),
		})
		if len(files) >= 500 {
			break
		}
	}
	sort.Slice(files, func(i, j int) bool {
		return strings.ToLower(files[i].Name) < strings.ToLower(files[j].Name)
	})
	return files, nil
}

func (m *Manager) contentURL(transferID string) string {
	return strings.TrimRight(strings.TrimSpace(m.identity.Server), "/") +
		"/agent/v1/files/transfers/" + url.PathEscape(transferID) + "/content"
}

func (m *Manager) report(msg protocol.DeviceFileTransferStatusMessage) {
	msg.Type = "file_transfer_status"
	if m.onStatus != nil {
		m.onStatus(msg)
	}
}

func (m *Manager) failure(transferID string, err error) {
	message := err.Error()
	if len(message) > 400 {
		message = message[:400]
	}
	m.report(protocol.DeviceFileTransferStatusMessage{
		TransferID: transferID,
		Status:     "failed",
		Message:    message,
	})
}

// Transfer runs one upload (console->endpoint), download (endpoint->console),
// or delete operation. It reports running and a terminal status frame.
func (m *Manager) Transfer(ctx context.Context, msg protocol.DeviceFileTransferMessage) {
	m.report(protocol.DeviceFileTransferStatusMessage{
		TransferID: msg.TransferID,
		Status:     "running",
		Message:    "Starting file transfer.",
	})
	transferCtx, cancel := context.WithTimeout(ctx, transferTimeout)
	defer cancel()

	switch msg.Direction {
	case "upload":
		size, digest, err := m.receiveUpload(transferCtx, msg)
		if err != nil {
			m.logger.Warn("endpoint file upload failed", "transferId", msg.TransferID, "file", msg.FileName, "error", err)
			m.failure(msg.TransferID, err)
			return
		}
		m.report(protocol.DeviceFileTransferStatusMessage{
			TransferID: msg.TransferID,
			Status:     "succeeded",
			Message:    fmt.Sprintf("Saved to %s", filepath.Join("C:\\rmm", msg.FileName)),
			SizeBytes:  size,
			SHA256:     digest,
		})
	case "download":
		size, digest, err := m.sendDownload(transferCtx, msg)
		if err != nil {
			m.logger.Warn("endpoint file download failed", "transferId", msg.TransferID, "file", msg.FileName, "error", err)
			m.failure(msg.TransferID, err)
			return
		}
		m.report(protocol.DeviceFileTransferStatusMessage{
			TransferID: msg.TransferID,
			Status:     "succeeded",
			Message:    "File ready to download.",
			SizeBytes:  size,
			SHA256:     digest,
		})
	case "delete":
		if err := m.deleteFile(msg.FileName); err != nil {
			m.logger.Warn("endpoint file delete failed", "transferId", msg.TransferID, "file", msg.FileName, "error", err)
			m.failure(msg.TransferID, err)
			return
		}
		m.report(protocol.DeviceFileTransferStatusMessage{
			TransferID: msg.TransferID,
			Status:     "succeeded",
			Message:    "Deleted from C:\\rmm.",
		})
	default:
		m.failure(msg.TransferID, fmt.Errorf("unsupported file transfer direction %q", msg.Direction))
	}
}

func (m *Manager) receiveUpload(ctx context.Context, msg protocol.DeviceFileTransferMessage) (int64, string, error) {
	target, err := m.safePath(msg.FileName)
	if err != nil {
		return 0, "", err
	}
	if msg.SizeBytes > MaxFileBytes {
		return 0, "", fmt.Errorf("file exceeds the %d MiB transfer limit", MaxFileBytes/(1024*1024))
	}
	if err := checkReplaceableTarget(target); err != nil {
		return 0, "", err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, m.contentURL(msg.TransferID), nil)
	if err != nil {
		return 0, "", fmt.Errorf("build download request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+m.identity.DeviceID+"."+m.identity.DeviceSecret)
	resp, err := m.client.Do(req)
	if err != nil {
		return 0, "", fmt.Errorf("download file payload: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 300))
		return 0, "", fmt.Errorf("download file payload: HTTP %d %s", resp.StatusCode, strings.TrimSpace(string(snippet)))
	}

	temp, err := os.CreateTemp(m.root, ".rmm-tmp-*")
	if err != nil {
		return 0, "", fmt.Errorf("create temp file: %w", err)
	}
	tempPath := temp.Name()
	keepTemp := true
	defer func() {
		_ = temp.Close()
		if keepTemp {
			_ = os.Remove(tempPath)
		}
	}()

	hasher := sha256.New()
	writer := io.MultiWriter(temp, hasher)
	if msg.SizeBytes > 0 && resp.ContentLength >= 0 && resp.ContentLength != msg.SizeBytes {
		return 0, "", fmt.Errorf("download size mismatch (got %d, expected %d bytes)", resp.ContentLength, msg.SizeBytes)
	}
	written, err := io.Copy(writer, io.LimitReader(resp.Body, MaxFileBytes+1))
	if err != nil {
		return 0, "", fmt.Errorf("write temp file: %w", err)
	}
	if written > MaxFileBytes {
		return 0, "", fmt.Errorf("file exceeds the %d MiB transfer limit", MaxFileBytes/(1024*1024))
	}
	if msg.SizeBytes > 0 && written != msg.SizeBytes {
		return 0, "", fmt.Errorf("download size mismatch (got %d, expected %d bytes)", written, msg.SizeBytes)
	}
	digest := hex.EncodeToString(hasher.Sum(nil))
	if strings.TrimSpace(msg.SHA256) != "" && !strings.EqualFold(digest, strings.TrimSpace(msg.SHA256)) {
		return 0, "", errors.New("downloaded file SHA-256 does not match the transfer manifest")
	}
	if err := temp.Sync(); err != nil {
		return 0, "", fmt.Errorf("sync temp file: %w", err)
	}
	if err := temp.Close(); err != nil {
		return 0, "", fmt.Errorf("close temp file: %w", err)
	}
	if err := os.Chmod(tempPath, 0o644); err != nil {
		return 0, "", fmt.Errorf("set file permissions: %w", err)
	}
	if err := os.Rename(tempPath, target); err != nil {
		return 0, "", fmt.Errorf("move file into drop folder: %w", err)
	}
	keepTemp = false
	return written, digest, nil
}

func (m *Manager) sendDownload(ctx context.Context, msg protocol.DeviceFileTransferMessage) (int64, string, error) {
	target, err := m.safePath(msg.FileName)
	if err != nil {
		return 0, "", err
	}
	info, err := os.Lstat(target)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, "", errors.New("file not found in C:\\rmm")
		}
		return 0, "", fmt.Errorf("inspect file: %w", err)
	}
	if info.Mode()&os.ModeSymlink != 0 || isReparsePoint(target) || info.Mode().IsDir() || !info.Mode().IsRegular() {
		return 0, "", errors.New("only regular files in C:\\rmm can be downloaded")
	}
	if info.Size() > MaxFileBytes {
		return 0, "", fmt.Errorf("file exceeds the %d MiB transfer limit", MaxFileBytes/(1024*1024))
	}
	file, err := os.Open(target)
	if err != nil {
		return 0, "", fmt.Errorf("open file: %w", err)
	}
	defer file.Close()

	hasher := sha256.New()
	body := io.TeeReader(file, hasher)
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, m.contentURL(msg.TransferID), body)
	if err != nil {
		return 0, "", fmt.Errorf("build upload request: %w", err)
	}
	req.ContentLength = info.Size()
	req.Header.Set("Authorization", "Bearer "+m.identity.DeviceID+"."+m.identity.DeviceSecret)
	req.Header.Set("Content-Type", "application/octet-stream")
	resp, err := m.client.Do(req)
	if err != nil {
		return 0, "", fmt.Errorf("upload file payload: %w", err)
	}
	defer resp.Body.Close()
	snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return 0, "", fmt.Errorf("upload file payload: HTTP %d %s", resp.StatusCode, strings.TrimSpace(string(snippet)))
	}
	digest := hex.EncodeToString(hasher.Sum(nil))
	return info.Size(), digest, nil
}

func (m *Manager) deleteFile(name string) error {
	target, err := m.safePath(name)
	if err != nil {
		return err
	}
	info, err := os.Lstat(target)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return errors.New("file not found in C:\\rmm")
		}
		return fmt.Errorf("inspect file: %w", err)
	}
	if info.Mode()&os.ModeSymlink != 0 || isReparsePoint(target) || info.Mode().IsDir() || !info.Mode().IsRegular() {
		return errors.New("only regular files in C:\\rmm can be deleted")
	}
	if err := os.Remove(target); err != nil {
		return fmt.Errorf("delete file: %w", err)
	}
	return nil
}

func checkReplaceableTarget(target string) error {
	info, err := os.Lstat(target)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("inspect destination: %w", err)
	}
	if info.Mode()&os.ModeSymlink != 0 || isReparsePoint(target) || info.IsDir() || !info.Mode().IsRegular() {
		return errors.New("destination is not a replaceable regular file in C:\\rmm")
	}
	return nil
}
