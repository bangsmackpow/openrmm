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
