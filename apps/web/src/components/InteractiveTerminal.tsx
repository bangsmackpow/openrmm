import { terminalServerMessageSchema, type ScriptEngine } from "@rmm/protocol";
import { CircleAlert, LoaderCircle, Play, RotateCcw, Square, Terminal, Trash2, Unplug } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useAppAccess } from "#/lib/access-client";
import { friendlyError } from "#/lib/format";
import { startTerminalFn } from "#/server/functions/terminal";

const MAX_OUTPUT_CHARS = 300_000;
const CONNECT_TIMEOUT_MS = 30_000;
const HEARTBEAT_INTERVAL_MS = 20_000;
const HEARTBEAT_TIMEOUT_MS = 55_000;

type TerminalStatus = "idle" | "connecting" | "connected" | "exited";

interface InteractiveTerminalProps {
  deviceId: string;
  deviceName: string;
  online: boolean;
  isWindows: boolean;
  autoStart?: boolean;
}

/**
 * Ephemeral interactive shell over the agent control socket. PowerShell runs
 * with -File/-Command REPL semantics on piped stdin/stdout, so variables and
 * the working directory persist between submitted lines.
 */
export function InteractiveTerminal({
  deviceId,
  deviceName,
  online,
  isWindows,
  autoStart = false,
}: InteractiveTerminalProps) {
  const access = useAppAccess();
  const canUseTerminal = access.permissions.terminal;
  const [engine, setEngine] = useState<ScriptEngine>(isWindows ? "auto" : "bash");
  const [status, setStatus] = useState<TerminalStatus>("idle");
  const [sessionEngine, setSessionEngine] = useState<string | null>(null);
  const [output, setOutput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const [interrupting, setInterrupting] = useState(false);

  const socketRef = useRef<WebSocket | null>(null);
  const outputRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const connectTimerRef = useRef<number | null>(null);
  const heartbeatTimerRef = useRef<number | null>(null);
  const heartbeatDeadlineRef = useRef(0);
  const draftRef = useRef("");
  const autoStartedRef = useRef(false);
  const mountedRef = useRef(true);

  function clearConnectTimer() {
    if (connectTimerRef.current !== null) {
      window.clearTimeout(connectTimerRef.current);
      connectTimerRef.current = null;
    }
  }

  function clearHeartbeat() {
    if (heartbeatTimerRef.current !== null) {
      window.clearInterval(heartbeatTimerRef.current);
      heartbeatTimerRef.current = null;
    }
  }

  function appendOutput(text: string) {
    if (!text) return;
    setOutput((previous) => {
      const next = previous + text;
      return next.length > MAX_OUTPUT_CHARS ? next.slice(next.length - MAX_OUTPUT_CHARS) : next;
    });
  }

  function disposeSocket(sendClose: boolean) {
    clearConnectTimer();
    clearHeartbeat();
    const socket = socketRef.current;
    socketRef.current = null;
    if (!socket) return;
    if (sendClose && socket.readyState === WebSocket.OPEN) {
      try {
        socket.send(JSON.stringify({ type: "close" }));
      } catch {
        // Socket may already be closing.
      }
    }
    try {
      socket.close();
    } catch {
      // ignore
    }
  }

  async function startSession() {
    if (!online) return;
    if (!canUseTerminal) {
      setError("Workspace policy or your role does not allow interactive terminal access.");
      return;
    }
    disposeSocket(true);
    setStatus("connecting");
    setSessionEngine(null);
    setError(null);
    setOutput("");
    setInterrupting(false);
    setHistoryIndex(null);
    try {
      const info = await startTerminalFn({ data: { deviceId, engine } });
      if (!mountedRef.current) return;
      if (info.approvalRequired) {
        setStatus("exited");
        setError(info.message);
        return;
      }

      const base = new URL(info.realtimeOrigin || window.location.origin, window.location.origin);
      const scheme = base.protocol === "https:" ? "wss" : "ws";
      const socket = new WebSocket(`${scheme}://${base.host}/terminal/connect`, [
        "rmm.v1",
        `rmm.ticket.${info.ticket}`,
      ]);
      socketRef.current = socket;
      let opened = false;

      connectTimerRef.current = window.setTimeout(() => {
        if (socketRef.current !== socket) return;
        setError(
          "No response from the endpoint agent. Make sure the agent is online and updated, then reconnect.",
        );
        setStatus("exited");
        setInterrupting(false);
        disposeSocket(true);
      }, CONNECT_TIMEOUT_MS);

      socket.onopen = () => {
        if (socketRef.current !== socket) return;
        heartbeatDeadlineRef.current = Date.now() + HEARTBEAT_TIMEOUT_MS;
        clearHeartbeat();
        heartbeatTimerRef.current = window.setInterval(() => {
          if (socketRef.current !== socket || socket.readyState !== WebSocket.OPEN) return;
          if (Date.now() > heartbeatDeadlineRef.current) {
            setError("Terminal connection stopped responding. Click Reconnect to start a new shell.");
            setStatus("exited");
            setInterrupting(false);
            disposeSocket(false);
            return;
          }
          try {
            socket.send(JSON.stringify({ type: "ping" }));
          } catch {
            // onclose handles the teardown.
          }
        }, HEARTBEAT_INTERVAL_MS);
        try {
          socket.send(JSON.stringify({ type: "ping" }));
        } catch {
          // onclose handles the teardown.
        }
      };

      socket.onmessage = (message) => {
        if (socketRef.current !== socket) return;
        let parsedFrame;
        try {
          parsedFrame = terminalServerMessageSchema.safeParse(JSON.parse(String(message.data)));
        } catch {
          return;
        }
        if (!parsedFrame.success) return;
        const frame = parsedFrame.data;

        if (frame.type === "pong") {
          heartbeatDeadlineRef.current = Date.now() + HEARTBEAT_TIMEOUT_MS;
        } else if (frame.type === "terminal_opened") {
          opened = true;
          heartbeatDeadlineRef.current = Date.now() + HEARTBEAT_TIMEOUT_MS;
          clearConnectTimer();
          setSessionEngine(
            `${frame.engine}${frame.version ? ` ${frame.version}` : ""}${frame.pid ? ` · PID ${frame.pid}` : ""}`,
          );
          setStatus("connected");
          setInterrupting(false);
          window.setTimeout(() => inputRef.current?.focus(), 0);
        } else if (frame.type === "terminal_output") {
          setStatus((previous) => (previous === "exited" ? previous : "connected"));
          appendOutput(frame.data);
        } else if (frame.type === "terminal_exit") {
          clearConnectTimer();
          clearHeartbeat();
          setStatus("exited");
          setInterrupting(false);
          if (frame.error) {
            setError(frame.error);
          } else if (frame.exitCode !== 0) {
            setError(`Shell exited with code ${frame.exitCode}.`);
          } else {
            appendOutput("\r\n[Shell exited]\r\n");
          }
          disposeSocket(false);
        }
      };
      socket.onerror = () => {
        if (socketRef.current !== socket) return;
        setError(
          opened
            ? "Terminal connection lost."
            : "Could not connect to the console terminal gateway. Check that the device is online, then reconnect.",
        );
      };
      socket.onclose = () => {
        if (socketRef.current !== socket) return;
        socketRef.current = null;
        clearConnectTimer();
        clearHeartbeat();
        setStatus("exited");
        setError(
          (previous) =>
            previous ??
            (opened
              ? "Terminal connection closed. Click Reconnect to start a new shell."
              : "Terminal connection closed before the shell started. The device may have gone offline."),
        );
        setInterrupting(false);
      };
    } catch (cause) {
      if (!mountedRef.current) return;
      setStatus("exited");
      setError(friendlyError(cause));
    }
  }

  function submitInput() {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN || status !== "connected") return;
    const command = input;
    try {
      socket.send(JSON.stringify({ type: "input", data: `${command}\r\n` }));
    } catch {
      setError("Could not send the command to the terminal gateway.");
      return;
    }
    if (command.trim()) {
      setHistory((previous) => [command, ...previous.filter((item) => item !== command)].slice(0, 100));
    }
    setHistoryIndex(null);
    setInput("");
  }

  function sendInterrupt() {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN || status !== "connected") return;
    try {
      socket.send(JSON.stringify({ type: "interrupt" }));
      setInterrupting(true);
    } catch {
      setError("Could not send the interrupt to the terminal gateway.");
    }
  }

  function disconnect() {
    disposeSocket(true);
    setStatus("exited");
    setError(null);
    setInterrupting(false);
    appendOutput("\r\n[Disconnected]\r\n");
  }

  function handleInputKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      event.preventDefault();
      submitInput();
      return;
    }
    if (event.key === "ArrowUp") {
      if (history.length === 0) return;
      event.preventDefault();
      if (historyIndex === null) {
        draftRef.current = input;
        setHistoryIndex(0);
        setInput(history[0] ?? "");
      } else if (historyIndex < history.length - 1) {
        const next = historyIndex + 1;
        setHistoryIndex(next);
        setInput(history[next] ?? "");
      }
      return;
    }
    if (event.key === "ArrowDown") {
      if (historyIndex === null) return;
      event.preventDefault();
      if (historyIndex > 0) {
        const next = historyIndex - 1;
        setHistoryIndex(next);
        setInput(history[next] ?? "");
      } else {
        setHistoryIndex(null);
        setInput(draftRef.current);
      }
      return;
    }
    if (event.ctrlKey && event.key.toLowerCase() === "c" && input === "") {
      const selection = window.getSelection()?.toString() ?? "";
      if (selection === "") {
        event.preventDefault();
        sendInterrupt();
      }
      return;
    }
    if (event.ctrlKey && event.key.toLowerCase() === "l") {
      event.preventDefault();
      setOutput("");
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      disposeSocket(true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!autoStart || autoStartedRef.current || !online || !canUseTerminal) return;
    autoStartedRef.current = true;
    void startSession();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStart, online, canUseTerminal]);

  useEffect(() => {
    const element = outputRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [output, status]);

  const badgeClass =
    status === "connected"
      ? "badge badge-ok"
      : status === "connecting"
        ? "badge badge-warn"
        : status === "exited"
          ? "badge badge-muted"
          : "badge badge-muted";
  const statusLabel =
    status === "connected" ? "Connected" : status === "connecting" ? "Starting…" : status === "exited" ? "Exited" : "Idle";
  const busy = status === "connecting" || status === "connected";
  const title = isWindows ? "Interactive PowerShell" : "Interactive terminal";

  return (
    <section id="terminal" className="panel overflow-hidden" data-testid="terminal-panel">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="grid h-8 w-8 flex-none place-items-center rounded-lg border border-brand-400/25 bg-brand-400/10 text-brand-300">
            <Terminal className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-mist-100">{title}</h2>
              <span className={badgeClass} data-testid="terminal-status">
                {status === "connecting" && <LoaderCircle className="h-3 w-3 animate-spin" />}
                {statusLabel}
              </span>
              {status === "connected" && sessionEngine && (
                <span className="truncate font-mono text-[11px] text-mist-500" title={sessionEngine}>
                  {sessionEngine}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-mist-500">
              Persistent shell on {deviceName} running as {isWindows ? "LocalSystem" : "root via the agent service"}.
              Variables and the working folder stay between commands.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="sr-only" htmlFor="terminal-engine">
            Terminal engine
          </label>
          <select
            id="terminal-engine"
            className="input w-auto py-1.5 text-xs"
            value={engine}
            onChange={(event) => setEngine(event.target.value as ScriptEngine)}
            disabled={busy}
          >
            {isWindows ? (
              <>
                <option value="auto">PowerShell 7 · auto fallback 5.1</option>
                <option value="powershell">Windows PowerShell 5.1</option>
              </>
            ) : (
              <option value="bash">Bash</option>
            )}
          </select>

          {(status === "idle" || status === "exited") && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void startSession()}
              disabled={!online || !canUseTerminal}
              data-testid="terminal-open"
              title={
                !canUseTerminal
                  ? "Workspace policy or your role does not allow interactive terminal access"
                  : online
                    ? `Start an interactive shell on ${deviceName}`
                    : "Terminal requires an online device"
              }
            >
              <Play className="h-3.5 w-3.5" />
              {status === "exited" ? "Reconnect" : "Start terminal"}
            </button>
          )}
          {status === "connected" && (
            <>
              <button
                type="button"
                className="btn btn-sm"
                onClick={sendInterrupt}
                disabled={interrupting}
                data-testid="terminal-interrupt"
                title="Stop the current command and restart the shell (Ctrl+C)"
              >
                {interrupting ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Square className="h-3.5 w-3.5" />}
                Interrupt
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setOutput("")}
                title="Clear terminal output"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Clear
              </button>
              <button
                type="button"
                className="btn btn-sm text-red-200"
                onClick={disconnect}
                data-testid="terminal-disconnect"
                title="Close the shell and end the terminal session"
              >
                <Unplug className="h-3.5 w-3.5" />
                Disconnect
              </button>
            </>
          )}
          {status === "connecting" && (
            <button type="button" className="btn btn-sm" onClick={() => disconnect()} title="Cancel starting the shell">
              Cancel
            </button>
          )}
        </div>
      </div>

      {status === "idle" ? (
        <div className="flex min-h-[180px] flex-col items-center justify-center px-4 py-6 text-center">
          <Terminal className="h-5 w-5 text-mist-500" />
          <p className="mt-2.5 text-sm font-medium text-mist-300">
            {online ? "Open an interactive shell" : "Device is offline"}
          </p>
          <p className="mt-1 max-w-md text-xs leading-relaxed text-mist-500">
            {!canUseTerminal
              ? "Interactive terminal access is disabled for your role or workspace policy."
              : online
                ? "Type one line at a time, inspect live output, then run the next command in the same shell. Nothing is opened until you start the terminal."
                : `${isWindows ? "Interactive PowerShell" : "Interactive terminal"} requires a live agent connection. Wait for the agent to reconnect, then refresh this page.`}
          </p>
        </div>
      ) : (
        <>
          <div
            ref={outputRef}
            className="term max-h-[440px] min-h-[240px] overflow-y-auto p-3.5 text-[12px] leading-[1.55]"
            data-testid="terminal-output"
            aria-live="polite"
          >
            {output ? (
              <pre className="whitespace-pre-wrap break-words font-mono">{output}</pre>
            ) : (
              <span className="text-mist-500">
                {status === "connecting"
                  ? "Requesting a terminal session from the endpoint agent…"
                  : status === "connected"
                    ? "Shell ready. Type a command below."
                    : "No terminal output."}
              </span>
            )}
          </div>

          {error && (
            <div
              role="alert"
              className="mx-4 mb-3 mt-3 flex items-start gap-2.5 rounded-lg border border-red-400/25 bg-red-400/10 px-3.5 py-3 text-xs text-red-200"
            >
              <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex items-center gap-2 border-t border-line bg-sunken px-4 py-2.5">
            <span className="flex-none font-mono text-xs text-brand-300">{isWindows ? "PS>" : "$"}</span>
            <input
              ref={inputRef}
              type="text"
              value={input}
              onChange={(event) => {
                setInput(event.target.value);
                setHistoryIndex(null);
              }}
              onKeyDown={handleInputKeyDown}
              disabled={status !== "connected"}
              className="min-w-0 flex-1 border-0 bg-transparent p-0 font-mono text-[12.5px] text-mist-100 outline-none placeholder:text-mist-600 disabled:opacity-50"
              placeholder={
                status === "connected"
                  ? "Type a command and press Enter (↑/↓ history, Ctrl+C interrupts)"
                  : status === "connecting"
                    ? "Waiting for the shell to start…"
                    : "Terminal disconnected"
              }
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              data-testid="terminal-input"
            />
            {status === "connected" && (
              <span className="hidden flex-none items-center gap-1 text-[10px] text-mist-600 sm:inline-flex">
                <RotateCcw className="h-3 w-3" />
                Enter to run
              </span>
            )}
          </div>
        </>
      )}
    </section>
  );
}
