import { Link, createFileRoute } from "@tanstack/react-router";
import {
  Check,
  CircleAlert,
  Layers,
  LoaderCircle,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { friendlyError, formatDateTime } from "#/lib/format";
import {
  GROUP_RULE_FIELD_LABELS,
  GROUP_RULE_OPS,
  GROUP_RULE_OP_LABELS,
  OS_NAME_OPTIONS,
  classifyOs,
  describeSmartRules,
  deviceMatchesSmartRules,
  osNameLabel,
  type DeviceGroupView,
  type GroupKind,
  type GroupRule,
  type GroupRuleField,
  type GroupRuleOp,
  type SmartGroupRules,
} from "#/lib/groups";
import {
  createGroupFn,
  deleteGroupFn,
  getGroupsPageFn,
  setStaticGroupMembersFn,
  updateGroupFn,
  type GroupsPageData,
} from "#/server/functions/groups";

export const Route = createFileRoute("/_app/groups")({
  loader: () => getGroupsPageFn(),
  component: GroupsPage,
});

const DEFAULT_RULES: SmartGroupRules = {
  match: "all",
  rules: [{ field: "osName", op: "equals", value: "windows-11" }],
};

const EQUALS_ONLY_FIELDS = new Set<GroupRuleField>(["os", "osName", "siteId", "arch"]);

function defaultRuleValue(field: GroupRuleField, sites: GroupsPageData["sites"]): string {
  switch (field) {
    case "osName":
      return "windows-11";
    case "siteId":
      return sites[0]?.id ?? "";
    case "os":
      return "windows";
    case "arch":
      return "amd64";
    default:
      return "";
  }
}

function kindBadgeClass(kind: DeviceGroupView["kind"]): string {
  if (kind === "predefined") return "badge badge-ok";
  if (kind === "smart") return "badge badge-run";
  return "badge badge-muted";
}

function kindLabel(kind: DeviceGroupView["kind"]): string {
  if (kind === "predefined") return "OS group";
  if (kind === "smart") return "Smart";
  return "Static";
}

function GroupsPage() {
  const initial = Route.useLoaderData();
  const [data, setData] = useState<GroupsPageData>(initial);
  const [hydrated, setHydrated] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [creating, setCreating] = useState(false);
  const [selectedId, setSelectedId] = useState(
    initial.groups.find((group) => !group.predefined)?.id ?? initial.groups[0]?.id ?? "",
  );
  const [draftName, setDraftName] = useState("");
  const [draftDescription, setDraftDescription] = useState("");
  const [draftKind, setDraftKind] = useState<GroupKind>("static");
  const [draftRules, setDraftRules] = useState<SmartGroupRules>(DEFAULT_RULES);
  const [memberIds, setMemberIds] = useState<string[]>([]);
  const [memberSearch, setMemberSearch] = useState("");

  useEffect(() => setHydrated(true), []);

  const selected = data.groups.find((group) => group.id === selectedId) ?? null;

  useEffect(() => {
    if (creating) return;
    const group = data.groups.find((entry) => entry.id === selectedId) ?? null;
    if (!group) {
      if (data.groups[0]) setSelectedId(data.groups[0].id);
      return;
    }
    setDraftName(group.name);
    setDraftDescription(group.description ?? "");
    setDraftKind(group.kind === "smart" ? "smart" : "static");
    setDraftRules(group.rules ?? DEFAULT_RULES);
    setMemberIds(group.memberIds);
    setMemberSearch("");
  }, [selectedId, creating, data.groups]);

  const filteredDevices = useMemo(() => {
    const query = memberSearch.trim().toLowerCase();
    if (!query) return data.devices;
    return data.devices.filter((device) =>
      `${device.name} ${device.hostname} ${device.siteName ?? ""} ${classifyOs(device)} ${device.osVersion ?? ""}`
        .toLowerCase()
        .includes(query),
    );
  }, [data.devices, memberSearch]);

  const selectedMemberSet = useMemo(() => new Set(memberIds), [memberIds]);
  const smartPreviewIds = useMemo(
    () =>
      draftKind === "smart"
        ? data.devices.filter((device) => deviceMatchesSmartRules(device, draftRules)).map((device) => device.id)
        : [],
    [data.devices, draftKind, draftRules],
  );
  const deviceById = useMemo(() => new Map(data.devices.map((device) => [device.id, device])), [data.devices]);

  async function refresh(showSpinner = true) {
    if (showSpinner) setRefreshing(true);
    try {
      const next = await getGroupsPageFn();
      setData(next);
      if (showSpinner) setError(null);
    } catch (cause) {
      if (showSpinner) setError(friendlyError(cause));
    } finally {
      if (showSpinner) setRefreshing(false);
    }
  }

  function startCreate() {
    setCreating(true);
    setSelectedId("");
    setDraftName("");
    setDraftDescription("");
    setDraftKind("static");
    setDraftRules(DEFAULT_RULES);
    setMemberIds([]);
    setMemberSearch("");
    setError(null);
    setNotice(null);
  }

  function selectGroup(groupId: string) {
    setCreating(false);
    setSelectedId(groupId);
    setError(null);
    setNotice(null);
  }

  async function handleSaveGroup(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    setNotice(null);
    if (draftName.trim().length < 2) {
      setError("Group name must be at least 2 characters.");
      return;
    }
    if (draftKind === "smart" && draftRules.rules.some((rule) => !rule.value.trim())) {
      setError("Every smart-group rule needs a value.");
      return;
    }
    setBusy("save-group");
    try {
      if (creating) {
        const result = await createGroupFn({
          data: {
            name: draftName.trim(),
            description: draftDescription.trim(),
            kind: draftKind,
            rules: draftKind === "smart" ? draftRules : null,
          },
        });
        setData(result.page);
        setCreating(false);
        if (result.group) setSelectedId(result.group.id);
        setNotice(`Group "${draftName.trim()}" created.`);
      } else if (selected && !selected.predefined) {
        const result = await updateGroupFn({
          data: {
            groupId: selected.id,
            name: draftName.trim(),
            description: draftDescription.trim(),
            rules: selected.kind === "smart" ? draftRules : null,
          },
        });
        setData(result.page);
        setNotice(`Group "${draftName.trim()}" updated.`);
      }
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  async function handleSaveMembers() {
    if (busy || !selected || selected.kind !== "static") return;
    setBusy("save-members");
    setError(null);
    setNotice(null);
    try {
      const result = await setStaticGroupMembersFn({
        data: { groupId: selected.id, deviceIds: memberIds },
      });
      setData(result.page);
      setNotice(`Membership updated (${memberIds.length} device${memberIds.length === 1 ? "" : "s"}).`);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  async function handleDeleteGroup() {
    if (busy || !selected || selected.predefined) return;
    if (!window.confirm(`Delete group "${selected.name}"? Devices are not deleted.`)) return;
    setBusy("delete-group");
    setError(null);
    setNotice(null);
    try {
      await deleteGroupFn({ data: { groupId: selected.id } });
      const next = await getGroupsPageFn();
      setData(next);
      setSelectedId(next.groups.find((group) => !group.predefined)?.id ?? next.groups[0]?.id ?? "");
      setNotice(`Group "${selected.name}" deleted.`);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  }

  function updateRule(index: number, patch: Partial<GroupRule>) {
    setDraftRules((previous) => ({
      ...previous,
      rules: previous.rules.map((rule, ruleIndex) => (ruleIndex === index ? { ...rule, ...patch } : rule)),
    }));
  }

  function changeRuleField(index: number, field: GroupRuleField) {
    const op: GroupRuleOp = EQUALS_ONLY_FIELDS.has(field) ? "equals" : "contains";
    updateRule(index, { field, op, value: defaultRuleValue(field, data.sites) });
  }

  function addRule() {
    const rule: GroupRule = { field: "hostname", op: "contains", value: "" };
    setDraftRules((previous): SmartGroupRules => ({
      ...previous,
      rules: [...previous.rules, rule].slice(0, 10),
    }));
  }

  function removeRule(index: number) {
    setDraftRules((previous) => ({
      ...previous,
      rules: previous.rules.filter((_, ruleIndex) => ruleIndex !== index),
    }));
  }

  function toggleMember(deviceId: string) {
    setMemberIds((previous) =>
      previous.includes(deviceId) ? previous.filter((id) => id !== deviceId) : [...previous, deviceId],
    );
  }

  const predefinedGroups = data.groups.filter((group) => group.predefined);
  const customGroups = data.groups.filter((group) => !group.predefined);
  const previewIds =
    selected?.kind === "static" ? data.devices.filter((device) => selectedMemberSet.has(device.id)).map((d) => d.id) : smartPreviewIds;
  const readOnly = !data.canAdmin || selected?.predefined;
  const selectedMembers = (selected?.predefined ? selected.memberIds : previewIds)
    .map((id) => deviceById.get(id))
    .filter((device): device is NonNullable<typeof device> => Boolean(device));

  return (
    <div className="fade-in space-y-5" data-hydrated={hydrated}>
      <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Fleet organization</p>
          <h1 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">Groups</h1>
          <p className="mt-1.5 max-w-3xl text-sm text-mist-500">
            Dynamic and static device groups for organizing the fleet and targeting software and patch policies.
            Predefined OS groups update automatically from endpoint data.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => void refresh()} disabled={refreshing} className="btn btn-sm">
            {refreshing ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            Refresh
          </button>
          {data.canAdmin && (
            <button type="button" onClick={startCreate} disabled={busy !== null} className="btn btn-primary btn-sm">
              <Plus className="h-3.5 w-3.5" />
              New group
            </button>
          )}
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
      {notice && (
        <div
          role="status"
          className="flex items-start gap-2.5 rounded-xl border border-emerald-400/20 bg-emerald-400/[0.06] px-4 py-3 text-sm text-emerald-100"
        >
          <Check className="mt-0.5 h-4 w-4 flex-none" />
          <span>{notice}</span>
        </div>
      )}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_440px]">
        <div className="min-w-0 space-y-4">
          <section className="panel overflow-hidden">
            <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] px-4 py-3.5">
              <div className="flex items-center gap-2">
                <Layers className="h-4 w-4 text-mist-500" />
                <div>
                  <h2 className="text-sm font-semibold text-mist-100">Predefined OS groups</h2>
                  <p className="mt-0.5 text-xs text-mist-500">
                    Read-only smart groups; membership is evaluated from each endpoint&apos;s OS and build.
                  </p>
                </div>
              </div>
              <span className="badge badge-ok">{predefinedGroups.length} groups</span>
            </div>
            <ul className="divide-y divide-white/[0.05]">
              {predefinedGroups.map((group) => {
                const active = !creating && selectedId === group.id;
                return (
                  <li key={group.id}>
                    <button
                      type="button"
                      onClick={() => selectGroup(group.id)}
                      className={`flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-white/[0.03] ${
                        active ? "bg-brand-400/[0.06]" : ""
                      }`}
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-[13px] font-medium text-mist-100">{group.name}</span>
                        <span className="mt-0.5 block truncate text-[11px] text-mist-500">{group.description}</span>
                      </span>
                      <span className="badge badge-muted flex-none">{group.memberIds.length} devices</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>

          <section className="panel overflow-hidden">
            <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] px-4 py-3.5">
              <div className="flex items-center gap-2">
                <Layers className="h-4 w-4 text-mist-500" />
                <div>
                  <h2 className="text-sm font-semibold text-mist-100">Custom groups ({customGroups.length})</h2>
                  <p className="mt-0.5 text-xs text-mist-500">
                    Static groups use explicit membership; smart groups auto-update from match rules.
                  </p>
                </div>
              </div>
            </div>
            {customGroups.length === 0 ? (
              <div className="px-6 py-10 text-center">
                <p className="text-sm font-medium text-mist-300">No custom groups yet</p>
                <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-mist-500">
                  {data.canAdmin
                    ? "Create a static group for hand-picked devices, or a smart group with rules like OS name, site, hostname, or agent version."
                    : "Ask a workspace owner or admin to create custom groups."}
                </p>
                {data.canAdmin && (
                  <button type="button" onClick={startCreate} className="btn btn-primary btn-sm mt-4">
                    <Plus className="h-3.5 w-3.5" /> New group
                  </button>
                )}
              </div>
            ) : (
              <ul className="divide-y divide-white/[0.05]">
                {customGroups.map((group) => {
                  const active = !creating && selectedId === group.id;
                  return (
                    <li key={group.id}>
                      <button
                        type="button"
                        onClick={() => selectGroup(group.id)}
                        className={`block w-full px-4 py-3 text-left transition-colors hover:bg-white/[0.03] ${
                          active ? "bg-brand-400/[0.06]" : ""
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="min-w-0">
                            <span className="flex flex-wrap items-center gap-2">
                              <span className="truncate text-[13px] font-medium text-mist-100">{group.name}</span>
                              <span className={kindBadgeClass(group.kind)}>{kindLabel(group.kind)}</span>
                            </span>
                            {group.description ? (
                              <span className="mt-1 block truncate text-[11px] text-mist-500">{group.description}</span>
                            ) : null}
                          </span>
                          <span className="badge badge-muted flex-none">
                            {group.memberIds.length} device{group.memberIds.length === 1 ? "" : "s"}
                          </span>
                        </div>
                        <p className="mt-2 truncate font-mono text-[11px] text-mist-500">
                          {group.kind === "smart" ? describeSmartRules(group.rules) : "Manual membership"}
                        </p>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>

        <aside className="min-w-0 space-y-4">
          {creating || selected ? (
            <section className="panel overflow-hidden">
              <div className="flex items-start justify-between gap-2 border-b border-white/[0.06] px-4 py-3.5">
                <div className="min-w-0">
                  <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-brand-300">
                    {creating ? "New custom group" : kindLabel(selected!.kind)}
                  </p>
                  <h2 className="mt-1 truncate text-sm font-semibold text-mist-100">
                    {creating ? "Create group" : selected!.name}
                  </h2>
                  {!creating && selected!.description ? (
                    <p className="mt-1 text-[11.5px] leading-relaxed text-mist-500">{selected!.description}</p>
                  ) : null}
                </div>
                {!creating && !selected!.predefined && data.canAdmin && (
                  <button
                    type="button"
                    className="btn btn-sm btn-icon text-red-200"
                    onClick={() => void handleDeleteGroup()}
                    disabled={busy !== null}
                    title={`Delete ${selected!.name}`}
                    aria-label={`Delete group ${selected!.name}`}
                  >
                    {busy === "delete-group" ? (
                      <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Trash2 className="h-3.5 w-3.5" />
                    )}
                  </button>
                )}
                {creating && (
                  <button
                    type="button"
                    className="btn btn-sm btn-icon"
                    onClick={() => {
                      setCreating(false);
                      setSelectedId(customGroups[0]?.id ?? predefinedGroups[0]?.id ?? "");
                    }}
                    title="Cancel new group"
                    aria-label="Cancel new group"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              {selected?.predefined ? (
                <div className="space-y-3 p-4">
                  <p className="text-xs leading-relaxed text-mist-400">{selected.description}</p>
                  <div>
                    <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                      Matching devices ({selectedMembers.length})
                    </p>
                    {selectedMembers.length === 0 ? (
                      <p className="mt-2 text-[11.5px] text-mist-500">No workspace devices match this OS group yet.</p>
                    ) : (
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {selectedMembers.map((device) => (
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
                    )}
                  </div>
                  <p className="text-[11px] leading-relaxed text-mist-500">
                    Membership updates automatically when device OS/build data changes. Classification uses the OS
                    version plus the latest Windows Update scan caption when available.
                  </p>
                </div>
              ) : readOnly ? (
                <div className="space-y-3 p-4">
                  <p className="text-xs leading-relaxed text-mist-500">
                    {selected?.description || "No description."}
                  </p>
                  {selected?.kind === "smart" ? (
                    <div>
                      <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">Rules</p>
                      <p className="mt-1 text-[12px] text-mist-200">{describeSmartRules(selected.rules)}</p>
                    </div>
                  ) : null}
                  <div>
                    <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                      Members ({selectedMembers.length})
                    </p>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {selectedMembers.map((device) => (
                        <Link
                          key={device.id}
                          to="/devices/$deviceId"
                          params={{ deviceId: device.id }}
                          className="badge badge-muted no-underline hover:border-brand-400/30 hover:text-brand-200"
                        >
                          {device.name}
                        </Link>
                      ))}
                      {selectedMembers.length === 0 && <span className="text-[11.5px] text-mist-500">None</span>}
                    </div>
                  </div>
                  <p className="text-[11px] leading-relaxed text-mist-500">
                    Workspace owners/admins manage group definitions and membership.
                  </p>
                </div>
              ) : (
                <>
                  <form onSubmit={handleSaveGroup} className="space-y-3 border-b border-white/[0.06] p-4">
                    <div>
                      <label htmlFor="group-name" className="label">
                        Group name
                      </label>
                      <input
                        id="group-name"
                        className="input"
                        required
                        minLength={2}
                        maxLength={80}
                        value={draftName}
                        onChange={(event) => setDraftName(event.target.value)}
                        placeholder="Front desk PCs"
                      />
                    </div>
                    {creating && (
                      <div>
                        <label htmlFor="group-kind" className="label">
                          Group type
                        </label>
                        <select
                          id="group-kind"
                          className="input"
                          value={draftKind}
                          onChange={(event) => setDraftKind(event.target.value as GroupKind)}
                        >
                          <option value="static">Static - pick devices manually</option>
                          <option value="smart">Smart - evaluate rules automatically</option>
                        </select>
                      </div>
                    )}
                    <div>
                      <label htmlFor="group-description" className="label">
                        Description{" "}
                        <span className="font-normal normal-case tracking-normal text-mist-500">(optional)</span>
                      </label>
                      <input
                        id="group-description"
                        className="input"
                        maxLength={240}
                        value={draftDescription}
                        onChange={(event) => setDraftDescription(event.target.value)}
                        placeholder="What this group is for"
                      />
                    </div>

                    {draftKind === "smart" && (
                      <div className="rounded-lg border border-white/[0.07] bg-black/15 p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">Rules</p>
                          <div className="flex items-center gap-2">
                            <label htmlFor="group-match" className="text-[11px] text-mist-500">
                              Match
                            </label>
                            <select
                              id="group-match"
                              className="input w-auto py-1 text-xs"
                              value={draftRules.match}
                              onChange={(event) =>
                                setDraftRules((previous) => ({
                                  ...previous,
                                  match: event.target.value as "all" | "any",
                                }))
                              }
                            >
                              <option value="all">ALL rules</option>
                              <option value="any">ANY rule</option>
                            </select>
                          </div>
                        </div>
                        <div className="mt-2.5 space-y-2">
                          {draftRules.rules.map((rule, index) => (
                            <div key={index} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.3fr)_auto] gap-1.5">
                              <select
                                aria-label={`Rule ${index + 1} field`}
                                className="input min-w-0 py-1.5 text-[11.5px]"
                                value={rule.field}
                                onChange={(event) =>
                                  changeRuleField(index, event.target.value as GroupRuleField)
                                }
                              >
                                {(Object.keys(GROUP_RULE_FIELD_LABELS) as GroupRuleField[]).map((field) => (
                                  <option key={field} value={field}>
                                    {GROUP_RULE_FIELD_LABELS[field]}
                                  </option>
                                ))}
                              </select>
                              <select
                                aria-label={`Rule ${index + 1} operator`}
                                className="input min-w-0 py-1.5 text-[11.5px]"
                                value={rule.op}
                                onChange={(event) =>
                                  updateRule(index, { op: event.target.value as GroupRuleOp })
                                }
                              >
                                {(EQUALS_ONLY_FIELDS.has(rule.field) ? (["equals"] as const) : GROUP_RULE_OPS).map(
                                  (op) => (
                                    <option key={op} value={op}>
                                      {GROUP_RULE_OP_LABELS[op]}
                                    </option>
                                  ),
                                )}
                              </select>
                              {rule.field === "osName" ? (
                                <select
                                  aria-label={`Rule ${index + 1} value`}
                                  className="input min-w-0 py-1.5 text-[11.5px]"
                                  value={rule.value}
                                  onChange={(event) => updateRule(index, { value: event.target.value })}
                                >
                                  {OS_NAME_OPTIONS.map((option) => (
                                    <option key={option.value} value={option.value}>
                                      {option.label}
                                    </option>
                                  ))}
                                </select>
                              ) : rule.field === "siteId" ? (
                                <select
                                  aria-label={`Rule ${index + 1} value`}
                                  className="input min-w-0 py-1.5 text-[11.5px]"
                                  value={rule.value}
                                  onChange={(event) => updateRule(index, { value: event.target.value })}
                                >
                                  {data.sites.length === 0 && <option value="">No sites yet</option>}
                                  {data.sites.map((site) => (
                                    <option key={site.id} value={site.id}>
                                      {site.name}
                                    </option>
                                  ))}
                                </select>
                              ) : (
                                <input
                                  aria-label={`Rule ${index + 1} value`}
                                  className="input min-w-0 py-1.5 text-[11.5px]"
                                  value={rule.value}
                                  onChange={(event) => updateRule(index, { value: event.target.value })}
                                  placeholder={
                                    rule.field === "os"
                                      ? "windows"
                                      : rule.field === "arch"
                                        ? "amd64"
                                        : rule.field === "agentVersion"
                                          ? "0.11"
                                          : "value"
                                  }
                                />
                              )}
                              <button
                                type="button"
                                className="btn btn-sm btn-icon text-red-200"
                                onClick={() => removeRule(index)}
                                disabled={draftRules.rules.length <= 1}
                                title="Remove rule"
                                aria-label={`Remove rule ${index + 1}`}
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          ))}
                        </div>
                        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={addRule}
                            disabled={draftRules.rules.length >= 10}
                          >
                            <Plus className="h-3.5 w-3.5" /> Add rule
                          </button>
                          <span className="text-[11px] text-mist-500">
                            Matches {smartPreviewIds.length} device{smartPreviewIds.length === 1 ? "" : "s"} right now
                          </span>
                        </div>
                        <p className="mt-2 text-[10.5px] leading-relaxed text-mist-500">
                          {describeSmartRules(draftRules)}
                        </p>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-2">
                      <button type="submit" disabled={busy !== null} className="btn btn-primary btn-sm">
                        {busy === "save-group" ? (
                          <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Check className="h-3.5 w-3.5" />
                        )}
                        {creating ? "Create group" : "Save changes"}
                      </button>
                      {!creating && selected && !selected.predefined && (
                        <span className="text-[11px] text-mist-500">
                          Updated {formatDateTime(selected.updatedAt)}
                        </span>
                      )}
                    </div>
                  </form>

                  {!creating && selected && selected.kind === "static" && (
                    <div className="p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                            Static membership ({memberIds.length} selected)
                          </p>
                          <p className="mt-0.5 text-[11px] text-mist-500">
                            Pick devices to include in this group.
                          </p>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() =>
                              setMemberIds((previous) => [
                                ...new Set([...previous, ...filteredDevices.map((device) => device.id)]),
                              ])
                            }
                          >
                            Select shown
                          </button>
                          <button type="button" className="btn btn-sm" onClick={() => setMemberIds([])}>
                            Clear
                          </button>
                        </div>
                      </div>
                      <input
                        aria-label="Search devices for group membership"
                        className="input mt-2.5 py-1.5 text-xs"
                        value={memberSearch}
                        onChange={(event) => setMemberSearch(event.target.value)}
                        placeholder="Search devices, hostnames, sites, OS..."
                      />
                      <div className="mt-2 max-h-[300px] overflow-y-auto rounded-lg border border-white/[0.06] bg-black/15">
                        {filteredDevices.length === 0 ? (
                          <p className="px-3 py-4 text-xs text-mist-500">No devices match this search.</p>
                        ) : (
                          <ul className="divide-y divide-white/[0.04]">
                            {filteredDevices.map((device) => (
                              <li key={device.id}>
                                <label className="flex cursor-pointer items-center gap-2.5 px-3 py-2 hover:bg-white/[0.02]">
                                  <input
                                    type="checkbox"
                                    checked={selectedMemberSet.has(device.id)}
                                    onChange={() => toggleMember(device.id)}
                                    aria-label={`Include ${device.name} in group`}
                                  />
                                  <span className="min-w-0 flex-1">
                                    <span className="block truncate text-[12px] text-mist-100">{device.name}</span>
                                    <span className="block truncate text-[10.5px] text-mist-500">
                                      {device.hostname} · {osNameLabel(classifyOs(device))} · {device.siteName ?? "Unassigned"}
                                    </span>
                                  </span>
                                </label>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[11px] text-mist-500">
                          {memberIds.length} selected · {data.devices.length} total devices
                        </span>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => void handleSaveMembers()}
                          disabled={busy !== null}
                        >
                          {busy === "save-members" ? (
                            <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Check className="h-3.5 w-3.5" />
                          )}
                          Save membership
                        </button>
                      </div>
                    </div>
                  )}

                  {!creating && selected && selected.kind === "smart" && (
                    <div className="p-4">
                      <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                        Matching devices ({smartPreviewIds.length})
                      </p>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {smartPreviewIds.slice(0, 40).map((deviceId) => {
                          const device = deviceById.get(deviceId);
                          return device ? (
                            <Link
                              key={device.id}
                              to="/devices/$deviceId"
                              params={{ deviceId: device.id }}
                              className="badge badge-muted no-underline hover:border-brand-400/30 hover:text-brand-200"
                            >
                              {device.name}
                            </Link>
                          ) : null;
                        })}
                        {smartPreviewIds.length > 40 && (
                          <span className="text-[11px] text-mist-500">+{smartPreviewIds.length - 40} more</span>
                        )}
                        {smartPreviewIds.length === 0 && (
                          <span className="text-[11.5px] text-mist-500">No devices match these rules yet.</span>
                        )}
                      </div>
                    </div>
                  )}
                </>
              )}
            </section>
          ) : (
            <section className="panel p-6 text-center">
              <Layers className="mx-auto h-5 w-5 text-mist-500" />
              <p className="mt-2 text-sm font-medium text-mist-300">Select a group</p>
              <p className="mt-1 text-xs leading-relaxed text-mist-500">
                Choose a group on the left to inspect its devices, edit rules, or manage static membership.
              </p>
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}
