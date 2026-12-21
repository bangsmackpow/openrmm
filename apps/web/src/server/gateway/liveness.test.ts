import { describe, expect, it } from "vitest";
import {
  agentLivenessOverdue,
  AGENT_LIVENESS_MIN_VERSION,
  AGENT_PONG_TIMEOUT_MS,
  supportsAppLiveness,
} from "./liveness";

describe("agent control-channel liveness", () => {
  it("only enables application ping/pong from 0.15.0 onward", () => {
    expect(AGENT_LIVENESS_MIN_VERSION).toBe("0.15.0");
    expect(supportsAppLiveness(undefined)).toBe(false);
    expect(supportsAppLiveness("0.10.3")).toBe(false);
    expect(supportsAppLiveness("0.14.9")).toBe(false);
    expect(supportsAppLiveness("0.15.0")).toBe(true);
    expect(supportsAppLiveness("0.16.1")).toBe(true);
  });

  it("flags an unanswered ping as overdue after the timeout", () => {
    const pinged = new Date(1_000_000).toISOString();
    const base = { agentVersion: "0.15.0", lastPingAt: pinged };
    expect(agentLivenessOverdue(base, 1_000_000 + AGENT_PONG_TIMEOUT_MS - 1)).toBe(false);
    expect(agentLivenessOverdue(base, 1_000_000 + AGENT_PONG_TIMEOUT_MS)).toBe(true);
    expect(
      agentLivenessOverdue({ ...base, lastPongAt: new Date(1_000_500).toISOString() }, 1_000_000 + AGENT_PONG_TIMEOUT_MS),
    ).toBe(false);
  });

  it("never judges legacy agents overdue", () => {
    const pinged = new Date(0).toISOString();
    expect(agentLivenessOverdue({ agentVersion: "0.10.3", lastPingAt: pinged }, Date.now())).toBe(false);
    expect(agentLivenessOverdue({ agentVersion: "0.15.0" }, Date.now())).toBe(false);
  });
});
