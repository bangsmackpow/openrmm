package state

import (
	"os"
	"strings"
	"testing"
	"time"
)

func TestNormalizeServerURL(t *testing.T) {
	tests := []struct {
		name    string
		input   string
		want    string
		wantErr bool
	}{
		{name: "https", input: "https://rmm.builtnetworks.com/", want: "https://rmm.builtnetworks.com"},
		{name: "http with port", input: "http://localhost:3000", want: "http://localhost:3000"},
		{name: "trims spaces", input: "  https://rmm.builtnetworks.com  ", want: "https://rmm.builtnetworks.com"},
		{name: "rejects missing scheme", input: "rmm.builtnetworks.com", wantErr: true},
		{name: "rejects path", input: "https://rmm.builtnetworks.com/app", wantErr: true},
		{name: "rejects query", input: "https://rmm.builtnetworks.com?x=1", wantErr: true},
		{name: "rejects empty", input: "", wantErr: true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got, err := NormalizeServerURL(test.input)
			if test.wantErr {
				if err == nil {
					t.Fatalf("expected error, got %q", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got != test.want {
				t.Fatalf("got %q, want %q", got, test.want)
			}
		})
	}
}

func TestSaveLoadIdentity(t *testing.T) {
	dir := t.TempDir()
	identity := NewIdentity("http://localhost:3000", "dev_test", "super-secret", "tenant_1", "Test PC", time.Unix(1700000000, 0))
	if err := Save(dir, identity); err != nil {
		t.Fatalf("save: %v", err)
	}
	loaded, err := Load(dir)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if loaded.DeviceID != identity.DeviceID || loaded.DeviceSecret != identity.DeviceSecret || loaded.Server != identity.Server {
		t.Fatalf("round-trip mismatch: %+v != %+v", loaded, identity)
	}
	if err := Save(dir, Identity{}); err == nil {
		t.Fatal("expected incomplete identity to be rejected")
	}
	if dpapiAvailable() {
		raw, err := os.ReadFile(IdentityPath(dir))
		if err != nil {
			t.Fatalf("read raw identity: %v", err)
		}
		if strings.Contains(string(raw), "super-secret") {
			t.Fatal("identity.json must not contain the plaintext device secret on Windows")
		}
		if !strings.Contains(string(raw), "deviceSecretProtected") {
			t.Fatal("expected protected device secret in identity.json")
		}
	}
}
