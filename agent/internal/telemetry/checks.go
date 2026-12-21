package telemetry

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"builtnetworks.com/rmm/agent/internal/protocol"
)

const (
	checkProbeTimeout = 6 * time.Second
	checkDetailLimit  = 700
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
			probeCtx, cancel := context.WithTimeout(ctx, checkProbeTimeout)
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
	default:
		return failedCheck("%s check has unsupported kind %q.", check.Name, check.Kind)
	}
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
