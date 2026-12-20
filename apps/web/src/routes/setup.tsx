import { createFileRoute, redirect, useNavigate, useRouter } from "@tanstack/react-router";
import { Building2, CircleAlert, LoaderCircle, ArrowRight } from "lucide-react";
import { useEffect, useState } from "react";
import { Brand } from "#/components/Brand";
import { ThemeToggle } from "#/components/ThemeToggle";
import { friendlyError } from "#/lib/format";
import { bootstrapWorkspace, getSetupStateFn } from "#/server/functions/context";

export const Route = createFileRoute("/setup")({
  loader: async () => {
    const state = await getSetupStateFn();
    if (!state.authenticated) throw redirect({ to: "/login" });
    if (state.hasWorkspace) throw redirect({ to: "/" });
    return state;
  },
  component: SetupPage,
});

function SetupPage() {
  const state = Route.useLoaderData();
  const router = useRouter();
  const navigate = useNavigate();
  const [name, setName] = useState("BuiltNetwork");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    setHydrated(true);
  }, []);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    if (name.trim().length < 2) {
      setError("Workspace name must be at least 2 characters.");
      return;
    }
    setBusy(true);
    try {
      await bootstrapWorkspace({ data: { name: name.trim() } });
      await router.invalidate();
      await navigate({ to: "/" });
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="grid min-h-screen place-items-center px-5 py-12">
      <ThemeToggle compact className="btn btn-sm btn-icon fixed right-4 top-4 z-30" />
      <div className="w-full max-w-[460px]">
        <div className="mb-8 flex justify-center">
          <Brand />
        </div>
        <div className="panel p-7 sm:p-8">
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Workspace</p>
          <h1 className="mt-2 text-[26px] font-semibold leading-tight tracking-tight text-mist-100">
            Name your workspace
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-mist-500">
            This is the tenant boundary for devices, jobs, and software policies. You&apos;re signed in as{" "}
            <span className="text-mist-300">{state.user?.email}</span>.
          </p>

          <form onSubmit={handleSubmit} method="post" className="mt-7 space-y-4">
            <div>
              <label htmlFor="workspace-name" className="label">
                Workspace name
              </label>
              <div className="relative">
                <Building2 className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-mist-500" />
                <input
                  id="workspace-name"
                  required
                  minLength={2}
                  maxLength={80}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  className="input pl-10"
                  placeholder="BuiltNetwork"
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
                  <LoaderCircle className="h-4 w-4 animate-spin" /> Loading…
                </>
              ) : busy ? (
                <>
                  <LoaderCircle className="h-4 w-4 animate-spin" /> Creating workspace…
                </>
              ) : (
                <>
                  Open the console <ArrowRight className="h-4 w-4" />
                </>
              )}
            </button>
          </form>
        </div>
      </div>
    </main>
  );
}
