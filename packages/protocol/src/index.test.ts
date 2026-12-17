import { describe, expect, it } from "vitest";
import {
  agentToServerMessageSchema,
  gatewayEventSchema,
  PROTOCOL_VERSION,
  runCommandInputSchema,
  serverToAgentMessageSchema,
} from "./index";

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
