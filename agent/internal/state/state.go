package state

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// ErrNotEnrolled reports that no device identity exists yet. Callers can use
// errors.Is to distinguish a fresh machine that should bootstrap-enroll.
var ErrNotEnrolled = errors.New("agent is not enrolled")

const (
	filename       = "identity.json"
	dirPermissions = 0o700
	filePermission = 0o600
)

type Identity struct {
	Server       string `json:"server"`
	DeviceID     string `json:"deviceId"`
	DeviceSecret string `json:"deviceSecret,omitempty"`
	// ProtectedSecret holds the device credential encrypted with Windows DPAPI
	// (current service account scope). Legacy plaintext files are migrated on load.
	ProtectedSecret string `json:"deviceSecretProtected,omitempty"`
	TenantID        string `json:"tenantId"`
	Name            string `json:"name"`
	EnrolledAt      string `json:"enrolledAt"`
}

func DefaultStateDir() string {
	if dir := defaultStateDir(); dir != "" {
		return dir
	}
	configDir, err := os.UserConfigDir()
	if err != nil || configDir == "" {
		return filepath.Join(".", ".rmm-agent")
	}
	return filepath.Join(configDir, "builtnetwork-rmm")
}

func secureStateDir(dir string) error {
	if err := os.MkdirAll(dir, dirPermissions); err != nil {
		return err
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(dir, dirPermissions)
	}
	return nil
}

func ResolveStateDir(flagValue string) string {
	if flagValue != "" {
		return flagValue
	}
	if env := os.Getenv("RMM_STATE_DIR"); env != "" {
		return env
	}
	return DefaultStateDir()
}

func IdentityPath(dir string) string {
	return filepath.Join(dir, filename)
}

func Save(dir string, identity Identity) error {
	if identity.DeviceID == "" || identity.Server == "" {
		return errors.New("refusing to save incomplete identity")
	}
	if identity.DeviceSecret == "" && identity.ProtectedSecret == "" {
		return errors.New("refusing to save incomplete identity")
	}
	if err := secureStateDir(dir); err != nil {
		return fmt.Errorf("create state directory: %w", err)
	}
	stored := identity
	if dpapiAvailable() && stored.DeviceSecret != "" {
		protected, err := protectDeviceSecret(stored.DeviceSecret)
		if err != nil {
			return fmt.Errorf("protect device secret with DPAPI: %w", err)
		}
		stored.ProtectedSecret = protected
		stored.DeviceSecret = ""
	} else if stored.ProtectedSecret != "" {
		// Re-saving an already-protected identity (without loading it) keeps the
		// protected value instead of writing an incomplete record.
		stored.DeviceSecret = ""
	}
	data, err := json.MarshalIndent(stored, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	path := IdentityPath(dir)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, filePermission); err != nil {
		return fmt.Errorf("write identity: %w", err)
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(tmp, filePermission)
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(path, filePermission)
	}
	return nil
}

func Load(dir string) (Identity, error) {
	path := IdentityPath(dir)
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return Identity{}, fmt.Errorf("%w: no identity at %s", ErrNotEnrolled, path)
		}
		return Identity{}, err
	}
	var identity Identity
	if err := json.Unmarshal(data, &identity); err != nil {
		return Identity{}, fmt.Errorf("parse identity: %w", err)
	}
	wasProtected := false
	if identity.ProtectedSecret != "" {
		if !dpapiAvailable() {
			return Identity{}, fmt.Errorf("identity at %s uses Windows DPAPI protection; load it on Windows", path)
		}
		secret, err := unprotectDeviceSecret(identity.ProtectedSecret)
		if err != nil {
			return Identity{}, fmt.Errorf("unprotect device secret: %w", err)
		}
		identity.DeviceSecret = secret
		identity.ProtectedSecret = ""
		wasProtected = true
	}
	if identity.DeviceID == "" || identity.DeviceSecret == "" || identity.Server == "" {
		return Identity{}, fmt.Errorf("identity at %s is incomplete; enroll again", path)
	}
	if dpapiAvailable() && !wasProtected {
		// Transparently migrate pre-DPAPI plaintext identities in place.
		if err := Save(dir, identity); err != nil {
			return Identity{}, fmt.Errorf("migrate identity to DPAPI: %w", err)
		}
	}
	return identity, nil
}

// NormalizeServerURL validates the control-plane origin and removes any trailing slash.
func NormalizeServerURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", errors.New("server URL is required (for example https://rmm.builtnetworks.com)")
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("invalid server URL: %w", err)
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return "", fmt.Errorf("server URL must use http or https")
	}
	if parsed.Host == "" {
		return "", fmt.Errorf("server URL is missing a host")
	}
	if parsed.Path != "" && parsed.Path != "/" {
		return "", fmt.Errorf("server URL must be an origin without a path")
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", fmt.Errorf("server URL must not contain a query or fragment")
	}
	parsed.Path = ""
	return strings.TrimRight(parsed.String(), "/"), nil
}

func NewIdentity(server, deviceID, deviceSecret, tenantID, name string, now time.Time) Identity {
	return Identity{
		Server:       server,
		DeviceID:     deviceID,
		DeviceSecret: deviceSecret,
		TenantID:     tenantID,
		Name:         name,
		EnrolledAt:   now.UTC().Format(time.RFC3339),
	}
}
