package executor

import (
	"context"
	"runtime"
	"strings"
	"testing"
	"time"

	"builtnetworks.com/rmm/agent/internal/protocol"
)

func requireWindowsPowerShell(t *testing.T) {
	t.Helper()
	if runtime.GOOS != "windows" {
		t.Skip("Windows PowerShell tests only run on Windows")
	}
	if _, err := resolveEngine("auto"); err != nil {
		t.Skipf("no PowerShell engine available: %v", err)
	}
}

func testJob(script string, timeoutSeconds int, engine string) protocol.Job {
	return protocol.Job{
		ID:             "job_test",
		TenantID:       "tenant_test",
		DeviceID:       "device_test",
		Kind:           "command",
		Engine:         engine,
		Script:         script,
		TimeoutSeconds: timeoutSeconds,
	}
}

func TestRunAutoStreamsOutputAndExitCode(t *testing.T) {
	requireWindowsPowerShell(t)
	var startedEngine string
	var output strings.Builder

	result := New().Run(context.Background(), testJob(`Write-Output "hello from rmm"; Write-Output "second line"; exit 0`, 20, "auto"), Hooks{
		OnStart: func(engine string, pid int) {
			startedEngine = engine
			if pid <= 0 {
				t.Errorf("expected positive pid, got %d", pid)
			}
		},
		OnOutput: func(stream string, data string) {
			if stream != "stdout" && stream != "stderr" {
				t.Errorf("unexpected stream %q", stream)
			}
			output.WriteString(data)
		},
	})

	if result.Error != "" {
		t.Fatalf("unexpected error: %s", result.Error)
	}
	if result.ExitCode != 0 {
		t.Fatalf("exit code = %d, want 0", result.ExitCode)
	}
	if result.TimedOut {
		t.Fatal("job should not have timed out")
	}
	if startedEngine != "pwsh" && startedEngine != "powershell" {
		t.Fatalf("unexpected engine %q", startedEngine)
	}
	if result.Engine != startedEngine {
		t.Fatalf("result engine %q != started engine %q", result.Engine, startedEngine)
	}
	if !strings.Contains(result.Output, "hello from rmm") || !strings.Contains(result.Output, "second line") {
		t.Fatalf("unexpected captured output: %q", result.Output)
	}
	if !strings.Contains(output.String(), "hello from rmm") {
		t.Fatalf("streamed output missing: %q", output.String())
	}
	if result.Duration <= 0 {
		t.Fatal("expected positive duration")
	}
}

func TestRunStripsPowerShellFormattingANSI(t *testing.T) {
	requireWindowsPowerShell(t)
	script := `[pscustomobject]@{ Name = 'alpha'; Value = 1 }, [pscustomobject]@{ Name = 'beta'; Value = 2 } | Format-Table -AutoSize`
	result := New().Run(context.Background(), testJob(script, 20, "auto"), Hooks{})
	if result.Error != "" {
		t.Fatalf("unexpected error: %s", result.Error)
	}
	if strings.ContainsRune(result.Output, '\x1b') {
		t.Fatalf("output still contains ANSI escape codes: %q", result.Output)
	}
	if !strings.Contains(result.Output, "Name") || !strings.Contains(result.Output, "alpha") {
		t.Fatalf("output missing expected table text: %q", result.Output)
	}
}

func TestRunReportsNonZeroExitCode(t *testing.T) {
	requireWindowsPowerShell(t)
	result := New().Run(context.Background(), testJob(`Write-Output "failing"; exit 7`, 20, "auto"), Hooks{})
	if result.ExitCode != 7 {
		t.Fatalf("exit code = %d, want 7 (error=%q output=%q)", result.ExitCode, result.Error, result.Output)
	}
	if result.Error != "" {
		t.Fatalf("non-zero exit code should not be an executor error, got %q", result.Error)
	}
	if !strings.Contains(result.Output, "failing") {
		t.Fatalf("output missing: %q", result.Output)
	}
}

func TestRunTimesOutAndKillsProcess(t *testing.T) {
	requireWindowsPowerShell(t)
	started := time.Now()
	result := New().Run(context.Background(), testJob(`Write-Output "sleeping"; Start-Sleep -Seconds 30`, 1, "auto"), Hooks{})
	elapsed := time.Since(started)

	if !result.TimedOut {
		t.Fatalf("expected timedOut=true (error=%q duration=%s)", result.Error, result.Duration)
	}
	if result.ExitCode != -1 {
		t.Fatalf("exit code = %d, want -1", result.ExitCode)
	}
	if elapsed > 10*time.Second {
		t.Fatalf("timeout took too long: %s", elapsed)
	}
	if !strings.Contains(result.Output, "sleeping") {
		t.Fatalf("output before timeout missing: %q", result.Output)
	}
	if !strings.Contains(result.Error, "timed out") {
		t.Fatalf("expected timeout error, got %q", result.Error)
	}
}

func TestRunExplicitWindowsPowerShell51(t *testing.T) {
	requireWindowsPowerShell(t)
	engine, err := resolveEngine("powershell")
	if err != nil {
		t.Skipf("Windows PowerShell 5.1 unavailable: %v", err)
	}
	result := New().Run(context.Background(), testJob(`Write-Output ("PS" + $PSVersionTable.PSVersion.Major)`, 20, "powershell"), Hooks{})
	if result.ExitCode != 0 {
		t.Fatalf("exit code = %d, error=%q output=%q", result.ExitCode, result.Error, result.Output)
	}
	if result.Engine != "powershell" {
		t.Fatalf("engine = %q, want powershell", result.Engine)
	}
	if !strings.Contains(result.Output, "PS5") && !strings.Contains(result.Output, "PS"+engine.Version[:1]) {
		t.Fatalf("expected Windows PowerShell 5.x output, got %q", result.Output)
	}
}

func TestRunRejectsUnknownEngine(t *testing.T) {
	result := New().Run(context.Background(), testJob(`Write-Output "x"`, 5, "python"), Hooks{})
	if result.ExitCode != -1 || !strings.Contains(result.Error, "unsupported script engine") {
		t.Fatalf("expected unsupported-engine failure, got exit=%d error=%q", result.ExitCode, result.Error)
	}
}
