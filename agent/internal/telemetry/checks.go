package telemetry

import (
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"builtnetworks.com/rmm/agent/internal/protocol"
)

const (
	checkProbeTimeout      = 6 * time.Second
	checkRunTimeout        = 30 * time.Second
	checkPowerShellTimeout = 25 * time.Second
	checkDetailLimit       = 700
)

type checkObservation struct {
	Healthy bool
	Detail  string
}

func truncateCheckDetail(value string) string {
	value = strings.TrimSpace(value)
	if len(value) > checkDetailLimit {
		return value[:checkDetailLimit] + "..."
	}
	return value
}

func healthyCheck(detail string) checkObservation {
	return checkObservation{Healthy: true, Detail: truncateCheckDetail(detail)}
}

func failedCheck(format string, args ...any) checkObservation {
	return checkObservation{Healthy: false, Detail: truncateCheckDetail(fmt.Sprintf(format, args...))}
}

// evaluateChecks probes every check in the pushed policy concurrently and
// returns only state transitions (rule key "check:<id>"). A healthy check on
// first observation emits a resolved transition to clear stale server alerts
// after an agent restart or policy change.
func (s *Sender) evaluateChecks(ctx context.Context, policy protocol.MonitoringPolicy) []protocol.AlertTransition {
	if len(policy.Checks) == 0 {
		s.checkKnown = make(map[string]bool)
		s.checkOpen = make(map[string]bool)
		return nil
	}

	observations := make(map[string]checkObservation, len(policy.Checks))
	var mu sync.Mutex
	var wg sync.WaitGroup
	for _, check := range policy.Checks {
		check := check
		if strings.TrimSpace(check.ID) == "" || strings.TrimSpace(check.Kind) == "" {
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			probeCtx, cancel := context.WithTimeout(ctx, checkRunTimeout)
			defer cancel()
			obs := probeCheck(probeCtx, check)
			mu.Lock()
			observations[check.ID] = obs
			mu.Unlock()
		}()
	}
	wg.Wait()

	now := time.Now().UTC().Format(time.RFC3339Nano)
	current := make(map[string]bool, len(observations))
	var transitions []protocol.AlertTransition
	seen := make(map[string]bool)
	for _, check := range policy.Checks {
		if strings.TrimSpace(check.ID) == "" || seen[check.ID] {
			continue
		}
		seen[check.ID] = true
		obs, ok := observations[check.ID]
		if !ok {
			continue
		}
		ruleKey := "check:" + check.ID
		current[ruleKey] = true
		known := s.checkKnown[ruleKey]
		wasOpen := s.checkOpen[ruleKey]
		if !obs.Healthy {
			s.checkKnown[ruleKey] = true
			s.checkOpen[ruleKey] = true
			if !wasOpen {
				transitions = append(transitions, protocol.AlertTransition{
					TS:      now,
					RuleKey: ruleKey,
					Status:  "open",
					Detail:  obs.Detail,
				})
			}
			continue
		}
		s.checkKnown[ruleKey] = true
		delete(s.checkOpen, ruleKey)
		if wasOpen || !known {
			transitions = append(transitions, protocol.AlertTransition{
				TS:      now,
				RuleKey: ruleKey,
				Status:  "resolved",
				Detail:  obs.Detail,
			})
		}
	}
	for ruleKey := range s.checkKnown {
		if !current[ruleKey] {
			delete(s.checkKnown, ruleKey)
			delete(s.checkOpen, ruleKey)
		}
	}
	// Stable ordering keeps tests and upload payloads deterministic.
	sort.SliceStable(transitions, func(i, j int) bool { return transitions[i].RuleKey < transitions[j].RuleKey })
	return transitions
}

func probeCheck(ctx context.Context, check protocol.MonitoringCheck) checkObservation {
	target := strings.TrimSpace(check.Target)
	if target == "" {
		return failedCheck("%s check has an empty target.", check.Name)
	}
	switch check.Kind {
	case "service":
		return probeService(target, check.Expected)
	case "process":
		return probeProcess(target)
	case "port":
		return probeLocalPort(ctx, target)
	case "tcp":
		return probeTCP(ctx, target)
	case "http":
		return probeHTTP(ctx, target)
	case "certificate":
		return probeCertificate(ctx, target, check.Expected)
	case "backup_file":
		return probeBackupFile(ctx, target, check.Expected)
	case "scheduled_task":
		return probeScheduledTask(ctx, target, check.Expected)
	case "defender":
		return probeDefender(ctx, target, check.Expected)
	default:
		return failedCheck("%s check has unsupported kind %q.", check.Name, check.Kind)
	}
}

