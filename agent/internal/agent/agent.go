package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"

	"builtnetworks.com/rmm/agent/internal/executor"
	"builtnetworks.com/rmm/agent/internal/filetransfer"
	"builtnetworks.com/rmm/agent/internal/patch"
	"builtnetworks.com/rmm/agent/internal/protocol"
	"builtnetworks.com/rmm/agent/internal/remote"
	"builtnetworks.com/rmm/agent/internal/signing"
	"builtnetworks.com/rmm/agent/internal/software"
	"builtnetworks.com/rmm/agent/internal/softwareinv"
	"builtnetworks.com/rmm/agent/internal/state"
	"builtnetworks.com/rmm/agent/internal/telemetry"
	"builtnetworks.com/rmm/agent/internal/terminal"
)

const AgentVersion = "0.18.1"

const (
	writeTimeout     = 10 * time.Second
	pongWait         = 75 * time.Second
	pingPeriod       = 25 * time.Second
	maxMessageBytes  = 1024 * 1024
	maxPendingFrames = 256
	recentJobTTL     = 10 * time.Minute
)

// Client is a single long-lived agent process. It keeps one WebSocket to the
// gateway, pushes script jobs onto the executor, and reconnects on failure.
type Client struct {
	identity     state.Identity
	capabilities protocol.Capabilities
	executor     *executor.Executor
	logger       *slog.Logger

	// sendMu guards the active control connection and the durable outbound queue.
	sendMu  sync.Mutex
	conn    *websocket.Conn
	pending [][]byte

	seenMu sync.Mutex
	seen   map[string]time.Time

	activeMu   sync.Mutex
	activeJobs map[string]context.CancelFunc

	updateMu     sync.Mutex
	updateStatus *protocol.UpdateStatusMessage

	software    *software.Manager
	softwareInv *softwareinv.Manager
	telemetry   *telemetry.Sender
	remote      *remote.Manager
	terminal    *terminal.Manager
	files       *filetransfer.Manager
	patch       *patch.Manager
}

func NewClient(identity state.Identity, stateDir string, serviceMode bool, logger *slog.Logger) *Client {
	if logger == nil {
		logger = slog.Default()
	}
	client := &Client{
		identity:     identity,
		capabilities: executor.DetectCapabilitiesForMode(serviceMode),
		executor:     executor.New(),
		logger:       logger.With("deviceId", identity.DeviceID),
		seen:         make(map[string]time.Time),
		activeJobs:   make(map[string]context.CancelFunc),
	}
	if exe, err := os.Executable(); err == nil {
		client.executor.ConfigureAgentContext(exe, stateDir, serviceMode)
	} else {
		client.executor.ConfigureAgentContext("", stateDir, serviceMode)
	}
	client.software = software.New(client.send, logger.With("component", "software"))
	client.softwareInv = softwareinv.New(
		identity,
		logger.With("component", "software-inventory"),
		func(msg protocol.SoftwareUninstallStatusMessage) {
			client.send(msg, msg.Status != "running")
		},
	)
	client.telemetry = telemetry.New(identity, logger.With("component", "telemetry"))
	client.remote = remote.New(identity, stateDir, serviceMode, logger.With("component", "remote"),
		func(status, sessionID, message, fingerprint string) {
			client.send(protocol.RemoteSessionStatusMessage{
				Type:        "remote_session_status",
				SessionID:   sessionID,
				Status:      status,
				Message:     message,
				Fingerprint: fingerprint,
			}, false)
		})
	client.terminal = terminal.New(logger.With("component", "terminal"), terminal.Hooks{
		OnOpened: func(terminalID, engine, version string, pid int) {
			client.send(protocol.TerminalOpenedMessage{
				Type:       "terminal_opened",
				TerminalID: terminalID,
				Engine:     engine,
				Version:    version,
				PID:        pid,
			}, false)
		},
		OnOutput: func(terminalID string, seq int, stream, data string) {
			client.send(protocol.TerminalOutputMessage{
				Type:       "terminal_output",
				TerminalID: terminalID,
				Seq:        seq,
				Stream:     stream,
				Data:       data,
			}, false)
		},
		OnExit: func(terminalID string, exitCode int, errMsg string) {
			client.send(protocol.TerminalExitMessage{
				Type:       "terminal_exit",
				TerminalID: terminalID,
				ExitCode:   exitCode,
				Error:      errMsg,
			}, false)
		},
	})
	client.files = filetransfer.New(identity, logger.With("component", "files"), func(msg protocol.DeviceFileTransferStatusMessage) {
		client.send(msg, msg.Status != "running")
	})
	client.patch = patch.New(identity, logger.With("component", "patch"), func(msg protocol.PatchOperationStatusMessage) {
		client.send(msg, msg.Status != "running")
	})
	return client
}

