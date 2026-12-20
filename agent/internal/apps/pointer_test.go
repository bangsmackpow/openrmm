package apps

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestPruneInstalledVersionsKeepsActiveAndOnePrevious(t *testing.T) {
	t.Setenv("RMM_APPS_DIR", filepath.Join(t.TempDir(), "apps"))
	appID := "powershell7"
	active := VersionDir(appID, "7.7.1")
	previous := VersionDir(appID, "7.6.0")
	older := VersionDir(appID, "7.5.0")
	for _, dir := range []string{active, previous, older} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "pwsh.exe"), []byte("fake-pwsh"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	exe := filepath.Join(active, "pwsh.exe")
	if err := WritePointer(Pointer{AppID: appID, Version: "7.7.1", Path: exe}); err != nil {
		t.Fatalf("write pointer: %v", err)
	}
	base := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(older, base, base); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(previous, base.Add(time.Hour), base.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}

	removed, err := PruneInstalledVersions(appID)
	if err != nil {
		t.Fatalf("prune: %v", err)
	}
	if len(removed) != 1 || filepath.Clean(removed[0]) != filepath.Clean(older) {
		t.Fatalf("removed = %v, want only %s", removed, older)
	}
	if _, err := os.Stat(older); !os.IsNotExist(err) {
		t.Fatalf("older version should be removed, stat err=%v", err)
	}
	if _, err := os.Stat(exe); err != nil {
		t.Fatalf("active version must remain: %v", err)
	}
	if _, err := os.Stat(filepath.Join(previous, "pwsh.exe")); err != nil {
		t.Fatalf("previous fallback version must remain: %v", err)
	}
}

func TestPruneInstalledVersionsRequiresValidPointer(t *testing.T) {
	t.Setenv("RMM_APPS_DIR", filepath.Join(t.TempDir(), "apps"))
	appID := "powershell7"
	dir := VersionDir(appID, "7.5.0")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := PruneInstalledVersions(appID); err == nil {
		t.Fatal("expected pruning without an activation pointer to fail")
	}
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("directory should be preserved when pointer is missing: %v", err)
	}
}
