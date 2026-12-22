package executor

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"builtnetworks.com/rmm/agent/internal/apps"
	"builtnetworks.com/rmm/agent/internal/netinfo"
	"builtnetworks.com/rmm/agent/internal/protocol"
	"builtnetworks.com/rmm/agent/internal/winenv"
)

type resolvedEngine struct {
	Kind    string // "pwsh", "powershell", or "bash"
	Path    string
	Version string
}

type Hooks struct {
	OnStart  func(engine string, pid int)
	OnOutput func(stream string, data string)
}

type Result struct {
	Engine   string
	ExitCode int
	Duration time.Duration
	TimedOut bool
	Canceled bool
	Output   string
	Error    string
}

type Executor struct {
	agentPath   string
	stateDir    string
	serviceMode bool
}

func New() *Executor { return &Executor{} }

// ConfigureAgentContext exposes the running agent's executable path, state
// directory, and service mode to scripts through environment variables so
// maintenance runbooks (such as Update RMM agent) can invoke the installed CLI.
func (e *Executor) ConfigureAgentContext(agentPath, stateDir string, serviceMode bool) {
	e.agentPath = agentPath
	e.stateDir = stateDir
	e.serviceMode = serviceMode
}

// DetectCapabilities probes which script engines are installed. This is best-effort:
// missing engines are reported as empty strings.
func DetectCapabilities() protocol.Capabilities {
	return DetectCapabilitiesForMode(false)
}

// DetectCapabilitiesForMode additionally reports the supervision environment
// and platform feature flags so the control plane can gate Windows-only actions.
func DetectCapabilitiesForMode(serviceMode bool) protocol.Capabilities {
	caps := protocol.Capabilities{
		OSVersion:      detectOSVersion(),
		LanIP:          netinfo.PrimaryLANIPv4(),
		ServiceManager: detectServiceManager(serviceMode),
	}
	terminalReady := false
	if engine, err := resolveEngine("pwsh"); err == nil {
		caps.PwshVersion = engine.Version
		terminalReady = true
	}
	if runtime.GOOS == "windows" {
		if engine, err := resolveEngine("powershell"); err == nil {
			caps.PowershellVersion = engine.Version
			terminalReady = true
		}
		caps.RemoteDesktop = true
		caps.PatchManagement = true
		caps.SoftwareManagement = true
	} else {
		if engine, err := resolveEngine("bash"); err == nil {
			caps.BashVersion = engine.Version
			terminalReady = true
		}
		caps.ReadOnlyPatchMonitoring = true
		if runtime.GOOS == "linux" || runtime.GOOS == "darwin" {
			caps.RemoteDesktop = true
		}
	}
	caps.Terminal = terminalReady
	return caps
}