func (c *Client) Run(ctx context.Context) error {
	go c.software.Run(ctx)
	go c.softwareInv.Run(ctx)
	go c.telemetry.Run(ctx)
	go c.patch.Run(ctx)
	backoff := 250 * time.Millisecond
	for {
		if ctx.Err() != nil {
			return nil
		}

		started := time.Now()
		err := c.runConnection(ctx)
		if ctx.Err() != nil {
			return nil
		}
		if time.Since(started) > 15*time.Second {
			backoff = 250 * time.Millisecond
		}
		c.logger.Warn("control connection ended", "error", err, "retryIn", backoff.String())

		select {
		case <-ctx.Done():
			return nil
		case <-time.After(jitter(backoff)):
		}
		backoff *= 2
		if backoff > 5*time.Second {
			backoff = 5 * time.Second
		}
	}
}

func (c *Client) runConnection(ctx context.Context) error {
	target, err := websocketURL(c.identity.Server)
	if err != nil {
		return err
	}

	dialer := websocket.Dialer{
		Proxy:            http.ProxyFromEnvironment,
		HandshakeTimeout: 15 * time.Second,
	}
	header := http.Header{}
	header.Set("Authorization", "Bearer "+c.identity.DeviceID+"."+c.identity.DeviceSecret)

	conn, resp, err := dialer.DialContext(ctx, target, header)
	if err != nil {
		if resp != nil {
			return fmt.Errorf("dial gateway: %w (HTTP %s)", err, resp.Status)
		}
		return fmt.Errorf("dial gateway: %w", err)
	}
	defer func() {
		_ = conn.Close()
	}()

	conn.SetReadLimit(maxMessageBytes)
	_ = conn.SetReadDeadline(time.Now().Add(pongWait))
	conn.SetPongHandler(func(string) error {
		return conn.SetReadDeadline(time.Now().Add(pongWait))
	})

	sessionCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	hello := protocol.HelloMessage{
		Type:            "hello",
		ProtocolVersion: protocol.Version,
		AgentVersion:    AgentVersion,
		Hostname:        hostname(),
		OS:              runtime.GOOS,
		Arch:            runtime.GOARCH,
		Capabilities:    c.capabilities,
	}

	c.sendMu.Lock()
	c.attachLocked(conn, hello)
	c.sendMu.Unlock()
	c.logger.Info("connected to gateway", "server", c.identity.Server)

	// Cancellation (Ctrl+C or Windows service stop) must close the active
	// socket immediately; otherwise a blocked ReadMessage would delay shutdown.
	go func() {
		<-sessionCtx.Done()
		_ = conn.Close()
	}()

	// Ping loop keeps NAT/edge state alive and detects half-open sockets.
	go func() {
		ticker := time.NewTicker(pingPeriod)
		defer ticker.Stop()
		for {
			select {
			case <-sessionCtx.Done():
				return
			case <-ticker.C:
				deadline := time.Now().Add(writeTimeout)
				if err := conn.WriteControl(websocket.PingMessage, []byte("rmm"), deadline); err != nil {
					_ = conn.Close()
					return
				}
			}
		}
	}()

	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			c.sendMu.Lock()
			if c.conn == conn {
				c.conn = nil
			}
			c.sendMu.Unlock()
			return fmt.Errorf("read gateway: %w", err)
		}
		_ = conn.SetReadDeadline(time.Now().Add(pongWait))

		var envelope protocol.Envelope
		if err := json.Unmarshal(data, &envelope); err != nil {
			c.logger.Warn("ignoring malformed gateway frame", "error", err)
			continue
		}

		switch envelope.Type {
		case "job":
			var msg protocol.JobMessage
			if err := json.Unmarshal(data, &msg); err != nil {
				c.logger.Warn("ignoring malformed job", "error", err)
				continue
			}
			if msg.ProtocolVersion != protocol.Version {
				c.logger.Warn("ignoring job with unsupported protocol version", "version", msg.ProtocolVersion)
				continue
			}
			if err := signing.Verify(signing.JobPayload(msg.Job), msg.Signature); err != nil {
				c.logger.Warn("ignoring job with invalid or missing signature", "jobId", msg.Job.ID, "error", err)
				continue
			}
			c.handleJob(sessionCtx, msg.Job)
		case "software":
			var msg protocol.SoftwareMessage
			if err := json.Unmarshal(data, &msg); err != nil {
				c.logger.Warn("ignoring malformed software desired state", "error", err)
				continue
			}
			c.software.SetDesired(msg.Apps)
		case "software_inventory_scan":
			c.softwareInv.RequestScan("manual")
		case "software_uninstall":
			var msg protocol.SoftwareUninstallMessage
			if err := json.Unmarshal(data, &msg); err != nil {
				c.logger.Warn("ignoring malformed software uninstall request", "error", err)
				continue
			}
			c.softwareInv.Uninstall(msg)
		case "monitoring_policy":
			var msg protocol.MonitoringPolicyMessage
			if err := json.Unmarshal(data, &msg); err != nil {
				c.logger.Warn("ignoring malformed monitoring policy", "error", err)
				continue
			}
			c.telemetry.SetPolicy(msg.Policy)
		case "remote_session":
			var msg protocol.RemoteSessionMessage
			if err := json.Unmarshal(data, &msg); err != nil {
				c.logger.Warn("ignoring malformed remote session request", "error", err)
				continue
			}
			c.remote.Start(sessionCtx, msg.Session)
		case "terminal_open":
			var msg protocol.TerminalOpenMessage
			if err := json.Unmarshal(data, &msg); err != nil {
				c.logger.Warn("ignoring malformed terminal open request", "error", err)
				continue
			}
			c.terminal.Open(sessionCtx, msg.TerminalID, msg.Engine)
		case "terminal_input":
			var msg protocol.TerminalInputMessage
			if err := json.Unmarshal(data, &msg); err != nil {
				c.logger.Warn("ignoring malformed terminal input", "error", err)
				continue
			}
			c.terminal.Input(msg.TerminalID, msg.Data)
		case "terminal_interrupt":
			var msg protocol.TerminalInterruptMessage
			if err := json.Unmarshal(data, &msg); err != nil {
				c.logger.Warn("ignoring malformed terminal interrupt", "error", err)
				continue
			}
			c.terminal.Interrupt(msg.TerminalID)
		case "terminal_close":
			var msg protocol.TerminalCloseMessage
			if err := json.Unmarshal(data, &msg); err != nil {
				c.logger.Warn("ignoring malformed terminal close", "error", err)
				continue
			}
			c.terminal.Close(msg.TerminalID)
		case "file_list_request":
			var msg protocol.DeviceFileListRequestMessage
			if err := json.Unmarshal(data, &msg); err != nil {
				c.logger.Warn("ignoring malformed file list request", "error", err)
				continue
			}
			list, listErr := c.files.List()
			response := protocol.DeviceFileListResponseMessage{
				Type:      "file_list_response",
				RequestID: msg.RequestID,
				Files:     list,
			}
			if listErr != nil {
				response.Error = listErr.Error()
				response.Files = []protocol.DeviceFileEntry{}
			}
			c.send(response, false)
		case "file_transfer":
			var msg protocol.DeviceFileTransferMessage
			if err := json.Unmarshal(data, &msg); err != nil {
				c.logger.Warn("ignoring malformed file transfer request", "error", err)
				continue
			}
			go c.files.Transfer(sessionCtx, msg)
		case "patch_scan":
			c.patch.RequestScan("manual")
		case "patch_install":
			var msg protocol.PatchInstallMessage
			if err := json.Unmarshal(data, &msg); err != nil {
				c.logger.Warn("ignoring malformed patch install request", "error", err)
				continue
			}
			c.patch.Install(msg)
		case "patch_cancel":
			var msg protocol.PatchCancelMessage
			if err := json.Unmarshal(data, &msg); err != nil {
				c.logger.Warn("ignoring malformed patch cancel request", "error", err)
				continue
			}
			c.patch.Cancel(msg.OperationID)
		case "patch_reboot":
			var msg protocol.PatchRebootMessage
			if err := json.Unmarshal(data, &msg); err != nil {
				c.logger.Warn("ignoring malformed patch reboot request", "error", err)
				continue
			}
			c.patch.Reboot(msg.DelaySeconds)
		case "patch_reboot_cancel":
			c.patch.CancelReboot()
		case "cancel":
			var msg protocol.CancelMessage
			if err := json.Unmarshal(data, &msg); err != nil {
				c.logger.Warn("ignoring malformed cancel request", "error", err)
				continue
			}
			if c.cancelActiveJob(msg.JobID) {
				c.logger.Info("operator canceled job", "jobId", msg.JobID)
			} else {
				c.logger.Debug("cancel requested for job that is not running", "jobId", msg.JobID)
			}
		case "ping":
			var msg protocol.PingMessage
			if err := json.Unmarshal(data, &msg); err != nil {
				c.logger.Warn("ignoring malformed gateway ping", "error", err)
				continue
			}
			at := msg.At
			if at == "" {
				at = time.Now().UTC().Format(time.RFC3339Nano)
			}
			c.send(protocol.PongMessage{Type: "pong", At: at}, false)
		default:
			// Forward compatibility: ignore unknown server message types.
		}
	}
}

