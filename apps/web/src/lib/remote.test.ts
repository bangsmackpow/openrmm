import { describe, expect, it } from "vitest";
import {
  REMOTE_STARTUP_TIMEOUT_MS,
  remoteFailureHint,
  remoteSessionSweepReason,
  viewerTicketTtlSeconds,
  VIEWER_TICKET_MAX_SECONDS,
} from "./remote";

describe("viewerTicketTtlSeconds", () => {
  it("caps tickets at five minutes and never returns a non-positive ttl", () => {
    const now = Date.parse("2026-12-20T00:00:00.000Z");
    expect(viewerTicketTtlSeconds(now + 30 * 60_000, now)).toBe(VIEWER_TICKET_MAX_SECONDS);
    expect(viewerTicketTtlSeconds(now + 42_000, now)).toBe(42);
    expect(viewerTicketTtlSeconds(now, now)).toBe(1);
    expect(viewerTicketTtlSeconds(now - 1000, now)).toBe(1);
  });
});

describe("remoteSessionSweepReason", () => {
  const now = Date.parse("2026-12-20T01:00:00.000Z");
  const fresh = new Date(now - 60_000).toISOString();
  const old = new Date(now - REMOTE_STARTUP_TIMEOUT_MS - 1000).toISOString();
  const future = new Date(now + 10 * 60_000).toISOString();
  const past = new Date(now - 1000).toISOString();

  it("expires active rows once expires_at has passed", () => {
    expect(remoteSessionSweepReason({ status: "active", created_at: fresh, expires_at: past }, now)).toBe("expired");
    expect(remoteSessionSweepReason({ status: "requested", created_at: old, expires_at: past }, now)).toBe("expired");
  });

  it("fails stalled requested/starting rows after the startup window", () => {
    expect(remoteSessionSweepReason({ status: "requested", created_at: old, expires_at: future }, now)).toBe(
      "startup_timeout",
    );
    expect(remoteSessionSweepReason({ status: "starting", created_at: old, expires_at: future }, now)).toBe(
      "startup_timeout",
    );
    expect(remoteSessionSweepReason({ status: "requested", created_at: fresh, expires_at: future }, now)).toBeNull();
  });

  it("returns actionable hints for Linux and macOS remote failures", () => {
    expect(remoteFailureHint("Wayland sessions are not supported yet by GoVNC")).toContain("X11/Xorg");
    expect(remoteFailureHint("Screen Recording permission is not granted")).toContain("Accessibility");
    expect(remoteFailureHint("install xclip or xsel")).toContain("xclip or xsel");
    expect(remoteFailureHint("no logged-in macOS console user")).toContain("Mac desktop");
    expect(remoteFailureHint("no active X11 graphical session")).toContain("X11/Xorg");
    expect(remoteFailureHint("Some unrelated failure")).toBeNull();
    expect(remoteFailureHint(null)).toBeNull();
  });

  it("ignores terminal rows and active running/connected sessions", () => {
    for (const status of ["ended", "expired", "failed"]) {
      expect(remoteSessionSweepReason({ status, created_at: old, expires_at: past }, now)).toBeNull();
    }
    expect(remoteSessionSweepReason({ status: "active", created_at: old, expires_at: future }, now)).toBeNull();
  });
});