// Run executes a command script to completion, streaming output chunks as they arrive.
func (e *Executor) Run(parent context.Context, job protocol.Job, hooks Hooks) Result {
	started := time.Now()
	if hooks.OnStart == nil {
		hooks.OnStart = func(string, int) {}
	}
	if hooks.OnOutput == nil {
		hooks.OnOutput = func(string, string) {}
	}

	requested := job.Engine
	if requested == "" {
		requested = "auto"
	}
	engine, err := resolveEngine(requested)
	if err != nil {
		return Result{
			Engine:   "",
			ExitCode: -1,
			Duration: time.Since(started),
			Error:    err.Error(),
		}
	}

	timeout := time.Duration(job.TimeoutSeconds) * time.Second
	if timeout <= 0 {
		timeout = protocol.DefaultTimeoutSeconds * time.Second
	}
	if max := protocol.MaxTimeoutSeconds * time.Second; timeout > max {
		timeout = max
	}

	tmpDir, err := os.MkdirTemp("", "rmm-job-*")
	if err != nil {
		return Result{Engine: engine.Kind, ExitCode: -1, Duration: time.Since(started), Error: "prepare job directory: " + err.Error()}
	}
	defer func() {
		// Give Windows a brief moment to release file handles held by a killed process.
		_ = os.RemoveAll(tmpDir)
	}()

	args, scriptPath, err := prepareScript(engine, job.Script, tmpDir)
	if err != nil {
		return Result{Engine: engine.Kind, ExitCode: -1, Duration: time.Since(started), Error: err.Error()}
	}

	runCtx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()

	cmd := exec.CommandContext(runCtx, engine.Path, args...)
	cmd.Dir = tmpDir
	baseEnv := os.Environ()
	if engine.Kind == "powershell" && runtime.GOOS == "windows" {
		baseEnv = winenv.ForWindowsPowerShell(baseEnv)
	}
	jobEnv := []string{
		"RMM_JOB_ID=" + job.ID,
		"RMM_DEVICE_ID=" + job.DeviceID,
		"RMM_TENANT_ID=" + job.TenantID,
		"RMM_SCRIPT_ENGINE=" + engine.Kind,
	}
	if e.agentPath != "" {
		jobEnv = append(jobEnv, "RMM_AGENT_PATH="+e.agentPath)
	}
	if e.stateDir != "" {
		jobEnv = append(jobEnv, "RMM_STATE_DIR="+e.stateDir)
	}
	serviceModeValue := "0"
	if e.serviceMode {
		serviceModeValue = "1"
	}
	jobEnv = append(jobEnv, "RMM_AGENT_SERVICE_MODE="+serviceModeValue)
	cmd.Env = append(baseEnv, jobEnv...)
	configureCommand(cmd)
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		return killProcessTree(cmd.Process)
	}
	cmd.WaitDelay = 2 * time.Second

	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		return Result{Engine: engine.Kind, ExitCode: -1, Duration: time.Since(started), Error: err.Error()}
	}
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		return Result{Engine: engine.Kind, ExitCode: -1, Duration: time.Since(started), Error: err.Error()}
	}

	if err := cmd.Start(); err != nil {
		return Result{Engine: engine.Kind, ExitCode: -1, Duration: time.Since(started), Error: fmt.Sprintf("start %s: %v", engine.Kind, err)}
	}
	hooks.OnStart(engine.Kind, cmd.Process.Pid)

	collector := &outputCollector{
		onOutput:   hooks.OnOutput,
		maxBytes:   protocol.MaxOutputBytes,
		scriptPath: scriptPath,
	}
	var readers sync.WaitGroup
	readers.Add(2)
	go drain(stdoutPipe, "stdout", collector, &readers)
	go drain(stderrPipe, "stderr", collector, &readers)

	waitErr := cmd.Wait()
	readers.Wait()

	result := Result{
		Engine:   engine.Kind,
		Duration: time.Since(started),
		Output:   collector.String(),
	}

	switch {
	case errors.Is(runCtx.Err(), context.DeadlineExceeded):
		result.TimedOut = true
		result.ExitCode = -1
		result.Error = fmt.Sprintf("Command timed out after %s", timeout.Round(time.Second))
	case parent.Err() != nil:
		result.Canceled = true
		result.ExitCode = -1
		result.Error = "Command canceled because the agent is shutting down"
	case waitErr != nil:
		var exitErr *exec.ExitError
		if errors.As(waitErr, &exitErr) {
			result.ExitCode = exitErr.ExitCode()
		} else {
			result.ExitCode = -1
			result.Error = waitErr.Error()
		}
	default:
		result.ExitCode = 0
	}

	return result
}

// powerShellPrelude disables decorative ANSI formatting/progress output before
// the user's script runs, so captured output stays plain text in the console.
const powerShellPrelude = `if ($null -ne (Get-Variable -Name PSStyle -ErrorAction SilentlyContinue)) {
    $PSStyle.OutputRendering = 'PlainText'
}
$ProgressPreference = 'SilentlyContinue'
$env:NO_COLOR = '1'
$env:TERM = 'dumb'
`

func prepareScript(engine resolvedEngine, script, tmpDir string) ([]string, string, error) {
	switch engine.Kind {
	case "pwsh", "powershell":
		path := filepath.Join(tmpDir, "job.ps1")
		// Windows PowerShell 5.1 needs a BOM to decode non-ASCII scripts as UTF-8.
		combined := powerShellPrelude + script
		data := append([]byte{0xEF, 0xBB, 0xBF}, []byte(combined)...)
		if err := os.WriteFile(path, data, 0o600); err != nil {
			return nil, "", fmt.Errorf("write script: %w", err)
		}
		args := []string{"-NoLogo", "-NoProfile", "-NonInteractive"}
		if runtime.GOOS == "windows" {
			args = append(args, "-ExecutionPolicy", "Bypass")
		}
		args = append(args, "-File", path)
		return args, path, nil
	case "bash":
		path := filepath.Join(tmpDir, "job.sh")
		normalized := strings.ReplaceAll(script, "\r\n", "\n")
		if err := os.WriteFile(path, []byte(normalized), 0o600); err != nil {
			return nil, "", fmt.Errorf("write script: %w", err)
		}
		return []string{path}, path, nil
	default:
		return nil, "", fmt.Errorf("unsupported engine %q", engine.Kind)
	}
}

func resolveEngine(requested string) (resolvedEngine, error) {
	switch requested {
	case "auto":
		if engine, err := findPowerShell7(); err == nil {
			return engine, nil
		}
		if runtime.GOOS == "windows" {
			if engine, err := findWindowsPowerShell(); err == nil {
				return engine, nil
			}
			return resolvedEngine{}, errors.New("neither PowerShell 7 (pwsh) nor Windows PowerShell 5.1 was found")
		}
		if engine, err := findBash(); err == nil {
			return engine, nil
		}
		return resolvedEngine{}, errors.New("neither pwsh nor bash was found")
	case "pwsh":
		engine, err := findPowerShell7()
		if err != nil {
			return resolvedEngine{}, errors.New("PowerShell 7 (pwsh) is not installed")
		}
		return engine, nil
	case "powershell":
		if runtime.GOOS != "windows" {
			return resolvedEngine{}, errors.New("Windows PowerShell 5.1 is only available on Windows")
		}
		engine, err := findWindowsPowerShell()
		if err != nil {
			return resolvedEngine{}, errors.New("Windows PowerShell 5.1 was not found")
		}
		return engine, nil
	case "bash":
		engine, err := findBash()
		if err != nil {
			return resolvedEngine{}, errors.New("bash was not found")
		}
		return engine, nil
	default:
		return resolvedEngine{}, fmt.Errorf("unsupported script engine %q", requested)
	}
}

