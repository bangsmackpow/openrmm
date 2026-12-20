import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight, CircleAlert, KeyRound, LoaderCircle, Mail } from "lucide-react";
import { useEffect, useState } from "react";
import { Brand } from "#/components/Brand";
import { ThemeToggle } from "#/components/ThemeToggle";
import { authClient } from "#/lib/auth-client";
import { friendlyError } from "#/lib/format";
import { getAuthEmailStatusFn } from "#/server/functions/security";

export const Route = createFileRoute("/forgot-password")({
  loader: () => getAuthEmailStatusFn(),
  component: ForgotPasswordPage,
});

function errorMessage(value: unknown): string {
  if (value && typeof value === "object" && "message" in value) {
    const message = (value as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  return friendlyError(value);
}

function ForgotPasswordPage() {
  const { configured } = Route.useLoaderData();
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => setHydrated(true), []);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    if (!configured) {
      setError("Password reset email is not configured on this deployment. Ask your workspace administrator to reset it or configure email delivery.");
      return;
    }
    setBusy(true);
    try {
      const result = await authClient.requestPasswordReset({
        email: email.trim(),
        redirectTo: `${window.location.origin}/reset-password`,
      });
      if (result.error) {
        setError(errorMessage(result.error));
        return;
      }
      setNotice(
        "If an account exists for that address, a password reset link is on its way. The link expires in 1 hour.",
      );
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="grid min-h-screen place-items-center px-5 py-12">
      <ThemeToggle compact className="btn btn-sm btn-icon fixed right-4 top-4 z-30" />
      <div className="w-full max-w-[440px]">
        <div className="mb-8 flex justify-center">
          <Brand />
        </div>
        <div className="panel p-7 sm:p-8">
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Account recovery</p>
          <h1 className="mt-2 text-[24px] font-semibold leading-tight tracking-tight text-mist-100">
            Reset your password
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-mist-500">
            Enter the email address for your console account. We&apos;ll send a one-time reset link.
          </p>

          {!configured && (
            <div
              role="alert"
              className="mt-4 flex items-start gap-2.5 rounded-lg border border-amber-400/25 bg-amber-400/[0.06] px-3.5 py-3 text-xs leading-relaxed text-amber-100"
            >
              <CircleAlert className="mt-0.5 h-4 w-4 flex-none" />
              <span>
                Email delivery is not configured on this deployment, so reset links cannot be sent. Set{" "}
                <span className="font-mono">AUTH_EMAIL_FROM</span> (or{" "}
                <span className="font-mono">ALERT_EMAIL_FROM</span>) and the Cloudflare{" "}
                <span className="font-mono">EMAIL</span> binding, or ask a workspace owner for help.
              </span>
            </div>
          )}

          <form onSubmit={handleSubmit} method="post" className="mt-6 space-y-4">
            <div>
              <label htmlFor="forgot-email" className="label">
                Email
              </label>
              <div className="relative">
                <Mail className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-mist-500" />
                <input
                  id="forgot-email"
                  name="email"
                  type="email"
                  autoComplete="email"
                  required
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  className="input pl-10"
                  placeholder="you@company.com"
                />
              </div>
            </div>

            {error && (
              <div
                role="alert"
                className="flex items-start gap-2.5 rounded-xl border border-red-400/25 bg-red-400/10 px-3.5 py-3 text-sm text-red-200"
              >
                <CircleAlert className="mt-0.5 h-4 w-4 flex-none" />
                <span>{error}</span>
              </div>
            )}
            {notice && (
              <div
                role="status"
                className="flex items-start gap-2.5 rounded-xl border border-emerald-400/20 bg-emerald-400/[0.06] px-3.5 py-3 text-sm text-emerald-100"
              >
                <KeyRound className="mt-0.5 h-4 w-4 flex-none" />
                <span>{notice}</span>
              </div>
            )}

            <button type="submit" disabled={!hydrated || busy || !configured} className="btn btn-primary w-full py-2.5">
              {busy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <ArrowRight className="h-4 w-4" />}
              {busy ? "Sending reset link…" : "Send reset link"}
            </button>
          </form>

          <button
            type="button"
            onClick={() => void navigate({ to: "/login" })}
            className="mt-5 inline-flex items-center gap-1.5 text-xs text-mist-400 hover:text-mist-200"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> Back to sign in
          </button>
        </div>
      </div>
    </main>
  );
}