// SetUpdateStatus records the latest automatic update state and sends it to
// the gateway. It is sent durably so a status produced before the control
// connection is established is flushed after the next hello.
func (c *Client) SetUpdateStatus(status protocol.UpdateStatusMessage) {
	status.Type = "agent_update_status"
	copyOfStatus := status
	c.updateMu.Lock()
	c.updateStatus = &copyOfStatus
	c.updateMu.Unlock()
	c.send(status, true)
}

// The active connection and the outbound frame queue share one mutex. Frames
// sent while disconnected are only buffered when they are durable (acks/exits);
// high-volume output chunks are dropped because the final exit carries full output.
func (c *Client) attachLocked(conn *websocket.Conn, hello protocol.HelloMessage) {
	c.conn = conn
	helloData, err := json.Marshal(hello)
	if err == nil {
		_ = conn.SetWriteDeadline(time.Now().Add(writeTimeout))
		if err := conn.WriteMessage(websocket.TextMessage, helloData); err != nil {
			c.logger.Warn("failed to send hello", "error", err)
		}
	}
	for _, pending := range c.pending {
		_ = conn.SetWriteDeadline(time.Now().Add(writeTimeout))
		if err := conn.WriteMessage(websocket.TextMessage, pending); err != nil {
			c.logger.Warn("failed to flush queued frame", "error", err)
			break
		}
	}
	c.pending = nil
}

