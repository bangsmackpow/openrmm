import { compareVersions } from "#/lib/version";

export const AGENT_LIVENESS_MIN_VERSION = "0.15.0";
export const AGENT_LIVENESS_INTERVAL_MS = 30_000;
export const AGENT_PONG_TIMEOUT_MS = 65_000;
export const AGENT_LAST_SEEN_WRITE_INTERVAL_MS = 5 * 60 * 1000;
export const TERMINAL_OPEN_TIMEOUT_MS = 25_000;
export const TERMINAL_HEARTBEAT_TIMEOUT_MS = 70_000;

export interface AgentLivenessState {
  agentVersion?: string;
  lastPingAt?: string;
  lastPongAt?: string;
}

/** Application-level ping/pong was added in agent 0.15.0. Older agents ignore
 * the ping frame harmlessly, but cannot be used to judge liveness yet. */
export function supportsAppLiveness(agentVersion: string | undefined): boolean {
  return Boolean(agentVersion) && compareVersions(agentVersion ?? "", AGENT_LIVENESS_MIN_VERSION) >= 0;
}

export function agentLivenessOverdue(att: AgentLivenessState, nowMs: number): boolean {
  if (!supportsAppLiveness(att.agentVersion) || !att.lastPingAt) return false;
  if (att.lastPongAt && att.lastPongAt >= att.lastPingAt) return false;
  const pingedMs = Date.parse(att.lastPingAt);
  return Number.isFinite(pingedMs) && nowMs - pingedMs >= AGENT_PONG_TIMEOUT_MS;
}
