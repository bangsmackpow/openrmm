// Package terminal manages short-lived interactive PowerShell/Bash shells
// requested by the web console. Each shell is a child of the agent process
// with piped stdin/stdout/stderr, runs as the agent's service identity, and is
// killed when its browser socket closes, the operator interrupts/restarts it,
// or the agent control connection ends.
package terminal

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"runtime"
	"sync"
	"sync/atomic"

	"builtnetworks.com/rmm/agent/internal/executor"
	"builtnetworks.com/rmm/agent/internal/winenv"
)

type Hooks struct {
	OnOpened func(terminalID, engine, version string, pid int)
	OnOutput func(terminalID string, seq int, stream, data string)
	OnExit   func(terminalID string, exitCode int, errMsg string)
}

type Manager struct {
	logger     *slog.Logger
	hooks      Hooks
	seqCounter atomic.Int64

	mu       sync.Mutex
	sessions map[string]*session
}

type session struct {
	id           string
	requested    string
	engineKind   string
	version      string
	parent       context.Context
	cmd          *exec.Cmd
	stdin        io.WriteCloser
	stdinMu      sync.Mutex
	suppressExit atomic.Bool
	done         chan struct{}
	stopOnce     sync.Once
}

func New(logger *slog.Logger, hooks Hooks) *Manager {
	if logger == nil {
		logger = slog.Default()
	}
	return &Manager{
		logger:   logger,
		hooks:    hooks,
		sessions: make(map[string]*session),
	}
}

// Open starts (or replaces) an interactive shell for terminalID.
func (m *Manager) Open(parent context.Context, terminalID, engine string) {
	if terminalID == "" {
		return
	}
	if engine == "" {
		engine = "auto"
	}

	m.mu.Lock()
	old := m.sessions[terminalID]
	if old != nil {
		delete(m.sessions, terminalID)
		old.suppressExit.Store(true)
	}
	m.mu.Unlock()
	if old != nil {
		_ = old.stop()
	}

	m.start(parent, terminalID, engine)
}

func (m *Manager) start(parent context.Context, terminalID, requested string) {
	info, err := executor.ResolveEngine(requested)
	if err != nil {
		m.logger.Warn("failed to resolve terminal engine", "terminalId", terminalID, "engine", requested, "error", err)
		m.hooks.exit(terminalID, -1, err.Error())
		return
	}

	args := interactiveArgs(info.Kind)
	cmd := exec.Command(info.Path, args...)
	cmd.Dir = interactiveStartDir()
	cmd.Env = interactiveEnv(info.Kind, terminalID)
	executor.ConfigureBackgroundCommand(cmd)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		m.fail(terminalID, "stdin pipe: "+err.Error())
		return
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		m.fail(terminalID, "stdout pipe: "+err.Error())
		return
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		m.fail(terminalID, "stderr pipe: "+err.Error())
		return
	}
	if err := cmd.Start(); err != nil {
		m.fail(terminalID, "start "+info.Kind+": "+err.Error())
		return
	}

	sess := &session{
		id:         terminalID,
		requested:  requested,
		engineKind: info.Kind,
		version:    info.Version,
		parent:     parent,
		cmd:        cmd,
		stdin:      stdin,
		done:       make(chan struct{}),
	}

	m.mu.Lock()
	if existing := m.sessions[terminalID]; existing != nil {
		existing.suppressExit.Store(true)
		go existing.stop()
	}
	m.sessions[terminalID] = sess
	m.mu.Unlock()

	pid := cmd.Process.Pid
	m.logger.Info("interactive terminal opened", "terminalId", terminalID, "engine", info.Kind, "version", info.Version, "pid", pid)
	if m.hooks.OnOpened != nil {
		m.hooks.OnOpened(terminalID, info.Kind, info.Version, pid)
	}

	var readers sync.WaitGroup
	readers.Add(2)
	go m.readPipe(stdout, "stdout", terminalID, &readers)
	go m.readPipe(stderr, "stderr", terminalID, &readers)

	go func() {
		readers.Wait()
		waitErr := cmd.Wait()
		close(sess.done)

		m.removeIfCurrent(terminalID, sess)
		if sess.suppressExit.Load() {
			return
		}
		exitCode := 0
		errMsg := ""
		if waitErr != nil {
			var exitErr *exec.ExitError
			if errors.As(waitErr, &exitErr) {
				exitCode = exitErr.ExitCode()
			} else {
				exitCode = -1
				errMsg = waitErr.Error()
			}
		}
		m.logger.Info("interactive terminal exited", "terminalId", terminalID, "engine", sess.engineKind, "exitCode", exitCode)
		m.hooks.exit(terminalID, exitCode, errMsg)
	}()

	go func() {
		select {
		case <-parent.Done():
			sess.suppressExit.Store(true)
			_ = sess.stop()
			m.removeIfCurrent(terminalID, sess)
		case <-sess.done:
		}
	}()
}

