package state

import (
	"errors"
	"os"
	"testing"
)

func TestBootstrapLifecycle(t *testing.T) {
	dir := t.TempDir()
	if _, err := LoadBootstrap(dir); err == nil {
		t.Fatal("expected missing bootstrap to error")
	}

	bootstrap := Bootstrap{Server: "https://rmm.builtnetworks.com", Token: "rmm_enr_test", Name: "Front Desk"}
	if err := SaveBootstrap(dir, bootstrap); err != nil {
		t.Fatalf("save bootstrap: %v", err)
	}
	loaded, err := LoadBootstrap(dir)
	if err != nil {
		t.Fatalf("load bootstrap: %v", err)
	}
	if loaded != bootstrap {
		t.Fatalf("round-trip mismatch: %+v != %+v", loaded, bootstrap)
	}

	if err := RemoveBootstrap(dir); err != nil {
		t.Fatalf("remove bootstrap: %v", err)
	}
	if _, err := os.Stat(BootstrapPath(dir)); !os.IsNotExist(err) {
		t.Fatalf("expected bootstrap file to be gone, stat err=%v", err)
	}
	// Removing again is idempotent.
	if err := RemoveBootstrap(dir); err != nil {
		t.Fatalf("second remove: %v", err)
	}
}

func TestBootstrapValidation(t *testing.T) {
	dir := t.TempDir()
	if err := SaveBootstrap(dir, Bootstrap{Server: "https://example.test"}); err == nil {
		t.Fatal("expected bootstrap without token to be rejected")
	}
	if err := SaveBootstrap(dir, Bootstrap{Token: "rmm_enr_x"}); err == nil {
		t.Fatal("expected bootstrap without server to be rejected")
	}
	if err := os.WriteFile(BootstrapPath(dir), []byte(`{"server":"https://example.test"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadBootstrap(dir); err == nil {
		t.Fatal("expected incomplete bootstrap file to be rejected")
	}
}

func TestMissingIdentityIsSentinel(t *testing.T) {
	_, err := Load(t.TempDir())
	if !errors.Is(err, ErrNotEnrolled) {
		t.Fatalf("expected ErrNotEnrolled, got %v", err)
	}
}
