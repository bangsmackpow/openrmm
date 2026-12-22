package telemetry

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"math/big"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func testTLSCertificate(t *testing.T, notBefore, notAfter time.Time) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "test.example"},
		DNSNames:     []string{"test.example"},
		NotBefore:    notBefore,
		NotAfter:     notAfter,
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, &template, &template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

func startTestTLSServer(t *testing.T, cert tls.Certificate) string {
	t.Helper()
	listener, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{cert}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go func() {
		for {
			conn, acceptErr := listener.Accept()
			if acceptErr != nil {
				return
			}
			go func() {
				_ = conn.(*tls.Conn).Handshake()
				_ = conn.Close()
			}()
		}
	}()
	return listener.Addr().String()
}

func TestProbeCertificateExpiryThreshold(t *testing.T) {
	now := time.Now()
	address := startTestTLSServer(t, testTLSCertificate(t, now.Add(-time.Hour), now.Add(10*24*time.Hour)))

	if observation := probeCertificate(context.Background(), address, "30"); observation.Healthy {
		t.Fatalf("expected certificate expiring in 10 days to fail the 30-day threshold: %+v", observation)
	}
	if observation := probeCertificate(context.Background(), address, "5"); !observation.Healthy {
		t.Fatalf("expected certificate expiring in 10 days to pass the 5-day threshold: %+v", observation)
	}

	expiredAddress := startTestTLSServer(t, testTLSCertificate(t, now.Add(-48*time.Hour), now.Add(-time.Hour)))
	if observation := probeCertificate(context.Background(), expiredAddress, "5"); observation.Healthy {
		t.Fatalf("expected expired certificate to fail: %+v", observation)
	}
	if observation := probeCertificate(context.Background(), "127.0.0.1:1", "30"); observation.Healthy {
		t.Fatalf("expected connection refused to fail: %+v", observation)
	}
	if observation := probeCertificate(context.Background(), "not a host", "30"); observation.Healthy {
		t.Fatalf("expected invalid target to fail: %+v", observation)
	}
}

func TestProbeBackupFileFreshness(t *testing.T) {
	dir := t.TempDir()
	filePath := filepath.Join(dir, "nightly.bak")
	if err := os.WriteFile(filePath, []byte("backup"), 0o600); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-5 * time.Hour)
	if err := os.Chtimes(filePath, old, old); err != nil {
		t.Fatal(err)
	}

	if observation := probeBackupFile(context.Background(), filePath, "4"); observation.Healthy {
		t.Fatalf("expected 5-hour-old file to fail the 4-hour threshold: %+v", observation)
	}
	if observation := probeBackupFile(context.Background(), filePath, "6"); !observation.Healthy {
		t.Fatalf("expected 5-hour-old file to pass the 6-hour threshold: %+v", observation)
	}
	if observation := probeBackupFile(context.Background(), filepath.Join(dir, "missing.bak"), "24"); observation.Healthy {
		t.Fatalf("expected missing backup file to fail: %+v", observation)
	}

	// Directory freshness uses the newest file anywhere underneath it.
	backupDir := t.TempDir()
	oldFile := filepath.Join(backupDir, "old.bak")
	if err := os.WriteFile(oldFile, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(oldFile, old, old); err != nil {
		t.Fatal(err)
	}
	nestedDir := filepath.Join(backupDir, "nested")
	if err := os.Mkdir(nestedDir, 0o700); err != nil {
		t.Fatal(err)
	}
	freshFile := filepath.Join(nestedDir, "fresh.bak")
	if err := os.WriteFile(freshFile, []byte("fresh"), 0o600); err != nil {
		t.Fatal(err)
	}
	if observation := probeBackupFile(context.Background(), backupDir, "1"); !observation.Healthy {
		t.Fatalf("expected directory with fresh nested file to pass: %+v", observation)
	}

	emptyDir := t.TempDir()
	if observation := probeBackupFile(context.Background(), emptyDir, "24"); observation.Healthy {
		t.Fatalf("expected empty backup directory to fail: %+v", observation)
	}
}
