import { createFileRoute, useRouter } from "@tanstack/react-router";
import {
  BadgeCheck,
  Check,
  CircleAlert,
  Copy,
  KeyRound,
  LoaderCircle,
  Lock,
  LogOut,
  MailCheck,
  MonitorSmartphone,
  QrCode,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
} from "lucide-react";
import QRCode from "qrcode";
import { useEffect, useState } from "react";
import { authClient } from "#/lib/auth-client";
import { friendlyError, formatDateTime, formatRelativeTime } from "#/lib/format";
import {
  getSecurityOverviewFn,
  revokeOtherSessionsFn,
  type SecurityOverview,
} from "#/server/functions/security";

export const Route = createFileRoute("/_app/security")({
  loader: () => getSecurityOverviewFn(),
  component: SecurityPage,
});

function resultError(error: unknown, fallback: string): string {
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  return fallback;
}

function formatSecret(totpURI: string): string {
  try {
    const secret = new URL(totpURI).searchParams.get("secret") ?? "";
    return secret.replace(/(.{4})/g, "$1 ").trim();
  } catch {
    return "";
  }
}

function SecurityPage() {
  const initial = Route.useLoaderData();
  const router = useRouter();
  const [data, setData] = useState<SecurityOverview>(initial);
  const [hydrated, setHydrated] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const [verifyEmailBusy, setVerifyEmailBusy] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  const [twoFactorPassword, setTwoFactorPassword] = useState("");
  const [enrollment, setEnrollment] = useState<{
    totpURI: string;
    backupCodes: string[];
    qrDataUrl: string;
  } | null>(null);
  const [verifyCode, setVerifyCode] = useState("");
  const [recentBackupCodes, setRecentBackupCodes] = useState<string[]>([]);

  useEffect(() => {
    setHydrated(true);
  }, []);

  async function refresh() {
    setRefreshing(true);
    try {
      const next = await getSecurityOverviewFn();
      setData(next);
      await router.invalidate();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setRefreshing(false);
    }
  }

  async function copy(text: string, key: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      window.setTimeout(() => setCopied((current) => (current === key ? null : current)), 1800);
    } catch {
      setError("Could not copy to clipboard. Select the text and copy manually.");
    }
  }

  async function handleRevokeOtherSessions() {
    if (busy) return;
    const otherCount = data.sessions.filter((session) => !session.current).length;
    if (otherCount === 0) return;
    if (!window.confirm(`Sign out ${otherCount} other active session(s)? This browser stays signed in.`)) return;
    setBusy("revoke-sessions");
    setError(null);
    setNotice(null);
    try {
      const result = await revokeOtherSessionsFn();
      setData(result.overview);
      setNotice(`${result.revoked} other active session(s) were signed out.`);
      await router.invalidate();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  async function handleSendVerification() {
    setVerifyEmailBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await authClient.sendVerificationEmail({
        email: data.email,
        callbackURL: `${window.location.origin}/security`,
      });
      if (result.error) {
        setError(resultError(result.error, "Could not send the verification email."));
        return;
      }
      setNotice(`Verification email sent to ${data.email}. Open the link in that message to verify this address.`);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setVerifyEmailBusy(false);
    }
  }

  async function handleChangePassword(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    setNotice(null);
    if (newPassword.length < 12) {
      setError("Use a new password of at least 12 characters.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("New passwords do not match.");
      return;
    }
    setBusy("password");
    try {
      const result = await authClient.changePassword({
        currentPassword,
        newPassword,
        revokeOtherSessions: true,
      });
      if (result.error) {
        setError(resultError(result.error, "Could not change the password."));
        return;
      }
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setNotice("Password changed. Other sessions were signed out.");
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  async function handleStartTwoFactor(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    setNotice(null);
    setBusy("2fa-start");
    try {
      const result = await authClient.twoFactor.enable({ password: twoFactorPassword });
      if (result.error || !result.data) {
        setError(resultError(result.error, "Could not start authenticator setup."));
        return;
      }
      if (result.data.method !== "totp") {
        setError("The server did not return authenticator-app setup details.");
        return;
      }
      const qrDataUrl = await QRCode.toDataURL(result.data.totpURI, {
        margin: 1,
        width: 220,
        color: { dark: "#0b1220", light: "#ffffff" },
      });
      setEnrollment({
        totpURI: result.data.totpURI,
        backupCodes: result.data.backupCodes,
        qrDataUrl,
      });
      setVerifyCode("");
      setTwoFactorPassword("");
      setRecentBackupCodes([]);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  async function handleVerifyEnrollment(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    setNotice(null);
    if (!/^\d{6}$/.test(verifyCode.trim())) {
      setError("Enter the 6-digit code from your authenticator app.");
      return;
    }
    setBusy("2fa-verify");
    try {
      const result = await authClient.twoFactor.verifyTotp({ code: verifyCode.trim() });
      if (result.error) {
        setError(resultError(result.error, "That code was not accepted. Check the time on your device and try again."));
        return;
      }
      setNotice(
        "Authenticator-app 2FA is enabled. Store the backup codes below somewhere safe; they are only shown until you leave this page.",
      );
      setRecentBackupCodes(enrollment?.backupCodes ?? []);
      setEnrollment(null);
      await refresh();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  async function handleDisableTwoFactor(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    setNotice(null);
    setBusy("2fa-disable");
    try {
      const result = await authClient.twoFactor.disable({ password: twoFactorPassword });
      if (result.error) {
        setError(resultError(result.error, "Could not disable two-factor authentication."));
        return;
      }
      setTwoFactorPassword("");
      setEnrollment(null);
      setRecentBackupCodes([]);
      setNotice("Two-factor authentication was disabled for this account.");
      await refresh();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="fade-in space-y-5" data-hydrated={hydrated}>
      <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Account</p>
          <h1 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">
            Account security
          </h1>
          <p className="mt-1.5 text-sm text-mist-500">
            Manage authenticator-app 2FA, email verification, and your password for{" "}
            <span className="text-mist-300">{data.email}</span>.
          </p>
        </div>
        <button type="button" onClick={() => void refresh()} disabled={refreshing} className="btn btn-sm">
          {refreshing ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          Refresh
        </button>
      </header>

      {error && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-red-400/25 bg-red-400/10 px-4 py-3 text-sm text-red-200"
        >
          <CircleAlert className="mt-0.5 h-4 w-4 flex-none" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div
          role="status"
          className="flex items-start gap-2.5 rounded-xl border border-emerald-400/20 bg-emerald-400/[0.06] px-4 py-3 text-sm text-emerald-100"
        >
          <Check className="mt-0.5 h-4 w-4 flex-none" />
          <span>{notice}</span>
        </div>
      )}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <section className="panel overflow-hidden">
          <div className="flex items-center justify-between gap-3 border-b border-white/[0.06] px-4 py-3.5">
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-mist-500" />
              <div>
                <h2 className="text-sm font-semibold text-mist-100">Authenticator-app 2FA</h2>
                <p className="mt-0.5 text-xs text-mist-500">
                  Time-based codes from any standard authenticator app, plus one-time backup codes.
                </p>
              </div>
            </div>
            <span className={`badge ${data.twoFactorEnabled ? "badge-ok" : "badge-warn"}`}>
              {data.twoFactorEnabled ? (
                <>
                  <ShieldCheck className="h-3.5 w-3.5" /> Enabled
                </>
              ) : (
                <>
                  <ShieldOff className="h-3.5 w-3.5" /> Off
                </>
              )}
            </span>
          </div>

          <div className="space-y-4 p-4">
            {enrollment ? (
              <>
                <div className="grid gap-4 sm:grid-cols-[220px_minmax(0,1fr)]">
                  <div className="rounded-lg border border-white/[0.08] bg-white p-2">
                    <img
                      src={enrollment.qrDataUrl}
                      alt="QR code for authenticator app enrollment"
                      className="block h-auto w-full"
                      width={220}
                      height={220}
                    />
                  </div>
                  <div className="min-w-0 space-y-3">
                    <div>
                      <p className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-[0.14em] text-mist-500">
                        <QrCode className="h-3.5 w-3.5" /> Scan or enter manually
                      </p>
                      <p className="mt-1.5 text-xs leading-relaxed text-mist-400">
                        Scan the QR code with your authenticator app, or enter this setup key:
                      </p>
                      <div className="mt-2 flex items-center gap-2">
                        <code className="min-w-0 flex-1 break-all rounded-md border border-white/[0.08] bg-black/30 px-2.5 py-2 font-mono text-[11.5px] text-mist-200">
                          {formatSecret(enrollment.totpURI)}
                        </code>
                        <button
                          type="button"
                          className="btn btn-sm btn-icon"
                          onClick={() => void copy(formatSecret(enrollment.totpURI).replace(/\s+/g, ""), "secret")}
                          title="Copy setup key"
                          aria-label="Copy setup key"
                        >
                          {copied === "secret" ? (
                            <Check className="h-3.5 w-3.5 text-emerald-300" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                    </div>

                    <form onSubmit={handleVerifyEnrollment} className="space-y-2">
                      <label htmlFor="verify-code" className="label">
                        Enter the 6-digit code to finish enabling
                      </label>
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          id="verify-code"
                          inputMode="numeric"
                          autoComplete="one-time-code"
                          maxLength={6}
                          value={verifyCode}
                          onChange={(event) => setVerifyCode(event.target.value.replace(/\D/g, ""))}
                          className="input w-36 font-mono tracking-[0.18em]"
                          placeholder="123456"
                        />
                        <button type="submit" disabled={busy !== null} className="btn btn-primary btn-sm">
                          {busy === "2fa-verify" ? (
                            <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <BadgeCheck className="h-3.5 w-3.5" />
                          )}
                          Verify &amp; enable
                        </button>
                      </div>
                    </form>
                  </div>
                </div>

                <div className="rounded-lg border border-amber-400/25 bg-amber-400/[0.06] p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-xs font-semibold text-amber-100">Save your backup codes now</p>
                      <p className="mt-0.5 text-[11.5px] leading-relaxed text-amber-200/80">
                        Each code works once if you lose your authenticator. They are only shown during setup.
                      </p>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void copy(enrollment.backupCodes.join("\n"), "backup-codes")}
                    >
                      {copied === "backup-codes" ? (
                        <Check className="h-3.5 w-3.5 text-emerald-300" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      {copied === "backup-codes" ? "Copied" : "Copy codes"}
                    </button>
                  </div>
                  <div className="mt-3 grid grid-cols-2 gap-1.5 font-mono text-[12px] text-mist-100 sm:grid-cols-3">
                    {enrollment.backupCodes.map((backupCode) => (
                      <code key={backupCode} className="rounded border border-white/[0.07] bg-black/25 px-2 py-1.5">
                        {backupCode}
                      </code>
                    ))}
                  </div>
                </div>
              </>
            ) : data.twoFactorEnabled ? (
              <>
                <p className="text-xs leading-relaxed text-mist-400">
                  Sign-in requires your password plus a code from your authenticator app or a backup code. If you have
                  your saved backup codes, keep them offline.
                </p>
                {recentBackupCodes.length > 0 && (
                  <div className="rounded-lg border border-amber-400/25 bg-amber-400/[0.06] p-3">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <p className="text-xs font-semibold text-amber-100">Save your backup codes now</p>
                        <p className="mt-0.5 text-[11.5px] leading-relaxed text-amber-200/80">
                          Each code works once if you lose your authenticator. They are only shown until you leave
                          this page.
                        </p>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void copy(recentBackupCodes.join("\n"), "recent-backup-codes")}
                      >
                        {copied === "recent-backup-codes" ? (
                          <Check className="h-3.5 w-3.5 text-emerald-300" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                        {copied === "recent-backup-codes" ? "Copied" : "Copy codes"}
                      </button>
                    </div>
                    <div className="mt-3 grid grid-cols-2 gap-1.5 font-mono text-[12px] text-mist-100 sm:grid-cols-3">
                      {recentBackupCodes.map((backupCode) => (
                        <code key={backupCode} className="rounded border border-white/[0.07] bg-black/25 px-2 py-1.5">
                          {backupCode}
                        </code>
                      ))}
                    </div>
                  </div>
                )}
                <form onSubmit={handleDisableTwoFactor} className="space-y-2">
                  <label htmlFor="disable-2fa-password" className="label">
                    Current password to disable 2FA
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative min-w-[220px] flex-1">
                      <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-mist-500" />
                      <input
                        id="disable-2fa-password"
                        type="password"
                        autoComplete="current-password"
                        required
                        value={twoFactorPassword}
                        onChange={(event) => setTwoFactorPassword(event.target.value)}
                        className="input pl-10"
                        placeholder="Current password"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={busy !== null || twoFactorPassword.length === 0}
                      className="btn btn-sm text-red-200"
                    >
                      {busy === "2fa-disable" ? (
                        <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <ShieldOff className="h-3.5 w-3.5" />
                      )}
                      Disable 2FA
                    </button>
                  </div>
                </form>
              </>
            ) : (
              <form onSubmit={handleStartTwoFactor} className="space-y-3">
                <p className="text-xs leading-relaxed text-mist-400">
                  Protect your account from stolen passwords. You&apos;ll scan a QR code with an authenticator app
                  (Microsoft Authenticator, Google Authenticator, 1Password, etc.), confirm one code, and save the
                  backup codes shown.
                </p>
                <div>
                  <label htmlFor="enable-2fa-password" className="label">
                    Current password
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative min-w-[220px] flex-1">
                      <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-mist-500" />
                      <input
                        id="enable-2fa-password"
                        type="password"
                        autoComplete="current-password"
                        required
                        value={twoFactorPassword}
                        onChange={(event) => setTwoFactorPassword(event.target.value)}
                        className="input pl-10"
                        placeholder="Current password"
                      />
                    </div>
                    <button type="submit" disabled={busy !== null} className="btn btn-primary btn-sm">
                      {busy === "2fa-start" ? (
                        <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <QrCode className="h-3.5 w-3.5" />
                      )}
                      Set up authenticator
                    </button>
                  </div>
                </div>
              </form>
            )}
          </div>
        </section>

        <div className="space-y-4">
          <section className="panel overflow-hidden" data-testid="security-sessions">
            <div className="flex items-center justify-between gap-3 border-b border-white/[0.06] px-4 py-3.5">
              <div className="flex items-center gap-2">
                <MonitorSmartphone className="h-4 w-4 text-mist-500" />
                <div>
                  <h2 className="text-sm font-semibold text-mist-100">Active sessions</h2>
                  <p className="mt-0.5 text-xs text-mist-500">
                    Signed-in browsers for this account. Revocation is immediate.
                  </p>
                </div>
              </div>
              <span className="badge badge-run">{data.sessions.length} active</span>
            </div>
            <div className="space-y-3 p-4">
              {data.sessions.length === 0 ? (
                <p className="text-xs text-mist-500">No active sessions were found for this account.</p>
              ) : (
                <ul className="divide-y divide-white/[0.05] rounded-lg border border-white/[0.06]">
                  {data.sessions.map((session) => (
                    <li key={session.id} className="flex flex-wrap items-start justify-between gap-2 px-3 py-2.5 text-xs">
                      <div className="min-w-0 flex-1">
                        <p className="flex flex-wrap items-center gap-1.5 font-medium text-mist-200">
                          {session.ipAddress || "Unknown IP"}
                          {session.current && <span className="badge badge-ok px-1.5 py-0 text-[9px]">This session</span>}
                        </p>
                        <p className="mt-0.5 truncate font-mono text-[10.5px] text-mist-500" title={session.userAgent ?? undefined}>
                          {session.userAgent || "Unknown client"}
                        </p>
                        <p className="mt-0.5 text-[10.5px] text-mist-500" suppressHydrationWarning>
                          Last active {formatRelativeTime(session.updatedAt)} · created {formatDateTime(session.createdAt)}
                        </p>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[11px] text-mist-500">
                  Password changes also revoke other browsers. Admin removal signs out all member sessions.
                </p>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void handleRevokeOtherSessions()}
                  disabled={busy !== null || data.sessions.filter((session) => !session.current).length === 0}
                  data-testid="security-revoke-others"
                >
                  {busy === "revoke-sessions" ? (
                    <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <LogOut className="h-3.5 w-3.5" />
                  )}
                  Sign out other sessions
                </button>
              </div>
            </div>
          </section>

          <section className="panel overflow-hidden">
            <div className="flex items-center justify-between gap-3 border-b border-white/[0.06] px-4 py-3.5">
              <div className="flex items-center gap-2">
                <MailCheck className="h-4 w-4 text-mist-500" />
                <div>
                  <h2 className="text-sm font-semibold text-mist-100">Email address</h2>
                  <p className="mt-0.5 text-xs text-mist-500">{data.email}</p>
                </div>
              </div>
              <span className={`badge ${data.emailVerified ? "badge-ok" : "badge-warn"}`}>
                {data.emailVerified ? "Verified" : "Unverified"}
              </span>
            </div>
            <div className="space-y-3 p-4">
              {data.emailVerified ? (
                <p className="text-xs leading-relaxed text-mist-400">
                  This address is verified for password reset and account notices.
                </p>
              ) : (
                <>
                  <p className="text-xs leading-relaxed text-mist-400">
                    Verify this address so password-reset links and security notices can be trusted. New signups are
                    invite-only, but verification also confirms mailbox ownership.
                  </p>
                  {!data.emailConfigured && (
                    <p className="rounded-lg border border-amber-400/20 bg-amber-400/[0.05] px-3 py-2 text-[11.5px] leading-relaxed text-amber-200/90">
                      Auth email delivery is not configured on this deployment. Set{" "}
                      <span className="font-mono">AUTH_EMAIL_FROM</span> (or{" "}
                      <span className="font-mono">ALERT_EMAIL_FROM</span>) with the Cloudflare Email binding{" "}
                      <span className="font-mono">EMAIL</span> to send verification and password-reset messages.
                    </p>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleSendVerification()}
                    disabled={verifyEmailBusy || !data.emailConfigured}
                    className="btn btn-sm"
                  >
                    {verifyEmailBusy ? (
                      <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <MailCheck className="h-3.5 w-3.5" />
                    )}
                    Send verification email
                  </button>
                </>
              )}
            </div>
          </section>

          <section className="panel overflow-hidden">
            <div className="flex items-center gap-2 border-b border-white/[0.06] px-4 py-3.5">
              <Lock className="h-4 w-4 text-mist-500" />
              <div>
                <h2 className="text-sm font-semibold text-mist-100">Change password</h2>
                <p className="mt-0.5 text-xs text-mist-500">
                  Minimum 12 characters; other sessions are revoked.
                </p>
              </div>
            </div>
            <form onSubmit={handleChangePassword} className="space-y-3 p-4">
              <div>
                <label htmlFor="current-password" className="label">
                  Current password
                </label>
                <input
                  id="current-password"
                  type="password"
                  autoComplete="current-password"
                  required
                  value={currentPassword}
                  onChange={(event) => setCurrentPassword(event.target.value)}
                  className="input"
                />
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="new-password" className="label">
                    New password
                  </label>
                  <input
                    id="new-password"
                    type="password"
                    autoComplete="new-password"
                    required
                    minLength={12}
                    value={newPassword}
                    onChange={(event) => setNewPassword(event.target.value)}
                    className="input"
                  />
                </div>
                <div>
                  <label htmlFor="confirm-new-password" className="label">
                    Confirm new password
                  </label>
                  <input
                    id="confirm-new-password"
                    type="password"
                    autoComplete="new-password"
                    required
                    minLength={12}
                    value={confirmPassword}
                    onChange={(event) => setConfirmPassword(event.target.value)}
                    className="input"
                  />
                </div>
              </div>
              <button type="submit" disabled={busy !== null} className="btn btn-primary btn-sm">
                {busy === "password" ? (
                  <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Lock className="h-3.5 w-3.5" />
                )}
                Update password
              </button>
            </form>
          </section>
        </div>
      </div>
    </div>
  );
}
