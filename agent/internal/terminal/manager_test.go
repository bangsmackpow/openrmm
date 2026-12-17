//go:build windows

package terminal

import (
	"context"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"
)

type recorder struct {
	mu      sync.Mutex
	opened  int
	output  strings.Builder
	exits   []int
	errors  []string
	openedC chan struct{}
	exitC   chan int
}

func newRecorder() *recorder {
	return &recorder{openedC: make(chan struct{}, 8), exitC: make(chan int, 4)}
}

func (r *recorder) hooks() Hooks {
	return Hooks{
		OnOpened: func(terminalID, engine, version string, pid int) {
			r.mu.Lock()
			r.opened++
			r.mu.Unlock()
			select {
			case r.openedC <- struct{}{}:
			default:
			}
		},
		OnOutput: func(terminalID string, seq int, stream, data string) {
			r.mu.Lock()
			r.output.WriteString(data)
			r.mu.Unlock()
		},
		OnExit: func(terminalID string, exitCode int, errMsg string) {
			r.mu.Lock()
			r.exits = append(r.exits, exitCode)
			r.errors = append(r.errors, errMsg)
			r.mu.Unlock()
			select {
			case r.exitC <- exitCode:
			default:
			}
		},
	}
}

func (r *recorder) text() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.output.String()
}

func waitFor(t *testing.T, label string, timeout time.Duration, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if check() {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", label)
}

func TestInteractivePowerShellPersistsStateAndExits(t *testing.T) {
	rec := newRecorder()
	manager := New(slog.Default(), rec.hooks())
	ctx := context.Background()
	manager.Open(ctx, "trm_state", "auto")
	select {
	case <-rec.openedC:
	case <-time.After(20 * time.Second):
		t.Fatal("timed out waiting for terminal to open")
	}

	manager.Input("trm_state", "$x = 40 + 2\r\nWrite-Output \"STATE-$x\"\r\n")
	waitFor(t, "state output", 20*time.Second, func() bool {
		return strings.Contains(rec.text(), "STATE-42")
	})

	manager.Input("trm_state", "Write-Output \"NEXT-$($x + 1)\"\r\nexit 7\r\n")
	waitFor(t, "persisted output", 20*time.Second, func() bool {
		return strings.Contains(rec.text(), "NEXT-43")
	})

	select {
	case code := <-rec.exitC:
		if code != 7 {
			t.Fatalf("expected exit code 7, got %d (errors=%v)", code, rec.errors)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("timed out waiting for terminal exit")
	}
}

func TestInteractivePowerShellInterruptRestartsShell(t *testing.T) {
	rec := newRecorder()
	manager := New(slog.Default(), rec.hooks())
	ctx := context.Background()
	manager.Open(ctx, "trm_int", "powershell")
	select {
	case <-rec.openedC:
	case <-time.After(20 * time.Second):
		t.Fatal("timed out waiting for terminal to open")
	}

	manager.Input("trm_int", "Start-Sleep -Seconds 30\r\n")
	time.Sleep(500 * time.Millisecond)
	manager.Interrupt("trm_int")

	select {
	case <-rec.openedC:
	case <-time.After(20 * time.Second):
		t.Fatal("timed out waiting for restarted terminal")
	}
	waitFor(t, "restart notice", 10*time.Second, func() bool {
		return strings.Contains(rec.text(), "Restarting shell")
	})

	manager.Input("trm_int", "Write-Output \"ALIVE\"\r\n")
	waitFor(t, "restarted shell command output", 20*time.Second, func() bool {
		return strings.Contains(rec.text(), "ALIVE")
	})
	manager.Close("trm_int")
}
