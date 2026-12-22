import { Link, createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import {
  ArrowLeft,
  ArrowRight,
  CircleAlert,
  KeyRound,
  LoaderCircle,
  Lock,
  Mail,
  PackageCheck,
  ShieldCheck,
  Terminal,
  Zap,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Brand } from "#/components/Brand";
import { ThemeToggle } from "#/components/ThemeToggle";
import { authClient } from "#/lib/auth-client";
import { friendlyError } from "#/lib/format";
import { getBootstrapState } from "#/server/functions/context";

export const Route = createFileRoute("/login")({
  loader: () => getBootstrapState(),
  component: LoginPage,
});

function authErrorMessage(value: unknown, fallback: string): string {
  if (value && typeof value === "object" && "message" in value) {
    const message = (value as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  return fallback;
}

function LoginPage() {
  const { needsSetup } = Route.useLoaderData();
  const navigate = useNavigate();
  const router = useRouter();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [challenge, setChallenge] = useState<"totp" | "backup" | null>(null);
  const [code, setCode] = useState("");

  useEffect(() => {
    setHydrated(true);
  }, []);

  function resetChallenge() {
    setChallenge(null);
    setCode("");
    setError(null);
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);

    if (challenge) {
      if (!/^\d{6}$/.test(code.trim()) && challenge === "totp") {
        setError("Enter the 6-digit code from your authenticator app.");
        return;
      }
      if (!code.trim()) {
        setError("Enter a code to continue.");
        return;
      }
      setBusy(true);
      try {
        const result =
          challenge === "totp"
            ? await authClient.twoFactor.verifyTotp({ code: code.trim() })
            : await authClient.twoFactor.verifyBackupCode({ code: code.trim() });
        if (result.error) {
          setError(authErrorMessage(result.error, "That verification code was not accepted."));
          return;
        }
        await router.invalidate();
        await navigate({ to: "/" });
      } catch (cause) {
        setError(friendlyError(cause));
      } finally {
        setBusy(false);
      }
      return;
    }

    if (needsSetup) {
      if (password.length < 12) {
        setError("Use a password of at least 12 characters.");
        return;
      }
      if (password !== confirmPassword) {
        setError("Passwords do not match.");
        return;
      }
    }

    setBusy(true);
    try {
      if (needsSetup) {
        const result = await authClient.signUp.email({ name: name.trim(), email: email.trim(), password });
        if (result.error) {
          setError(authErrorMessage(result.error, "Could not create the admin account."));
          return;
        }
        await router.invalidate();
        await navigate({ to: "/setup" });
      } else {
        const result = await authClient.signIn.email({ email: email.trim(), password });
        if (result.error) {
          setError(authErrorMessage(result.error, "Invalid email or password."));
          return;
        }
        const data = result.data as { twoFactorRedirect?: boolean } | undefined;
        if (data?.twoFactorRedirect) {
          setChallenge("totp");
          setCode("");
          setPassword("");
          return;
        }
        await router.invalidate();
        await navigate({ to: "/" });
      }
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(false);
    }
  }

  const heading = challenge
    ? "Two-factor verification"
    : needsSetup
      ? "Create the admin account"
      : "Welcome back";
  const eyebrow = challenge ? "Authenticator code" : needsSetup ? "First-run setup" : "Operator sign in";

  return (
    <main className="grid min-h-screen lg:grid-cols-[1.05fr_0.95fr]">
      <ThemeToggle compact className="btn btn-sm btn-icon fixed right-4 top-4 z-30" />
      <section className="relative hidden overflow-hidden border-r border-line px-12 py-12 lg:flex lg:flex-col lg:justify-between xl:px-20">
        <Brand />
        <div className="max-w-xl">
          <p className="mb-4 inline-flex items-center gap-2 rounded-full border border-brand-400/25 bg-brand-400/10 px-3 py-1 text-[11px] font-bold uppercase tracking-[0.18em] text-brand-300">
            <Zap className="h-3.5 w-3.5" /> Built for speed
          </p>
          <h1 className="text-4xl font-bold leading-[1.08] tracking-tight text-mist-100 xl:text-5xl">
            Press Run.
            <br />
            The agent is already
            <br />
            <span className="text-brand-300">on the endpoint.</span>
          </h1>
          <p className="mt-5 max-w-lg text-[15px] leading-relaxed text-mist-500">
            One lightweight agent for Windows, Linux, and macOS, a persistent realtime channel, and native scripting
            runtimes (PowerShell&nbsp;7 and Bash) with one job: make support actions happen immediately.
          </p>
          <ul className="mt-9 space-y-4 text-sm text-mist-300">
            <li className="flex gap-3">
              <span className="mt-0.5 grid h-8 w-8 flex-none place-items-center rounded-lg border border-brand-400/25 bg-brand-400/10 text-brand-300">
                <Terminal className="h-4 w-4" />
              </span>
              <span>
                <strong className="block font-semibold text-mist-100">Persistent command channel</strong>
                No polling delay. Jobs are pushed over the agent&apos;s open socket and output streams live.
              </span>
            </li>
            <li className="flex gap-3">
              <span className="mt-0.5 grid h-8 w-8 flex-none place-items-center rounded-lg border border-emerald-400/25 bg-emerald-400/10 text-emerald-300">
                <PackageCheck className="h-4 w-4" />
              </span>
              <span>
                <strong className="block font-semibold text-mist-100">Software lifecycle on Windows</strong>
                Catalog apps and MSI/EXE packages are installed by policy and kept current by the same pipeline.
              </span>
            </li>
            <li className="flex gap-3">
              <span className="mt-0.5 grid h-8 w-8 flex-none place-items-center rounded-lg border border-line-strong bg-surface-subtle text-mist-300">
                <ShieldCheck className="h-4 w-4" />
              </span>
              <span>
                <strong className="block font-semibold text-mist-100">Tenant isolation from day one</strong>
                Every device, job, and token is scoped to its workspace, with optional authenticator-app 2FA.
              </span>
            </li>
          </ul>
        </div>
        <p className="text-xs text-mist-500">BuiltNetwork RMM · builtnetworks.com</p>
      </section>

      <section className="flex items-center justify-center px-5 py-12 sm:px-10">
        <div className="w-full max-w-[420px]">
          <div className="mb-8 lg:hidden">
            <Brand />
          </div>

          <div className="panel p-7 sm:p-8">
            <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">{eyebrow}</p>
            <h2 className="mt-2 text-[26px] font-semibold leading-tight tracking-tight text-mist-100">{heading}</h2>
            <p className="mt-2 text-sm leading-relaxed text-mist-500">
              {challenge
                ? "Enter the current 6-digit code from your authenticator app, or use one of your saved backup codes."
                : needsSetup
                  ? "The first account is the full administrator. After setup, owners/admins can invite technicians from Team & access."
                  : "Sign in to your BuiltNetwork RMM workspace."}
            </p>

            <form onSubmit={handleSubmit} method="post" className="mt-7 space-y-4">
              {challenge ? (
                <div>
                  <label htmlFor="two-factor-code" className="label">
                    {challenge === "totp" ? "Authentication code" : "Backup code"}
                  </label>
                  <div className="relative">
                    <KeyRound className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-mist-500" />
                    <input
                      id="two-factor-code"
                      name="code"
                      inputMode={challenge === "totp" ? "numeric" : "text"}
                      autoComplete="one-time-code"
                      autoFocus
                      required
                      maxLength={challenge === "totp" ? 6 : 32}
                      value={code}
                      onChange={(event) => setCode(event.target.value)}
                      className="input pl-10 font-mono tracking-[0.18em]"
                      placeholder={challenge === "totp" ? "123456" : "abcde-12345"}
                    />
                  </div>
                </div>
              ) : (
                <>
                  {needsSetup && (
                    <div>
                      <label htmlFor="name" className="label">
                        Your name
                      </label>
                      <input
                        id="name"
                        name="name"
                        autoComplete="name"
                        required
                        maxLength={80}
                        value={name}
                        onChange={(event) => setName(event.target.value)}
                        className="input"
                        placeholder="Alex Morgan"
                      />
                    </div>
                  )}

                  <div>
                    <label htmlFor="email" className="label">
                      Email
                    </label>
                    <div className="relative">
                      <Mail className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-mist-500" />
                      <input
                        id="email"
                        name="email"
                        type="email"
                        autoComplete="email"
                        required
                        value={email}
                        onChange={(event) => setEmail(event.target.value)}
                        className="input pl-10"
                        placeholder="you@builtnetworks.com"
                      />
                    </div>
                  </div>

                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor="password" className="label">
                        Password
                      </label>
                      {!needsSetup && (
                        <Link
                          to="/forgot-password"
                          className="mb-1.5 text-[11px] font-medium text-mist-400 hover:text-brand-300"
                        >
                          Forgot password?
                        </Link>
                      )}
                    </div>
                    <div className="relative">
                      <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-mist-500" />
                      <input
                        id="password"
                        name="password"
                        type="password"
                        autoComplete={needsSetup ? "new-password" : "current-password"}
                        required
                        minLength={needsSetup ? 12 : 1}
                        value={password}
                        onChange={(event) => setPassword(event.target.value)}
                        className="input pl-10"
                        placeholder={needsSetup ? "At least 12 characters" : "Your password"}
                      />
                    </div>
                  </div>

                  {needsSetup && (
                    <div>
                      <label htmlFor="confirm-password" className="label">
                        Confirm password
                      </label>
                      <div className="relative">
                        <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-mist-500" />
                        <input
                          id="confirm-password"
                          name="confirm-password"
                          type="password"
                          autoComplete="new-password"
                          required
                          value={confirmPassword}
                          onChange={(event) => setConfirmPassword(event.target.value)}
                          className="input pl-10"
                          placeholder="Repeat your password"
                        />
                      </div>
                    </div>
                  )}
                </>
              )}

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
                {!hydrated ? (
                  <>
                    <LoaderCircle className="h-4 w-4 animate-spin" />
                    Loading console…
                  </>
                ) : busy ? (
                  <>
                    <LoaderCircle className="h-4 w-4 animate-spin" />
                    {challenge
                      ? "Verifying…"
                      : needsSetup
                        ? "Creating account…"
                        : "Signing in…"}
                  </>
                ) : (
                  <>
                    {challenge ? "Verify & sign in" : needsSetup ? "Create admin account" : "Sign in"}
                    <ArrowRight className="h-4 w-4" />
                  </>
                )}
              </button>
            </form>

            {challenge && (
              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                <button
                  type="button"
                  onClick={() => {
                    setChallenge(challenge === "totp" ? "backup" : "totp");
                    setCode("");
                    setError(null);
                  }}
                  className="text-mist-300 hover:text-brand-300"
                >
                  {challenge === "totp" ? "Use a backup code instead" : "Use authenticator app instead"}
                </button>
                <button
                  type="button"
                  onClick={resetChallenge}
                  className="inline-flex items-center gap-1 text-mist-500 hover:text-mist-300"
                >
                  <ArrowLeft className="h-3 w-3" /> Back to sign in
                </button>
              </div>
            )}

            {needsSetup && (
              <p className="mt-5 text-xs leading-relaxed text-mist-500">
                Next step: name your workspace. After that, invite technicians from Team &amp; access using a
                one-time link.
              </p>
            )}
          </div>
        </div>
      </section>
    </main>
  );
}
