// Package signing verifies Ed25519 signatures on downloaded manifests and
// pushed job frames. The public key is embedded in the agent binary; the
// private key lives only in the control plane / release environment.
package signing

import (
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"builtnetworks.com/rmm/agent/internal/protocol"
)

// PublicKeyBase64 is the raw 32-byte Ed25519 public key (base64).
const PublicKeyBase64 = "gGtaCTCCP3j5pyEH2E9a+dOebM3YJyl8dxTAukEoPi8="

var defaultPublicKey = mustPublicKey(PublicKeyBase64)

func mustPublicKey(encoded string) ed25519.PublicKey {
	key, err := DecodePublicKey(encoded)
	if err != nil {
		panic("invalid embedded signing public key: " + err.Error())
	}
	return key
}

func DecodePublicKey(encoded string) (ed25519.PublicKey, error) {
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(encoded))
	if err != nil {
		return nil, fmt.Errorf("decode signing public key: %w", err)
	}
	if len(raw) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("signing public key must be %d bytes (got %d)", ed25519.PublicKeySize, len(raw))
	}
	return ed25519.PublicKey(raw), nil
}

func DefaultPublicKey() ed25519.PublicKey {
	return append(ed25519.PublicKey(nil), defaultPublicKey...)
}

func Verify(payload []byte, signatureBase64 string) error {
	return VerifyWithKey(defaultPublicKey, payload, signatureBase64)
}

func VerifyWithKey(publicKey ed25519.PublicKey, payload []byte, signatureBase64 string) error {
	signature, err := base64.StdEncoding.DecodeString(strings.TrimSpace(signatureBase64))
	if err != nil {
		return fmt.Errorf("decode signature: %w", err)
	}
	if len(signature) != ed25519.SignatureSize {
		return fmt.Errorf("signature must be %d bytes (got %d)", ed25519.SignatureSize, len(signature))
	}
	if !ed25519.Verify(publicKey, payload, signature) {
		return errors.New("signature verification failed")
	}
	return nil
}

func AgentManifestPayload(version, sha256 string, size int64) []byte {
	return []byte("rmm-agent-manifest-v1\n" + version + "\n" + sha256 + "\n" + strconv.FormatInt(size, 10))
}

func GovncManifestPayload(version, serverFile, serverSHA256 string, serverSize int64) []byte {
	return []byte("rmm-govnc-manifest-v1\n" + version + "\n" + serverFile + "\n" + serverSHA256 + "\n" + strconv.FormatInt(serverSize, 10))
}

func JobPayload(job protocol.Job) []byte {
	return []byte("rmm-job-v1\n" +
		job.ID + "\n" +
		job.TenantID + "\n" +
		job.DeviceID + "\n" +
		job.Kind + "\n" +
		job.Engine + "\n" +
		strconv.Itoa(job.TimeoutSeconds) + "\n" +
		job.CreatedAt + "\n" +
		job.Script)
}