func (m *Manager) fail(terminalID, message string) {
	m.logger.Warn("interactive terminal failed to start", "terminalId", terminalID, "error", message)
	m.hooks.exit(terminalID, -1, message)
}

func (m *Manager) readPipe(pipe io.ReadCloser, stream, terminalID string, wg *sync.WaitGroup) {
	defer wg.Done()
	cleaner := &executor.StreamCleaner{}
	buf := make([]byte, 8192)
	for {
		n, err := pipe.Read(buf)
		if n > 0 {
			if cleaned := cleaner.Strip(buf[:n]); len(cleaned) > 0 && m.hooks.OnOutput != nil {
				seq := int(m.seqCounter.Add(1))
				m.hooks.OnOutput(terminalID, seq, stream, string(cleaned))
			}
		}
		if err != nil {
			return
		}
	}
}

// Input writes operator keystrokes/command text to the shell's stdin.
func (m *Manager) Input(terminalID, data string) {
	if data == "" {
		return
	}
	m.mu.Lock()
	sess := m.sessions[terminalID]
	m.mu.Unlock()
	if sess == nil {
		return
	}
	sess.stdinMu.Lock()
	defer sess.stdinMu.Unlock()
	if sess.stdin == nil || sess.suppressExit.Load() {
		return
	}
	_, _ = io.WriteString(sess.stdin, data)
}

// Interrupt kills the current shell process tree and starts a fresh shell with
// the same terminal id (a reliable Ctrl+C for stuck native commands).
func (m *Manager) Interrupt(terminalID string) {
	m.mu.Lock()
	sess := m.sessions[terminalID]
	if sess == nil {
		m.mu.Unlock()
		return
	}
	delete(m.sessions, terminalID)
	sess.suppressExit.Store(true)
	parent := sess.parent
	requested := sess.requested
	m.mu.Unlock()

	_ = sess.stop()
	if m.hooks.OnOutput != nil {
		seq := int(m.seqCounter.Add(1))
		m.hooks.OnOutput(terminalID, seq, "stdout", "\r\n^C  Restarting shell…\r\n")
	}
	m.start(parent, terminalID, requested)
}

// Close kills the shell and releases its session.
func (m *Manager) Close(terminalID string) {
	m.mu.Lock()
	sess := m.sessions[terminalID]
	if sess != nil {
		delete(m.sessions, terminalID)
		sess.suppressExit.Store(true)
	}
	m.mu.Unlock()
	if sess != nil {
		_ = sess.stop()
	}
}

func (m *Manager) removeIfCurrent(terminalID string, sess *session) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.sessions[terminalID] == sess {
		delete(m.sessions, terminalID)
	}
}

func (s *session) stop() error {
	var err error
	s.stopOnce.Do(func() {
		s.stdinMu.Lock()
		if s.stdin != nil {
			_ = s.stdin.Close()
		}
		s.stdinMu.Unlock()
		if s.cmd != nil && s.cmd.Process != nil {
			err = executor.KillProcessTree(s.cmd.Process)
		}
	})
	return err
}

func (h Hooks) exit(terminalID string, exitCode int, errMsg string) {
	if h.OnExit != nil {
		h.OnExit(terminalID, exitCode, errMsg)
	}
}

// powerShellTerminalInit runs before the interactive prompt. -NoExit keeps the
// shell reading commands from stdin; passing the setup via -Command avoids
// showing/noising the first prompt with setup lines.
const powerShellTerminalInit = `$ProgressPreference = 'SilentlyContinue'; $env:NO_COLOR = '1'; $env:TERM = 'dumb'; if ($null -ne (Get-Variable -Name PSStyle -ErrorAction SilentlyContinue)) { $PSStyle.OutputRendering = 'PlainText' }`

func interactiveArgs(kind string) []string {
	switch kind {
	case "pwsh", "powershell":
		args := []string{"-NoLogo", "-NoProfile"}
		if runtime.GOOS == "windows" {
			args = append(args, "-ExecutionPolicy", "Bypass")
		}
		args = append(args, "-NoExit", "-Command", powerShellTerminalInit)
		return args
	default:
		return []string{"--noprofile", "--norc", "-i"}
	}
}

func interactiveStartDir() string {
	if runtime.GOOS == "windows" {
		drive := os.Getenv("SystemDrive")
		if drive == "" {
			drive = "C:"
		}
		return drive + `\`
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return home
	}
	return "/"
}

func interactiveEnv(kind, terminalID string) []string {
	base := os.Environ()
	if kind == "powershell" && runtime.GOOS == "windows" {
		base = winenv.ForWindowsPowerShell(base)
	}
	return append(base,
		"NO_COLOR=1",
		"TERM=dumb",
		"RMM_TERMINAL_ID="+terminalID,
	)
}
