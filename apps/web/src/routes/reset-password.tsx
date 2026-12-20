import { Link, createFileRoute } from "@tanstack/react-router";
import { ArrowRight, Check, CircleAlert, LoaderCircle, Lock } from "lucide-react";
import { useEffect, useState } from "react";
import { Brand } from "#/components/Brand";
import { ThemeToggle } from "#/components/ThemeToggle";
import { authClient } from "#/lib/auth-client";
import { friendlyError } from "#/lib/format";

export const Route = createFileRoute("/reset-password")({
  validateSearch: (search: Record<string, unknown>): { token?: string } => ({
    token: typeof search.token === "string" && search.token.trim() ? search.token.trim() : undefined,
  }),
  component: ResetPasswordPage,
});

function errorMessage(value: unknown): string {
  if (value && typeof value === "object" && "message" in value) {
    const message = (value as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  return friendlyError(value);
}

function ResetPasswordPage() {
  const { token } = Route.useSearch();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => setHydrated(true), []);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    if (!token) {
      setError("This reset link is missing its token. Request a new link from the forgot-password page.");
      return;
    }
    if (password.length < 12) {
      setError("Use a password of at least 12 characters.");
      return;
    }
    if (password !== confirm) {
      setError("Passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      const result = await authClient.resetPassword({ newPassword: password, token });
      if (result.error) {
        setError(errorMessage(result.error));
        return;
      }
      setDone(true);
      setPassword("");
      setConfirm("");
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
            Choose a new password
          </h1>
          {done ? (
            <>
              <div
                role="status"
                className="mt-5 flex items-start gap-2.5 rounded-xl border border-emerald-400/20 bg-emerald-400/[0.06] px-3.5 py-3 text-sm text-emerald-100"
              >
                <Check className="mt-0.5 h-4 w-4 flex-none" />
                <span>Your password was updated. Existing sessions were signed out for safety.</span>
              </div>
              <Link to="/login" className="btn btn-primary mt-5 w-full py-2.5 no-underline">
                Sign in with the new password <ArrowRight className="h-4 w-4" />
              </Link>
            </>
          ) : (
            <>
              <p className="mt-2 text-sm leading-relaxed text-mist-500">
                Use at least 12 characters. Other sessions will be revoked after the reset.
              </p>
              <form onSubmit={handleSubmit} method="post" className="mt-6 space-y-4">
                <div>
                  <label htmlFor="reset-password" className="label">
                    New password
                  </label>
                  <div className="relative">
                    <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-mist-500" />
                    <input
                      id="reset-password"
                      name="new-password"
                      type="password"
                      autoComplete="new-password"
                      required
                      minLength={12}
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      className="input pl-10"
                      placeholder="At least 12 characters"
                    />
                  </div>
                </div>
                <div>
                  <label htmlFor="reset-confirm" className="label">
                    Confirm password
                  </label>
                  <div className="relative">
                    <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-mist-500" />
                    <input
                      id="reset-confirm"
                      name="confirm-password"
                      type="password"
                      autoComplete="new-password"
                      required
                      value={confirm}
                      onChange={(event) => setConfirm(event.target.value)}
                      className="input pl-10"
                      placeholder="Repeat the new password"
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

                <button type="submit" disabled={!hydrated || busy} className="btn btn-primary w-full py-2.5">
                  {busy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <ArrowRight className="h-4 w-4" />}
                  {busy ? "Updating password…" : "Update password"}
                </button>
              </form>
              {!token && (
                <p className="mt-4 text-xs leading-relaxed text-amber-200/90">
                  Open the reset link from your email to fill in a valid token, or{" "}
                  <Link to="/forgot-password" className="text-brand-300 underline">
                    request a new one
                  </Link>
                  .
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </main>
  );
}
