//go:build windows

package software

import (
	"os"
	"path/filepath"
	"testing"
)

func TestVerifyAuthenticodeNotepad(t *testing.T) {
	path := filepath.Join(os.Getenv("SystemRoot"), "System32", "notepad.exe")
	if _, err := os.Stat(path); err != nil {
		t.Skipf("notepad.exe not available: %v", err)
	}
	if err := verifyAuthenticode(path, "Microsoft"); err != nil {
		t.Fatalf("expected notepad.exe to pass Microsoft signer check: %v", err)
	}
	if err := verifyAuthenticode(path, "Definitely Not A Real Publisher"); err == nil {
		t.Fatal("expected signer mismatch to fail")
	}
}

func TestDetectInstalledMSISystemApps(t *testing.T) {
	if version, found, err := detectInstalledMSI("^Google Chrome$"); err != nil {
		t.Fatalf("Chrome detection error: %v", err)
	} else if found {
		if version == "" {
			t.Fatal("Chrome detected without a version")
		}
		t.Logf("detected Chrome %s", version)
	}

	if version, found, err := detectInstalledMSI("^PowerShell 7"); err != nil {
		t.Fatalf("PowerShell detection error: %v", err)
	} else if found {
		if version == "" {
			t.Fatal("PowerShell detected without a version")
		}
		t.Logf("detected PowerShell %s", version)
	}
}
