package signing

import (
	"crypto/ed25519"
	"encoding/base64"
	"strings"
	"testing"

	"builtnetworks.com/rmm/agent/internal/protocol"
)

func TestVerifyWithKey(t *testing.T) {
	seed := make([]byte, ed25519.SeedSize)
	for i := range seed {
		seed[i] = byte(i + 1)
	}
	private := ed25519.NewKeyFromSeed(seed)
	public := private.Public().(ed25519.PublicKey)
	payload := JobPayload(protocol.Job{
		ID:             "job_1",
		TenantID:       "tenant_1",
		DeviceID:       "dev_1",
		Kind:           "command",
		Engine:         "auto",
		Script:         "Write-Output hi\nline2",
		TimeoutSeconds: 120,
		CreatedAt:      "2026-12-18T00:00:00.000Z",
	})
	signature := base64.StdEncoding.EncodeToString(ed25519.Sign(private, payload))
	if err := VerifyWithKey(public, payload, signature); err != nil {
		t.Fatalf("expected valid signature: %v", err)
	}
	if err := VerifyWithKey(public, []byte("tampered"), signature); err == nil {
		t.Fatal("expected tampered payload to fail")
	}
	if !strings.HasPrefix(string(payload), "rmm-job-v1\njob_1\ntenant_1\ndev_1\ncommand\nauto\n120\n2026-12-18T00:00:00.000Z\n") {
		t.Fatalf("unexpected job payload format: %q", payload)
	}
}

func TestDefaultPublicKey(t *testing.T) {
	if len(DefaultPublicKey()) != ed25519.PublicKeySize {
		t.Fatalf("expected %d-byte embedded key", ed25519.PublicKeySize)
	}
	if len(AgentManifestPayload("0.11.0", "abc", 42)) == 0 || len(GovncManifestPayload("1.3.6", "GoVNCServer.exe", "abc", 42)) == 0 {
		t.Fatal("payload builders returned empty data")
	}
}
