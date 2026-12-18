import { describe, expect, it, vi } from "vitest";
import {
  authEmailConfigured,
  sendPasswordResetEmail,
  sendWorkspaceInvitationEmail,
} from "./email";

describe("transactional auth email", () => {
  it("reports unconfigured state without throwing", async () => {
    expect(authEmailConfigured({} as Env)).toBe(false);
    const env = { EMAIL: { send: vi.fn() } } as unknown as Env;
    const result = await sendWorkspaceInvitationEmail(env, {
      to: "tech@example.test",
      workspaceName: "Demo",
      role: "member",
      inviterName: "Admin",
      url: "https://console.example.test/accept-invitation?id=inv_1",
    });
    expect(result.sent).toBe(false);
    expect(result.error).toMatch(/not configured/);
  });

  it("sends reset and invitation emails through the EMAIL binding", async () => {
    const send = vi.fn(async () => ({ messageId: "msg_1" }));
    const env = {
      EMAIL: { send },
      AUTH_EMAIL_FROM: "OpenRMM <no-reply@example.test>",
      BETTER_AUTH_URL: "https://console.example.test",
    } as unknown as Env;
    expect(authEmailConfigured(env)).toBe(true);
    await sendPasswordResetEmail(env, {
      to: "user@example.test",
      name: "User",
      url: "https://console.example.test/api/auth/reset-password/token?callbackURL=x",
    });
    const invite = await sendWorkspaceInvitationEmail(env, {
      to: "tech@example.test",
      workspaceName: "Erickson | Sederstrom",
      role: "admin",
      inviterName: "Curtis",
      url: "https://console.example.test/accept-invitation?id=inv_2",
    });
    expect(invite).toEqual({ sent: true, id: "msg_1" });
    expect(send).toHaveBeenCalledTimes(2);
    const resetMessage = (send.mock.calls[0] as unknown as [Record<string, unknown>])[0]!;
    expect(String(resetMessage.subject)).toContain("Reset");
    expect(String(resetMessage.text)).toContain("reset-password");
    const inviteMessage = (send.mock.calls[1] as unknown as [Record<string, unknown>])[0]!;
    expect(String(inviteMessage.subject)).toContain("Erickson | Sederstrom");
    expect(String(inviteMessage.text)).toContain("Admin");
    expect(String(inviteMessage.html)).toContain("accept-invitation?id=inv_2");
  });
});
