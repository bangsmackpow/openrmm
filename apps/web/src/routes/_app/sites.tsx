import { Link, createFileRoute } from "@tanstack/react-router";
import {
  Check,
  CircleAlert,
  LoaderCircle,
  MapPin,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { friendlyError, formatDateTime } from "#/lib/format";
import {
  bulkUpdateDeviceSitesFn,
  createSiteFn,
  deleteSiteFn,
  getSitesPageFn,
  updateSiteFn,
  type SitesPageData,
} from "#/server/functions/sites";

const UNASSIGNED_TARGET = "__unassigned__";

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
  const [selectedDeviceIds, setSelectedDeviceIds] = useState<Set<string>>(new Set());
  const [targetSiteId, setTargetSiteId] = useState("");

  useEffect(() => setHydrated(true), []);

  useEffect(() => {
    const validIds = new Set(data.devices.map((device) => device.id));
    setSelectedDeviceIds((previous) => {
      const next = new Set([...previous].filter((id) => validIds.has(id)));
      return next.size === previous.size ? previous : next;
    });
    setTargetSiteId((previous) => {
      if (!previous || previous === UNASSIGNED_TARGET) return previous;
      return data.sites.some((site) => site.id === previous) ? previous : "";
    });
  }, [data.devices, data.sites]);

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

  function toggleDeviceSelection(deviceId: string, checked: boolean) {
    setSelectedDeviceIds((previous) => {
      const next = new Set(previous);
      if (checked) next.add(deviceId);
      else next.delete(deviceId);
      return next;
    });
  }

  function toggleAllDevices(checked: boolean) {
    setSelectedDeviceIds(checked ? new Set(data.devices.map((device) => device.id)) : new Set());
  }

  async function handleBulkMove() {
    if (busy || !targetSiteId || selectedDeviceIds.size === 0) return;
    const siteId = targetSiteId === UNASSIGNED_TARGET ? null : targetSiteId;
    setBusy("move");
    setError(null);
    setNotice(null);
    try {
      const result = await bulkUpdateDeviceSitesFn({
        data: { deviceIds: [...selectedDeviceIds], siteId },
      });
      setSelectedDeviceIds(new Set());
      if (result.updated === 0) {
        setNotice(
          siteId
            ? `Selected devices are already assigned to "${result.siteName ?? "that site"}".`
            : "Selected devices are already unassigned.",
        );
      } else if (siteId) {
        setNotice(
          `Moved ${result.updated} device${result.updated === 1 ? "" : "s"} to "${result.siteName ?? "site"}".`,
        );
      } else {
        setNotice(`Moved ${result.updated} device${result.updated === 1 ? "" : "s"} to Unassigned.`);
      }
      await refresh();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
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
        setNotice(`Site "${name.trim()}" created. Select machines below to assign them.`);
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

  const selectedCount = selectedDeviceIds.size;
  const allDevicesSelected =
    data.devices.length > 0 && data.devices.every((device) => selectedDeviceIds.has(device.id));

  return (
    <div className="fade-in space-y-5" data-hydrated={hydrated}>
      <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Fleet organization</p>
          <h1 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">Sites</h1>
          <p className="mt-1.5 text-sm text-mist-500">
            Group devices by location or customer site. Check machines in the list below to move them between sites;
            sites can be used to filter the fleet and target policies.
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
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3.5">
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
                <div className="mx-auto grid h-11 w-11 place-items-center rounded-xl border border-line-strong bg-surface-subtle text-mist-500">
                  <MapPin className="h-5 w-5" />
                </div>
                <h3 className="mt-3 text-sm font-semibold text-mist-100">No sites yet</h3>
                <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-mist-500">
                  {data.canAdmin
                    ? "Create a site on the right, then assign machines below."
                    : "Ask a workspace owner or admin to create sites for this workspace."}
                </p>
              </div>
            ) : (
              <ul className="divide-y divide-line">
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
                        No devices assigned yet. Check machines below and move them to this site.
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="panel overflow-hidden" data-testid="sites-machines">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3.5">
              <div className="flex items-center gap-2">
                <Monitor className="h-4 w-4 text-mist-500" />
                <div>
                  <h2 className="text-sm font-semibold text-mist-100">Machines ({data.devices.length})</h2>
                  <p className="mt-0.5 text-xs text-mist-500">
                    Select machines and choose a site to move them.{" "}
                    {data.unassignedDeviceCount > 0
                      ? `${data.unassignedDeviceCount} currently unassigned.`
                      : "All machines have a site."}
                  </p>
                </div>
              </div>
              {data.canAssign && data.devices.length > 0 && (
                <label className="flex cursor-pointer items-center gap-2 text-xs text-mist-300">
                  <input
                    type="checkbox"
                    checked={allDevicesSelected}
                    onChange={(event) => toggleAllDevices(event.target.checked)}
                    disabled={busy !== null}
                    aria-label="Select all machines"
                    data-testid="sites-select-all"
                  />
                  Select all
                </label>
              )}
            </div>

            {data.devices.length === 0 ? (
              <p className="px-4 py-6 text-center text-xs text-mist-500">No machines enrolled in this workspace yet.</p>
            ) : (
              <>
                <div className="max-h-[420px] overflow-auto">
                  <table className="w-full text-left text-xs" data-testid="sites-machines-table">
                    <thead className="sticky top-0 z-10 bg-ink-950/95 text-[10px] uppercase tracking-[0.12em] text-mist-500">
                      <tr className="border-b border-line">
                        <th className="w-9 px-3 py-2" aria-label="Select machine" />
                        <th className="px-2 py-2 font-semibold">Machine</th>
                        <th className="px-3 py-2 font-semibold">Current site</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {data.devices.map((device) => {
                        const checked = selectedDeviceIds.has(device.id);
                        return (
                          <tr
                            key={device.id}
                            className={checked ? "bg-brand-400/[0.06]" : "hover:bg-surface-hover"}
                            data-testid="sites-machine-row"
                          >
                            <td className="px-3 py-2.5 align-middle">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(event) => toggleDeviceSelection(device.id, event.target.checked)}
                                disabled={!data.canAssign || busy !== null}
                                aria-label={`Select ${device.name}`}
                                data-testid="sites-machine-checkbox"
                              />
                            </td>
                            <td className="px-2 py-2.5">
                              <div className="flex min-w-0 items-center gap-2">
                                <span
                                  className={`dot flex-none ${device.online ? "dot-on" : "dot-off"}`}
                                  title={device.online ? "Online" : "Offline"}
                                />
                                <div className="min-w-0">
                                  <Link
                                    to="/devices/$deviceId"
                                    params={{ deviceId: device.id }}
                                    className="block truncate font-medium text-mist-100 no-underline hover:text-brand-200"
                                  >
                                    {device.name}
                                  </Link>
                                  <p className="mt-0.5 truncate font-mono text-[10.5px] text-mist-500">
                                    {device.hostname}
                                  </p>
                                </div>
                              </div>
                            </td>
                            <td className="px-3 py-2.5 align-middle">
                              {device.siteName ? (
                                <span className="badge badge-muted">{device.siteName}</span>
                              ) : (
                                <span className="badge badge-muted text-mist-500">Unassigned</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                <div className="flex flex-wrap items-center gap-2 border-t border-line bg-sunken px-4 py-3">
                  {data.canAssign ? (
                    <>
                      <span className="mr-1 text-xs font-medium text-mist-300" data-testid="sites-selected-count">
                        {selectedCount} selected
                      </span>
                      <label htmlFor="sites-move-target" className="sr-only">
                        Target site
                      </label>
                      <select
                        id="sites-move-target"
                        className="input w-auto py-1.5 text-xs"
                        value={targetSiteId}
                        onChange={(event) => setTargetSiteId(event.target.value)}
                        disabled={busy !== null}
                        data-testid="sites-move-target"
                      >
                        <option value="">Choose site.</option>
                        {data.sites.map((site) => (
                          <option key={site.id} value={site.id}>
                            {site.name}
                          </option>
                        ))}
                        <option value={UNASSIGNED_TARGET}>Unassigned (clear site)</option>
                      </select>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => void handleBulkMove()}
                        disabled={busy !== null || selectedCount === 0 || !targetSiteId}
                        data-testid="sites-move-selected"
                      >
                        {busy === "move" ? (
                          <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Check className="h-3.5 w-3.5" />
                        )}
                        Move selected{selectedCount > 0 ? ` (${selectedCount})` : ""}
                      </button>
                      {selectedCount > 0 && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setSelectedDeviceIds(new Set())}
                          disabled={busy !== null}
                        >
                          Clear selection
                        </button>
                      )}
                    </>
                  ) : (
                    <p className="text-xs text-mist-500">
                      Your role or workspace policy does not allow changing device sites.
                    </p>
                  )}
                </div>
              </>
            )}
          </section>
        </div>

        <aside className="min-w-0 space-y-4">
          <section className="panel overflow-hidden">
            <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-3.5">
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
                You can still assign devices below if your role allows device edits.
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
