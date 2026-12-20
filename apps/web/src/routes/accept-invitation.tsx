import { Link, createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import { ArrowRight, CircleAlert, LoaderCircle, LogOut, Lock, Mail } from "lucide-react";
import { useEffect, useState } from "react";
import { Brand } from "#/components/Brand";
import { ThemeToggle } from "#/components/ThemeToggle";
import { roleLabel } from "#/lib/access";
import { authClient } from "#/lib/auth-client";
import { friendlyError } from "#/lib/format";
import { acceptInvitationFn, getInvitationPageFn } from "#/server/functions/team";

export const Route = createFileRoute("/accept-invitation")({
  validateSearch: (search: Record<string, unknown>): { id?: string } => ({
    id: typeof search.id === "string" && search.id.trim() ? search.id.trim() : undefined,
  }),
  loaderDeps: ({ search }) => ({ invitationId: search.id ?? "" }),
  loader: async ({ deps }) =>
    deps.invitationId ? getInvitationPageFn({ data: { invitationId: deps.invitationId } }) : null,
  component: AcceptInvitationPage,
});

function errorMessage(value: unknown): string {
  if (value && typeof value === "object" && "message" in value) {
    const message = (value as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  return friendlyError(value);
}

function AcceptInvitationPage() {
  const initial = Route.useLoaderData();
  const search = Route.useSearch();
  const router = useRouter();
  const navigate = useNavigate();
  const [hydrated, setHydrated] = useState(false);
  const [mode, setMode] = useState<"signup" | "signin">("signup");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setHydrated(true);
  }, []);

  const invitation = initial?.invitation ?? null;
  const viewer = initial?.viewer ?? null;

  async function signOut() {
    setBusy(true);
    try {
      await authClient.signOut();
      await router.invalidate();
    } finally {
      setBusy(false);
    }
  }

  async function accept() {
    if (!invitation) return;
    setBusy(true);
    setError(null);
    try {
      await acceptInvitationFn({ data: { invitationId: invitation.id } });
      await router.invalidate();
      await navigate({ to: "/" });
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleAuthSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!invitation) return;
    setError(null);
    if (mode === "signup") {
      if (name.trim().length < 2) {
        setError("Enter your name.");
        return;
      }
      if (password.length < 12) {
        setError("Use a password of at least 12 characters.");
        return;
      }
    }
    setBusy(true);
    try {
      const result =
        mode === "signup"
          ? await authClient.signUp.email(
              {
                name: name.trim(),
                email: invitation.email,
                password,
              },
              {
                headers: { "x-invite-id": invitation.id },
              },
            )
          : await authClient.signIn.email({
              email: invitation.email,
              password,
            });
      if (result.error) {
        setError(errorMessage(result.error));
        return;
      }
      await acceptInvitationFn({ data: { invitationId: invitation.id } });
      await router.invalidate();
      await navigate({ to: "/" });
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(false);
    }
  }

  if (!search.id || !invitation) {
    return (
      <main className="grid min-h-screen place-items-center px-5 py-12">
        <ThemeToggle compact className="btn btn-sm btn-icon fixed right-4 top-4 z-30" />
        <div className="w-full max-w-[460px]">
          <div className="mb-8 flex justify-center">
            <Brand />
          </div>
          <div className="panel p-7 text-center">
            <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Invitation</p>
            <h1 className="mt-2 text-[22px] font-semibold text-mist-100">Invitation not found</h1>
            <p className="mt-2 text-sm leading-relaxed text-mist-500">
              This invitation link is invalid, expired, or has already been revoked. Ask a workspace admin for a new
              invite link.
            </p>
            <Link to="/login" className="btn btn-primary mt-5 no-underline">
              Go to sign in <ArrowRight className="h-4 w-4" />
            </Link>
          </div>
        </div>
      </main>
    );
  }

  const invalid = invitation.status !== "pending" || invitation.expired;
  const viewerMatches =
    viewer && viewer.email.toLowerCase() === invitation.email.toLowerCase();

  return (
    <main className="grid min-h-screen place-items-center px-5 py-12">
      <ThemeToggle compact className="btn btn-sm btn-icon fixed right-4 top-4 z-30" />
      <div className="w-full max-w-[480px]">
        <div className="mb-8 flex justify-center">
          <Brand />
        </div>
        <div className="panel p-7 sm:p-8">
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Workspace invitation</p>
          <h1 className="mt-2 text-[24px] font-semibold leading-tight tracking-tight text-mist-100">
            Join {invitation.organizationName}
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-mist-500">
            You&apos;ve been invited as <span className="font-medium text-mist-200">{roleLabel(invitation.role)}</span>{" "}
            for <span className="text-mist-300">{invitation.email}</span>.
            {invitation.inviterEmail ? ` Invited by ${invitation.inviterEmail}.` : ""}
          </p>

          {invalid ? (
            <div
              role="alert"
              className="mt-5 flex items-start gap-2.5 rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-3.5 py-3 text-sm text-amber-100"
            >
              <CircleAlert className="mt-0.5 h-4 w-4 flex-none" />
              <span>
                {invitation.expired
                  ? "This invitation has expired."
                  : invitation.status === "accepted"
                    ? "This invitation has already been accepted."
                    : "This invitation is no longer valid."}
              </span>
            </div>
          ) : viewer ? (
            viewerMatches ? (
              <>
                <p className="mt-5 rounded-xl border border-line bg-sunken px-3.5 py-3 text-xs text-mist-400">
                  Signed in as <span className="text-mist-200">{viewer.email}</span>.
                </p>
                {error && (
                  <div
                    role="alert"
                    className="mt-3 flex items-start gap-2.5 rounded-xl border border-red-400/25 bg-red-400/10 px-3.5 py-3 text-sm text-red-200"
                  >
                    <CircleAlert className="mt-0.5 h-4 w-4 flex-none" />
                    <span>{error}</span>
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => void accept()}
                  disabled={busy}
                  className="btn btn-primary mt-4 w-full py-2.5"
                >
                  {busy ? (
                    <LoaderCircle className="h-4 w-4 animate-spin" />
                  ) : (
                    <ArrowRight className="h-4 w-4" />
                  )}
                  Accept &amp; open console
                </button>
              </>
            ) : (
              <>
                <div
                  role="alert"
                  className="mt-5 flex items-start gap-2.5 rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-3.5 py-3 text-sm text-amber-100"
                >
                  <CircleAlert className="mt-0.5 h-4 w-4 flex-none" />
                  <span>
                    You are signed in as <strong className="font-semibold">{viewer.email}</strong>, but this
                    invitation is for <strong className="font-semibold">{invitation.email}</strong>. Sign out and use
                    the invited account.
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => void signOut()}
                  disabled={busy}
                  className="btn mt-4 w-full py-2.5"
                >
                  {busy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <LogOut className="h-4 w-4" />}
                  Sign out
                </button>
              </>
            )
          ) : (
            <>
              <div className="mt-5 flex rounded-lg border border-line bg-sunken p-1 text-xs">
                <button
                  type="button"
                  onClick={() => {
                    setMode("signup");
                    setError(null);
                  }}
                  className={`flex-1 rounded-md px-2.5 py-1.5 font-medium ${
                    mode === "signup" ? "bg-brand-400/15 text-brand-200" : "text-mist-400 hover:text-mist-100"
                  }`}
                >
                  Create account
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMode("signin");
                    setError(null);
                  }}
                  className={`flex-1 rounded-md px-2.5 py-1.5 font-medium ${
                    mode === "signin" ? "bg-brand-400/15 text-brand-200" : "text-mist-400 hover:text-mist-100"
                  }`}
                >
                  I already have an account
                </button>
              </div>

              <form onSubmit={handleAuthSubmit} method="post" className="mt-4 space-y-3.5">
                {mode === "signup" && (
                  <div>
                    <label htmlFor="accept-name" className="label">
                      Your name
                    </label>
                    <input
                      id="accept-name"
                      name="name"
                      autoComplete="name"
                      required
                      maxLength={80}
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                      className="input"
                      placeholder="Technician name"
                    />
                  </div>
                )}
                <div>
                  <label htmlFor="accept-email" className="label">
                    Email
                  </label>
                  <div className="relative">
                    <Mail className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-mist-500" />
                    <input
                      id="accept-email"
                      type="email"
                      value={invitation.email}
                      readOnly
                      className="input pl-10"
                    />
                  </div>
                </div>
                <div>
                  <label htmlFor="accept-password" className="label">
                    Password
                  </label>
                  <div className="relative">
                    <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-mist-500" />
                    <input
                      id="accept-password"
                      name="password"
                      type="password"
                      autoComplete={mode === "signup" ? "new-password" : "current-password"}
                      required
                      minLength={mode === "signup" ? 12 : 1}
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      className="input pl-10"
                      placeholder={mode === "signup" ? "At least 12 characters" : "Your password"}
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
                  {!hydrated ? (
                    <>
                      <LoaderCircle className="h-4 w-4 animate-spin" /> Loading.
                    </>
                  ) : busy ? (
                    <>
                      <LoaderCircle className="h-4 w-4 animate-spin" /> Joining workspace.
                    </>
                  ) : (
                    <>
                      {mode === "signup" ? "Create account & join" : "Sign in & join"}
                      <ArrowRight className="h-4 w-4" />
                    </>
                  )}
                </button>
              </form>
            </>
          )}

          <p className="mt-5 text-center text-xs text-mist-500">
            Already have access to another workspace?{" "}
            <Link to="/login" className="link">
              Sign in
            </Link>
          </p>
        </div>
      </div>
    </main>
  );
}