func findPowerShell7() (resolvedEngine, error) {
	// Prefer an OpenRMM-managed PowerShell 7 installation (latest stable zip).
	if path, version, ok := apps.ManagedPowerShell(); ok {
		if version == "" {
			version = powerShellVersion(path)
		}
		return resolvedEngine{Kind: "pwsh", Path: path, Version: version}, nil
	}

	candidates := []string{"pwsh"}
	if runtime.GOOS == "windows" {
		if programFiles := os.Getenv("ProgramFiles"); programFiles != "" {
			candidates = append(candidates, filepath.Join(programFiles, "PowerShell", "7", "pwsh.exe"))
		}
		if programFiles := os.Getenv("ProgramW6432"); programFiles != "" {
			candidates = append(candidates, filepath.Join(programFiles, "PowerShell", "7", "pwsh.exe"))
		}
		candidates = append(candidates, `C:\Program Files\PowerShell\7\pwsh.exe`)
	}
	for _, candidate := range candidates {
		path, err := lookPath(candidate)
		if err == nil {
			return resolvedEngine{Kind: "pwsh", Path: path, Version: powerShellVersion(path)}, nil
		}
	}
	return resolvedEngine{}, errors.New("pwsh not found")
}

func findWindowsPowerShell() (resolvedEngine, error) {
	candidates := []string{"powershell.exe", "powershell"}
	if systemRoot := os.Getenv("SystemRoot"); systemRoot != "" {
		candidates = append(candidates, filepath.Join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"))
	}
	for _, candidate := range candidates {
		path, err := lookPath(candidate)
		if err == nil {
			return resolvedEngine{Kind: "powershell", Path: path, Version: powerShellVersion(path)}, nil
		}
	}
	return resolvedEngine{}, errors.New("powershell not found")
}

func findBash() (resolvedEngine, error) {
	path, err := lookPath("bash")
	if err != nil {
		path, err = lookPath("/bin/bash")
	}
	if err != nil {
		return resolvedEngine{}, err
	}
	return resolvedEngine{Kind: "bash", Path: path, Version: bashVersion(path)}, nil
}

func lookPath(candidate string) (string, error) {
	if filepath.IsAbs(candidate) {
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate, nil
		}
		return "", os.ErrNotExist
	}
	return exec.LookPath(candidate)
}

func powerShellVersion(path string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()")
	configureCommand(cmd)
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(bytes.TrimSpace(out)))
}

func bashVersion(path string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, path, "--version").Output()
	if err != nil {
		return ""
	}
	line := strings.SplitN(string(out), "\n", 2)[0]
	return strings.TrimSpace(line)
}

type outputCollector struct {
	mu         sync.Mutex
	buf        strings.Builder
	total      int
	truncated  bool
	maxBytes   int
	onOutput   func(stream string, data string)
	scriptPath string
}

func (c *outputCollector) add(stream string, raw []byte) {
	text := strings.ToValidUTF8(string(raw), "\uFFFD")
	if text == "" {
		return
	}

	c.mu.Lock()
	remaining := c.maxBytes - c.total
	if remaining <= 0 {
		c.truncated = true
		c.mu.Unlock()
		return
	}
	if len(text) > remaining {
		text = strings.ToValidUTF8(text[:remaining], "")
		c.truncated = true
	}
	if text == "" {
		c.mu.Unlock()
		return
	}
	c.buf.WriteString(text)
	c.total += len(text)
	c.mu.Unlock()

	if c.onOutput != nil {
		c.onOutput(stream, text)
	}
}

func (c *outputCollector) String() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := c.buf.String()
	if c.truncated {
		if out != "" && !strings.HasSuffix(out, "\n") {
			out += "\n"
		}
		out += "… output truncated"
	}
	return out
}

func drain(pipe interface{ Read([]byte) (int, error) }, stream string, collector *outputCollector, wg *sync.WaitGroup) {
	defer wg.Done()
	stripper := &ansiStripper{}
	buf := make([]byte, 4096)
	for {
		n, err := pipe.Read(buf)
		if n > 0 {
			if cleaned := stripper.strip(buf[:n]); len(cleaned) > 0 {
				collector.add(stream, cleaned)
			}
		}
		if err != nil {
			return
		}
	}
}
