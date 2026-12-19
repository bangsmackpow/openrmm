import { Link, createFileRoute } from "@tanstack/react-router";
import {
  Check,
  CircleAlert,
  LoaderCircle,
  MapPin,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { friendlyError, formatDateTime } from "#/lib/format";
import {
  createSiteFn,
  deleteSiteFn,
  getSitesPageFn,
  updateSiteFn,
  type SitesPageData,
} from "#/server/functions/sites";

export const Route = createFileRoute("/_app/sites")({
  loader: () => getSitesPageFn(),
  component: SitesPage,
});

function SitesPage() {
  const initial = Route.useLoaderData();
  const [data, setData] = useState<SitesPageData>(initial);
  const [hydrated, setHydrated] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [editingSiteId, setEditingSiteId] = useState<string | null>(null);

  useEffect(() => setHydrated(true), []);

  async function refresh() {
    setRefreshing(true);
    try {
      const next = await getSitesPageFn();
      setData(next);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setRefreshing(false);
    }
  }

  function resetForm() {
    setName("");
    setDescription("");
    setEditingSiteId(null);
  }

  function startEdit(site: SitesPageData["sites"][number]) {
    setEditingSiteId(site.id);
    setName(site.name);
    setDescription(site.description ?? "");
    setError(null);
    setNotice(null);
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    setNotice(null);
    if (name.trim().length < 2) {
      setError("Site name must be at least 2 characters.");
      return;
    }
    setBusy(editingSiteId ? "update" : "create");
    try {
      if (editingSiteId) {
        await updateSiteFn({
          data: { siteId: editingSiteId, name: name.trim(), description: description.trim() },
        });
        setNotice(`Site "${name.trim()}" updated.`);
      } else {
        await createSiteFn({ data: { name: name.trim(), description: description.trim() } });
        setNotice(`Site "${name.trim()}" created. Assign devices from each device's page.`);
      }
      resetForm();
      await refresh();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  async function handleDelete(site: SitesPageData["sites"][number]) {
    if (busy) return;
    if (
      !window.confirm(
        `Delete site "${site.name}"? ${site.devices.length > 0 ? `${site.devices.length} device(s) will become unassigned; devices themselves are not deleted.` : "It has no assigned devices."}`,
      )
    ) {
      return;
    }
    setBusy(`delete:${site.id}`);
    setError(null);
    setNotice(null);
    try {
      await deleteSiteFn({ data: { siteId: site.id } });
      if (editingSiteId === site.id) resetForm();
      setNotice(`Site "${site.name}" deleted.`);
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
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Fleet organization</p>
          <h1 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">Sites</h1>
          <p className="mt-1.5 text-sm text-mist-500">
            Group devices by location or customer site. Assign devices from each device&apos;s page; sites can be used
            to filter the fleet and target policies.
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

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-4">
          <section className="panel overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] px-4 py-3.5">
              <div className="flex items-center gap-2">
                <MapPin className="h-4 w-4 text-mist-500" />
                <div>
                  <h2 className="text-sm font-semibold text-mist-100">Sites ({data.sites.length})</h2>
                  <p className="mt-0.5 text-xs text-mist-500">
                    {data.unassignedDeviceCount} device{data.unassignedDeviceCount === 1 ? "" : "s"} not assigned to a
                    site.
                  </p>
                </div>
              </div>
              <Link to="/devices" className="text-[11px] font-medium text-brand-300 no-underline hover:text-brand-200">
                Open devices
              </Link>
            </div>

            {data.sites.length === 0 ? (
              <div className="px-6 py-12 text-center">
                <div className="mx-auto grid h-11 w-11 place-items-center rounded-xl border border-white/10 bg-white/[0.03] text-mist-500">
                  <MapPin className="h-5 w-5" />
                </div>
                <h3 className="mt-3 text-sm font-semibold text-mist-100">No sites yet</h3>
                <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-mist-500">
                  {data.canAdmin
                    ? "Create a site on the right, then assign devices from their detail pages."
                    : "Ask a workspace owner or admin to create sites for this workspace."}
                </p>
              </div>
            ) : (
              <ul className="divide-y divide-white/[0.05]">
                {data.sites.map((site) => (
                  <li key={site.id} className="px-4 py-3.5">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-mist-100">{site.name}</p>
                        {site.description ? (
                          <p className="mt-0.5 text-xs leading-relaxed text-mist-500">{site.description}</p>
                        ) : null}
                        <p className="mt-1 text-[11px] text-mist-500">
                          {site.devices.length} device{site.devices.length === 1 ? "" : "s"} · updated{" "}
                          {formatDateTime(site.updatedAt)}
                        </p>
                      </div>
                      {data.canAdmin && (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => startEdit(site)}
                            disabled={busy !== null}
                            title={`Edit ${site.name}`}
                            aria-label={`Edit ${site.name}`}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                            Edit
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm text-red-200"
                            onClick={() => void handleDelete(site)}
                            disabled={busy !== null}
                            title={`Delete ${site.name}`}
                            aria-label={`Delete ${site.name}`}
                          >
                            {busy === `delete:${site.id}` ? (
                              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Trash2 className="h-3.5 w-3.5" />
                            )}
                            Delete
                          </button>
                        </div>
                      )}
                    </div>
                    {site.devices.length > 0 ? (
                      <div className="mt-3 flex flex-wrap gap-1.5">
                        {site.devices.map((device) => (
                          <Link
                            key={device.id}
                            to="/devices/$deviceId"
                            params={{ deviceId: device.id }}
                            className="badge badge-muted no-underline hover:border-brand-400/30 hover:text-brand-200"
                          >
                            {device.name}
                          </Link>
                        ))}
                      </div>
                    ) : (
                      <p className="mt-2 text-[11px] text-mist-600">
                        No devices assigned yet. Open a device and choose this site in Site &amp; notes.
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        <aside className="min-w-0 space-y-4">
          <section className="panel overflow-hidden">
            <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] px-4 py-3.5">
              <div className="flex items-center gap-2">
                <MapPin className="h-4 w-4 text-mist-500" />
                <div>
                  <h2 className="text-sm font-semibold text-mist-100">
                    {editingSiteId ? "Edit site" : "Create site"}
                  </h2>
                  <p className="mt-0.5 text-xs text-mist-500">
                    {data.canAdmin ? "Sites are scoped to this workspace." : "Workspace owners/admins manage sites."}
                  </p>
                </div>
              </div>
              {editingSiteId && (
                <button
                  type="button"
                  className="btn btn-sm btn-icon"
                  onClick={resetForm}
                  title="Cancel edit"
                  aria-label="Cancel site edit"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            {!data.canAdmin ? (
              <p className="px-4 py-4 text-xs leading-relaxed text-mist-500">
                You can still assign devices to existing sites and edit device notes from each device page.
              </p>
            ) : (
              <form onSubmit={handleSubmit} className="space-y-3 p-4">
                <div>
                  <label htmlFor="site-name" className="label">
                    Site name
                  </label>
                  <input
                    id="site-name"
                    className="input"
                    required
                    minLength={2}
                    maxLength={80}
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    placeholder="Main Office"
                  />
                </div>
                <div>
                  <label htmlFor="site-description" className="label">
                    Description <span className="font-normal normal-case tracking-normal text-mist-500">(optional)</span>
                  </label>
                  <textarea
                    id="site-description"
                    className="input resize-y"
                    rows={3}
                    maxLength={240}
                    value={description}
                    onChange={(event) => setDescription(event.target.value)}
                    placeholder="Address, floor, customer contact, or notes"
                  />
                </div>
                <button type="submit" disabled={busy !== null} className="btn btn-primary btn-sm">
                  {busy === "create" || busy === "update" ? (
                    <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                  ) : editingSiteId ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <Plus className="h-3.5 w-3.5" />
                  )}
                  {editingSiteId ? "Save site" : "Create site"}
                </button>
              </form>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}
