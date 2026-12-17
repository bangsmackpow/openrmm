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
	DeviceSecret string `json:"deviceSecret"`
	TenantID     string `json:"tenantId"`
	Name         string `json:"name"`
	EnrolledAt   string `json:"enrolledAt"`
}

func DefaultStateDir() string {
	if runtime.GOOS == "windows" {
		if programData := os.Getenv("ProgramData"); programData != "" {
			return filepath.Join(programData, "OpenRMM")
		}
	}
	configDir, err := os.UserConfigDir()
	if err != nil || configDir == "" {
		return filepath.Join(".", ".rmm-agent")
	}
	return filepath.Join(configDir, "builtnetwork-rmm")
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
	if identity.DeviceID == "" || identity.DeviceSecret == "" || identity.Server == "" {
		return errors.New("refusing to save incomplete identity")
	}
	if err := os.MkdirAll(dir, dirPermissions); err != nil {
		return fmt.Errorf("create state directory: %w", err)
	}
	data, err := json.MarshalIndent(identity, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	path := IdentityPath(dir)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, filePermission); err != nil {
		return fmt.Errorf("write identity: %w", err)
	}
	return os.Rename(tmp, path)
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
	if identity.DeviceID == "" || identity.DeviceSecret == "" || identity.Server == "" {
		return Identity{}, fmt.Errorf("identity at %s is incomplete; enroll again", path)
	}
	return identity, nil
}

// NormalizeServerURL validates the control-plane origin and removes any trailing slash.
func NormalizeServerURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", errors.New("server URL is required (for example https://rmm.builtnetwork.com)")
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