func (c *Client) send(message any, durable bool) {
	data, err := json.Marshal(message)
	if err != nil {
		c.logger.Warn("failed to encode outbound frame", "error", err)
		return
	}

	c.sendMu.Lock()
	defer c.sendMu.Unlock()

	if c.conn == nil {
		if durable {
			c.enqueueLocked(data)
		}
		return
	}
	_ = c.conn.SetWriteDeadline(time.Now().Add(writeTimeout))
	if err := c.conn.WriteMessage(websocket.TextMessage, data); err != nil {
		c.logger.Warn("control connection write failed", "error", err)
		_ = c.conn.Close()
		c.conn = nil
		if durable {
			c.enqueueLocked(data)
		}
	}
}

func (c *Client) enqueueLocked(data []byte) {
	if len(c.pending) >= maxPendingFrames {
		c.pending = c.pending[1:]
	}
	c.pending = append(c.pending, data)
}

func (c *Client) handleJob(ctx context.Context, job protocol.Job) {
	if job.ID == "" || job.Script == "" {
		c.logger.Warn("ignoring incomplete job")
		return
	}
	if job.DeviceID != "" && job.DeviceID != c.identity.DeviceID {
		c.logger.Warn("ignoring job addressed to another device", "jobId", job.ID)
		return
	}
	if job.TenantID != "" && c.identity.TenantID != "" && job.TenantID != c.identity.TenantID {
		c.logger.Warn("ignoring job from another tenant", "jobId", job.ID)
		return
	}
	if !c.claimJob(job.ID) {
		c.logger.Info("ignoring duplicate job", "jobId", job.ID)
		return
	}
	if job.Kind != "" && job.Kind != "command" {
		c.logger.Warn("unsupported job kind", "kind", job.Kind, "jobId", job.ID)
		c.send(protocol.ExitMessage{
			Type:       "exit",
			JobID:      job.ID,
			ExitCode:   -1,
			DurationMs: 0,
			Error:      fmt.Sprintf("Unsupported job kind %q", job.Kind),
		}, true)
		return
	}

	jobCtx, cancelJob := context.WithCancel(ctx)
	var canceledByOperator atomic.Bool
	c.registerActiveJob(job.ID, func() {
		canceledByOperator.Store(true)
		cancelJob()
	})

	go func() {
		defer func() {
			c.unregisterActiveJob(job.ID)
			cancelJob()
		}()
		now := func() string { return time.Now().UTC().Format(time.RFC3339Nano) }
		c.send(protocol.AckMessage{Type: "ack", JobID: job.ID, Phase: "received", At: now()}, true)

		seq := 0
		result := c.executor.Run(jobCtx, job, executor.Hooks{
			OnStart: func(engine string, pid int) {
				c.send(protocol.AckMessage{
					Type:   "ack",
					JobID:  job.ID,
					Phase:  "started",
					At:     now(),
					Engine: engine,
					PID:    pid,
				}, true)
			},
			OnOutput: func(stream string, data string) {
				seq++
				c.send(protocol.OutputMessage{
					Type:   "output",
					JobID:  job.ID,
					Seq:    seq,
					Stream: stream,
					Data:   data,
				}, false)
			},
		})

		exit := protocol.ExitMessage{
			Type:       "exit",
			JobID:      job.ID,
			ExitCode:   result.ExitCode,
			DurationMs: result.Duration.Milliseconds(),
			TimedOut:   result.TimedOut,
			Output:     result.Output,
		}
		if result.Canceled && canceledByOperator.Load() {
			exit.Canceled = true
			exit.Error = "Command canceled by operator"
		} else if result.Error != "" {
			exit.Error = result.Error
		}
		c.send(exit, true)
		c.logger.Info("job finished", "jobId", job.ID, "exitCode", result.ExitCode, "timedOut", result.TimedOut, "canceled", exit.Canceled, "duration", result.Duration.String())
	}()
}

