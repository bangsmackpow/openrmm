//go:build darwin

package remote

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// platformEnsureServer stages the signed OpenRMMRemote.app bundle (the release
// manifest's macOS server artifact is the zip bundle). Running from a stable
// bundle path keeps Screen Recording and Accessibility grants intact across
// sessions and updates.
func platformEnsureServer(ctx context.Context, m *Manager, manifest govncManifest, sha string) (string, bool, error) {
	remoteFile := safeServerArtifactName(manifest.Server.File)
	if !strings.HasSuffix(strings.ToLower(remoteFile), ".zip") {
		return "", true, fmt.Errorf("macOS GoVNC server artifact %q must be an OpenRMMRemote.app zip bundle", manifest.Server.File)
	}
	const appName = "OpenRMMRemote.app"
	parent := "/Applications"
	if os.Geteuid() != 0 {
		parent = filepath.Join(m.stateDir, "remote")
	}
	markerDir := filepath.Join(m.stateDir, "remote")
	if err := os.MkdirAll(markerDir, 0o700); err != nil {
		return "", true, fmt.Errorf("create macOS remote cache directory: %w", err)
	}
	markerPath := filepath.Join(markerDir, "darwin-app.sha256")
	serverRel := filepath.Join("Contents", "MacOS", "govnc-server")
	helperRel := filepath.Join("Contents", "MacOS", "govnc-helper")
	serverPath := filepath.Join(parent, appName, serverRel)
	helperPath := filepath.Join(parent, appName, helperRel)
	if marker, err := os.ReadFile(markerPath); err == nil && strings.TrimSpace(string(marker)) == sha &&
		regularFileExists(serverPath) && regularFileExists(helperPath) {
		_ = os.Chmod(serverPath, 0o755)
		_ = os.Chmod(helperPath, 0o755)
		return serverPath, true, nil
	}
	zipPath := filepath.Join(markerDir, "govnc-remote-darwin.zip")
	if !matchesHash(zipPath, sha) {
		if err := m.downloadBinary(ctx, remoteFile, sha, manifest.Server.Size, zipPath); err != nil {
			return "", true, err
		}
	}
	if err := extractMacAppBundle(zipPath, parent, appName, []string{serverRel, helperRel}); err != nil {
		return "", true, err
	}
	if err := os.WriteFile(markerPath, []byte(sha+"\n"), 0o600); err != nil {
		return "", true, err
	}
	return serverPath, true, nil
}
