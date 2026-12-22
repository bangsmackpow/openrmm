//go:build linux

package remote

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseEnvironAndMerge(t *testing.T) {
	env := parseEnviron([]byte("DISPLAY=:0\x00XAUTHORITY=/run/user/1000/xauth\x00EMPTY=\x00"))
	if env["DISPLAY"] != ":0" || env["XAUTHORITY"] != "/run/user/1000/xauth" {
		t.Fatalf("parseEnviron = %#v", env)
	}
	merged := mergeUnixEnv([]string{"A=1", "B=2"}, []string{"B=3", "C=4", "A=5"})
	if len(merged) != 3 || merged[0] != "A=5" || merged[1] != "B=3" || merged[2] != "C=4" {
		t.Fatalf("mergeUnixEnv = %#v", merged)
	}
}

func TestLinuxBaseEnvIsX11Only(t *testing.T) {
	session := linuxX11Session{
		UID: 1000, GID: 1000, Username: "curtis", Home: "/home/curtis",
		Display: ":0", XAuthority: "/run/user/1000/xauth_abc",
		RuntimeDir: "/run/user/1000", DBusAddress: "unix:path=/run/user/1000/bus",
		PathEnv: "/usr/bin",
	}
	env := strings.Join(linuxBaseEnv(session), "\n")
	for _, expected := range []string{
		"DISPLAY=:0", "XAUTHORITY=/run/user/1000/xauth_abc", "HOME=/home/curtis",
		"XDG_SESSION_TYPE=x11", "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus",
	} {
		if !strings.Contains(env, expected) {
			t.Fatalf("base env missing %q:\n%s", expected, env)
		}
	}
	if strings.Contains(env, "WAYLAND_DISPLAY") {
		t.Fatalf("base env must not pass WAYLAND_DISPLAY:\n%s", env)
	}
}

func TestFindXAuthorityAndPasswdParsing(t *testing.T) {
	home := t.TempDir()
	runtimeDir := t.TempDir()
	if got := findXAuthority(home, runtimeDir); got != "" {
		t.Fatalf("expected no Xauthority, got %q", got)
	}
	gdmPath := filepath.Join(runtimeDir, "gdm", "Xauthority")
	if err := os.MkdirAll(filepath.Dir(gdmPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(gdmPath, []byte("cookie"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := findXAuthority(home, runtimeDir); got != gdmPath {
		t.Fatalf("findXAuthority = %q, want %q", got, gdmPath)
	}
	name, gid, homeDir, ok := parsePasswdLine("curtis:x:1000:1000:Curtis:/home/curtis:/bin/bash")
	if !ok || name != "curtis" || gid != 1000 || homeDir != "/home/curtis" {
		t.Fatalf("parsePasswdLine = %q %d %q %v", name, gid, homeDir, ok)
	}
}

func TestShellSingleQuote(t *testing.T) {
	if got := shellSingleQuote("a'b"); got != `'a'\''b'` {
		t.Fatalf("shellSingleQuote = %q", got)
	}
}

func TestLaunchProcessLinuxInjectsX11SessionEnv(t *testing.T) {
	if os.Getenv("WAYLAND_DISPLAY") != "" || strings.EqualFold(os.Getenv("XDG_SESSION_TYPE"), "wayland") {
		t.Skip("Wayland session; skipping Linux X11 launch integration test")
	}
	display := strings.TrimSpace(os.Getenv("DISPLAY"))
	if display == "" {
		t.Skip("DISPLAY is not set; skipping Linux launch integration test")
	}
	if err := checkLocalX11Display(display); err != nil {
		t.Skip(err.Error())
	}
	if searchPath("xclip", normalizeUnixPath(os.Getenv("PATH"))) == "" &&
		searchPath("xsel", normalizeUnixPath(os.Getenv("PATH"))) == "" {
		t.Skip("xclip/xsel not installed; skipping Linux launch integration test")
	}
	runtimeDir, err := os.MkdirTemp("/tmp", "openrmm-launch-test-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(runtimeDir)
	output := filepath.Join(runtimeDir, "env.txt")
	scriptPath := filepath.Join(t.TempDir(), "fake-govnc-server")
	script := "#!/bin/sh\nenv | sort > \"$GOVNC_TEST_OUT\"\n"
	if err := os.WriteFile(scriptPath, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	handle, err := launchProcess(scriptPath, []string{
		"GOVNC_SESSION_ID=rem_launch_test",
		"GOVNC_RELAY_AUTH=secret-token",
		"GOVNC_TEST_OUT=" + output,
	}, "", false, runtimeDir)
	if err != nil {
		t.Fatalf("launchProcess: %v", err)
	}
	if err := handle.wait(); err != nil {
		t.Fatalf("fake server exited with error: %v", err)
	}
	data, err := os.ReadFile(output)
	if err != nil {
		t.Fatalf("read launched env: %v", err)
	}
	text := string(data)
	for _, expected := range []string{
		"GOVNC_SESSION_ID=rem_launch_test",
		"GOVNC_RELAY_AUTH=secret-token",
		"DISPLAY=" + display,
		"XDG_SESSION_TYPE=x11",
		"HOME=" + os.Getenv("HOME"),
	} {
		if !strings.Contains(text, expected) {
			t.Fatalf("launched env missing %q:\n%s", expected, text)
		}
	}
	if strings.Contains(text, "WAYLAND_DISPLAY=") {
		t.Fatalf("launched env must not include WAYLAND_DISPLAY:\n%s", text)
	}
}
