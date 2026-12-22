package remote

import (
	"errors"
	"strings"
	"testing"
)

func TestParseGovncManifestV2SelectsPlatformAndVerifiesCanonicalPayload(t *testing.T) {
	body := []byte(`{
		"schema": 2,
		"version": "2.0.0",
		"platforms": {
			"windows-amd64": {
				"client": {"file": "GoVNC.exe", "sha256": "aa", "size": 10},
				"server": {"file": "GoVNCServer.exe", "sha256": "bb", "size": 20}
			},
			"linux-amd64": {
				"client": {"file": "govnc-linux-amd64", "sha256": "cc", "size": 30},
				"server": {"file": "govnc-server-linux-amd64", "sha256": "dd", "size": 40}
			}
		},
		"signature": "sig"
	}`)

	var verifiedPayload, verifiedSignature string
	manifest, err := parseGovncManifestV2(body, "linux-amd64", func(payload []byte, signature string) error {
		verifiedPayload = string(payload)
		verifiedSignature = signature
		return nil
	})
	if err != nil {
		t.Fatalf("parseGovncManifestV2: %v", err)
	}
	if verifiedSignature != "sig" {
		t.Fatalf("signature = %q", verifiedSignature)
	}
	wantPayload := "rmm-govnc-manifest-v2\n2.0.0\n" +
		"linux-amd64\ngovnc-linux-amd64\ncc\n30\ngovnc-server-linux-amd64\ndd\n40\n" +
		"windows-amd64\nGoVNC.exe\naa\n10\nGoVNCServer.exe\nbb\n20"
	if verifiedPayload != wantPayload {
		t.Fatalf("verified payload = %q, want %q", verifiedPayload, wantPayload)
	}
	if manifest.Server.File != "govnc-server-linux-amd64" || manifest.Server.SHA256 != "dd" || manifest.Server.Size != 40 {
		t.Fatalf("selected server = %+v", manifest.Server)
	}
	if manifest.Client.File != "govnc-linux-amd64" || manifest.Client.Size != 30 {
		t.Fatalf("selected client = %+v", manifest.Client)
	}
}

func TestParseGovncManifestV2SelectsDarwinAppBundleServer(t *testing.T) {
	body := []byte(`{
		"schema": 2,
		"version": "2.0.0",
		"platforms": {
			"windows-amd64": {
				"client": {"file": "GoVNC.exe", "sha256": "aa", "size": 10},
				"server": {"file": "GoVNCServer.exe", "sha256": "bb", "size": 20}
			},
			"darwin-arm64": {
				"client": {"file": "govnc-darwin-universal", "sha256": "cc", "size": 30},
				"server": {"file": "OpenRMMRemote-2.0.0-universal.zip", "sha256": "dd", "size": 40}
			}
		},
		"signature": "sig"
	}`)
	manifest, err := parseGovncManifestV2(body, "darwin-arm64", func([]byte, string) error { return nil })
	if err != nil {
		t.Fatalf("parseGovncManifestV2: %v", err)
	}
	if manifest.Server.File != "OpenRMMRemote-2.0.0-universal.zip" || manifest.Server.SHA256 != "dd" || manifest.Server.Size != 40 {
		t.Fatalf("selected server = %+v", manifest.Server)
	}
}

func TestParseGovncManifestV2RejectsBadSignatureSchemaAndMissingPlatform(t *testing.T) {
	body := []byte(`{
		"schema": 2,
		"version": "2.0.0",
		"platforms": {
			"windows-amd64": {
				"client": {"file": "GoVNC.exe", "sha256": "aa", "size": 10},
				"server": {"file": "GoVNCServer.exe", "sha256": "bb", "size": 20}
			}
		},
		"signature": "sig"
	}`)
	verifyOK := func([]byte, string) error { return nil }
	if _, err := parseGovncManifestV2(body, "windows-amd64", func([]byte, string) error {
		return errors.New("bad signature")
	}); err == nil || !strings.Contains(err.Error(), "verify govnc manifest-v2 signature") {
		t.Fatalf("expected signature failure, got %v", err)
	}
	if _, err := parseGovncManifestV2(body, "linux-amd64", verifyOK); err == nil || !strings.Contains(err.Error(), "no server for linux-amd64") {
		t.Fatalf("expected missing platform failure, got %v", err)
	}
	badSchema := []byte(`{"schema":1,"version":"2.0.0","platforms":{},"signature":"sig"}`)
	if _, err := parseGovncManifestV2(badSchema, "windows-amd64", verifyOK); err == nil {
		t.Fatal("expected unsupported schema failure")
	}
}

func TestSafeServerArtifactName(t *testing.T) {
	if got := safeServerArtifactName(`../GoVNCServer.exe`); got != "GoVNCServer.exe" && got != serverBinaryName() {
		t.Fatalf("unexpected sanitized filename %q", got)
	}
	if got := safeServerArtifactName(`subdir/govnc-server-linux-amd64`); got != "govnc-server-linux-amd64" {
		t.Fatalf("unexpected filename %q", got)
	}
	if got := safeServerArtifactName(".."); got != serverBinaryName() {
		t.Fatalf("unexpected fallback filename %q", got)
	}
}
