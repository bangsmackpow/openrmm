// Package signing verifies Ed25519 signatures on downloaded manifests and
// pushed job frames. The public key is embedded in the agent binary; the
// private key lives only in the control plane / release environment.
package signing

import (
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"fmt"
	"sort"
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

// AgentArtifact describes one platform's staged agent binary.
type AgentArtifact struct {
	File   string
	SHA256 string
	Size   int64
}

// AgentManifestV2Payload signs every platform's agent artifact. Platform keys
// are sorted so the control plane and agents construct identical bytes.
func AgentManifestV2Payload(version string, platforms map[string]AgentArtifact) []byte {
	keys := make([]string, 0, len(platforms))
	for key := range platforms {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	lines := []string{"rmm-agent-manifest-v2", version}
	for _, key := range keys {
		artifact := platforms[key]
		lines = append(lines, key, artifact.File, artifact.SHA256, strconv.FormatInt(artifact.Size, 10))
	}
	return []byte(strings.Join(lines, "\n"))
}

func GovncManifestPayload(version, serverFile, serverSHA256 string, serverSize int64) []byte {
	return []byte("rmm-govnc-manifest-v1\n" + version + "\n" + serverFile + "\n" + serverSHA256 + "\n" + strconv.FormatInt(serverSize, 10))
}

type GovncArtifact struct {
	File   string
	SHA256 string
	Size   int64
}

type GovncPlatform struct {
	Name   string
	Client GovncArtifact
	Server GovncArtifact
}

// GovncManifestV2Payload signs every platform's client and server metadata.
// Platform keys are sorted so the control plane and agents always construct
// the exact same bytes regardless of JSON/map ordering.
func GovncManifestV2Payload(version string, platforms []GovncPlatform) []byte {
	ordered := append([]GovncPlatform(nil), platforms...)
	sort.Slice(ordered, func(i, j int) bool { return ordered[i].Name < ordered[j].Name })
	lines := []string{"rmm-govnc-manifest-v2", version}
	for _, platform := range ordered {
		lines = append(lines,
			platform.Name,
			platform.Client.File,
			platform.Client.SHA256,
			strconv.FormatInt(platform.Client.Size, 10),
			platform.Server.File,
			platform.Server.SHA256,
			strconv.FormatInt(platform.Server.Size, 10),
		)
	}
	return []byte(strings.Join(lines, "\n"))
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
