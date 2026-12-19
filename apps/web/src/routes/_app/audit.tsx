import { createFileRoute } from "@tanstack/react-router";
import {
  Check,
  CircleAlert,
  LoaderCircle,
  RefreshCw,
  ScrollText,
  Search,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { friendlyError, formatDateTime } from "#/lib/format";
import {
  getAuditPageFn,
  type AuditEventView,
  type AuditPageData,
} from "#/server/functions/audit";

export const Route = createFileRoute("/_app/audit")({
  loader: () => getAuditPageFn({ data: {} }),
  component: AuditPage,
});

interface AuditQuery {
  search: string;
  action: string;
  actorUserId: string;
  page: number;
}

function actionTone(action: string): string {
  if (action.startsWith("member.removed") || action.startsWith("enrollment_token.revoked") || action.includes("deleted")) {
    return "badge badge-fail";
  }
  if (
    action.startsWith("member.") ||
    action.startsWith("workspace.") ||
    action.startsWith("site.") ||
    action.startsWith("group.")
  ) {
    return "badge badge-run";
  }
  if (
    action.startsWith("command.") ||
    action.startsWith("remote.") ||
    action.startsWith("terminal.") ||
    action.startsWith("patch.") ||
    action.startsWith("software.") ||
    action.startsWith("script.")
  ) {
    return "badge badge-warn";
  }
  return "badge badge-muted";
}

function AuditPage() {
  const initial = Route.useLoaderData();
  const [data, setData] = useState<AuditPageData>(initial);
  const [hydrated, setHydrated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchText, setSearchText] = useState("");
  const [query, setQuery] = useState<AuditQuery>({ search: "", action: "", actorUserId: "", page: 0 });
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => setHydrated(true), []);

  async function load(nextQuery: AuditQuery, spinner: "refresh" | "loading" = "loading") {
    if (spinner === "refresh") setRefreshing(true);
    else setLoading(true);
    try {
      const next = await getAuditPageFn({ data: nextQuery });
      setData(next);
      setError(null);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      if (spinner === "refresh") setRefreshing(false);
      else setLoading(false);
    }
  }

  useEffect(() => {
    // The loader already fetched the default page; only fetch on interactive changes.
    if (
      query.search === "" &&
      query.action === "" &&
      query.actorUserId === "" &&
      query.page === 0
    ) {
      return;
    }
    void load(query);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  function applyQuery(patch: Partial<AuditQuery>) {
    setQuery((previous) => ({ ...previous, ...patch, page: patch.page ?? 0 }));
  }

  function clearFilters() {
    setSearchText("");
    setQuery({ search: "", action: "", actorUserId: "", page: 0 });
    void load({ search: "", action: "", actorUserId: "", page: 0 }, "refresh");
  }

  async function copyMetadata(event: AuditEventView) {
    if (!event.metadata) return;
    try {
      await navigator.clipboard.writeText(event.metadata);
      setCopiedId(event.id);
      window.setTimeout(() => setCopiedId((current) => (current === event.id ? null : current)), 1500);
    } catch {
      setError("Could not copy details to the clipboard.");
    }
  }

  const totalPages = Math.max(1, Math.ceil(data.total / data.pageSize));
  const hasFilters = Boolean(query.search || query.action || query.actorUserId);

  return (
    <div className="fade-in space-y-5" data-hydrated={hydrated}>
      <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Workspace activity</p>
          <h1 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">Audit log</h1>
          <p className="mt-1.5 text-sm text-mist-500">
            Searchable history of sign-ins, device operations, software, patches, members, sites, groups, and security
            changes in this workspace. Metadata is decrypted for workspace owners/admins only.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="badge badge-muted">{data.total} events</span>
          <button
            type="button"
            onClick={() => void load(query, "refresh")}
            disabled={refreshing}
            className="btn btn-sm"
          >
            {refreshing ? (
              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            Refresh
          </button>
        </div>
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

      <section className="panel overflow-hidden">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            applyQuery({ search: searchText.trim() });
          }}
          className="grid gap-2 border-b border-white/[0.06] p-3 sm:grid-cols-[minmax(0,1fr)_200px_220px_auto]"
        >
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-mist-500" />
            <input
              aria-label="Search audit log"
              className="input py-2 pl-9 text-xs"
              value={searchText}
              onChange={(event) => setSearchText(event.target.value)}
              placeholder="Search action, target, actor email..."
            />
          </div>
          <select
            aria-label="Filter by action"
            className="input py-2 text-xs"
            value={query.action}
            onChange={(event) => applyQuery({ action: event.target.value })}
          >
            <option value="">All actions</option>
            {data.actions.map((action) => (
              <option key={action} value={action}>
                {action}
              </option>
            ))}
          </select>
          <select
            aria-label="Filter by actor"
            className="input py-2 text-xs"
            value={query.actorUserId}
            onChange={(event) => applyQuery({ actorUserId: event.target.value })}
          >
            <option value="">All actors</option>
            {data.actors.map((actor) => (
              <option key={actor.id} value={actor.id}>
                {actor.name ? `${actor.name} (${actor.email ?? actor.id})` : actor.email ?? actor.id}
              </option>
            ))}
          </select>
          <div className="flex items-center gap-1.5">
            <button type="submit" className="btn btn-primary btn-sm">
              <Search className="h-3.5 w-3.5" /> Search
            </button>
            {hasFilters || searchText ? (
              <button
                type="button"
                className="btn btn-sm btn-icon"
                onClick={clearFilters}
                title="Clear filters"
                aria-label="Clear audit filters"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            ) : null}
          </div>
        </form>

        <div className="overflow-x-auto">
          <table className="w-full min-w-[980px] border-collapse text-left">
            <thead>
              <tr className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">
                <th className="px-4 py-2.5 font-bold">Time</th>
                <th className="px-3 py-2.5 font-bold">Actor</th>
                <th className="px-3 py-2.5 font-bold">Action</th>
                <th className="px-3 py-2.5 font-bold">Target</th>
                <th className="px-4 py-2.5 font-bold">Details</th>
              </tr>
            </thead>
            <tbody>
              {loading && data.events.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-10 text-center text-xs text-mist-500">
                    <LoaderCircle className="mx-auto h-4 w-4 animate-spin" />
                  </td>
                </tr>
              ) : data.events.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-10 text-center">
                    <ScrollText className="mx-auto h-5 w-5 text-mist-500" />
                    <p className="mt-2 text-sm font-medium text-mist-300">No audit events match</p>
                    <p className="mt-1 text-xs text-mist-500">
                      {hasFilters ? "Try clearing filters or using a broader search." : "Activity will appear here as operators use the console."}
                    </p>
                  </td>
                </tr>
              ) : (
                data.events.map((event) => (
                  <tr key={event.id} className="border-t border-white/[0.05] align-top hover:bg-white/[0.02]">
                    <td className="whitespace-nowrap px-4 py-2.5 text-[11px] text-mist-400">
                      {formatDateTime(event.createdAt)}
                    </td>
                    <td className="px-3 py-2.5">
                      {event.actorUserId ? (
                        <>
                          <p className="text-[12px] text-mist-100">{event.actorName ?? "Unknown user"}</p>
                          <p className="mt-0.5 truncate text-[10.5px] text-mist-500">{event.actorEmail ?? event.actorUserId}</p>
                        </>
                      ) : (
                        <span className="text-[11.5px] text-mist-500">System</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5">
                      <span className={`${actionTone(event.action)} font-mono text-[10.5px]`}>{event.action}</span>
                    </td>
                    <td className="px-3 py-2.5">
                      {event.targetType || event.targetId ? (
                        <>
                          {event.targetType ? (
                            <p className="text-[11px] uppercase tracking-[0.08em] text-mist-400">{event.targetType}</p>
                          ) : null}
                          {event.targetId ? (
                            <p className="mt-0.5 max-w-[220px] break-all font-mono text-[10.5px] text-mist-200">
                              {event.targetId}
                            </p>
                          ) : null}
                        </>
                      ) : (
                        <span className="text-[11.5px] text-mist-600">-</span>
                      )}
                    </td>
                    <td className="px-4 py-2.5">
                      {event.metadata ? (
                        <details className="group">
                          <summary className="cursor-pointer select-none text-[11px] text-brand-300 hover:text-brand-200">
                            View metadata
                          </summary>
                          <div className="mt-2 max-w-[420px] rounded-md border border-white/[0.07] bg-black/25 p-2">
                            <div className="flex justify-end">
                              <button
                                type="button"
                                className="btn btn-sm btn-icon mb-1.5"
                                onClick={() => void copyMetadata(event)}
                                title="Copy metadata"
                                aria-label={`Copy metadata for ${event.action}`}
                              >
                                {copiedId === event.id ? (
                                  <Check className="h-3 w-3 text-emerald-300" />
                                ) : (
                                  <ScrollText className="h-3 w-3" />
                                )}
                              </button>
                            </div>
                            <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-all font-mono text-[10.5px] leading-relaxed text-mist-300">
                              {event.metadata}
                            </pre>
                          </div>
                        </details>
                      ) : (
                        <span className="text-[11.5px] text-mist-600">-</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] px-4 py-3 text-[11px] text-mist-500">
          <span>
            Page {data.page + 1} of {totalPages} · {data.pageSize} per page
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className="btn btn-sm"
              disabled={query.page <= 0 || loading}
              onClick={() => setQuery((previous) => ({ ...previous, page: Math.max(0, previous.page - 1) }))}
            >
              Previous
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={query.page + 1 >= totalPages || loading}
              onClick={() => setQuery((previous) => ({ ...previous, page: previous.page + 1 }))}
            >
              Next
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
