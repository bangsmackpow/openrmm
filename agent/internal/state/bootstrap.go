package state

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const bootstrapFilename = "bootstrap.json"

// Bootstrap is written by the installer on a fresh machine. It contains the
// short-lived one-time enrollment token plus the server origin. The agent
// consumes it exactly once: exchanges it for a device identity, saves
// identity.json, and deletes bootstrap.json.
type Bootstrap struct {
	Server string `json:"server"`
	Token  string `json:"token"`
	Name   string `json:"name"`
}

func BootstrapPath(dir string) string {
	return filepath.Join(dir, bootstrapFilename)
}

func SaveBootstrap(dir string, bootstrap Bootstrap) error {
	bootstrap.Server = strings.TrimSpace(bootstrap.Server)
	bootstrap.Token = strings.TrimSpace(bootstrap.Token)
	bootstrap.Name = strings.TrimSpace(bootstrap.Name)
	if bootstrap.Server == "" || bootstrap.Token == "" {
		return errors.New("bootstrap requires both server and token")
	}
	if err := os.MkdirAll(dir, dirPermissions); err != nil {
		return fmt.Errorf("create state directory: %w", err)
	}
	data, err := json.MarshalIndent(bootstrap, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return writeFileAtomic(BootstrapPath(dir), data)
}

func LoadBootstrap(dir string) (Bootstrap, error) {
	data, err := os.ReadFile(BootstrapPath(dir))
	if err != nil {
		if os.IsNotExist(err) {
			return Bootstrap{}, fmt.Errorf("no bootstrap configuration at %s", BootstrapPath(dir))
		}
		return Bootstrap{}, err
	}
	var bootstrap Bootstrap
	if err := json.Unmarshal(data, &bootstrap); err != nil {
		return Bootstrap{}, fmt.Errorf("parse bootstrap configuration: %w", err)
	}
	if strings.TrimSpace(bootstrap.Server) == "" || strings.TrimSpace(bootstrap.Token) == "" {
		return Bootstrap{}, errors.New("bootstrap configuration is incomplete")
	}
	return bootstrap, nil
}

// RemoveBootstrap deletes the bootstrap file after a successful enrollment.
// Errors are returned so callers can log them; enrollment itself has already
// succeeded at that point.
func RemoveBootstrap(dir string) error {
	err := os.Remove(BootstrapPath(dir))
	if os.IsNotExist(err) {
		return nil
	}
	return err
}

func writeFileAtomic(path string, data []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, filePermission); err != nil {
		return fmt.Errorf("write %s: %w", filepath.Base(path), err)
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("replace %s: %w", filepath.Base(path), err)
	}
	return nil
}
