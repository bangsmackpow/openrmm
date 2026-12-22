//go:build darwin

package remote

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDarwinAppBundleFor(t *testing.T) {
	app := filepath.Join(t.TempDir(), "OpenRMMRemote.app")
	exe := filepath.Join(app, "Contents", "MacOS", "govnc-server")
	if err := os.MkdirAll(filepath.Dir(exe), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(exe, []byte("server"), 0o755); err != nil {
		t.Fatal(err)
	}
	got, err := darwinAppBundleFor(exe)
	if err != nil {
		t.Fatalf("darwinAppBundleFor: %v", err)
	}
	if got != app {
		t.Fatalf("app bundle = %q, want %q", got, app)
	}
	if _, err := darwinAppBundleFor(filepath.Join(t.TempDir(), "govnc-server")); err == nil {
		t.Fatal("expected an executable outside an .app bundle to fail")
	}
}

func TestWriteDarwinSessionEnv(t *testing.T) {
	path := filepath.Join(t.TempDir(), "session.env")
	if err := writeDarwinSessionEnv(path, []string{
		"GOVNC_RELAY_URL=wss://relay.example/ws",
		"GOVNC_RELAY_AUTH=ticket=embedded",
		"GOVNC_PID_FILE=/tmp/openrmm-remote/server.pid",
	}); err != nil {
		t.Fatalf("writeDarwinSessionEnv: %v", err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	want := "GOVNC_RELAY_URL=wss://relay.example/ws\nGOVNC_RELAY_AUTH=ticket=embedded\nGOVNC_PID_FILE=/tmp/openrmm-remote/server.pid\n"
	if string(data) != want {
		t.Fatalf("session env = %q, want %q", data, want)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("session env mode = %o, want 600", info.Mode().Perm())
	}
	if err := writeDarwinSessionEnv(path, []string{"GOVNC_SESSION_ID=rem_1\nGOVNC_RELAY_AUTH=bad"}); err == nil || !strings.Contains(err.Error(), "invalid session env entry") {
		t.Fatalf("expected newline injection to fail, got %v", err)
	}
}
