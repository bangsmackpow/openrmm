import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import type { PatchUpdate } from "@rmm/protocol";
import {
  Calendar,
  CircleAlert,
  Clock,
  History,
  LoaderCircle,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Shield,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { PatchRebootCountdown } from "#/components/PatchRebootBanner";
import { useAppAccess } from "#/lib/access-client";
import { formatDateTime, formatRelativeTime, friendlyError } from "#/lib/format";
import { useGatewayEvents } from "#/lib/use-gateway-events";
import {
  describeMaintenanceWindow,
  formatMinuteOfDay,
  parseTimeInputToMinute,
  PATCH_MAINTENANCE_DAY_LABELS,
  PATCH_MAINTENANCE_TIMEZONES,
  PATCH_POLICY_DEFAULT_PRECEDENCE,
  PATCH_POLICY_MAX_DEADLINE_DAYS,
  PATCH_POLICY_MAX_DEFERRAL_DAYS,
  PATCH_POLICY_MAX_PRECEDENCE,
  PATCH_REBOOT_MODES,
  PATCH_UPDATE_SCOPE_LABELS,
  PATCH_UPDATE_SCOPES,
  type PatchPolicyView,
  type PatchRebootMode,
  type PatchUpdateScope,
} from "#/lib/patch-policies";
import {
  POLICY_TARGET_TYPE_LABELS,
  POLICY_TARGET_TYPES,
  resolvePolicyTargetDeviceIds,
  type PolicyTargetType,
} from "#/lib/policy-targets";
import {
  cancelPatchOperationFn,
  cancelPatchRebootFn,
  getPatchesPageFn,
  installPatchUpdatesFn,
  requestPatchRebootFn,
  requestPatchScanFn,
  reschedulePatchOperationFn,
  runScheduledPatchOperationFn,
  schedulePatchInstallFn,
  type PatchDeviceView,
} from "#/server/functions/patches";
import {
  createPatchPolicyFn,
  deletePatchPolicyFn,
  setPatchPolicyEnabledFn,
  updatePatchPolicyFn,
} from "#/server/functions/patch-policies";
import {
  isCriticalPatchUpdate,
  isPatchOperationActive,
  isSecurityPatchUpdate,
  type PatchOperationView,
  type StoredPatchUpdate,
} from "#/server/patches/shared";

export const Route = createFileRoute("/_app/patches")({
  validateSearch: (search: Record<string, unknown>): { device?: string } => ({
    device: typeof search.device === "string" && search.device.trim() ? search.device : undefined,
  }),
  loader: () => getPatchesPageFn(),
  component: PatchesPage,
});

const CATEGORY_ORDER = [
  "Security Updates",
  "Critical Updates",
  "Definition Updates",
  "Update Rollups",
  "Feature Packs",
  "Service Packs",
  "Updates",
  "Tools",
];

function updateCategory(update: PatchUpdate): string {
  if (update.isDriver || update.categories.some((category) => category.toLowerCase() === "drivers")) {
    return "Drivers";
  }
  for (const category of CATEGORY_ORDER) {
    const match = update.categories.find((item) => item.trim().toLowerCase() === category.toLowerCase());
    if (match) return category;
  }
  return update.categories[0]?.trim() || "Other updates";
}

function categoryRank(category: string): number {
  if (category === "Drivers") return 100;
  const index = CATEGORY_ORDER.indexOf(category);
  return index >= 0 ? index : 99;
}

function formatBytes(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return "—";
  const mb = bytes / 1024 ** 2;
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  return `${Math.max(1, Math.round(mb))} MB`;
}

function rebootBehaviorLabel(value: string | undefined): string {
  switch ((value ?? "").toLowerCase()) {
    case "never":
      return "No restart";
    case "always":
      return "Restart required";
    case "canrequestreboot":
      return "May require restart";
    default:
      return value || "Unknown";
  }
}

function isStaleScan(scannedAt: string | null): boolean {
  if (!scannedAt) return false;
  const parsed = Date.parse(scannedAt);
  return Number.isFinite(parsed) && Date.now() - parsed > 48 * 60 * 60 * 1000;
}

function patchStatusInfo(device: PatchDeviceView): { label: string; className: string } {
  const patch = device.patch;
  if (!patch) return { label: "Not scanned", className: "badge badge-muted" };
  if (patch.state === "error") return { label: "Scan failed", className: "badge badge-fail" };
  if (patch.rebootRequired) return { label: "Reboot required", className: "badge badge-warn" };
  if (patch.missingCount === 0) return { label: "Up to date", className: "badge badge-ok" };
  if (isStaleScan(patch.scannedAt)) return { label: "Scan stale", className: "badge badge-muted" };
  return { label: "Updates available", className: "badge badge-warn" };
}

function operationStatusBadge(status: string): { label: string; className: string } {
  switch (status) {
    case "scheduled":
      return { label: "Scheduled", className: "badge badge-run" };
    case "waiting":
      return { label: "Waiting for device", className: "badge badge-warn" };
    case "queued":
      return { label: "Queued", className: "badge badge-run" };
    case "dispatched":
      return { label: "Dispatched", className: "badge badge-run" };
    case "running":
      return { label: "Running", className: "badge badge-run" };
    case "cancelling":
      return { label: "Canceling", className: "badge badge-warn" };
    case "succeeded":
      return { label: "Succeeded", className: "badge badge-ok" };
    case "partial":
      return { label: "Partially applied", className: "badge badge-warn" };
    case "failed":
      return { label: "Failed", className: "badge badge-fail" };
    case "cancelled":
      return { label: "Canceled", className: "badge badge-muted" };
    case "interrupted":
      return { label: "Interrupted", className: "badge badge-fail" };
    case "missed":
      return { label: "Missed", className: "badge badge-fail" };
    default:
      return { label: status, className: "badge badge-muted" };
  }
}

function operationResultSummary(operation: PatchOperationView): string {
  if (!operation.results || operation.results.length === 0) return "";
  let succeeded = 0;
  let withErrors = 0;
  let failed = 0;
  let skipped = 0;
  for (const result of operation.results) {
    if (result.result === "succeeded") succeeded += 1;
    else if (result.result === "succeededWithErrors") withErrors += 1;
    else if (result.result === "skipped") skipped += 1;
    else failed += 1;
  }
  const parts: string[] = [];
  if (succeeded > 0) parts.push(`${succeeded} installed`);
  if (withErrors > 0) parts.push(`${withErrors} applied with errors`);
  if (failed > 0) parts.push(`${failed} failed`);
  if (skipped > 0) parts.push(`${skipped} already installed / not applicable`);
  return parts.join(" · ");
}

function stageLabel(operation: PatchOperationView): string {
  if (operation.status === "scheduled") {
    return operation.scheduledFor ? `Scheduled for ${formatDateTime(operation.scheduledFor)}` : "Scheduled";
  }
  if (operation.status === "waiting") {
    const time = operation.scheduledFor ? formatDateTime(operation.scheduledFor) : "the scheduled time";
    return `Waiting for device since ${time} (retrying for 30 minutes)`;
  }
  if (operation.status === "dispatched" || operation.status === "queued") return "Waiting for the endpoint to start";
  if (operation.status === "running" && operation.stage) {
    const stage = operation.stage.replace(/_/g, " ");
    return stage.charAt(0).toUpperCase() + stage.slice(1);
  }
  if (operation.status === "cancelling") return "Canceling on the endpoint…";
  return operation.message ?? "";
}

function localScheduleInputValue(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function defaultScheduleValue(): string {
  const date = new Date(Date.now() + 15 * 60 * 1000);
  date.setSeconds(0, 0);
  date.setMinutes(Math.ceil(date.getMinutes() / 5) * 5);
  return localScheduleInputValue(date);
}

function optionalScheduleValue(scheduledFor: string | null): string {
  if (!scheduledFor) return defaultScheduleValue();
  const date = new Date(scheduledFor);
  if (!Number.isFinite(date.getTime())) return defaultScheduleValue();
  return localScheduleInputValue(date);
}

function SectionCard({
  label,
  value,
  detail,
}: {
  label: string;
  value: string;
  detail: string;
}) {
  return (
    <div className="panel px-4 py-3.5">
      <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">{label}</p>
      <p className="mt-1.5 text-xl font-semibold tabular-nums text-mist-100">{value}</p>
      <p className="mt-1 text-[11px] text-mist-500">{detail}</p>
    </div>
  );
}

function PatchesPage() {
  const initial = Route.useLoaderData();
  const search = Route.useSearch();
  const navigate = useNavigate();
  const access = useAppAccess();
  const canOperatePatches = access.permissions.patches;
  const [data, setData] = useState(initial);
  const [hydrated, setHydrated] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [scanningDeviceId, setScanningDeviceId] = useState<string | null>(null);
  const [busyOperationId, setBusyOperationId] = useState<string | null>(null);
  const [cancelingRebootId, setCancelingRebootId] = useState<string | null>(null);
  const [policyForm, setPolicyForm] = useState<{
    policyId: string | null;
    name: string;
    targetType: PolicyTargetType;
    targetId: string;
    enabled: boolean;
    precedence: number;
    deferralDays: number;
    updateScope: PatchUpdateScope;
    rebootMode: PatchRebootMode;
    maintenanceDays: number[];
    maintenanceStart: string;
    maintenanceEnd: string;
    maintenanceTimezone: string;
    deadlineDays: number;
    submitting: boolean;
    error: string | null;
  } | null>(null);
  const [policyBusy, setPolicyBusy] = useState<string | null>(null);
  const [policyNotice, setPolicyNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const scheduledRefresh = useRef<number | null>(null);

  const [installDialog, setInstallDialog] = useState<{
    deviceId: string;
    deviceName: string;
    targets: PatchUpdate[];
    mode: "now" | "schedule";
    scheduledFor: string;
    rebootMode: "never" | "if_required";
    submitting: boolean;
    error: string | null;
  } | null>(null);
  const [rebootDialog, setRebootDialog] = useState<{
    deviceId: string;
    deviceName: string;
    submitting: boolean;
    error: string | null;
  } | null>(null);
  const [rescheduleDialog, setRescheduleDialog] = useState<{
    operationId: string;
    deviceName: string;
    scheduledFor: string;
    submitting: boolean;
    error: string | null;
  } | null>(null);

  const selectedDeviceId =
    search.device && data.devices.some((device) => device.id === search.device) ? search.device : null;
  const selectedDevice = selectedDeviceId
    ? data.devices.find((device) => device.id === selectedDeviceId) ?? null
    : null;
  const selectedPatch = selectedDevice?.patch ?? null;
  const selectedIsWindows = selectedDevice ? selectedDevice.os.trim().toLowerCase().includes("windows") : true;

  const onlineCount = data.devices.filter((device) => device.online).length;
  const reportingCount = data.devices.filter((device) => device.patch?.scannedAt).length;
  const totalMissing = data.devices.reduce((sum, device) => sum + (device.patch?.missingCount ?? 0), 0);
  const totalSecurity = data.devices.reduce((sum, device) => sum + (device.patch?.securityCount ?? 0), 0);
  const totalCritical = data.devices.reduce((sum, device) => sum + (device.patch?.criticalCount ?? 0), 0);
  const rebootRequiredCount = data.devices.filter((device) => device.patch?.rebootRequired).length;
  const scanIssueCount = data.devices.filter(
    (device) => !device.patch || device.patch.state === "error",
  ).length;
  const activeOperations = data.operations.filter((operation) => isPatchOperationActive(operation.status));
  const historyOperations = data.operations
    .filter((operation) => !isPatchOperationActive(operation.status))
    .slice(0, 20);
  const scheduledOperations = activeOperations.filter(
    (operation) => operation.status === "scheduled" || operation.status === "waiting",
  );

  const groupedUpdates = useMemo(() => {
    const groups = new Map<string, StoredPatchUpdate[]>();
    for (const update of selectedPatch?.updates ?? []) {
      const category = updateCategory(update);
      const list = groups.get(category) ?? [];
      list.push(update);
      groups.set(category, list);
    }
    return [...groups.entries()]
      .sort((left, right) => categoryRank(left[0]) - categoryRank(right[0]) || left[0].localeCompare(right[0]))
      .map(([category, updates]) => ({ category, updates }));
  }, [selectedPatch]);

  useEffect(() => {
    setSelectedIds((previous) => {
      const valid = previous.filter((id) => selectedPatch?.updates.some((update) => update.updateId === id));
      return valid.length === previous.length ? previous : valid;
    });
  }, [selectedPatch]);

  async function refreshPage(showSpinner = false) {
    if (showSpinner) {
      setRefreshing(true);
      setError(null);
    }
    try {
      const next = await getPatchesPageFn();
      setData(next);
    } catch (cause) {
      if (showSpinner) setError(friendlyError(cause));
    } finally {
      if (showSpinner) setRefreshing(false);
    }
  }

  function scheduleRefresh() {
    if (scheduledRefresh.current !== null) return;
    scheduledRefresh.current = window.setTimeout(() => {
      scheduledRefresh.current = null;
      void refreshPage();
    }, 300);
  }

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshPage();
    }, 15_000);
    return () => {
      window.clearInterval(timer);
      if (scheduledRefresh.current !== null) window.clearTimeout(scheduledRefresh.current);
    };
  }, []);

  const { connected } = useGatewayEvents((event) => {
    if (event.type === "patch.status" || event.type === "patch.operation" || event.type === "device.presence") {
      scheduleRefresh();
    }
  });

  useEffect(() => setHydrated(true), []);

  useEffect(() => {
    if (connected) void refreshPage();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected]);

  function selectDevice(deviceId: string | null) {
    void navigate({ to: "/patches", search: deviceId ? { device: deviceId } : {} });
  }

  async function handleScan(device: Pick<PatchDeviceView, "id" | "online">) {
    setScanningDeviceId(device.id);
    setNotice(null);
    try {
      await requestPatchScanFn({ data: { deviceId: device.id } });
      setNotice({ tone: "ok", text: "Scan requested. Missing updates will refresh when the endpoint finishes." });
    } catch (cause) {
      setNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setScanningDeviceId(null);
    }
  }

  async function handleCancelReboot(deviceId: string) {
    setCancelingRebootId(deviceId);
    setNotice(null);
    try {
      await cancelPatchRebootFn({ data: { deviceId } });
      setNotice({ tone: "ok", text: "Scheduled restart canceled." });
      await refreshPage();
    } catch (cause) {
      setNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setCancelingRebootId(null);
    }
  }

  function openInstallDialog(mode: "now" | "schedule") {
    if (!canOperatePatches || !selectedDevice || !selectedPatch) return;
    const targets = selectedPatch.updates.filter((update) => selectedIds.includes(update.updateId));
    if (targets.length === 0) {
      setNotice({ tone: "warn", text: "Select at least one update first." });
      return;
    }
    setNotice(null);
    setInstallDialog({
      deviceId: selectedDevice.id,
      deviceName: selectedDevice.name,
      targets,
      mode,
      scheduledFor: defaultScheduleValue(),
      rebootMode: "never",
      submitting: false,
      error: null,
    });
  }

  async function submitInstallDialog() {
    if (!installDialog) return;
    setInstallDialog((previous) => (previous ? { ...previous, submitting: true, error: null } : previous));
    try {
      if (installDialog.mode === "schedule") {
        const scheduledDate = new Date(installDialog.scheduledFor);
        if (!installDialog.scheduledFor || !Number.isFinite(scheduledDate.getTime())) {
          throw new Error("Choose a valid date and time.");
        }
        await schedulePatchInstallFn({
          data: {
            deviceId: installDialog.deviceId,
            updateIds: installDialog.targets.map((update) => update.updateId),
            rebootMode: installDialog.rebootMode,
            scheduledFor: scheduledDate.toISOString(),
          },
        });
        setNotice({
          tone: "ok",
          text: `Install scheduled for ${formatDateTime(scheduledDate.toISOString())} (${installDialog.targets.length} update${installDialog.targets.length === 1 ? "" : "s"}).`,
        });
      } else {
        await installPatchUpdatesFn({
          data: {
            deviceId: installDialog.deviceId,
            updateIds: installDialog.targets.map((update) => update.updateId),
            rebootMode: installDialog.rebootMode,
          },
        });
        setNotice({
          tone: "ok",
          text: `Install pushed to ${installDialog.deviceName} (${installDialog.targets.length} update${installDialog.targets.length === 1 ? "" : "s"}).`,
        });
      }
      setSelectedIds([]);
      setInstallDialog(null);
      await refreshPage();
    } catch (cause) {
      setInstallDialog((previous) =>
        previous ? { ...previous, submitting: false, error: friendlyError(cause) } : previous,
      );
    }
  }

  async function submitRebootDialog() {
    if (!rebootDialog) return;
    setRebootDialog((previous) => (previous ? { ...previous, submitting: true, error: null } : previous));
    try {
      await requestPatchRebootFn({ data: { deviceId: rebootDialog.deviceId } });
      setNotice({
        tone: "ok",
        text: `Restart scheduled on ${rebootDialog.deviceName}. A 60-second countdown is now active.`,
      });
      setRebootDialog(null);
      await refreshPage();
    } catch (cause) {
      setRebootDialog((previous) =>
        previous ? { ...previous, submitting: false, error: friendlyError(cause) } : previous,
      );
    }
  }

  async function handleRunScheduled(operation: PatchOperationView) {
    setBusyOperationId(operation.id);
    setNotice(null);
    try {
      await runScheduledPatchOperationFn({ data: { operationId: operation.id } });
      setNotice({
        tone: "ok",
        text: `Patch install sent to ${operation.deviceName ?? "the device"} now.`,
      });
      await refreshPage();
    } catch (cause) {
      setNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setBusyOperationId(null);
    }
  }

  async function handleCancelOperation(operation: PatchOperationView) {
    const name = operation.deviceName ?? "this device";
    const when = operation.scheduledFor ? ` scheduled for ${formatDateTime(operation.scheduledFor)}` : "";
    const prompt =
      operation.status === "scheduled" || operation.status === "waiting"
        ? `Cancel the scheduled patch install on ${name}${when}?`
        : `Cancel the running patch operation on ${name}? The endpoint will stop the installer process.`;
    if (!window.confirm(prompt)) return;
    setBusyOperationId(operation.id);
    setNotice(null);
    try {
      await cancelPatchOperationFn({ data: { operationId: operation.id } });
      setNotice({
        tone: "ok",
        text:
          operation.status === "scheduled" || operation.status === "waiting"
            ? "Scheduled patch install canceled."
            : "Cancel requested; the endpoint is stopping the operation.",
      });
      await refreshPage();
    } catch (cause) {
      setNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setBusyOperationId(null);
    }
  }

  async function submitRescheduleDialog() {
    if (!rescheduleDialog) return;
    setRescheduleDialog((previous) => (previous ? { ...previous, submitting: true, error: null } : previous));
    try {
      const date = new Date(rescheduleDialog.scheduledFor);
      if (!rescheduleDialog.scheduledFor || !Number.isFinite(date.getTime())) {
        throw new Error("Choose a valid date and time.");
      }
      await reschedulePatchOperationFn({
        data: { operationId: rescheduleDialog.operationId, scheduledFor: date.toISOString() },
      });
      setNotice({ tone: "ok", text: `Patch install rescheduled for ${formatDateTime(date.toISOString())}.` });
      setRescheduleDialog(null);
      await refreshPage();
    } catch (cause) {
      setRescheduleDialog((previous) =>
        previous ? { ...previous, submitting: false, error: friendlyError(cause) } : previous,
      );
    }
  }

  function openCreatePatchPolicy() {
    setPolicyNotice(null);
    setPolicyForm({
      policyId: null,
      name: "",
      targetType: "all",
      targetId: "",
      enabled: true,
      precedence: PATCH_POLICY_DEFAULT_PRECEDENCE,
      deferralDays: 0,
      updateScope: "security_critical",
      rebootMode: "never",
      maintenanceDays: [],
      maintenanceStart: "",
      maintenanceEnd: "",
      maintenanceTimezone: "UTC",
      deadlineDays: 0,
      submitting: false,
      error: null,
    });
  }

  function openEditPatchPolicy(policy: PatchPolicyView) {
    setPolicyNotice(null);
    setPolicyForm({
      policyId: policy.id,
      name: policy.name,
      targetType: policy.targetType,
      targetId: policy.targetId ?? "",
      enabled: policy.enabled,
      precedence: policy.precedence,
      deferralDays: policy.deferralDays,
      updateScope: policy.updateScope,
      rebootMode: policy.rebootMode,
      maintenanceDays: [...policy.maintenanceDays],
      maintenanceStart: formatMinuteOfDay(policy.maintenanceStartMinute),
      maintenanceEnd: formatMinuteOfDay(policy.maintenanceEndMinute),
      maintenanceTimezone: policy.maintenanceTimezone,
      deadlineDays: policy.deadlineDays,
      submitting: false,
      error: null,
    });
  }

  function setPolicyError(message: string) {
    setPolicyForm((previous) => (previous ? { ...previous, error: message } : previous));
  }

  async function submitPatchPolicy() {
    if (!policyForm) return;
    const name = policyForm.name.trim();
    if (name.length < 2) {
      setPolicyError("Policy name must be at least 2 characters.");
      return;
    }
    if (policyForm.targetType !== "all" && !policyForm.targetId) {
      setPolicyError("Choose a target for this policy.");
      return;
    }
    if (
      !Number.isInteger(policyForm.precedence) ||
      policyForm.precedence < 0 ||
      policyForm.precedence > PATCH_POLICY_MAX_PRECEDENCE
    ) {
      setPolicyError(`Precedence must be a whole number from 0 to ${PATCH_POLICY_MAX_PRECEDENCE}.`);
      return;
    }
    if (
      !Number.isInteger(policyForm.deferralDays) ||
      policyForm.deferralDays < 0 ||
      policyForm.deferralDays > PATCH_POLICY_MAX_DEFERRAL_DAYS
    ) {
      setPolicyError(`Deferral days must be a whole number from 0 to ${PATCH_POLICY_MAX_DEFERRAL_DAYS}.`);
      return;
    }
    if (
      !Number.isInteger(policyForm.deadlineDays) ||
      policyForm.deadlineDays < 0 ||
      policyForm.deadlineDays > PATCH_POLICY_MAX_DEADLINE_DAYS
    ) {
      setPolicyError(`Deadline days must be a whole number from 0 to ${PATCH_POLICY_MAX_DEADLINE_DAYS}.`);
      return;
    }
    const startText = policyForm.maintenanceStart.trim();
    const endText = policyForm.maintenanceEnd.trim();
    if ((startText === "") !== (endText === "")) {
      setPolicyError("Set both a maintenance window start and end time, or leave both empty.");
      return;
    }
    let maintenanceStartMinute: number | null = null;
    let maintenanceEndMinute: number | null = null;
    if (startText !== "" && endText !== "") {
      maintenanceStartMinute = parseTimeInputToMinute(startText);
      maintenanceEndMinute = parseTimeInputToMinute(endText);
      if (maintenanceStartMinute === null || maintenanceEndMinute === null) {
        setPolicyError("Enter valid maintenance window times in 24-hour HH:MM format.");
        return;
      }
      if (maintenanceStartMinute === maintenanceEndMinute) {
        setPolicyError("Maintenance window start and end must be different.");
        return;
      }
    }
    setPolicyForm((previous) => (previous ? { ...previous, submitting: true, error: null } : previous));
    const payload = {
      name,
      targetType: policyForm.targetType,
      targetId: policyForm.targetType === "all" ? null : policyForm.targetId,
      enabled: policyForm.enabled,
      precedence: policyForm.precedence,
      deferralDays: policyForm.deferralDays,
      updateScope: policyForm.updateScope,
      rebootMode: policyForm.rebootMode,
      maintenanceDays: policyForm.maintenanceDays,
      maintenanceStartMinute,
      maintenanceEndMinute,
      maintenanceTimezone: policyForm.maintenanceTimezone,
      deadlineDays: policyForm.deadlineDays,
    };
    try {
      const response = policyForm.policyId
        ? await updatePatchPolicyFn({ data: { policyId: policyForm.policyId, ...payload } })
        : await createPatchPolicyFn({ data: payload });
      setData(response.page);
      setPolicyNotice({
        tone: "ok",
        text: `Patch policy "${name}" ${policyForm.policyId ? "updated" : "created"}.`,
      });
      setPolicyForm(null);
    } catch (cause) {
      setPolicyForm((previous) =>
        previous ? { ...previous, submitting: false, error: friendlyError(cause) } : previous,
      );
    }
  }

  async function togglePatchPolicy(policy: PatchPolicyView) {
    setPolicyBusy(`toggle:${policy.id}`);
    setPolicyNotice(null);
    try {
      const response = await setPatchPolicyEnabledFn({
        data: { policyId: policy.id, enabled: !policy.enabled },
      });
      setData(response.page);
      setPolicyNotice({
        tone: "ok",
        text: `Patch policy "${policy.name}" ${policy.enabled ? "disabled" : "enabled"}.`,
      });
    } catch (cause) {
      setPolicyNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setPolicyBusy(null);
    }
  }

  async function removePatchPolicy(policy: PatchPolicyView) {
    if (
      !window.confirm(
        `Delete patch policy "${policy.name}"? Automatic installs for its matching devices stop; already scheduled or running patch operations are not canceled.`,
      )
    ) {
      return;
    }
    setPolicyBusy(`delete:${policy.id}`);
    setPolicyNotice(null);
    try {
      const response = await deletePatchPolicyFn({ data: { policyId: policy.id } });
      setData(response.page);
      setPolicyNotice({ tone: "ok", text: `Patch policy "${policy.name}" deleted.` });
    } catch (cause) {
      setPolicyNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setPolicyBusy(null);
    }
  }

  const patchPolicyPreviewCount = useMemo(() => {
    if (!policyForm || policyForm.targetType === "all") return data.devices.length;
    if (!policyForm.targetId) return 0;
    const groupMemberIds = new Map(data.groups.map((group) => [group.id, group.memberIds]));
    return resolvePolicyTargetDeviceIds(
      { targetType: policyForm.targetType, targetId: policyForm.targetId || null },
      data.devices.map((device) => ({ id: device.id, siteId: device.siteId })),
      groupMemberIds,
    ).length;
  }, [policyForm, data.devices, data.groups]);

  const timezoneLabel = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "local timezone";
    } catch {
      return "local timezone";
    }
  }, []);

  return (
    <div className="fade-in space-y-6" data-page="patches" data-hydrated={hydrated}>
      <header className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <div className="flex items-center gap-2.5">
            <span className="grid h-8 w-8 place-items-center rounded-lg border border-brand-400/25 bg-brand-400/10 text-brand-300">
              <Shield className="h-4 w-4" />
            </span>
            <h1 className="text-[28px] font-semibold leading-tight tracking-tight text-mist-100">Patch management</h1>
          </div>
          <p className="mt-1.5 max-w-3xl text-sm leading-relaxed text-mist-500">
            Windows endpoints inventory missing updates through the Windows Update Agent, can install selected updates or
            schedule them, and support restart control (WSUS/Windows Update policies are respected). Linux and macOS
            endpoints report read-only OS update inventory through apt, dnf or softwareupdate.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[11px] text-mist-500" suppressHydrationWarning>
            {onlineCount} online · refreshed {formatRelativeTime(data.generatedAt)}
          </span>
          <button type="button" onClick={() => void refreshPage(true)} disabled={refreshing} className="btn btn-sm">
            {refreshing ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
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
      {notice && (
        <div
          role="status"
          className={`flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm ${
            notice.tone === "error"
              ? "border-red-400/25 bg-red-400/10 text-red-200"
              : notice.tone === "warn"
                ? "border-amber-400/20 bg-amber-400/[0.07] text-amber-100"
                : "border-emerald-400/20 bg-emerald-400/[0.06] text-emerald-100"
          }`}
        >
          <span>{notice.text}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="rounded p-0.5 text-current opacity-70 hover:opacity-100"
            aria-label="Dismiss notice"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        <SectionCard
          label="Reporting"
          value={`${reportingCount} / ${data.devices.length}`}
          detail={`${scanIssueCount} never scanned or scan failed`}
        />
        <SectionCard
          label="Missing updates"
          value={String(totalMissing)}
          detail={`${totalSecurity} security · ${totalCritical} critical`}
        />
        <SectionCard label="Reboot required" value={String(rebootRequiredCount)} detail="Devices waiting for a restart" />
        <SectionCard
          label="Scheduled installs"
          value={String(scheduledOperations.length)}
          detail={`${activeOperations.length} scheduled or active operation${activeOperations.length === 1 ? "" : "s"}`}
        />
        <SectionCard
          label="Up to date"
          value={String(
            data.devices.filter(
              (device) => device.patch?.state === "ok" && device.patch.missingCount === 0 && !device.patch.rebootRequired,
            ).length,
          )}
          detail="Devices with no missing updates"
        />
      </div>

      <PatchPoliciesPanel
        policies={data.policies}
        canAdmin={data.canAdmin}
        busy={policyBusy}
        notice={policyNotice}
        onDismissNotice={() => setPolicyNotice(null)}
        onCreate={openCreatePatchPolicy}
        onEdit={openEditPatchPolicy}
        onToggle={(policy) => void togglePatchPolicy(policy)}
        onDelete={(policy) => void removePatchPolicy(policy)}
      />

      {selectedDevice && (
        <section className="panel overflow-hidden" data-testid="patch-device-panel">
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-4 py-3.5">
            <div className="min-w-0">
              <button
                type="button"
                onClick={() => selectDevice(null)}
                className="text-[11px] font-medium text-brand-300 hover:text-brand-200"
              >
                ← All devices
              </button>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <h2 className="truncate text-base font-semibold text-mist-100">{selectedDevice.name}</h2>
                <span className={selectedDevice.online ? "badge badge-ok" : "badge badge-muted"}>
                  {selectedDevice.online ? "Online" : "Offline"}
                </span>
                <span className={patchStatusInfo(selectedDevice).className}>
                  {patchStatusInfo(selectedDevice).label}
                </span>
                {!selectedIsWindows && <span className="badge badge-muted">Read-only monitoring</span>}
                {selectedDevice.policy && (
                  <span
                    className="badge badge-muted"
                    title={`Effective patch policy · precedence ${selectedDevice.policy.precedence} · deferral ${selectedDevice.policy.deferralDays} day(s)`}
                  >
                    Policy · {selectedDevice.policy.name}
                  </span>
                )}
                {selectedPatch?.rebootRequired && (
                  <span className="badge badge-warn">
                    <RotateCcw className="h-3 w-3" /> Reboot required
                  </span>
                )}
              </div>
              <p className="mt-1 truncate text-xs text-mist-500" suppressHydrationWarning>
                {selectedDevice.hostname}
                {selectedPatch?.osCaption ? ` · ${selectedPatch.osCaption}` : selectedDevice.osVersion ? ` · ${selectedDevice.osVersion}` : ""}
                {selectedPatch?.osBuild ? ` · ${selectedPatch.osBuild}` : ""}
                {" · "}
                Last scan:{" "}
                {selectedPatch?.scannedAt ? formatRelativeTime(selectedPatch.scannedAt) : "never"}
                {selectedPatch?.updatedAt ? ` · updated ${formatRelativeTime(selectedPatch.updatedAt)}` : ""}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleScan(selectedDevice)}
                disabled={!canOperatePatches || !selectedDevice.online || scanningDeviceId === selectedDevice.id}
                title={
                  !canOperatePatches
                    ? "Patch operations are disabled for your role or workspace policy"
                    : !selectedIsWindows
                      ? "Ask the agent to inventory available OS updates (read-only)"
                      : selectedDevice.online
                        ? "Ask the agent to scan Windows Update now"
                        : "Scan requires an online device"
                }
                data-testid="patch-scan-now"
              >
                {scanningDeviceId === selectedDevice.id ? (
                  <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                Scan now
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  setRebootDialog({
                    deviceId: selectedDevice.id,
                    deviceName: selectedDevice.name,
                    submitting: false,
                    error: null,
                  })
                }
                disabled={!canOperatePatches || !selectedDevice.online || !selectedIsWindows}
                title={
                  !selectedIsWindows
                    ? "Restart control is only supported on Windows endpoints"
                    : !canOperatePatches
                      ? "Patch operations are disabled for your role or workspace policy"
                      : selectedDevice.online
                        ? "Restart the endpoint with a 60-second countdown"
                        : "Restart requires an online device"
                }
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Restart device
              </button>
              <Link
                to="/devices/$deviceId"
                params={{ deviceId: selectedDevice.id }}
                className="btn btn-sm no-underline"
              >
                Device page
              </Link>
            </div>
          </div>

          <div className="space-y-4 p-5">
            {selectedDevice.policy && (
              <p className="text-[11px] leading-relaxed text-mist-500">
                Effective patch policy:{" "}
                <strong className="font-semibold text-mist-300">{selectedDevice.policy.name}</strong> (target{" "}
                {selectedDevice.policy.targetLabel}, precedence {selectedDevice.policy.precedence}, deferral{" "}
                {selectedDevice.policy.deferralDays} day{selectedDevice.policy.deferralDays === 1 ? "" : "s"},{" "}
                {PATCH_UPDATE_SCOPE_LABELS[selectedDevice.policy.updateScope]}, restart{" "}
                {selectedDevice.policy.rebootMode === "if_required" ? "if required" : "never"}, window{" "}
                {describeMaintenanceWindow(selectedDevice.policy)}, deadline{" "}
                {selectedDevice.policy.deadlineDays > 0
                  ? `${selectedDevice.policy.deadlineDays} day(s)`
                  : "workspace default"}).
              </p>
            )}
            <PatchRebootCountdown
              rebootScheduledAt={selectedPatch?.rebootScheduledAt}
              canceling={cancelingRebootId === selectedDevice.id}
              onCancel={() => void handleCancelReboot(selectedDevice.id)}
            />

            {selectedPatch?.state === "error" && (
              <div
                role="alert"
                className="flex items-start gap-2.5 rounded-xl border border-red-400/25 bg-red-400/10 px-4 py-3 text-sm text-red-200"
              >
                <CircleAlert className="mt-0.5 h-4 w-4 flex-none" />
                <div>
                  <p className="font-medium">Last scan failed</p>
                  <p className="mt-0.5 text-xs text-red-200/85">
                    {selectedPatch.error ?? "OS update scan returned an error."}
                  </p>
                </div>
              </div>
            )}

            {!selectedPatch ? (
              <div className="flex min-h-[160px] flex-col items-center justify-center rounded-xl border border-dashed border-line-strong bg-sunken px-5 py-8 text-center">
                <Shield className="h-5 w-5 text-mist-500" />
                <p className="mt-2 text-sm font-medium text-mist-300">No patch scan yet</p>
                <p className="mt-1 max-w-md text-xs leading-relaxed text-mist-500">
                  Start an OS update scan to inventory available updates. Newer agents scan automatically after
                  connecting and every 12 hours; use Scan now to refresh immediately.
                </p>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-line bg-surface-subtle sm:grid-cols-5">
                  <div className="bg-ink-900/80 px-3 py-2.5">
                    <p className="text-[10px] font-bold uppercase tracking-[0.1em] text-mist-500">Missing</p>
                    <p className="mt-1 text-base font-semibold tabular-nums text-mist-100">{selectedPatch.missingCount}</p>
                  </div>
                  <div className="bg-ink-900/80 px-3 py-2.5">
                    <p className="text-[10px] font-bold uppercase tracking-[0.1em] text-mist-500">Security</p>
                    <p className="mt-1 text-base font-semibold tabular-nums text-amber-200">{selectedPatch.securityCount}</p>
                  </div>
                  <div className="bg-ink-900/80 px-3 py-2.5">
                    <p className="text-[10px] font-bold uppercase tracking-[0.1em] text-mist-500">Critical</p>
                    <p className="mt-1 text-base font-semibold tabular-nums text-red-200">{selectedPatch.criticalCount}</p>
                  </div>
                  <div className="bg-ink-900/80 px-3 py-2.5">
                    <p className="text-[10px] font-bold uppercase tracking-[0.1em] text-mist-500">Drivers</p>
                    <p className="mt-1 text-base font-semibold tabular-nums text-mist-100">{selectedPatch.driverCount}</p>
                  </div>
                  <div className="bg-ink-900/80 px-3 py-2.5">
                    <p className="text-[10px] font-bold uppercase tracking-[0.1em] text-mist-500">Other</p>
                    <p className="mt-1 text-base font-semibold tabular-nums text-mist-100">{selectedPatch.otherCount}</p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-mist-100">Missing updates</h3>
                    <p className="mt-0.5 text-xs text-mist-500">
                      {selectedIsWindows
                        ? "Grouped by Microsoft update category. Driver updates are kept separate and never selected by the security/critical preset."
                        : "Read-only OS update inventory for this endpoint. Installing and restarting from RMM is available on Windows endpoints."}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {selectedIsWindows && (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm"
                          data-testid="patch-select-security"
                          disabled={
                            selectedPatch.updates.length === 0 ||
                            selectedPatch.updates.every(
                              (update) =>
                                update.isDriver || (!isSecurityPatchUpdate(update) && !isCriticalPatchUpdate(update)),
                            )
                          }
                          onClick={() =>
                            setSelectedIds(
                              selectedPatch.updates
                                .filter(
                                  (update) =>
                                    !update.isDriver && (isSecurityPatchUpdate(update) || isCriticalPatchUpdate(update)),
                                )
                                .map((update) => update.updateId),
                            )
                          }
                        >
                          Select security &amp; critical
                        </button>
                        {selectedIds.length > 0 && (
                          <button type="button" className="btn btn-sm" onClick={() => setSelectedIds([])}>
                            Clear selection
                          </button>
                        )}
                      </>
                    )}
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={!canOperatePatches || !selectedIsWindows || selectedIds.length === 0 || !selectedDevice.online}
                      onClick={() => openInstallDialog("now")}
                      title={
                        !selectedIsWindows
                          ? "Patch installation is only supported on Windows endpoints"
                          : !canOperatePatches
                            ? "Patch operations are disabled for your role or workspace policy"
                            : selectedDevice.online
                              ? "Install selected updates now"
                              : "Device is offline - schedule the install for when it is online"
                      }
                      data-testid="patch-install-selected"
                    >
                      <Play className="h-3.5 w-3.5" />
                      Install selected{selectedIds.length > 0 ? ` (${selectedIds.length})` : ""}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!canOperatePatches || !selectedIsWindows || selectedIds.length === 0}
                      onClick={() => openInstallDialog("schedule")}
                      title={
                        !selectedIsWindows
                          ? "Scheduled patch installation is only supported on Windows endpoints"
                          : !canOperatePatches
                            ? "Patch operations are disabled for your role or workspace policy"
                            : "Schedule selected updates for a local date/time"
                      }
                      data-testid="patch-schedule-selected"
                    >
                      <Calendar className="h-3.5 w-3.5" />
                      Schedule
                    </button>
                  </div>
                </div>

                {selectedPatch.updates.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-line-strong bg-sunken px-5 py-8 text-center text-xs leading-relaxed text-mist-500">
                    {selectedIsWindows
                      ? "No applicable updates reported by Windows Update. If a scan is in progress or failed, run Scan now; WSUS-managed devices only report updates approved for the device."
                      : "No available OS updates reported by this endpoint. Run Scan now to refresh the read-only patch inventory."}
                  </div>
                ) : (
                  <div className="space-y-4">
                    {groupedUpdates.map(({ category, updates }) => (
                      <div
                        key={category}
                        className={`overflow-hidden rounded-xl border ${
                          category === "Drivers"
                            ? "border-amber-400/20 bg-amber-400/[0.025]"
                            : "border-line bg-sunken"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-2.5">
                          <div className="flex items-center gap-2">
                            <h4 className="text-xs font-semibold text-mist-100">{category}</h4>
                            <span className="badge badge-muted">{updates.length}</span>
                          </div>
                          {category === "Drivers" && (
                            <span className="text-[11px] text-amber-200/80">
                              Hardware-specific; review before installing
                            </span>
                          )}
                        </div>
                        <div className="divide-y divide-line">
                          {updates.map((update) => {
                            const checked = selectedIds.includes(update.updateId);
                            return (
                              <label
                                key={update.updateId}
                                className={`flex items-start gap-3 px-4 py-3 ${
                                  selectedIsWindows ? "cursor-pointer hover:bg-surface-hover" : ""
                                }`}
                              >
                                {selectedIsWindows && (
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() =>
                                      setSelectedIds((previous) =>
                                        previous.includes(update.updateId)
                                          ? previous.filter((id) => id !== update.updateId)
                                          : [...previous, update.updateId],
                                      )
                                    }
                                    className="mt-0.5 h-3.5 w-3.5 rounded border-line-strong bg-sunken"
                                    data-testid={`patch-update-checkbox-${update.updateId}`}
                                  />
                                )}
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {update.kbIds.length > 0 ? (
                                      update.kbIds.map((kb) => (
                                        <span
                                          key={kb}
                                          className="rounded border border-brand-400/20 bg-brand-400/10 px-1.5 py-0.5 font-mono text-[10px] text-brand-200"
                                        >
                                          {kb}
                                        </span>
                                      ))
                                    ) : (
                                      selectedIsWindows && (
                                        <span className="rounded border border-line-strong bg-surface-subtle px-1.5 py-0.5 font-mono text-[10px] text-mist-500">
                                          no KB
                                        </span>
                                      )
                                    )}
                                    {update.severity && (
                                      <span
                                        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                          update.severity.toLowerCase() === "critical"
                                            ? "bg-red-400/15 text-red-200"
                                            : update.severity.toLowerCase() === "important"
                                              ? "bg-amber-400/15 text-amber-200"
                                              : "bg-surface-subtle text-mist-400"
                                        }`}
                                      >
                                        {update.severity}
                                      </span>
                                    )}
                                    {update.isDownloaded && (
                                      <span className="text-[10px] text-emerald-300/80">Downloaded</span>
                                    )}
                                  </div>
                                  <p className="mt-1.5 text-[12.5px] font-medium leading-snug text-mist-100">
                                    {update.title}
                                  </p>
                                  <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-mist-500">
                                    <span>{formatBytes(update.sizeBytes)}</span>
                                    <span>·</span>
                                    <span>{rebootBehaviorLabel(update.rebootBehavior)}</span>
                                    {update.categories.length > 0 && (
                                      <>
                                        <span>·</span>
                                        <span className="truncate">{update.categories.join(", ")}</span>
                                      </>
                                    )}
                                    {update.firstSeenAt && (
                                      <>
                                        <span>·</span>
                                        <span suppressHydrationWarning>
                                          first seen {formatRelativeTime(update.firstSeenAt)}
                                        </span>
                                      </>
                                    )}
                                  </p>
                                </div>
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {selectedPatch.recentInstalled.length > 0 && (
                  <details className="rounded-xl border border-line bg-sunken">
                    <summary className="cursor-pointer px-4 py-2.5 text-xs font-medium text-mist-300">
                      Recently installed hotfixes ({selectedPatch.recentInstalled.length})
                    </summary>
                    <ul className="divide-y divide-line border-t border-line">
                      {selectedPatch.recentInstalled.map((hotfix, index) => (
                        <li
                          key={`${hotfix.kbId ?? "hotfix"}-${index}`}
                          className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-[11.5px]"
                        >
                          <span className="font-mono text-mist-300">{hotfix.kbId ?? "—"}</span>
                          <span className="min-w-0 flex-1 truncate text-mist-500">{hotfix.title ?? ""}</span>
                          <span className="text-mist-500">{hotfix.installedOn ?? ""}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </>
            )}
          </div>
        </section>
      )}

      <section className="panel overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3.5">
          <div>
            <h2 className="text-sm font-semibold text-mist-100">Devices</h2>
            <p className="mt-0.5 text-xs text-mist-500">
              Patch inventory is reported by the endpoint agent (0.9.0+). Windows devices can install updates; Linux and macOS devices report read-only OS update inventory.
            </p>
          </div>
          <span className="text-[11px] text-mist-500">{data.devices.length} device(s)</span>
        </div>
        {data.devices.length === 0 ? (
          <div className="px-6 py-12 text-center text-sm text-mist-500">No enrolled devices yet.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1260px] border-collapse text-left">
              <thead>
                <tr className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">
                  <th className="px-5 py-2.5 font-bold">Device</th>
                  <th className="px-3 py-2.5 font-bold">OS build</th>
                  <th className="px-3 py-2.5 font-bold">Last scan</th>
                  <th className="px-3 py-2.5 font-bold">Policy</th>
                  <th className="px-3 py-2.5 font-bold">Missing updates</th>
                  <th className="px-3 py-2.5 font-bold">Status</th>
                  <th className="px-5 py-2.5 text-right font-bold">Actions</th>
                </tr>
              </thead>
              <tbody>
                {data.devices.map((device) => {
                  const patch = device.patch;
                  const status = patchStatusInfo(device);
                  const selected = selectedDeviceId === device.id;
                  const deviceIsWindows = device.os.trim().toLowerCase().includes("windows");
                  return (
                    <tr
                      key={device.id}
                      className={`table-row-hover border-t border-line ${selected ? "bg-brand-400/[0.05]" : ""}`}
                    >
                      <td className="px-5 py-3">
                        <div className="flex items-center gap-2">
                          <span
                            className={`h-2 w-2 flex-none rounded-full ${device.online ? "bg-emerald-400" : "bg-mist-600"}`}
                            title={device.online ? "Online" : "Offline"}
                          />
                          <Link
                            to="/devices/$deviceId"
                            params={{ deviceId: device.id }}
                            className="max-w-[240px] truncate text-sm font-semibold text-mist-100 no-underline hover:text-brand-300"
                          >
                            {device.name}
                          </Link>
                        </div>
                        <p className="mt-0.5 truncate pl-4 text-[11px] text-mist-500">{device.hostname}</p>
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 font-mono text-xs text-mist-300">
                        {patch?.osBuild ?? device.osVersion ?? "—"}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 text-xs text-mist-400" suppressHydrationWarning>
                        {patch?.scannedAt ? formatRelativeTime(patch.scannedAt) : "Never"}
                        {patch?.state === "error" && (
                          <span className="ml-1.5 text-red-300" title={patch.error ?? "Scan failed"}>
                            failed
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-3">
                        {device.policy ? (
                          <span
                            className="badge badge-run inline-block max-w-[180px] truncate"
                            title={`${device.policy.name} · precedence ${device.policy.precedence} · deferral ${device.policy.deferralDays} day(s)`}
                          >
                            {device.policy.name}
                          </span>
                        ) : (
                          <span className="text-xs text-mist-600">—</span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3">
                        {patch ? (
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                            <span className={`font-semibold tabular-nums ${patch.missingCount > 0 ? "text-mist-100" : "text-emerald-300"}`}>
                              {patch.missingCount} total
                            </span>
                            {patch.securityCount > 0 && (
                              <span className="rounded bg-amber-400/10 px-1.5 py-0.5 text-amber-200">
                                {patch.securityCount} sec
                              </span>
                            )}
                            {patch.criticalCount > 0 && (
                              <span className="rounded bg-red-400/10 px-1.5 py-0.5 text-red-200">
                                {patch.criticalCount} crit
                              </span>
                            )}
                            {patch.driverCount > 0 && (
                              <span className="rounded bg-surface-subtle px-1.5 py-0.5 text-mist-400">
                                {patch.driverCount} drv
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="text-xs text-mist-600">—</span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={status.className}>{status.label}</span>
                          {patch?.rebootRequired && (
                            <span className="badge badge-warn">
                              <RotateCcw className="h-3 w-3" /> Reboot
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-5 py-3">
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void handleScan(device)}
                            disabled={!canOperatePatches || !device.online || scanningDeviceId === device.id}
                            title={
                              !canOperatePatches
                                ? "Patch operations are disabled for your role or workspace policy"
                                : device.online
                                  ? deviceIsWindows
                                    ? `Scan Windows Update on ${device.name} now`
                                    : `Inventory available OS updates on ${device.name} now (read-only)`
                                  : "Scan requires an online device"
                            }
                            data-testid={`patch-scan-${device.id}`}
                          >
                            {scanningDeviceId === device.id ? (
                              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <RefreshCw className="h-3.5 w-3.5" />
                            )}
                            Scan now
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => selectDevice(device.id)}
                            data-testid={`patch-view-${device.id}`}
                          >
                            View updates
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {activeOperations.length > 0 && (
        <section className="panel overflow-hidden" data-testid="patch-active-operations">
          <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-3.5">
            <div>
              <h2 className="text-sm font-semibold text-mist-100">Scheduled &amp; active installs</h2>
              <p className="mt-0.5 text-xs text-mist-500">
                Scheduled installs dispatch automatically when the scheduled time arrives. Offline devices are retried
                for 30 minutes before the operation is marked missed.
              </p>
            </div>
            <span className="text-[11px] text-mist-500">{activeOperations.length} active</span>
          </div>
          <OperationsList
            operations={activeOperations}
            busyOperationId={busyOperationId}
            rescheduleLabel="Reschedule"
            onRun={(operation) => void handleRunScheduled(operation)}
            onReschedule={(operation) =>
              setRescheduleDialog({
                operationId: operation.id,
                deviceName: operation.deviceName ?? "this device",
                scheduledFor: optionalScheduleValue(operation.scheduledFor),
                submitting: false,
                error: null,
              })
            }
            onCancel={(operation) => void handleCancelOperation(operation)}
          />
        </section>
      )}

      {historyOperations.length > 0 && (
        <section className="panel overflow-hidden">
          <div className="flex items-center gap-2 border-b border-line px-4 py-3.5">
            <History className="h-4 w-4 text-mist-500" />
            <h2 className="text-sm font-semibold text-mist-100">Recent patch operations</h2>
            <span className="ml-auto text-[11px] text-mist-500">{historyOperations.length}</span>
          </div>
          <OperationsList
            operations={historyOperations}
            busyOperationId={busyOperationId}
            readOnly
            onRun={() => {}}
            onReschedule={() => {}}
            onCancel={() => {}}
          />
        </section>
      )}

      {installDialog && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-overlay p-4" role="dialog" aria-modal="true">
          <div className="panel w-full max-w-lg p-5" data-testid="patch-install-dialog">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-brand-300">Windows updates</p>
                <h2 className="mt-1 text-base font-semibold text-mist-100">
                  Install updates — {installDialog.deviceName}
                </h2>
              </div>
              <button
                type="button"
                className="rounded p-1 text-mist-500 hover:text-mist-100"
                onClick={() => setInstallDialog(null)}
                disabled={installDialog.submitting}
                aria-label="Close install dialog"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-3 max-h-32 overflow-y-auto rounded-lg border border-line bg-sunken px-3 py-2 text-[11.5px] text-mist-300">
              {installDialog.targets.map((update) => (
                <p key={update.updateId} className="truncate py-0.5">
                  <span className="mr-1.5 font-mono text-[10px] text-brand-200">
                    {update.kbIds[0] ?? "Update"}
                  </span>
                  {update.title}
                </p>
              ))}
            </div>

            <div className="mt-4 space-y-3">
              <div>
                <p className="mb-1.5 text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">When</p>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className={`btn btn-sm ${installDialog.mode === "now" ? "btn-primary" : ""}`}
                    onClick={() =>
                      setInstallDialog((previous) =>
                        previous ? { ...previous, mode: "now", error: null } : previous,
                      )
                    }
                    disabled={installDialog.submitting}
                    data-testid="patch-install-now-mode"
                  >
                    Install now
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm ${installDialog.mode === "schedule" ? "btn-primary" : ""}`}
                    onClick={() =>
                      setInstallDialog((previous) =>
                        previous
                          ? {
                              ...previous,
                              mode: "schedule",
                              scheduledFor: previous.scheduledFor || defaultScheduleValue(),
                              error: null,
                            }
                          : previous,
                      )
                    }
                    disabled={installDialog.submitting}
                    data-testid="patch-schedule-mode"
                  >
                    <Calendar className="h-3.5 w-3.5" />
                    Schedule for later
                  </button>
                </div>
              </div>

              {installDialog.mode === "schedule" && (
                <div>
                  <label htmlFor="patch-schedule-time" className="block text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                    Scheduled date &amp; time
                  </label>
                  <input
                    id="patch-schedule-time"
                    type="datetime-local"
                    step="1"
                    className="input mt-1.5 w-full"
                    value={installDialog.scheduledFor}
                    onChange={(event) =>
                      setInstallDialog((previous) =>
                        previous ? { ...previous, scheduledFor: event.target.value, error: null } : previous,
                      )
                    }
                    disabled={installDialog.submitting}
                    data-testid="patch-schedule-time"
                  />
                  <p className="mt-1 text-[11px] text-mist-500">
                    Uses your local timezone ({timezoneLabel}). If the device is offline at that time, the install retries
                    for 30 minutes.
                  </p>
                </div>
              )}

              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-line bg-sunken px-3 py-2.5">
                <input
                  type="checkbox"
                  className="mt-0.5 h-3.5 w-3.5 rounded border-line-strong bg-sunken"
                  checked={installDialog.rebootMode === "if_required"}
                  onChange={(event) =>
                    setInstallDialog((previous) =>
                      previous
                        ? {
                            ...previous,
                            rebootMode: event.target.checked ? "if_required" : "never",
                          }
                        : previous,
                    )
                  }
                  disabled={installDialog.submitting}
                  data-testid="patch-reboot-toggle"
                />
                <span>
                  <span className="block text-xs font-medium text-mist-100">
                    Restart automatically if required
                  </span>
                  <span className="mt-0.5 block text-[11px] leading-relaxed text-mist-500">
                    After updates finish, a restart is scheduled with a 60-second countdown and Cancel restart button.
                    Leave unchecked to keep the device online in Reboot required state and restart later.
                  </span>
                </span>
              </label>

              {installDialog.error && (
                <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-400/25 bg-red-400/10 px-3 py-2 text-xs text-red-200">
                  <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
                  <span>{installDialog.error}</span>
                </div>
              )}
              {installDialog.mode === "now" && !selectedDevice?.online && (
                <p className="text-[11px] text-amber-200">
                  The device is offline; schedule the install instead or wait until it reconnects.
                </p>
              )}
            </div>

            <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setInstallDialog(null)}
                disabled={installDialog.submitting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void submitInstallDialog()}
                disabled={installDialog.submitting || (installDialog.mode === "now" && !selectedDevice?.online)}
                data-testid="patch-confirm-install"
              >
                {installDialog.submitting && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
                {installDialog.mode === "schedule" ? "Schedule install" : "Install now"}
              </button>
            </div>
          </div>
        </div>
      )}

      {rebootDialog && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-overlay p-4" role="dialog" aria-modal="true">
          <div className="panel w-full max-w-md p-5" data-testid="patch-reboot-dialog">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-amber-300">Restart endpoint</p>
                <h2 className="mt-1 text-base font-semibold text-mist-100">Restart {rebootDialog.deviceName}?</h2>
              </div>
              <button
                type="button"
                className="rounded p-1 text-mist-500 hover:text-mist-100"
                onClick={() => setRebootDialog(null)}
                disabled={rebootDialog.submitting}
                aria-label="Close restart dialog"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-3 text-xs leading-relaxed text-mist-400">
              Windows will notify signed-in users and restart in <strong className="text-mist-100">60 seconds</strong>. You
              can cancel the countdown from the Patches page or device card while it is active. Save work on the
              endpoint first.
            </p>
            {rebootDialog.error && (
              <div role="alert" className="mt-3 flex items-start gap-2 rounded-lg border border-red-400/25 bg-red-400/10 px-3 py-2 text-xs text-red-200">
                <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
                <span>{rebootDialog.error}</span>
              </div>
            )}
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setRebootDialog(null)}
                disabled={rebootDialog.submitting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void submitRebootDialog()}
                disabled={rebootDialog.submitting}
                data-testid="patch-confirm-reboot"
              >
                {rebootDialog.submitting && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
                Restart in 60 seconds
              </button>
            </div>
          </div>
        </div>
      )}

      {rescheduleDialog && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-overlay p-4" role="dialog" aria-modal="true">
          <div className="panel w-full max-w-md p-5" data-testid="patch-reschedule-dialog">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-brand-300">Reschedule</p>
                <h2 className="mt-1 text-base font-semibold text-mist-100">
                  Reschedule — {rescheduleDialog.deviceName}
                </h2>
              </div>
              <button
                type="button"
                className="rounded p-1 text-mist-500 hover:text-mist-100"
                onClick={() => setRescheduleDialog(null)}
                disabled={rescheduleDialog.submitting}
                aria-label="Close reschedule dialog"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <label htmlFor="patch-reschedule-time" className="mt-4 block text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
              New date &amp; time
            </label>
            <input
              id="patch-reschedule-time"
              type="datetime-local"
              step="1"
              className="input mt-1.5 w-full"
              value={rescheduleDialog.scheduledFor}
              onChange={(event) =>
                setRescheduleDialog((previous) =>
                  previous ? { ...previous, scheduledFor: event.target.value, error: null } : previous,
                )
              }
              disabled={rescheduleDialog.submitting}
              data-testid="patch-reschedule-time"
            />
            <p className="mt-1 text-[11px] text-mist-500">Local timezone ({timezoneLabel}).</p>
            {rescheduleDialog.error && (
              <div role="alert" className="mt-3 flex items-start gap-2 rounded-lg border border-red-400/25 bg-red-400/10 px-3 py-2 text-xs text-red-200">
                <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
                <span>{rescheduleDialog.error}</span>
              </div>
            )}
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setRescheduleDialog(null)}
                disabled={rescheduleDialog.submitting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void submitRescheduleDialog()}
                disabled={rescheduleDialog.submitting}
                data-testid="patch-confirm-reschedule"
              >
                {rescheduleDialog.submitting && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
                Save new time
              </button>
            </div>
          </div>
        </div>
      )}

      {policyForm && (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-overlay p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Patch policy"
        >
          <div className="panel max-h-[92vh] w-full max-w-lg overflow-y-auto p-5" data-testid="patch-policy-dialog">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-brand-300">Patch policy</p>
                <h2 className="mt-1 text-base font-semibold text-mist-100">
                  {policyForm.policyId ? "Edit patch policy" : "New patch policy"}
                </h2>
              </div>
              <button
                type="button"
                className="rounded p-1 text-mist-500 hover:text-mist-100"
                onClick={() => setPolicyForm(null)}
                disabled={policyForm.submitting}
                aria-label="Close patch policy dialog"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 space-y-3">
              <div>
                <label htmlFor="patch-policy-name" className="block text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                  Policy name
                </label>
                <input
                  id="patch-policy-name"
                  className="input mt-1.5 w-full"
                  value={policyForm.name}
                  onChange={(event) =>
                    setPolicyForm((previous) =>
                      previous ? { ...previous, name: event.target.value, error: null } : previous,
                    )
                  }
                  placeholder="e.g. Workstations - 3 day deferral"
                  disabled={policyForm.submitting}
                  autoFocus
                />
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="patch-policy-target-type" className="block text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                    Target type
                  </label>
                  <select
                    id="patch-policy-target-type"
                    className="input mt-1.5 w-full"
                    value={policyForm.targetType}
                    onChange={(event) =>
                      setPolicyForm((previous) =>
                        previous
                          ? {
                              ...previous,
                              targetType: event.target.value as PolicyTargetType,
                              targetId: "",
                              error: null,
                            }
                          : previous,
                      )
                    }
                    disabled={policyForm.submitting}
                  >
                    {POLICY_TARGET_TYPES.map((type) => (
                      <option key={type} value={type}>
                        {POLICY_TARGET_TYPE_LABELS[type]}
                      </option>
                    ))}
                  </select>
                </div>
                {policyForm.targetType !== "all" && (
                  <div>
                    <label htmlFor="patch-policy-target" className="block text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                      {POLICY_TARGET_TYPE_LABELS[policyForm.targetType]} target
                    </label>
                    <select
                      id="patch-policy-target"
                      className="input mt-1.5 w-full"
                      value={policyForm.targetId}
                      onChange={(event) =>
                        setPolicyForm((previous) =>
                          previous ? { ...previous, targetId: event.target.value, error: null } : previous,
                        )
                      }
                      disabled={policyForm.submitting}
                    >
                      <option value="" disabled>
                        {policyForm.targetType === "site"
                          ? data.sites.length === 0
                            ? "No sites configured"
                            : "Choose site…"
                          : policyForm.targetType === "group"
                            ? "Choose group…"
                            : data.devices.length === 0
                              ? "No devices enrolled"
                              : "Choose device…"}
                      </option>
                      {policyForm.targetType === "site" &&
                        data.sites.map((site) => (
                          <option key={site.id} value={site.id}>
                            {site.name}
                          </option>
                        ))}
                      {policyForm.targetType === "group" &&
                        data.groups.map((group) => (
                          <option key={group.id} value={group.id}>
                            {group.name}
                            {group.kind === "predefined" ? " · OS group" : ` · ${group.kind}`}
                          </option>
                        ))}
                      {policyForm.targetType === "device" &&
                        data.devices.map((device) => (
                          <option key={device.id} value={device.id}>
                            {device.name}
                            {device.online ? "" : " · offline"}
                          </option>
                        ))}
                    </select>
                  </div>
                )}
              </div>
              <p className="text-[11px] leading-relaxed text-mist-500">
                {policyForm.targetType === "all"
                  ? `Targets every enrolled device (${data.devices.length}).`
                  : policyForm.targetId
                    ? `Currently matches ${patchPolicyPreviewCount} device${patchPolicyPreviewCount === 1 ? "" : "s"}.`
                    : "Choose a target to preview the current match count."}
              </p>

              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="patch-policy-scope" className="block text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                    Update scope
                  </label>
                  <select
                    id="patch-policy-scope"
                    className="input mt-1.5 w-full"
                    value={policyForm.updateScope}
                    onChange={(event) =>
                      setPolicyForm((previous) =>
                        previous
                          ? { ...previous, updateScope: event.target.value as PatchUpdateScope, error: null }
                          : previous,
                      )
                    }
                    disabled={policyForm.submitting}
                  >
                    {PATCH_UPDATE_SCOPES.map((scope) => (
                      <option key={scope} value={scope}>
                        {PATCH_UPDATE_SCOPE_LABELS[scope]}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="patch-policy-deferral" className="block text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                    Deferral days
                  </label>
                  <input
                    id="patch-policy-deferral"
                    type="number"
                    min={0}
                    max={PATCH_POLICY_MAX_DEFERRAL_DAYS}
                    step={1}
                    className="input mt-1.5 w-full"
                    value={policyForm.deferralDays}
                    onChange={(event) =>
                      setPolicyForm((previous) =>
                        previous
                          ? {
                              ...previous,
                              deferralDays: event.target.value === "" ? 0 : Number(event.target.value),
                              error: null,
                            }
                          : previous,
                      )
                    }
                    disabled={policyForm.submitting}
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="patch-policy-precedence" className="block text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                    Precedence
                  </label>
                  <input
                    id="patch-policy-precedence"
                    type="number"
                    min={0}
                    max={PATCH_POLICY_MAX_PRECEDENCE}
                    step={1}
                    className="input mt-1.5 w-full"
                    value={policyForm.precedence}
                    onChange={(event) =>
                      setPolicyForm((previous) =>
                        previous
                          ? {
                              ...previous,
                              precedence: event.target.value === "" ? 0 : Number(event.target.value),
                              error: null,
                            }
                          : previous,
                      )
                    }
                    disabled={policyForm.submitting}
                  />
                </div>
                <div>
                  <label htmlFor="patch-policy-reboot" className="block text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                    Restart behavior
                  </label>
                  <select
                    id="patch-policy-reboot"
                    className="input mt-1.5 w-full"
                    value={policyForm.rebootMode}
                    onChange={(event) =>
                      setPolicyForm((previous) =>
                        previous
                          ? { ...previous, rebootMode: event.target.value as PatchRebootMode, error: null }
                          : previous,
                      )
                    }
                    disabled={policyForm.submitting}
                  >
                    {PATCH_REBOOT_MODES.map((mode) => (
                      <option key={mode} value={mode}>
                        {mode === "if_required" ? "Restart if required" : "Never restart automatically"}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="rounded-lg border border-line bg-sunken p-3">
                <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">Maintenance window &amp; deadline</p>
                <div className="mt-2.5">
                  <p className="text-[11px] text-mist-400">Allowed days (none selected = every day)</p>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {PATCH_MAINTENANCE_DAY_LABELS.map((label, day) => {
                      const selected = policyForm.maintenanceDays.includes(day);
                      return (
                        <button
                          key={label}
                          type="button"
                          className={`btn btn-sm ${selected ? "btn-primary" : ""}`}
                          aria-pressed={selected}
                          onClick={() =>
                            setPolicyForm((previous) =>
                              previous
                                ? {
                                    ...previous,
                                    maintenanceDays: selected
                                      ? previous.maintenanceDays.filter((value) => value !== day)
                                      : [...previous.maintenanceDays, day].sort((left, right) => left - right),
                                    error: null,
                                  }
                                : previous,
                            )
                          }
                          disabled={policyForm.submitting}
                          data-testid={`patch-policy-day-${day}`}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="mt-3 grid gap-3 sm:grid-cols-3">
                  <div>
                    <label htmlFor="patch-policy-window-start" className="block text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                      Window start
                    </label>
                    <input
                      id="patch-policy-window-start"
                      type="time"
                      className="input mt-1.5 w-full"
                      value={policyForm.maintenanceStart}
                      onChange={(event) =>
                        setPolicyForm((previous) =>
                          previous ? { ...previous, maintenanceStart: event.target.value, error: null } : previous,
                        )
                      }
                      disabled={policyForm.submitting}
                    />
                  </div>
                  <div>
                    <label htmlFor="patch-policy-window-end" className="block text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                      Window end
                    </label>
                    <input
                      id="patch-policy-window-end"
                      type="time"
                      className="input mt-1.5 w-full"
                      value={policyForm.maintenanceEnd}
                      onChange={(event) =>
                        setPolicyForm((previous) =>
                          previous ? { ...previous, maintenanceEnd: event.target.value, error: null } : previous,
                        )
                      }
                      disabled={policyForm.submitting}
                    />
                  </div>
                  <div>
                    <label htmlFor="patch-policy-timezone" className="block text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                      Time zone
                    </label>
                    <select
                      id="patch-policy-timezone"
                      className="input mt-1.5 w-full"
                      value={policyForm.maintenanceTimezone}
                      onChange={(event) =>
                        setPolicyForm((previous) =>
                          previous ? { ...previous, maintenanceTimezone: event.target.value, error: null } : previous,
                        )
                      }
                      disabled={policyForm.submitting}
                    >
                      {Array.from(new Set<string>([...PATCH_MAINTENANCE_TIMEZONES, policyForm.maintenanceTimezone])).map(
                        (timezone) => (
                          <option key={timezone} value={timezone}>
                            {timezone}
                          </option>
                        ),
                      )}
                    </select>
                  </div>
                </div>
                <p className="mt-2 text-[11px] text-mist-500">
                  Current window:{" "}
                  <span className="text-mist-300">
                    {describeMaintenanceWindow({
                      maintenanceDays: policyForm.maintenanceDays,
                      maintenanceStartMinute: parseTimeInputToMinute(policyForm.maintenanceStart),
                      maintenanceEndMinute: parseTimeInputToMinute(policyForm.maintenanceEnd),
                      maintenanceTimezone: policyForm.maintenanceTimezone,
                    })}
                  </span>
                  . Auto-install only runs inside the window; windows crossing midnight are supported. Leave both times
                  empty to allow installs at any time.
                </p>
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="patch-policy-deadline" className="block text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                      Install deadline days (0 = workspace default)
                    </label>
                    <input
                      id="patch-policy-deadline"
                      type="number"
                      min={0}
                      max={PATCH_POLICY_MAX_DEADLINE_DAYS}
                      step={1}
                      className="input mt-1.5 w-full"
                      value={policyForm.deadlineDays}
                      onChange={(event) =>
                        setPolicyForm((previous) =>
                          previous
                            ? {
                                ...previous,
                                deadlineDays: event.target.value === "" ? 0 : Number(event.target.value),
                                error: null,
                              }
                            : previous,
                        )
                      }
                      disabled={policyForm.submitting}
                      data-testid="patch-policy-deadline"
                    />
                    <p className="mt-1 text-[11px] text-mist-500">
                      0 uses the Workspace settings deadline ({PATCH_POLICY_MAX_DEADLINE_DAYS} max). Overdue security
                      updates trigger alerts and count as critical posture.
                    </p>
                  </div>
                </div>
              </div>

              <p className="rounded-lg border border-line bg-sunken px-3 py-2.5 text-[11px] leading-relaxed text-mist-500">
                Deferral is measured from the first scan that reported an update missing on the device. Each minute the
                scheduler installs eligible updates on online matching devices after the deferral period and inside the
                maintenance window. Drivers are never auto-installed; devices with an active operation or pending
                restart are skipped, and retries wait six hours after an attempt. When multiple policies match, the
                highest precedence wins; ties prefer the more specific target (device, then group, then site, then all
                devices).
              </p>

              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-line bg-sunken px-3 py-2.5">
                <input
                  id="patch-policy-enabled"
                  type="checkbox"
                  className="mt-0.5 h-3.5 w-3.5 rounded border-line-strong bg-sunken"
                  checked={policyForm.enabled}
                  onChange={(event) =>
                    setPolicyForm((previous) =>
                      previous ? { ...previous, enabled: event.target.checked } : previous,
                    )
                  }
                  disabled={policyForm.submitting}
                />
                <span>
                  <span className="block text-xs font-medium text-mist-100">Policy enabled</span>
                  <span className="mt-0.5 block text-[11px] leading-relaxed text-mist-500">
                    Disabled policies are ignored when selecting the effective policy for each device.
                  </span>
                </span>
              </label>

              {policyForm.error && (
                <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-400/25 bg-red-400/10 px-3 py-2 text-xs text-red-200">
                  <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
                  <span>{policyForm.error}</span>
                </div>
              )}
            </div>

            <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setPolicyForm(null)}
                disabled={policyForm.submitting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void submitPatchPolicy()}
                disabled={policyForm.submitting}
              >
                {policyForm.submitting && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
                {policyForm.policyId ? "Save policy" : "Create policy"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function PatchPoliciesPanel({
  policies,
  canAdmin,
  busy,
  notice,
  onDismissNotice,
  onCreate,
  onEdit,
  onToggle,
  onDelete,
}: {
  policies: PatchPolicyView[];
  canAdmin: boolean;
  busy: string | null;
  notice: { tone: "ok" | "error"; text: string } | null;
  onDismissNotice: () => void;
  onCreate: () => void;
  onEdit: (policy: PatchPolicyView) => void;
  onToggle: (policy: PatchPolicyView) => void;
  onDelete: (policy: PatchPolicyView) => void;
}) {
  return (
    <section className="panel overflow-hidden" data-testid="patch-policies">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3.5">
        <div>
          <h2 className="text-sm font-semibold text-mist-100">Patch policies</h2>
          <p className="mt-0.5 max-w-3xl text-xs leading-relaxed text-mist-500">
            Automatic install rules for sites, groups, devices, or the whole workspace. Each device uses its
            highest-precedence matching policy; equal precedence favors the more specific target. Evaluated every minute;
            drivers are never auto-installed.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[11px] text-mist-500">
            {policies.length} polic{policies.length === 1 ? "y" : "ies"}
          </span>
          {canAdmin && (
            <button type="button" className="btn btn-primary btn-sm" onClick={onCreate}>
              <Plus className="h-3.5 w-3.5" /> New policy
            </button>
          )}
        </div>
      </div>
      {notice && (
        <div
          role="status"
          className={`flex items-start justify-between gap-3 border-b px-4 py-2.5 text-xs ${
            notice.tone === "error"
              ? "border-red-400/20 bg-red-400/10 text-red-200"
              : "border-emerald-400/20 bg-emerald-400/[0.06] text-emerald-100"
          }`}
        >
          <span>{notice.text}</span>
          <button type="button" onClick={onDismissNotice} className="opacity-70 hover:opacity-100" aria-label="Dismiss policy notice">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      {policies.length === 0 ? (
        <p className="px-4 py-7 text-center text-xs text-mist-500">
          No patch policies yet.{canAdmin ? " Create one to automatically install eligible updates on Windows endpoints after a deferral period." : ""}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1320px] border-collapse text-left">
            <thead>
              <tr className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">
                <th className="px-4 py-2.5 font-bold">Policy</th>
                <th className="px-3 py-2.5 font-bold">Target</th>
                <th className="px-3 py-2.5 font-bold">Scope</th>
                <th className="px-3 py-2.5 font-bold">Maintenance window / deadline</th>
                <th className="px-3 py-2.5 text-right font-bold">Deferral</th>
                <th className="px-3 py-2.5 text-right font-bold">Precedence</th>
                <th className="px-3 py-2.5 font-bold">Restart</th>
                <th className="px-3 py-2.5 text-right font-bold">Matches</th>
                <th className="px-3 py-2.5 font-bold">Status</th>
                {canAdmin && <th className="px-4 py-2.5 text-right font-bold">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {policies.map((policy) => (
                <tr key={policy.id} className="table-row-hover border-t border-line" data-policy-id={policy.id}>
                  <td className="px-4 py-3">
                    <p className="text-sm font-semibold text-mist-100">{policy.name}</p>
                    <p className="mt-0.5 text-[10.5px] text-mist-500" suppressHydrationWarning>
                      Updated {formatRelativeTime(policy.updatedAt)}
                    </p>
                  </td>
                  <td className="px-3 py-3">
                    <p className="text-xs text-mist-200">{policy.targetLabel}</p>
                    <p className="mt-0.5 text-[10px] uppercase tracking-[0.08em] text-mist-500">
                      {POLICY_TARGET_TYPE_LABELS[policy.targetType]}
                    </p>
                  </td>
                  <td className="px-3 py-3 text-xs text-mist-300">{PATCH_UPDATE_SCOPE_LABELS[policy.updateScope]}</td>
                  <td className="px-3 py-3 text-xs text-mist-300">
                    <p>{describeMaintenanceWindow(policy)}</p>
                    <p className="mt-0.5 text-[10.5px] text-mist-500">
                      Deadline: {policy.deadlineDays > 0 ? `${policy.deadlineDays} day(s)` : "workspace default"}
                    </p>
                  </td>
                  <td className="whitespace-nowrap px-3 py-3 text-right font-mono text-xs text-mist-200">
                    {policy.deferralDays === 0 ? "None" : `${policy.deferralDays}d`}
                  </td>
                  <td className="whitespace-nowrap px-3 py-3 text-right font-mono text-xs text-mist-200">
                    {policy.precedence}
                  </td>
                  <td className="whitespace-nowrap px-3 py-3 text-xs text-mist-300">
                    {policy.rebootMode === "if_required" ? "If required" : "Never"}
                  </td>
                  <td className="whitespace-nowrap px-3 py-3 text-right font-mono text-xs text-mist-200">
                    {policy.matchedDeviceCount}
                  </td>
                  <td className="px-3 py-3">
                    <span className={policy.enabled ? "badge badge-ok" : "badge badge-muted"}>
                      {policy.enabled ? "Enabled" : "Disabled"}
                    </span>
                  </td>
                  {canAdmin && (
                    <td className="whitespace-nowrap px-4 py-3">
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => onEdit(policy)}
                          disabled={busy !== null}
                          aria-label={`Edit policy ${policy.name}`}
                        >
                          <Pencil className="h-3.5 w-3.5" /> Edit
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => onToggle(policy)}
                          disabled={busy !== null}
                          aria-label={`${policy.enabled ? "Disable" : "Enable"} policy ${policy.name}`}
                        >
                          {busy === `toggle:${policy.id}` && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
                          {policy.enabled ? "Disable" : "Enable"}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => onDelete(policy)}
                          disabled={busy !== null}
                          aria-label={`Delete policy ${policy.name}`}
                        >
                          <Trash2 className="h-3.5 w-3.5" /> Delete
                        </button>
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

interface OperationsListProps {
  operations: PatchOperationView[];
  busyOperationId: string | null;
  readOnly?: boolean;
  rescheduleLabel?: string;
  onRun: (operation: PatchOperationView) => void;
  onReschedule: (operation: PatchOperationView) => void;
  onCancel: (operation: PatchOperationView) => void;
}

function OperationsList({
  operations,
  busyOperationId,
  readOnly = false,
  rescheduleLabel = "Reschedule",
  onRun,
  onReschedule,
  onCancel,
}: OperationsListProps) {
  const access = useAppAccess();
  const canManage = access.permissions.patches && !readOnly;
  return (
    <div className="divide-y divide-line">
      {operations.map((operation) => {
        const badge = operationStatusBadge(operation.status);
        const resultSummary = operationResultSummary(operation);
        const targetSummary =
          operation.targets.length > 0
            ? `${operation.targets.length} update${operation.targets.length === 1 ? "" : "s"}${
                operation.targets[0]?.kbIds[0] ? ` · ${operation.targets[0].kbIds[0]}` : ""
              }${operation.targets.length > 1 ? ` +${operation.targets.length - 1} more` : ""}`
            : "Selected updates";
        const isScheduled = operation.status === "scheduled" || operation.status === "waiting";
        const isCancellable =
          isScheduled || operation.status === "queued" || operation.status === "dispatched" || operation.status === "running" || operation.status === "cancelling";
        const busy = busyOperationId === operation.id;
        const stageText = stageLabel(operation);
        return (
          <div key={operation.id} className="px-5 py-3.5" data-testid={`patch-operation-${operation.id}`}>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={badge.className}>{badge.label}</span>
                  <Link
                    to="/devices/$deviceId"
                    params={{ deviceId: operation.deviceId }}
                    className="truncate text-sm font-semibold text-mist-100 no-underline hover:text-brand-300"
                  >
                    {operation.deviceName ?? operation.deviceId}
                  </Link>
                  <span className="text-[11px] text-mist-500">{targetSummary}</span>
                  <span className="text-[11px] text-mist-500">
                    · {operation.rebootMode === "if_required" ? "Restart if required" : "No automatic restart"}
                  </span>
                </div>
                <p className="mt-1.5 text-xs text-mist-400">
                  {stageText || (operation.status === "running" ? "Installing updates…" : "")}
                </p>
                {operation.status === "running" && typeof operation.progress === "number" && (
                  <div className="mt-2 h-1.5 w-56 max-w-full overflow-hidden rounded-full bg-surface-subtle">
                    <div
                      className="h-full rounded-full bg-brand-400 transition-all"
                      style={{ width: `${Math.max(0, Math.min(100, operation.progress))}%` }}
                    />
                  </div>
                )}
                {operation.message && operation.status !== "running" && (
                  <p className="mt-1 text-[11.5px] text-mist-500">{operation.message}</p>
                )}
                {resultSummary && <p className="mt-1 text-[11.5px] text-mist-400">{resultSummary}</p>}
                {operation.error && (
                  <p className="mt-1 flex items-start gap-1.5 text-[11.5px] leading-relaxed text-red-300">
                    <CircleAlert className="mt-0.5 h-3 w-3 flex-none" />
                    <span>{operation.error}</span>
                  </p>
                )}
                <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-mist-600">
                  <span className="inline-flex items-center gap-1">
                    <Clock className="h-3 w-3" /> Created {formatDateTime(operation.createdAt)}
                  </span>
                  {operation.scheduledFor && (
                    <span className="inline-flex items-center gap-1">
                      <Calendar className="h-3 w-3" /> Scheduled {formatDateTime(operation.scheduledFor)}
                    </span>
                  )}
                  {operation.completedAt && <span>Completed {formatDateTime(operation.completedAt)}</span>}
                  <span className="font-mono">{operation.id}</span>
                </p>
              </div>
              {canManage && (
                <div className="flex flex-wrap items-center justify-end gap-1.5">
                  {isScheduled && (
                    <>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => onRun(operation)}
                        disabled={busy}
                        data-testid="patch-run-scheduled"
                      >
                        {busy ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                        Run now
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => onReschedule(operation)}
                        disabled={busy}
                      >
                        <Calendar className="h-3.5 w-3.5" />
                        {rescheduleLabel}
                      </button>
                    </>
                  )}
                  {isCancellable && (
                    <button
                      type="button"
                      className="btn btn-sm text-red-200"
                      onClick={() => onCancel(operation)}
                      disabled={busy || operation.status === "cancelling"}
                      data-testid="patch-cancel-operation"
                    >
                      {busy && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
                      Cancel
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
