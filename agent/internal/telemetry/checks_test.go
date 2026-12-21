package telemetry

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"builtnetworks.com/rmm/agent/internal/protocol"
)

func TestEvaluateChecksTransitions(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/bad" {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("down"))
			return
		}
		_, _ = w.Write([]byte("ok"))
	}))
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	policy := defaultPolicy()
	policy.Revision = 4
	policy.Checks = []protocol.MonitoringCheck{
		{ID: "http-ok", Name: "Health URL", Kind: "http", Target: server.URL + "/health"},
		{ID: "http-bad", Name: "Broken URL", Kind: "http", Target: server.URL + "/bad"},
		{ID: "port-ok", Name: "Local port", Kind: "port", Target: strings.TrimSpace(strings.Split(listener.Addr().String(), ":")[1])},
		{ID: "tcp-ok", Name: "TCP endpoint", Kind: "tcp", Target: listener.Addr().String()},
		{ID: "tcp-bad", Name: "Closed TCP", Kind: "tcp", Target: "127.0.0.1:1"},
	}
	// Use the full dialable TCP address for the port check target as well.
	policy.Checks[2].Target = strings.TrimPrefix(listener.Addr().String(), "127.0.0.1:")
	if policy.Checks[2].Target == "" {
		t.Fatal("missing listener port")
	}
	_ = port

	sender := New(stateIdentityForTest(), nil)
	transitions := sender.evaluateChecks(context.Background(), policy)
	byKey := make(map[string]string, len(transitions))
	for _, transition := range transitions {
		byKey[transition.RuleKey] = transition.Status
	}
	for _, key := range []string{"check:http-ok", "check:port-ok", "check:tcp-ok"} {
		if byKey[key] != "resolved" {
			t.Fatalf("expected %s initial resolved transition, got %+v", key, transitions)
		}
	}
	for _, key := range []string{"check:http-bad", "check:tcp-bad"} {
		if byKey[key] != "open" {
			t.Fatalf("expected %s open transition, got %+v", key, transitions)
		}
	}
	if again := sender.evaluateChecks(context.Background(), policy); len(again) != 0 {
		t.Fatalf("expected no duplicate transitions on unchanged checks, got %+v", again)
	}

	listener.Close()
	server.Close()
	down := sender.evaluateChecks(context.Background(), policy)
	downByKey := make(map[string]string, len(down))
	for _, transition := range down {
		downByKey[transition.RuleKey] = transition.Status
	}
	for _, key := range []string{"check:http-ok", "check:port-ok", "check:tcp-ok"} {
		if downByKey[key] != "open" {
			t.Fatalf("expected %s open after target stopped, got %+v", key, down)
		}
	}

	// Removing every check clears tracker state without emitting transitions.
	policy.Checks = nil
	if cleared := sender.evaluateChecks(context.Background(), policy); len(cleared) != 0 {
		t.Fatalf("expected no transitions after policy removal, got %+v", cleared)
	}
	if len(sender.checkKnown) != 0 || len(sender.checkOpen) != 0 {
		t.Fatalf("expected check state cleared, known=%v open=%v", sender.checkKnown, sender.checkOpen)
	}
}

func TestProcessNameMatches(t *testing.T) {
	cases := []struct {
		exe    string
		target string
		want   bool
	}{
		{"sqlservr.exe", "sqlservr", true},
		{"SQLSERVR.EXE", "SQLSERVR", true},
		{"spoolsv.exe", "Spooler", false},
		{"spoolsv.exe", "spoolsv.exe", true},
	}
	for _, tc := range cases {
		if got := processNameMatches(tc.exe, tc.target); got != tc.want {
			t.Errorf("processNameMatches(%q, %q) = %v, want %v", tc.exe, tc.target, got, tc.want)
		}
	}
}