func parseExpectedInt(value string, fallback, min, max int) int {
	value = strings.TrimSpace(value)
	if value == "" {
		return fallback
	}
	parsed, err := strconv.Atoi(value)
	if err != nil || parsed < min || parsed > max {
		return fallback
	}
	return parsed
}

func splitHostPortDefault(target, defaultPort string) (string, string, error) {
	target = strings.TrimSpace(target)
	if target == "" {
		return "", "", fmt.Errorf("empty host")
	}
	if host, port, err := net.SplitHostPort(target); err == nil {
		if host == "" || port == "" {
			return "", "", fmt.Errorf("host and port are required")
		}
		portNumber, parseErr := strconv.Atoi(port)
		if parseErr != nil || portNumber < 1 || portNumber > 65535 {
			return "", "", fmt.Errorf("port must be between 1 and 65535")
		}
		return host, port, nil
	}
	if strings.HasPrefix(target, "[") && strings.HasSuffix(target, "]") {
		host := strings.TrimSuffix(strings.TrimPrefix(target, "["), "]")
		if host == "" {
			return "", "", fmt.Errorf("empty IPv6 host")
		}
		return host, defaultPort, nil
	}
	if strings.Contains(target, ":") {
		return "", "", fmt.Errorf("IPv6 addresses must be bracketed")
	}
	if strings.ContainsAny(target, " \t/\r\n") {
		return "", "", fmt.Errorf("invalid host")
	}
	return target, defaultPort, nil
}

func probeCertificate(ctx context.Context, target, expected string) checkObservation {
	thresholdDays := parseExpectedInt(expected, 30, 1, 3650)
	host, port, err := splitHostPortDefault(target, "443")
	if err != nil {
		return failedCheck("Certificate check target %q is invalid: %v", target, err)
	}
	address := net.JoinHostPort(host, port)
	dialer := &net.Dialer{Timeout: checkProbeTimeout}
	rawConn, err := dialer.DialContext(ctx, "tcp", address)
	if err != nil {
		return failedCheck("TLS %s could not connect: %v", address, err)
	}
	conn := tls.Client(rawConn, &tls.Config{
		// Expiry checks should also work for internal or self-signed endpoints;
		// this check intentionally reports certificate lifetime, not trust-chain
		// validation.
		InsecureSkipVerify: true, //nolint:gosec
		MinVersion:         tls.VersionTLS12,
		ServerName:         host,
	})
	defer func() { _ = conn.Close() }()
	if err := conn.HandshakeContext(ctx); err != nil {
		return failedCheck("TLS handshake with %s failed: %v", address, err)
	}
	state := conn.ConnectionState()
	if len(state.PeerCertificates) == 0 {
		return failedCheck("TLS %s did not present a certificate.", address)
	}
	cert := state.PeerCertificates[0]
	label := strings.TrimSpace(cert.Subject.CommonName)
	if label == "" && len(cert.DNSNames) > 0 {
		label = cert.DNSNames[0]
	}
	if label == "" {
		label = address
	}
	now := time.Now()
	notBefore := cert.NotBefore.UTC().Format(time.RFC3339)
	if now.Before(cert.NotBefore) {
		return failedCheck("Certificate for %s (%s) is not valid until %s.", address, label, notBefore)
	}
	notAfter := cert.NotAfter.UTC().Format(time.RFC3339)
	remaining := cert.NotAfter.Sub(now)
	if remaining <= 0 {
		return failedCheck("Certificate for %s (%s) expired on %s.", address, label, notAfter)
	}
	daysRemaining := int(remaining.Hours() / 24)
	if remaining <= time.Duration(thresholdDays)*24*time.Hour {
		return failedCheck(
			"Certificate for %s (%s) expires on %s (in %d day(s); threshold %d day(s)).",
			address, label, notAfter, daysRemaining, thresholdDays,
		)
	}
	return healthyCheck(fmt.Sprintf(
		"Certificate for %s (%s) is valid until %s (%d day(s) remaining; threshold %d day(s)).",
		address, label, notAfter, daysRemaining, thresholdDays,
	))
}

