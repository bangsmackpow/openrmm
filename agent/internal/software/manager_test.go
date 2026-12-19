package software

import (
	"archive/zip"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"builtnetworks.com/rmm/agent/internal/apps"
	"builtnetworks.com/rmm/agent/internal/protocol"
)

func TestCompareVersions(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"160.0.8195.45", "159.0.8154.107", 1},
		{"7.7.1", "7.6.11.0", 1},
		{"7.6.11.0", "7.6.11", 0},
		{"153.9.0esr", "153.9.0.0", 0},
		{"153.9.0esr", "153.10.0esr", -1},
		{"v7.7.1", "7.7.1", 0},
		{"140.0.1", "140.0.1-beta.1", 0},
	}
	for _, test := range cases {
		if got := compareVersions(test.a, test.b); got != test.want {
			t.Errorf("compareVersions(%q, %q) = %d, want %d", test.a, test.b, got, test.want)
		}
	}
}

func TestValidateDownloadURL(t *testing.T) {
	if _, err := validateDownloadURL("https://dl.google.com/dl/chrome/install/googlechromestandaloneenterprise64.msi"); err != nil {
		t.Fatalf("https URL rejected: %v", err)
	}
	if _, err := validateDownloadURL("http://localhost:3000/download/test.msi"); err != nil {
		t.Fatalf("localhost http URL rejected: %v", err)
	}
	for _, raw := range []string{"http://example.com/app.msi", "ftp://example.com/app.msi", "not a url", "/relative/path"} {
		if _, err := validateDownloadURL(raw); err == nil {
			t.Errorf("expected %q to be rejected", raw)
		}
	}
}

func writeTestZip(t *testing.T, files map[string]string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "app.zip")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	writer := zip.NewWriter(file)
	for name, content := range files {
		entry, err := writer.Create(name)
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

func TestInstallZipActivatesPointerAndDetects(t *testing.T) {
	t.Setenv("RMM_APPS_DIR", filepath.Join(t.TempDir(), "apps"))
	archivePath := writeTestZip(t, map[string]string{
		"pwsh.exe":           "fake-pwsh",
		"Modules/Readme.txt": "hello",
	})
	app := protocol.SoftwareApp{
		AppID:         "powershell7",
		Name:          "PowerShell 7",
		Version:       "7.7.1",
		InstallerType: "zip",
		Executable:    "pwsh.exe",
		SHA256:        "0000000000000000000000000000000000000000000000000000000000000000",
	}

	if version, found, err := detectInstalled(app); err != nil || found {
		t.Fatalf("before install: version=%q found=%v err=%v", version, found, err)
	}
	if err := installZip(archivePath, app); err != nil {
		t.Fatalf("installZip: %v", err)
	}
	version, found, err := detectInstalled(app)
	if err != nil || !found || version != "7.7.1" {
		t.Fatalf("after install: version=%q found=%v err=%v", version, found, err)
	}
	pointer, err := apps.ReadPointer("powershell7")
	if err != nil {
		t.Fatalf("read pointer: %v", err)
	}
	expectedExe := filepath.Join(apps.VersionDir("powershell7", "7.7.1"), "pwsh.exe")
	if pointer.Path != expectedExe {
		t.Fatalf("pointer path = %q, want %q", pointer.Path, expectedExe)
	}
	if info, err := os.Stat(expectedExe); err != nil || info.IsDir() {
		t.Fatalf("managed executable missing: %v", err)
	}
	// Reinstalling the same version is idempotent (reuses the extracted dir).
	if err := installZip(archivePath, app); err != nil {
		t.Fatalf("second installZip: %v", err)
	}
}

func TestInstallZipRejectsMissingExecutable(t *testing.T) {
	t.Setenv("RMM_APPS_DIR", filepath.Join(t.TempDir(), "apps"))
	archivePath := writeTestZip(t, map[string]string{"README.txt": "no exe here"})
	app := protocol.SoftwareApp{AppID: "powershell7", Version: "7.7.1", InstallerType: "zip", Executable: "pwsh.exe"}
	if err := installZip(archivePath, app); err == nil {
		t.Fatal("expected archive without executable to fail")
	}
}

func TestExtractZipRejectsTraversal(t *testing.T) {
	archivePath := writeTestZip(t, map[string]string{"../escape.txt": "nope"})
	destination := t.TempDir()
	if err := extractZip(archivePath, destination); err == nil {
		t.Fatal("expected path traversal entry to be rejected")
	}
}

func TestSetDesiredIgnoresIncompleteEntries(t *testing.T) {
	manager := New(nil, nil)
	manager.SetDesired([]protocol.SoftwareApp{
		{AppID: "chrome", Version: "1.0", DownloadURL: "https://example.test/chrome.msi"},
		{AppID: "broken"},
	})
	got := manager.snapshot()
	if len(got) != 1 || got[0].AppID != "chrome" {
		t.Fatalf("unexpected snapshot: %+v", got)
	}
	if _, ok := manager.currentDesired(protocol.SoftwareApp{AppID: "chrome", Version: "2.0", DownloadURL: "https://example.test/chrome.msi"}); ok {
		t.Fatal("target change should make the old spec stale")
	}
}

func TestErrorsWrapNotExistForMissingPointer(t *testing.T) {
	t.Setenv("RMM_APPS_DIR", filepath.Join(t.TempDir(), "apps"))
	_, err := apps.ReadPointer("chrome")
	if !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected os.ErrNotExist, got %v", err)
	}
}
