import { describe, expect, it } from "vitest";
import {
  agentToServerMessageSchema,
  gatewayEventSchema,
  isTerminalJobStatus,
  jobStatusSchema,
  jobViewSchema,
  patchScanUploadSchema,
  PROTOCOL_VERSION,
  runCommandInputSchema,
  serverToAgentMessageSchema,
  telemetryRequestSchema,
  terminalClientMessageSchema,
  terminalServerMessageSchema,
} from "./index";

function schemaPatchScanSample() {
  return patchScanUploadSchema.parse({
    scannedAt: new Date().toISOString(),
    source: "manual",
    ok: true,
    osCaption: "Windows 11 Pro",
    osBuild: "10.0.26100.1000",
    rebootRequired: false,
    updates: [
      {
        updateId: "11111111-1111-1111-1111-111111111111",
        revisionNumber: 1,
        kbIds: ["KB5030001"],
        title: "Security update",
        categories: ["Security Updates", "Updates"],
        severity: "Critical",
        sizeBytes: 1024,
        rebootBehavior: "CanRequestReboot",
        isDriver: false,
        isDownloaded: false,
      },
    ],
    recentInstalled: [{ kbId: "KB5030000", installedOn: "2026-12-01" }],
  });
}

describe("protocol schemas", () => {
  it("accepts a signed-in job envelope", () => {
    const parsed = serverToAgentMessageSchema.parse({
      type: "job",
      protocolVersion: PROTOCOL_VERSION,
      job: {
        id: "job_1",
        tenantId: "tenant_1",
        deviceId: "device_1",
        kind: "command",
        engine: "auto",
        script: "Get-Process | Select-Object -First 1",
        timeoutSeconds: 120,
        createdAt: new Date().toISOString(),
      },
    });
    expect(parsed.type).toBe("job");
  });

  it("validates agent frames", () => {
    const exit = agentToServerMessageSchema.parse({
      type: "exit",
      jobId: "job_1",
      exitCode: 0,
      durationMs: 42,
      timedOut: false,
      output: "ok\n",
    });
    expect(exit.type).toBe("exit");

    expect(() =>
      agentToServerMessageSchema.parse({
        type: "ack",
        jobId: "job_1",
        phase: "finished",
        at: new Date().toISOString(),
      }),
    ).toThrow();

    const pong = agentToServerMessageSchema.parse({
      type: "pong",
      at: new Date().toISOString(),
    });
    expect(pong.type).toBe("pong");

    const updateStatus = agentToServerMessageSchema.parse({
      type: "agent_update_status",
      status: "failed",
      currentVersion: "0.15.0",
      latestVersion: "0.15.0",
      message: "download manifest: HTTP 503",
      checkedAt: new Date().toISOString(),
    });
    expect(updateStatus.type).toBe("agent_update_status");
    expect(() =>
      agentToServerMessageSchema.parse({
        type: "agent_update_status",
        status: "unknown",
        currentVersion: "0.15.0",
      }),
    ).toThrow();
  });

  it("defaults job outputTruncated to false for older payloads", () => {
    const job = jobViewSchema.parse({
      id: "job_1",
      tenantId: "tenant_1",
      deviceId: "device_1",
      kind: "command",
      engine: "auto",
      script: "Get-Date",
      status: "succeeded",
      timeoutSeconds: 120,
      exitCode: 0,
      output: "ok",
      error: null,
      engineUsed: "pwsh",
      createdBy: "user_1",
      createdAt: new Date().toISOString(),
      dispatchedAt: null,
      ackedAt: null,
      startedAt: null,
      completedAt: null,
      durationMs: 10,
    });
    expect(job.outputTruncated).toBe(false);
  });

  it("validates cancel frames and canceled exits", () => {
    const cancel = serverToAgentMessageSchema.parse({ type: "cancel", jobId: "job_1" });
    expect(cancel.type).toBe("cancel");
    const exit = agentToServerMessageSchema.parse({
      type: "exit",
      jobId: "job_1",
      exitCode: -1,
      durationMs: 1200,
      timedOut: false,
      canceled: true,
      output: "partial",
      error: "Command canceled by operator",
    });
    expect(exit.type).toBe("exit");
    if (exit.type === "exit") expect(exit.canceled).toBe(true);
    expect(jobStatusSchema.parse("cancelling")).toBe("cancelling");
    expect(jobStatusSchema.parse("cancelled")).toBe("cancelled");
    expect(isTerminalJobStatus("cancelled")).toBe(true);
    expect(isTerminalJobStatus("cancelling")).toBe(false);
  });

  it("validates on-demand remote session frames and agent status", () => {
    const start = serverToAgentMessageSchema.parse({
      type: "remote_session",
      session: {
        id: "rem_1",
        relayUrl: "wss://openrmm.example/agent/v1/remote/connect?session=rem_1",
        token: "rem_1.secret",
        expiresAt: "2026-12-17T12:30:00.000Z",
      },
    });
    expect(start.type).toBe("remote_session");
    const status = agentToServerMessageSchema.parse({
      type: "remote_session_status",
      sessionId: "rem_1",
      status: "failed",
      message: "No active session",
    });
    expect(status.type).toBe("remote_session_status");
  });

  it("validates device file transfer frames", () => {
    const listRequest = serverToAgentMessageSchema.parse({
      type: "file_list_request",
      requestId: "fl_1",
    });
    expect(listRequest.type).toBe("file_list_request");
    const listResponse = agentToServerMessageSchema.parse({
      type: "file_list_response",
      requestId: "fl_1",
      files: [{ name: "report.txt", sizeBytes: 12, modifiedAt: "2026-12-21T00:00:00Z" }],
    });
    expect(listResponse.type).toBe("file_list_response");
    const transfer = serverToAgentMessageSchema.parse({
      type: "file_transfer",
      transferId: "xfr_1",
      direction: "upload",
      fileName: "report.txt",
      sizeBytes: 12,
      sha256: "a".repeat(64),
    });
    expect(transfer.type).toBe("file_transfer");
    const status = agentToServerMessageSchema.parse({
      type: "file_transfer_status",
      transferId: "xfr_1",
      status: "succeeded",
      message: "Saved",
      sizeBytes: 12,
      sha256: "a".repeat(64),
    });
    expect(status.type).toBe("file_transfer_status");
    expect(() =>
      serverToAgentMessageSchema.parse({
        type: "file_transfer",
        transferId: "xfr_1",
        direction: "rename",
        fileName: "report.txt",
      }),
    ).toThrow();
    expect(() =>
      agentToServerMessageSchema.parse({
        type: "file_transfer_status",
        transferId: "xfr_1",
        status: "running",
        sha256: "not-a-hash",
      }),
    ).toThrow();
  });

  it("validates interactive terminal frames", () => {
    const open = serverToAgentMessageSchema.parse({
      type: "terminal_open",
      terminalId: "trm_1",
      engine: "auto",
    });
    expect(open.type).toBe("terminal_open");

    const input = serverToAgentMessageSchema.parse({
      type: "terminal_input",
      terminalId: "trm_1",
      data: "Get-Date\r\n",
    });
    expect(input.type).toBe("terminal_input");

    const opened = agentToServerMessageSchema.parse({
      type: "terminal_opened",
      terminalId: "trm_1",
      engine: "pwsh",
      version: "7.4.0",
      pid: 1234,
    });
    expect(opened.type).toBe("terminal_opened");

    const output = agentToServerMessageSchema.parse({
      type: "terminal_output",
      terminalId: "trm_1",
      seq: 1,
      stream: "stdout",
      data: "hello\r\n",
    });
    expect(output.type).toBe("terminal_output");

    const exit = agentToServerMessageSchema.parse({
      type: "terminal_exit",
      terminalId: "trm_1",
      exitCode: 0,
    });
    expect(exit.type).toBe("terminal_exit");

    const ping = terminalClientMessageSchema.parse({ type: "ping" });
    expect(ping.type).toBe("ping");
    const pong = terminalServerMessageSchema.parse({ type: "pong" });
    expect(pong.type).toBe("pong");
  });

  it("validates Windows patch frames and scan payloads", () => {
    const scan = serverToAgentMessageSchema.parse({ type: "patch_scan" });
    expect(scan.type).toBe("patch_scan");

    const install = serverToAgentMessageSchema.parse({
      type: "patch_install",
      operationId: "pat_1",
      updates: [{ updateId: "11111111-1111-1111-1111-111111111111", revisionNumber: 1 }],
      rebootMode: "if_required",
    });
    expect(install.type).toBe("patch_install");

    const status = agentToServerMessageSchema.parse({
      type: "patch_operation_status",
      operationId: "pat_1",
      status: "running",
      stage: "downloading",
      progress: 25,
      message: "Downloading updates",
    });
    expect(status.type).toBe("patch_operation_status");

    const upload = schemaPatchScanSample();
    expect(upload.updates[0]?.isDriver).toBe(false);
  });

  it("validates console events", () => {
    const event = gatewayEventSchema.parse({
      type: "job.output",
      jobId: "job_1",
      deviceId: "device_1",
      seq: 1,
      stream: "stdout",
      data: "hello\n",
    });
    expect(event.type).toBe("job.output");
  });

  it("validates software desired-state manifests", () => {
    const message = serverToAgentMessageSchema.parse({
      type: "software",
      apps: [
        {
          appId: "powershell7",
          name: "PowerShell 7",
          version: "7.7.1",
          downloadUrl: "https://example.test/PowerShell-7.7.1-win-x64.zip",
          installerType: "zip",
          executable: "pwsh.exe",
          sha256: "a".repeat(64),
        },
      ],
    });
    expect(message.type).toBe("software");
    if (message.type === "software") {
      expect(message.apps[0]?.installArgs).toBe("");
    }
  });

  it("validates monitoring policy pushes and edge telemetry payloads", () => {
    const policy = serverToAgentMessageSchema.parse({
      type: "monitoring_policy",
      policy: {
        revision: 2,
        cpuPercent: 85,
        memoryPercent: 90,
        streakSamples: 4,
        diskFreePercent: 12,
        diskFreeBytes: 4 * 1024 ** 3,
        collectSystemEvents: true,
        collectApplicationEvents: false,
        collectSecurityEvents: true,
        collectDefenderEvents: true,
        collectionIntervalSeconds: 60,
        rollupIntervalSeconds: 300,
      },
    });
    expect(policy.type).toBe("monitoring_policy");
    const withCheck = serverToAgentMessageSchema.parse({
      type: "monitoring_policy",
      policy: {
        revision: 3,
        cpuPercent: 90,
        memoryPercent: 95,
        streakSamples: 3,
        diskFreePercent: 10,
        diskFreeBytes: 5 * 1024 ** 3,
        collectSystemEvents: true,
        collectApplicationEvents: true,
        collectSecurityEvents: true,
        collectDefenderEvents: true,
        collectionIntervalSeconds: 60,
        rollupIntervalSeconds: 300,
        checks: [
          { id: "chk_1", name: "Spooler", kind: "service", target: "Spooler", expected: "running" },
        ],
      },
    });
    if (withCheck.type === "monitoring_policy") {
      expect(withCheck.policy.checks).toHaveLength(1);
      expect(withCheck.policy.checks[0]?.kind).toBe("service");
    }

    const telemetry = telemetryRequestSchema.parse({
      metrics: [
        {
          ts: "2026-12-17T12:00:00Z",
          cpuPercent: 95,
          memoryTotalBytes: 16,
          memoryAvailableBytes: 8,
          disks: [{ mount: "C:", totalBytes: 100, freeBytes: 2 }],
        },
      ],
      events: [],
      rollups: [
        {
          bucketStart: "2026-12-17T12:00:00Z",
          samples: 5,
          cpuAvg: 20,
          cpuMin: 10,
          cpuMax: 30,
          memoryUsedAvgPercent: 50,
          memoryUsedMaxPercent: 52,
          disks: [{ mount: "C:", totalBytes: 100, freeBytesMin: 40 }],
        },
      ],
      transitions: [
        {
          ts: "2026-12-17T12:00:00Z",
          ruleKey: "disk_low:C:",
          status: "open",
          detail: "C: is low",
          evidence: { metrics: [], events: [] },
        },
      ],
      policyRevision: 2,
    });
    expect(telemetry.policyRevision).toBe(2);
    expect(telemetry.rollups).toHaveLength(1);
    expect(telemetry.transitions[0]?.ruleKey).toBe("disk_low:C:");
  });

  it("validates software status frames and console events", () => {
    const status = agentToServerMessageSchema.parse({
      type: "software_status",
      appId: "chrome",
      targetVersion: "160.0.8195.45",
      phase: "installing",
      installedVersion: "159.0.8154.107",
      progress: 75,
    });
    expect(status.type).toBe("software_status");

    const event = gatewayEventSchema.parse({
      type: "software.update",
      software: {
        tenantId: "tenant_1",
        deviceId: "device_1",
        appId: "chrome",
        targetVersion: "160.0.8195.45",
        installedVersion: "159.0.8154.107",
        status: "installing",
        progress: 75,
        message: null,
        updatedAt: new Date().toISOString(),
      },
    });
    expect(event.type).toBe("software.update");
  });

  it("validates telemetry batches", () => {
    const parsed = telemetryRequestSchema.parse({
      metrics: [
        {
          ts: new Date().toISOString(),
          cpuPercent: 12.5,
          memoryTotalBytes: 16_000_000_000,
          memoryAvailableBytes: 8_000_000_000,
          disks: [{ mount: "C:", totalBytes: 500_000_000_000, freeBytes: 100_000_000_000 }],
        },
      ],
      events: [
        {
          ts: new Date().toISOString(),
          channel: "System",
          provider: "Microsoft-Windows-Kernel-Power",
          eventId: 41,
          level: 1,
          recordId: 1234,
        },
      ],
    });
    expect(parsed.metrics).toHaveLength(1);
    expect(parsed.events[0]?.eventId).toBe(41);
    expect(() => telemetryRequestSchema.parse({ metrics: [{ cpuPercent: 150 }] })).toThrow();
  });

  it("rejects empty commands and excessive timeouts", () => {
    expect(() =>
      runCommandInputSchema.parse({ deviceId: "device_1", script: "", engine: "auto" }),
    ).toThrow();
    expect(() =>
      runCommandInputSchema.parse({
        deviceId: "device_1",
        script: "Get-Date",
        timeoutSeconds: 5000,
      }),
    ).toThrow();
  });
});