func (c *Client) registerActiveJob(jobID string, cancel context.CancelFunc) {
	c.activeMu.Lock()
	defer c.activeMu.Unlock()
	c.activeJobs[jobID] = cancel
}

func (c *Client) unregisterActiveJob(jobID string) {
	c.activeMu.Lock()
	defer c.activeMu.Unlock()
	delete(c.activeJobs, jobID)
}

func (c *Client) cancelActiveJob(jobID string) bool {
	c.activeMu.Lock()
	cancel := c.activeJobs[jobID]
	c.activeMu.Unlock()
	if cancel == nil {
		return false
	}
	cancel()
	return true
}

func (c *Client) claimJob(jobID string) bool {
	c.seenMu.Lock()
	defer c.seenMu.Unlock()

	now := time.Now()
	for id, at := range c.seen {
		if now.Sub(at) > recentJobTTL {
			delete(c.seen, id)
		}
	}
	if _, exists := c.seen[jobID]; exists {
		return false
	}
	c.seen[jobID] = now
	return true
}

func websocketURL(server string) (string, error) {
	parsed, err := url.Parse(server)
	if err != nil {
		return "", fmt.Errorf("invalid server URL: %w", err)
	}
	switch parsed.Scheme {
	case "https":
		parsed.Scheme = "wss"
	case "http":
		parsed.Scheme = "ws"
	default:
		return "", fmt.Errorf("unsupported server URL scheme %q", parsed.Scheme)
	}
	parsed.Path = "/agent/v1/connect"
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return parsed.String(), nil
}

func hostname() string {
	name, err := os.Hostname()
	if err != nil || strings.TrimSpace(name) == "" {
		return "unknown-host"
	}
	return name
}

func jitter(d time.Duration) time.Duration {
	// Small deterministic-enough spread so a fleet does not reconnect in lockstep.
	spread := time.Duration(time.Now().UnixNano()%int64(d/2+1)) - d/4
	return d + spread
}