func probeBackupFile(ctx context.Context, target, expected string) checkObservation {
	maxAgeHours := parseExpectedInt(expected, 24, 1, 8760)
	maxAge := time.Duration(maxAgeHours) * time.Hour
	info, err := os.Stat(target)
	if err != nil {
		if os.IsNotExist(err) {
			return failedCheck("Backup path %q was not found.", target)
		}
		return failedCheck("Backup path %q could not be inspected: %v", target, err)
	}
	newest := info.ModTime()
	if info.IsDir() {
		newest, err = newestFileModTime(ctx, target)
		if err != nil {
			return failedCheck("Backup directory %q could not be inspected: %v", target, err)
		}
		if newest.IsZero() {
			return failedCheck("Backup directory %q contains no files.", target)
		}
	}
	age := time.Since(newest)
	if age < 0 {
		age = 0
	}
	if age > maxAge {
		return failedCheck(
			"Backup path %q was last modified %s ago, older than the %s threshold.",
			target, formatCheckAge(age), formatCheckAge(maxAge),
		)
	}
	return healthyCheck(fmt.Sprintf(
		"Backup path %q was last modified %s ago (threshold %s).",
		target, formatCheckAge(age), formatCheckAge(maxAge),
	))
}

func newestFileModTime(ctx context.Context, root string) (time.Time, error) {
	var newest time.Time
	const maxEntries = 50000
	entries := 0
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			if path == root {
				return walkErr
			}
			return nil
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		entries++
		if entries > maxEntries {
			return fs.SkipAll
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		info, infoErr := entry.Info()
		if infoErr != nil {
			return nil
		}
		if info.ModTime().After(newest) {
			newest = info.ModTime()
		}
		return nil
	})
	if err != nil {
		return time.Time{}, err
	}
	return newest, nil
}

func formatCheckAge(duration time.Duration) string {
	if duration < time.Minute {
		return fmt.Sprintf("%ds", int(duration.Seconds()))
	}
	if duration < time.Hour {
		return fmt.Sprintf("%dm", int(duration.Minutes()))
	}
	if duration < 24*time.Hour {
		hours := int(duration.Hours())
		minutes := int(duration.Minutes()) % 60
		if minutes == 0 {
			return fmt.Sprintf("%dh", hours)
		}
		return fmt.Sprintf("%dh %dm", hours, minutes)
	}
	days := int(duration.Hours()) / 24
	hours := int(duration.Hours()) % 24
	if hours == 0 {
		return fmt.Sprintf("%dd", days)
	}
	return fmt.Sprintf("%dd %dh", days, hours)
}

func probeLocalPort(ctx context.Context, target string) checkObservation {
	address := target
	if !strings.Contains(target, ":") {
		address = net.JoinHostPort("127.0.0.1", target)
	}
	return probeTCPAddress(ctx, address, fmt.Sprintf("Port %s", target))
}

func probeTCP(ctx context.Context, target string) checkObservation {
	return probeTCPAddress(ctx, target, fmt.Sprintf("TCP %s", target))
}

func probeTCPAddress(ctx context.Context, address, label string) checkObservation {
	dialer := net.Dialer{Timeout: checkProbeTimeout}
	conn, err := dialer.DialContext(ctx, "tcp", address)
	if err != nil {
		return failedCheck("%s is not accepting connections: %v", label, err)
	}
	_ = conn.Close()
	return healthyCheck(fmt.Sprintf("%s is accepting connections.", label))
}

func probeHTTP(ctx context.Context, target string) checkObservation {
	if !strings.HasPrefix(target, "http://") && !strings.HasPrefix(target, "https://") {
		return failedCheck("HTTP check target %q must start with http:// or https://.", target)
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return failedCheck("HTTP check %s could not build request: %v", target, err)
	}
	client := &http.Client{Timeout: checkProbeTimeout}
	response, err := client.Do(request)
	if err != nil {
		return failedCheck("HTTP check %s failed: %v", target, err)
	}
	defer response.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 64*1024))
	if response.StatusCode < 200 || response.StatusCode >= 400 {
		return failedCheck("HTTP check %s returned HTTP %d (expected 2xx or 3xx).", target, response.StatusCode)
	}
	return healthyCheck(fmt.Sprintf("HTTP check %s returned HTTP %d.", target, response.StatusCode))
}

func processNameMatches(exeName, target string) bool {
	normalize := func(value string) string {
		value = strings.ToLower(strings.TrimSpace(value))
		value = strings.TrimSuffix(value, ".exe")
		return value
	}
	return normalize(exeName) == normalize(target)
}
