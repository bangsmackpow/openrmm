package remote

import (
	"archive/zip"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func writeTestZip(t *testing.T, entries map[string]string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "bundle.zip")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	writer := zip.NewWriter(file)
	for name, content := range entries {
		header := &zip.FileHeader{Name: name, Method: zip.Deflate}
		header.SetMode(0o644)
		entry, err := writer.CreateHeader(header)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := entry.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestExtractMacAppBundleInstallsAndReplacesBundle(t *testing.T) {
	zipPath := writeTestZip(t, map[string]string{
		"OpenRMMRemote.app/Contents/Info.plist":         "plist-v2",
		"OpenRMMRemote.app/Contents/MacOS/govnc-server": "server-v2",
		"OpenRMMRemote.app/Contents/MacOS/govnc-helper": "helper-v2",
	})
	parent := filepath.Join(t.TempDir(), "Applications")
	required := []string{"Contents/MacOS/govnc-server", "Contents/MacOS/govnc-helper"}
	if err := extractMacAppBundle(zipPath, parent, "OpenRMMRemote.app", required); err != nil {
		t.Fatalf("extractMacAppBundle: %v", err)
	}
	server := filepath.Join(parent, "OpenRMMRemote.app", "Contents", "MacOS", "govnc-server")
	data, err := os.ReadFile(server)
	if err != nil || string(data) != "server-v2" {
		t.Fatalf("server content = %q, err = %v", data, err)
	}
	info, err := os.Stat(server)
	if err != nil {
		t.Fatalf("stat server: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode()&0o111 == 0 {
		t.Fatalf("server should be executable, mode = %v", info.Mode())
	}

	zipV3 := writeTestZip(t, map[string]string{
		"OpenRMMRemote.app/Contents/Info.plist":         "plist-v3",
		"OpenRMMRemote.app/Contents/MacOS/govnc-server": "server-v3",
		"OpenRMMRemote.app/Contents/MacOS/govnc-helper": "helper-v3",
	})
	if err := extractMacAppBundle(zipV3, parent, "OpenRMMRemote.app", required); err != nil {
		t.Fatalf("replace bundle: %v", err)
	}
	data, err = os.ReadFile(server)
	if err != nil || string(data) != "server-v3" {
		t.Fatalf("replaced server content = %q, err = %v", data, err)
	}
	if _, err := os.Stat(filepath.Join(parent, "OpenRMMRemote.app.old")); !os.IsNotExist(err) {
		t.Fatalf("expected backup bundle cleanup, stat err = %v", err)
	}
}

func TestExtractMacAppBundleRejectsTraversalAndMissingExecutable(t *testing.T) {
	required := []string{"Contents/MacOS/govnc-server"}
	parent := filepath.Join(t.TempDir(), "Applications")

	unsafe := writeTestZip(t, map[string]string{
		"OpenRMMRemote.app/Contents/MacOS/govnc-server": "server",
		"OpenRMMRemote.app/../../escape.txt":            "escape",
	})
	if err := extractMacAppBundle(unsafe, parent, "OpenRMMRemote.app", required); err == nil {
		t.Fatal("expected traversal zip to be rejected")
	}
	if _, err := os.Stat(filepath.Join(parent, "..", "escape.txt")); !os.IsNotExist(err) {
		t.Fatalf("unexpected file escaped staging dir: %v", err)
	}

	missingHelper := writeTestZip(t, map[string]string{
		"OpenRMMRemote.app/Contents/MacOS/govnc-server": "server",
	})
	if err := extractMacAppBundle(missingHelper, parent, "OpenRMMRemote.app", required); err != nil {
		t.Fatalf("unexpected error for valid minimal bundle: %v", err)
	}
	missingServer := writeTestZip(t, map[string]string{
		"OpenRMMRemote.app/Contents/Info.plist": "plist",
	})
	if err := extractMacAppBundle(missingServer, parent, "OpenRMMRemote.app", required); err == nil {
		t.Fatal("expected missing executable to be rejected")
	}
}
