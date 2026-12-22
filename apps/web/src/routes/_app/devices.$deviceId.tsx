import { Link, createFileRoute, notFound } from "@tanstack/react-router";
import type { GatewayEvent, JobView, ScriptEngine } from "@rmm/protocol";
import {
  ArrowLeft,
  Check,
  CircleAlert,
  Clock,
  Copy,
  Cpu,
  Download,
  History,
  LoaderCircle,
  MapPin,
  Package,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  Shield,
  StickyNote,
  Terminal,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { DeviceQuickActions } from "#/components/DeviceQuickActions";
import { DeviceFilesPanel } from "#/components/DeviceFilesPanel";
import { DeviceMetricHistory } from "#/components/DeviceMetricHistory";
import { RemoteAccessDialog, useRemoteAccess } from "#/components/RemoteAccess";
import { InteractiveTerminal } from "#/components/InteractiveTerminal";
import { JobStatusBadge } from "#/components/JobStatusBadge";
import { PatchRebootCountdown } from "#/components/PatchRebootBanner";
import { useAppAccess } from "#/lib/access-client";
import { resolveDeviceCapabilities } from "#/lib/device-capabilities";
import {
  firstLine,
  formatDateTime,
  formatDuration,
  formatRelativeTime,
  friendlyError,
  osLabel,
  osVersionLabel,
  stageMs,
} from "#/lib/format";
import { useGatewayEvents } from "#/lib/use-gateway-events";
import {
  cancelJobFn,
  getDeviceDetailFn,
  getJobOutputFn,
  runCommandFn,
  updateDeviceNotesFn,
  updateDeviceSiteFn,
} from "#/server/functions/devices";
import {
  cancelPatchRebootFn,
  getDevicePatchFn,
  requestPatchRebootFn,
  requestPatchScanFn,
  type DevicePatchData,
} from "#/server/functions/patches";
import { deploySoftwareFn, getSoftwarePageFn } from "#/server/functions/software";
import {
  getDeviceSoftwareInventoryFn,
  requestSoftwareInventoryScanFn,
  requestSoftwareUninstallFn,
  type DeviceSoftwareInventoryData,
  type DeviceSoftwareInventoryItemView,
} from "#/server/functions/software-inventory";
import { isPatchOperationActive } from "#/server/patches/shared";

const SAMPLE_WINDOWS_SCRIPT = `Get-Process
  | Sort-Object CPU -Descending
  | Select-Object -First 5 Name, Id, CPU, @{Name='MemoryMB';Expression={[math]::Round($_.WorkingSet64/1MB,1)}}
  | Format-Table -AutoSize`;

const SAMPLE_BASH_SCRIPT = `uname -a && uptime && df -h /`;

const TIMEOUT_OPTIONS = [30, 60, 120, 300, 600];

export const Route = createFileRoute("/_app/devices/$deviceId")({
  validateSearch: (search: Record<string, unknown>): { terminal?: number } => {
    if (search.terminal === true || search.terminal === 1 || search.terminal === "1") return { terminal: 1 };
    return {};
  },
  loader: async ({ params }) => {
    const [result, software, patch, inventory] = await Promise.all([
      getDeviceDetailFn({ data: { deviceId: params.deviceId } }),
      getSoftwarePageFn(),
      getDevicePatchFn({ data: { deviceId: params.deviceId } }),
      getDeviceSoftwareInventoryFn({ data: { deviceId: params.deviceId } }),
    ]);
    if (!result) throw notFound();
    return { ...result, software, patch, inventory };
  },
  component: DeviceDetailPage,
});

function isTerminal(status: JobView["status"]): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "timed_out" ||
    status === "cancelled" ||
    status === "delivery_failed"
  );
}

function sortJobs(list: JobView[]): JobView[] {
  return [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 25);
}

function agentUpdateLabel(status: string | null): string {
  switch (status) {
    case "disabled":
      return "Disabled (not service mode)";
    case "pending":
      return "Check scheduled";
    case "up_to_date":
      return "Up to date";
    case "update_available":
      return "Update available";
    case "staged":
      return "Update staged";
    case "failed":
      return "Check failed";
    default:
      return "No report yet";
  }
}

function DeviceDetailPage() {
  const initial = Route.useLoaderData();
  const { deviceId } = Route.useParams();
  const search = Route.useSearch();
  const access = useAppAccess();
  const canRunScripts = access.permissions.scripts;
  const canManageSoftware = access.permissions.software;
  const canManagePatches = access.permissions.patches;
  const canEditDevice = access.permissions.devices;

  const [device, setDevice] = useState(initial.device);
  const [sites, setSites] = useState(initial.sites);
  const [selectedSiteId, setSelectedSiteId] = useState(initial.device.siteId ?? "");
  const [siteSaving, setSiteSaving] = useState(false);
  const [notesText, setNotesText] = useState(initial.notes?.text ?? "");
  const [notesSaved, setNotesSaved] = useState(initial.notes?.text ?? "");
  const [notesUpdatedAt, setNotesUpdatedAt] = useState<string | null>(initial.notes?.updatedAt ?? null);
  const [notesSaving, setNotesSaving] = useState(false);
  const [orgNotice, setOrgNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [softwareData, setSoftwareData] = useState(initial.software);
  const [inventoryData, setInventoryData] = useState<DeviceSoftwareInventoryData>(initial.inventory);
  const [inventorySearch, setInventorySearch] = useState("");
  const [inventoryScanning, setInventoryScanning] = useState(false);
  const [inventoryNotice, setInventoryNotice] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);
  const [inventoryUpdatingAppId, setInventoryUpdatingAppId] = useState<string | null>(null);
  const [uninstallDialog, setUninstallDialog] = useState<{
    item: DeviceSoftwareInventoryItemView;
    confirmName: string;
    submitting: boolean;
    error: string | null;
  } | null>(null);
  const [patchData, setPatchData] = useState<DevicePatchData | null>(initial.patch);
  const [patchNotice, setPatchNotice] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);
  const [patchScanning, setPatchScanning] = useState(false);
  const [patchCancelingReboot, setPatchCancelingReboot] = useState(false);
  const [patchRebootConfirm, setPatchRebootConfirm] = useState(false);
  const [patchRebootSubmitting, setPatchRebootSubmitting] = useState(false);
  const [jobs, setJobs] = useState<JobView[]>(sortJobs(initial.jobs));
  const [selectedJobId, setSelectedJobId] = useState<string | null>(initial.jobs[0]?.id ?? null);
  const selectedJobIdRef = useRef<string | null>(selectedJobId);
  const [liveOutput, setLiveOutput] = useState("");
  const [script, setScript] = useState(SAMPLE_WINDOWS_SCRIPT);
  const [engine, setEngine] = useState<ScriptEngine>("auto");
  const [timeoutSeconds, setTimeoutSeconds] = useState(120);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [copiedOutput, setCopiedOutput] = useState(false);
  const [fullOutput, setFullOutput] = useState<{ jobId: string; text: string } | null>(null);
  const [loadingFullOutput, setLoadingFullOutput] = useState(false);
  const [cancellingJob, setCancellingJob] = useState(false);
  const [jobActionError, setJobActionError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const copyTimer = useRef<number | null>(null);
  const remote = useRemoteAccess();

  const isWindows = device.os.toLowerCase().includes("windows");
  const capabilities = resolveDeviceCapabilities({ os: device.os, capabilities: device.capabilities });
  const supportsSoftware = capabilities.softwareManagement;
  const supportsPatchMonitoring = capabilities.patchManagement || capabilities.readOnlyPatchMonitoring;
  const capabilityLabels = [
    capabilities.remoteDesktop ? "Remote desktop" : null,
    capabilities.terminal ? "Terminal" : null,
    capabilities.softwareManagement ? "Software" : null,
    capabilities.patchManagement ? "Patch management" : null,
    capabilities.readOnlyPatchMonitoring ? "Read-only patch monitoring" : null,
  ].filter((label): label is string => Boolean(label));

  useEffect(() => {
    selectedJobIdRef.current = selectedJobId;
  }, [selectedJobId]);

  useEffect(() => {
    if (!isWindows) {
      setEngine("bash");
      setScript(SAMPLE_BASH_SCRIPT);
    }
    return () => {
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
    };
  }, [isWindows]);

  function upsertJob(job: JobView) {
    setJobs((prev) => {
      const exists = prev.some((item) => item.id === job.id);
      const next = exists
        ? prev.map((item) => (item.id === job.id ? { ...item, ...job, output: job.output ?? item.output } : item))
        : [job, ...prev];
      return sortJobs(next);
    });
  }

  async function refreshPatchData() {
    try {
      const fresh = await getDevicePatchFn({ data: { deviceId } });
      setPatchData(fresh);
    } catch {
      // Keep the last known patch card when a background refresh fails.
    }
  }

  async function refreshInventoryData() {
    try {
      const fresh = await getDeviceSoftwareInventoryFn({ data: { deviceId } });
      setInventoryData(fresh);
    } catch {
      // Keep the last known inventory when a background refresh fails.
    }
  }

  async function refreshDetail(showSpinner = false) {
    if (showSpinner) {
      setRefreshing(true);
      setRefreshError(null);
    }
    try {
      const [fresh, patchFresh, inventoryFresh] = await Promise.all([
        getDeviceDetailFn({ data: { deviceId } }),
        getDevicePatchFn({ data: { deviceId } }),
        getDeviceSoftwareInventoryFn({ data: { deviceId } }),
      ]);
      if (!fresh) return;
      setDevice(fresh.device);
      setSites(fresh.sites);
      setPatchData(patchFresh);
      setInventoryData(inventoryFresh);
      setJobs((prev) => {
        const merged = new Map(prev.map((job) => [job.id, job]));
        for (const job of fresh.jobs) {
          const existing = merged.get(job.id);
          if (!existing || isTerminal(job.status) || existing.status === "queued" || existing.status === "dispatched") {
            merged.set(job.id, { ...existing, ...job });
          }
        }
        return sortJobs([...merged.values()]);
      });
    } catch (cause) {
      if (showSpinner) setRefreshError(friendlyError(cause));
    } finally {
      if (showSpinner) setRefreshing(false);
    }
  }

  function handleGatewayEvent(event: GatewayEvent) {
    if (event.type === "device.presence") {
      if (event.deviceId === deviceId) {
        setDevice((prev) => ({ ...prev, online: event.online, lastSeenAt: event.at }));
      }
      return;
    }

    if (event.type === "job.update" || event.type === "job.exit") {
      if (event.job.deviceId === deviceId) upsertJob(event.job);
      return;
    }

    if (event.type === "software.update" && event.software.deviceId === deviceId) {
      void getSoftwarePageFn()
        .then(setSoftwareData)
        .catch(() => {});
      return;
    }

    if ((event.type === "software.inventory" || event.type === "software.uninstall") && event.deviceId === deviceId) {
      void refreshInventoryData();
      return;
    }

    if ((event.type === "patch.status" || event.type === "patch.operation") && event.deviceId === deviceId) {
      void refreshPatchData();
      return;
    }

    if (event.type === "job.output") {
      if (event.deviceId === deviceId && selectedJobIdRef.current === event.jobId) {
        setLiveOutput((prev) => prev + event.data);
      }
    }
  }

  const { connected } = useGatewayEvents(handleGatewayEvent);

  // Refresh the patch card and software inventory on mount: router loader data can be cached.
  useEffect(() => {
    void refreshPatchData();
    void refreshInventoryData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceId]);

  // On first connect or reconnect, reconcile with D1 so no presence/state change is missed.
  useEffect(() => {
    if (connected) void refreshDetail();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected]);

  const selectedJob = useMemo(
    () => jobs.find((job) => job.id === selectedJobId) ?? null,
    [jobs, selectedJobId],
  );

  function selectJob(job: JobView) {
    selectedJobIdRef.current = job.id;
    setSelectedJobId(job.id);
    setLiveOutput("");
    setCopiedOutput(false);
    setJobActionError(null);
  }

  async function handleCancelJob() {
    if (!selectedJob) return;
    setCancellingJob(true);
    setJobActionError(null);
    try {
      const result = await cancelJobFn({ data: { jobId: selectedJob.id } });
      if (!result.delivered) {
        setJobActionError(result.reason ?? "Cancel could not be delivered.");
      } else {
        upsertJob({ ...selectedJob, status: "cancelling" });
      }
    } catch (cause) {
      setJobActionError(friendlyError(cause));
    } finally {
      setCancellingJob(false);
    }
  }

  async function handleRun() {
    if (submitting || !script.trim() || !device.online) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const result = await runCommandFn({
        data: { deviceId, scriptName: "Device console command", script, engine, timeoutSeconds },
      });
      if (result.approvalRequired) {
        setSubmitError(result.message);
        return;
      }
      upsertJob(result.job);
      selectedJobIdRef.current = result.job.id;
      setSelectedJobId(result.job.id);
      setLiveOutput("");
      setCopiedOutput(false);
      if (!result.delivered) {
        setSubmitError(result.job.error ?? "Device is offline - command was not queued.");
      }
    } catch (cause) {
      setSubmitError(friendlyError(cause));
    } finally {
      setSubmitting(false);
    }
  }

  function handleEditorKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      void handleRun();
    }
  }

  async function loadFullOutput() {
    if (!selectedJob) return;
    setLoadingFullOutput(true);
    setSubmitError(null);
    try {
      const result = await getJobOutputFn({ data: { jobId: selectedJob.id } });
      if (result.unavailable) {
        setSubmitError("Full output is no longer available in storage; showing the saved preview.");
      }
      setFullOutput({ jobId: selectedJob.id, text: result.output });
    } catch (cause) {
      setSubmitError(friendlyError(cause));
    } finally {
      setLoadingFullOutput(false);
    }
  }

  async function copyOutput() {
    if (!outputText) return;
    try {
      await navigator.clipboard.writeText(outputText);
      setCopiedOutput(true);
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopiedOutput(false), 1800);
    } catch {
      setSubmitError("Could not access the clipboard. Select the output and copy it manually.");
    }
  }

  async function handlePatchScan() {
    setPatchScanning(true);
    setPatchNotice(null);
    try {
      await requestPatchScanFn({ data: { deviceId } });
      setPatchNotice({
        tone: "ok",
        text: "Scan requested. Missing updates will refresh when the endpoint finishes.",
      });
    } catch (cause) {
      setPatchNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setPatchScanning(false);
    }
  }

  async function handleCancelPatchReboot() {
    setPatchCancelingReboot(true);
    setPatchNotice(null);
    try {
      await cancelPatchRebootFn({ data: { deviceId } });
      setPatchNotice({ tone: "ok", text: "Scheduled restart canceled." });
      await refreshPatchData();
    } catch (cause) {
      setPatchNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setPatchCancelingReboot(false);
    }
  }

  async function submitPatchReboot() {
    setPatchRebootSubmitting(true);
    setPatchNotice(null);
    try {
      await requestPatchRebootFn({ data: { deviceId } });
      setPatchNotice({
        tone: "ok",
        text: "Restart scheduled. A 60-second countdown is now active; you can cancel it from this card.",
      });
      setPatchRebootConfirm(false);
      await refreshPatchData();
    } catch (cause) {
      setPatchNotice({ tone: "error", text: friendlyError(cause) });
      setPatchRebootConfirm(false);
    } finally {
      setPatchRebootSubmitting(false);
    }
  }

  async function handleSaveSite() {
    if (siteSaving) return;
    setSiteSaving(true);
    setOrgNotice(null);
    try {
      const result = await updateDeviceSiteFn({
        data: { deviceId, siteId: selectedSiteId.trim() ? selectedSiteId : null },
      });
      setDevice((previous) => ({ ...previous, siteId: result.siteId, siteName: result.siteName }));
      setOrgNotice({ tone: "ok", text: result.siteName ? `Assigned to ${result.siteName}.` : "Device is now unassigned." });
    } catch (cause) {
      setOrgNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setSiteSaving(false);
    }
  }

  async function handleSaveNotes() {
    if (notesSaving || notesText === notesSaved) return;
    setNotesSaving(true);
    setOrgNotice(null);
    try {
      const result = await updateDeviceNotesFn({ data: { deviceId, notes: notesText } });
      setNotesText(result.notes);
      setNotesSaved(result.notes);
      setNotesUpdatedAt(result.updatedAt);
      setOrgNotice({ tone: "ok", text: "Device notes saved." });
    } catch (cause) {
      setOrgNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setNotesSaving(false);
    }
  }

  async function handleInventoryScan() {
    setInventoryScanning(true);
    setInventoryNotice(null);
    try {
      await requestSoftwareInventoryScanFn({ data: { deviceId } });
      setInventoryNotice({
        tone: "ok",
        text: "Inventory scan requested. Installed software will refresh when the endpoint finishes.",
      });
    } catch (cause) {
      setInventoryNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setInventoryScanning(false);
    }
  }

  async function handleInventoryUpdate(item: DeviceSoftwareInventoryItemView) {
    if (!item.catalogAppId) return;
    setInventoryUpdatingAppId(item.catalogAppId);
    setInventoryNotice(null);
    try {
      const page = await deploySoftwareFn({ data: { appId: item.catalogAppId, deviceIds: [deviceId] } });
      setSoftwareData(page);
      setInventoryNotice({
        tone: "ok",
        text: `Update to ${item.catalogLatestVersion ? `v${item.catalogLatestVersion}` : "the latest release"} requested for ${item.displayName}.`,
      });
      void refreshInventoryData();
    } catch (cause) {
      setInventoryNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setInventoryUpdatingAppId(null);
    }
  }

  async function submitUninstallDialog() {
    if (!uninstallDialog) return;
    if (uninstallDialog.confirmName.trim() !== device.name) {
      setUninstallDialog((previous) =>
        previous ? { ...previous, error: `Type the exact device name "${device.name}" to confirm.` } : previous,
      );
      return;
    }
    setUninstallDialog((previous) => (previous ? { ...previous, submitting: true, error: null } : previous));
    try {
      const result = await requestSoftwareUninstallFn({
        data: {
          deviceId,
          inventoryId: uninstallDialog.item.id,
          confirmDeviceName: uninstallDialog.confirmName.trim(),
        },
      });
      setInventoryData(result.page);
      if (result.approvalRequired) {
        setInventoryNotice({
          tone: "warn",
          text: `Uninstall approval requested for "${uninstallDialog.item.displayName}". A different workspace administrator must approve it on the Approvals page before it is dispatched.`,
        });
      } else {
        setInventoryNotice({
          tone: "ok",
          text: `Uninstall requested for "${uninstallDialog.item.displayName}". The endpoint will report verification results below.`,
        });
      }
      setUninstallDialog(null);
    } catch (cause) {
      setUninstallDialog((previous) =>
        previous ? { ...previous, submitting: false, error: friendlyError(cause) } : previous,
      );
    }
  }

  const selectedActive = selectedJob ? !isTerminal(selectedJob.status) : false;
  const loadedFullOutput = selectedJob && fullOutput?.jobId === selectedJob.id ? fullOutput.text : null;
  const outputText = selectedJob
    ? selectedJob.status === "delivery_failed"
      ? ""
      : selectedActive
        ? liveOutput
        : (loadedFullOutput ?? (liveOutput || selectedJob.output || ""))
    : "";

  const softwareRows = softwareData.apps.map((app) => ({
    app,
    deployment: app.deployments.find((deployment) => deployment.deviceId === deviceId) ?? null,
  }));
  const installedSoftware = softwareRows.filter(
    ({ deployment }) =>
      deployment !== null &&
      deployment.installedVersion !== null &&
      !["pending", "downloading", "verifying", "installing"].includes(deployment.status),
  );
  const installableSoftware = softwareRows.filter(({ deployment }) => deployment === null);
  const patchCard = patchData?.patch ?? null;
  const activePatchOperation =
    patchData?.operations.find((operation) => isPatchOperationActive(operation.status)) ?? null;
  const patchNoticeClass =
    patchNotice?.tone === "error"
      ? "border-red-400/25 bg-red-400/10 text-red-200"
      : patchNotice?.tone === "warn"
        ? "border-amber-400/20 bg-amber-400/[0.07] text-amber-100"
        : "border-emerald-400/20 bg-emerald-400/[0.06] text-emerald-100";
  const inventoryNoticeClass =
    inventoryNotice?.tone === "error"
      ? "border-red-400/25 bg-red-400/10 text-red-200"
      : inventoryNotice?.tone === "warn"
        ? "border-amber-400/20 bg-amber-400/[0.07] text-amber-100"
        : "border-emerald-400/20 bg-emerald-400/[0.06] text-emerald-100";
  const filteredInventory = useMemo(() => {
    const query = inventorySearch.trim().toLowerCase();
    if (!query) return inventoryData.items;
    return inventoryData.items.filter((item) =>
      `${item.displayName} ${item.displayVersion ?? ""} ${item.publisher ?? ""} ${item.installLocation ?? ""} ${item.catalogAppName ?? ""}`
        .toLowerCase()
        .includes(query),
    );
  }, [inventoryData.items, inventorySearch]);
  const activeUninstallOperation =
    inventoryData.operations.find((operation) =>
      ["queued", "dispatched", "running"].includes(operation.status),
    ) ?? null;

  function uninstallStatusLabel(status: string): string {
    switch (status) {
      case "queued":
        return "Queued";
      case "dispatched":
        return "Dispatched";
      case "running":
        return "Running";
      case "succeeded":
        return "Verified removed";
      case "verification_failed":
        return "Verification failed";
      case "failed":
        return "Failed";
      case "interrupted":
        return "Interrupted";
      case "cancelled":
        return "Canceled";
      default:
        return status;
    }
  }

  function uninstallStatusClass(status: string): string {
    if (status === "succeeded") return "badge badge-ok";
    if (status === "failed" || status === "verification_failed" || status === "interrupted") return "badge badge-fail";
    if (status === "queued" || status === "dispatched" || status === "running") return "badge badge-run";
    return "badge badge-muted";
  }

  function formatInventorySize(kb: number | null): string {
    if (!kb || kb <= 0) return "—";
    const mb = kb / 1024;
    return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.max(1, Math.round(mb))} MB`;
  }

  return (
    <div className="fade-in space-y-6">
      <header>
        <Link to="/devices" className="inline-flex items-center gap-1.5 text-xs font-medium text-mist-500 no-underline hover:text-mist-100">
          <ArrowLeft className="h-3.5 w-3.5" /> All devices
        </Link>
        <div className="mt-3 flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="truncate text-[28px] font-semibold leading-tight tracking-tight text-mist-100">
                {device.name}
              </h1>
              <span className={device.online ? "badge badge-ok" : "badge badge-muted"}>
                <span className={`dot h-1.5 w-1.5 ${device.online ? "dot-on" : "dot-off"}`} />
                {device.online ? "Online" : "Offline"}
              </span>
            </div>
            <p className="mt-1.5 truncate text-sm text-mist-500">
              {device.hostname} · {osVersionLabel(device.os, device.osVersion)} · {device.arch} ·{" "}
              <span className="font-mono text-xs">{device.id}</span>
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`badge ${connected ? "badge-ok" : "badge-warn"}`}
              title="Console-to-gateway realtime subscription"
            >
              {connected ? <Wifi className="h-3 w-3" /> : <WifiOff className="h-3 w-3" />}
              {connected ? "Realtime connected" : "Realtime reconnecting"}
            </span>
            <DeviceQuickActions
              device={device}
              remoteStartingId={remote.remoteStartingId}
              onRemote={(target) => void remote.startRemoteAccess(target)}
            />
            <button
              type="button"
              onClick={() => void refreshDetail(true)}
              disabled={refreshing}
              className="btn btn-sm btn-icon"
              title="Refresh device"
              aria-label="Refresh device"
            >
              {refreshing ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>
      </header>

      {refreshError && (
        <div role="alert" className="rounded-xl border border-red-400/25 bg-red-400/10 px-4 py-3 text-sm text-red-200">
          {refreshError}
        </div>
      )}
      {remote.remoteError && !remote.remoteSession && (
        <div role="alert" className="flex items-start gap-2.5 rounded-xl border border-red-400/25 bg-red-400/10 px-4 py-3 text-sm text-red-200">
          <CircleAlert className="mt-0.5 h-4 w-4 flex-none" />
          <span>{remote.remoteError}</span>
        </div>
      )}

      {!device.online && (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-400/20 bg-amber-400/[0.07] px-4 py-3 text-sm text-amber-100">
          <CircleAlert className="mt-0.5 h-4 w-4 flex-none text-amber-300" />
          <span>
            This device has no live agent connection. Commands are not queued—they fail immediately. The device will
            reappear online as soon as the agent reconnects.
          </span>
        </div>
      )}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-4">
          <InteractiveTerminal
            key={deviceId}
            deviceId={deviceId}
            deviceName={device.name}
            online={device.online}
            isWindows={isWindows}
            autoStart={search.terminal === 1}
          />

          <DeviceFilesPanel deviceId={deviceId} deviceName={device.name} online={device.online} isWindows={isWindows} />

          <DeviceMetricHistory deviceId={deviceId} />

          <section className="panel overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3.5">
              <div className="flex items-center gap-2.5">
                <span className="grid h-8 w-8 place-items-center rounded-lg border border-brand-400/25 bg-brand-400/10 text-brand-300">
                  <Terminal className="h-4 w-4" />
                </span>
                <div>
                  <h2 className="text-sm font-semibold text-mist-100">Quick command</h2>
                  <p className="mt-0.5 text-xs text-mist-500">
                    Runs as {isWindows ? "LocalSystem" : "root via the agent service"} on the endpoint.{" "}
                    <span className="font-mono">Ctrl+Enter</span> to run.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <label className="sr-only" htmlFor="engine">
                  Script engine
                </label>
                <select
                  id="engine"
                  className="input w-auto py-1.5 text-xs"
                  value={engine}
                  onChange={(event) => setEngine(event.target.value as ScriptEngine)}
                >
                  {isWindows ? (
                    <>
                      <option value="auto">PowerShell 7 · auto fallback 5.1</option>
                      <option value="powershell">Windows PowerShell 5.1</option>
                    </>
                  ) : (
                    <option value="bash">Bash</option>
                  )}
                </select>
                <label className="sr-only" htmlFor="timeout">
                  Timeout
                </label>
                <select
                  id="timeout"
                  className="input w-auto py-1.5 text-xs"
                  value={timeoutSeconds}
                  onChange={(event) => setTimeoutSeconds(Number(event.target.value))}
                >
                  {TIMEOUT_OPTIONS.map((seconds) => (
                    <option key={seconds} value={seconds}>
                      Timeout {seconds >= 60 ? `${seconds / 60} min` : `${seconds}s`}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="p-4">
              <label htmlFor="script" className="sr-only">
                Script
              </label>
              <textarea
                id="script"
                value={script}
                onChange={(event) => setScript(event.target.value)}
                onKeyDown={handleEditorKeyDown}
                spellCheck={false}
                rows={7}
                className="input input-mono resize-y"
                placeholder={isWindows ? "Type a PowerShell command…" : "Type a Bash command…"}
              />

              {submitError && (
                <div
                  role="alert"
                  className="mt-3 flex items-start gap-2.5 rounded-xl border border-red-400/25 bg-red-400/10 px-3.5 py-3 text-sm text-red-200"
                >
                  <CircleAlert className="mt-0.5 h-4 w-4 flex-none" />
                  <span>{submitError}</span>
                </div>
              )}

              <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
                <p className="text-xs text-mist-500">
                  Target: push from console → execution started in under one second when online.
                </p>
                <button
                  type="button"
                  onClick={() => void handleRun()}
                  disabled={!canRunScripts || submitting || !script.trim() || !device.online}
                  className="btn btn-primary min-w-[116px]"
                  title={canRunScripts ? undefined : "Script execution is disabled for your role or workspace policy"}
                >
                  {submitting ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                  {submitting ? "Pushing…" : "Run command"}
                </button>
              </div>
            </div>
          </section>

          <section className="panel overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3.5">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h2 className="text-sm font-semibold text-mist-100">Output</h2>
                  {selectedJob && <JobStatusBadge status={selectedJob.status} />}
                  {selectedActive && <span className="text-xs text-brand-300">streaming…</span>}
                </div>
                <p className="mt-1 truncate font-mono text-[11px] text-mist-500">
                  {selectedJob ? `${selectedJob.id} · ${firstLine(selectedJob.script, 100)}` : "Select a command from history or run a new one"}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {selectedJob && selectedActive && selectedJob.status !== "cancelling" && (
                  <button
                    type="button"
                    onClick={() => void handleCancelJob()}
                    disabled={!canRunScripts || cancellingJob}
                    className="btn btn-sm text-red-200"
                    title={canRunScripts ? "Stop the running command on the endpoint" : "Script cancellation is disabled for your role or workspace policy"}
                  >
                    {cancellingJob ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
                    Cancel
                  </button>
                )}
                {selectedJob?.outputTruncated && loadedFullOutput === null && (
                  <button
                    type="button"
                    onClick={() => void loadFullOutput()}
                    disabled={loadingFullOutput}
                    className="btn btn-sm"
                    title="Load the complete output from storage"
                  >
                    {loadingFullOutput ? (
                      <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Terminal className="h-3.5 w-3.5" />
                    )}
                    {loadingFullOutput ? "Loading…" : "Load full output"}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void copyOutput()}
                  disabled={!outputText}
                  className="btn btn-sm"
                  title="Copy output"
                >
                  {copiedOutput ? <Check className="h-3.5 w-3.5 text-emerald-300" /> : <Copy className="h-3.5 w-3.5" />}
                  {copiedOutput ? "Copied" : "Copy"}
                </button>
              </div>
            </div>

            {selectedJob && (
              <div className="grid grid-cols-2 gap-px border-b border-line bg-surface-subtle sm:grid-cols-5">
                <LatencyCell label="Push → agent sent" value={stageMs(selectedJob.createdAt, selectedJob.dispatchedAt)} testId="metric-sent" />
                <LatencyCell label="Agent ack" value={stageMs(selectedJob.dispatchedAt, selectedJob.startedAt)} testId="metric-ack" />
                <LatencyCell
                  label="Time to start"
                  value={stageMs(selectedJob.createdAt, selectedJob.startedAt)}
                  accent
                  testId="metric-time-to-start"
                />
                <LatencyCell
                  label="Run time"
                  value={selectedJob.durationMs ?? stageMs(selectedJob.startedAt, selectedJob.completedAt)}
                  testId="metric-run-time"
                />
                <LatencyCell
                  label="Exit code"
                  value={selectedJob.exitCode === null ? null : String(selectedJob.exitCode)}
                  raw
                  testId="metric-exit-code"
                />
              </div>
            )}

            <div className="p-4">
              {jobActionError && (
                <div
                  role="alert"
                  className="mb-3 flex items-start gap-2.5 rounded-xl border border-red-400/25 bg-red-400/10 px-3.5 py-3 text-sm text-red-200"
                >
                  <CircleAlert className="mt-0.5 h-4 w-4 flex-none" />
                  <span>{jobActionError}</span>
                </div>
              )}
              {!selectedJob ? (
                <div className="flex min-h-[190px] flex-col items-center justify-center rounded-xl border border-dashed border-line-strong bg-sunken px-5 py-8 text-center">
                  <Terminal className="h-5 w-5 text-mist-500" />
                  <p className="mt-2.5 text-sm font-medium text-mist-300">Nothing selected</p>
                  <p className="mt-1 max-w-xs text-xs leading-relaxed text-mist-500">
                    Run a command above or pick a previous one from the history panel.
                  </p>
                </div>
              ) : (
                <div className="term max-h-[420px] min-h-[190px] p-4" aria-live="polite" data-testid="job-output">
                  {outputText ? (
                    outputText
                  ) : selectedActive ? (
                    <span className="text-mist-500">
                      {selectedJob.status === "queued" || selectedJob.status === "dispatched"
                        ? "Waiting for the agent to acknowledge…"
                        : "Command received. Waiting for output…"}
                    </span>
                  ) : selectedJob.status === "delivery_failed" ? (
                    <span className="text-red-300">{selectedJob.error ?? "Command was not delivered."}</span>
                  ) : selectedJob.status === "cancelled" ? (
                    <span className="text-amber-300">{selectedJob.error ?? "Canceled by operator."}</span>
                  ) : selectedJob.status === "timed_out" ? (
                    <span className="text-amber-300">{selectedJob.error ?? "Command timed out before producing output."}</span>
                  ) : (
                    <span className="text-mist-500">(no output)</span>
                  )}
                  {selectedActive && outputText && <span className="ml-0.5 inline-block h-4 w-2 animate-pulse bg-brand-300 align-middle" />}
                </div>
              )}

              {selectedJob?.error && selectedJob.status !== "delivery_failed" && selectedJob.status !== "timed_out" && (
                <p className="mt-3 text-xs leading-relaxed text-red-300">{selectedJob.error}</p>
              )}

              {selectedJob && (
                <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1.5 text-[11px] text-mist-500">
                  <span>
                    Engine:{" "}
                    <span className="font-mono text-mist-300">
                      {selectedJob.engineUsed ?? (selectedJob.engine === "auto" ? "auto (pwsh 7 → 5.1)" : selectedJob.engine)}
                    </span>
                  </span>
                  <span>Created {formatDateTime(selectedJob.createdAt)}</span>
                  {selectedJob.startedAt && <span>Started {formatDateTime(selectedJob.startedAt)}</span>}
                  {selectedJob.completedAt && <span>Completed {formatDateTime(selectedJob.completedAt)}</span>}
                </div>
              )}
            </div>
          </section>
        </div>

        <aside className="min-w-0 space-y-4">
          <section className="panel overflow-hidden">
            <div className="flex items-center justify-between border-b border-line px-4 py-3.5">
              <div className="flex items-center gap-2">
                <History className="h-4 w-4 text-mist-500" />
                <h2 className="text-sm font-semibold text-mist-100">Command history</h2>
              </div>
              <span className="text-[11px] text-mist-500">{jobs.length}</span>
            </div>
            {jobs.length === 0 ? (
              <div className="px-5 py-8 text-center text-xs leading-relaxed text-mist-500">
                Commands sent to this endpoint will appear here.
              </div>
            ) : (
              <ul className="max-h-[430px] divide-y divide-line overflow-y-auto">
                {jobs.map((job) => (
                  <li key={job.id}>
                    <button
                      type="button"
                      onClick={() => selectJob(job)}
                      className={`block w-full px-5 py-3.5 text-left transition-colors hover:bg-surface-hover ${
                        selectedJobId === job.id ? "bg-brand-400/[0.07]" : ""
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <JobStatusBadge status={job.status} />
                        <span className="whitespace-nowrap text-[11px] text-mist-500" suppressHydrationWarning>
                          {formatRelativeTime(job.createdAt)}
                        </span>
                      </div>
                      <p className="mt-2 truncate font-mono text-[11.5px] text-mist-300" title={firstLine(job.script, 200)}>
                        {firstLine(job.script, 64)}
                      </p>
                      <p className="mt-1 flex items-center gap-2 text-[11px] text-mist-500">
                        <Clock className="h-3 w-3" />
                        {job.startedAt
                          ? `started in ${formatDuration(stageMs(job.createdAt, job.startedAt))}`
                          : job.status === "delivery_failed"
                            ? "not delivered"
                            : "waiting for agent"}
                      </p>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="panel overflow-hidden">
            <div className="flex items-center gap-2 border-b border-line px-4 py-3.5">
              <Server className="h-4 w-4 text-mist-500" />
              <h2 className="text-sm font-semibold text-mist-100">Endpoint</h2>
            </div>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-3 px-4 py-3.5 text-[12.5px]">
              <dt className="text-mist-500">Hostname</dt>
              <dd className="truncate text-right font-medium text-mist-100">{device.hostname}</dd>
              <dt className="text-mist-500">LAN IP</dt>
              <dd className="truncate text-right font-mono text-xs text-mist-100" title="Reported by agent 0.6.0+">
                {device.lanIp ?? "—"}
              </dd>
              <dt className="text-mist-500">Public IP</dt>
              <dd
                className="truncate text-right font-mono text-xs text-mist-100"
                title={device.wanIpUpdatedAt ? `Observed ${formatDateTime(device.wanIpUpdatedAt)}` : undefined}
              >
                {device.wanIp ?? "—"}
              </dd>
              <dt className="text-mist-500">Site</dt>
              <dd className="truncate text-right font-medium text-mist-100">{device.siteName ?? "Unassigned"}</dd>
              <dt className="text-mist-500">System</dt>
              <dd className="truncate text-right text-mist-100">{osLabel(device.os, device.arch)}</dd>
              <dt className="text-mist-500">Version</dt>
              <dd className="truncate text-right text-mist-100">{device.osVersion ?? "Unknown"}</dd>
              <dt className="text-mist-500">Agent</dt>
              <dd className="truncate text-right font-mono text-xs text-mist-100">{device.agentVersion}</dd>
              <dt className="text-mist-500">Auto-update</dt>
              <dd className="text-right text-xs">
                <span
                  className={
                    device.agentUpdateStatus === "failed"
                      ? "font-medium text-red-300"
                      : device.agentUpdateStatus === "disabled"
                        ? "font-medium text-amber-200"
                        : device.agentUpdateStatus === "up_to_date"
                          ? "font-medium text-emerald-300"
                          : "text-mist-200"
                  }
                >
                  {agentUpdateLabel(device.agentUpdateStatus)}
                </span>
                {device.agentUpdateLatestVersion && (
                  <span className="text-mist-500"> · latest {device.agentUpdateLatestVersion}</span>
                )}
                {device.agentUpdateMessage && (
                  <span className="mt-0.5 block text-[10.5px] leading-snug text-mist-500">
                    {device.agentUpdateMessage}
                  </span>
                )}
              </dd>
              <dt className="text-mist-500">Last update check</dt>
              <dd className="truncate text-right text-mist-100" suppressHydrationWarning>
                {device.agentUpdateCheckedAt ? formatRelativeTime(device.agentUpdateCheckedAt) : "-"}
              </dd>
              <dt className="text-mist-500">Service manager</dt>
              <dd className="truncate text-right font-mono text-xs text-mist-100">
                {device.capabilities.serviceManager ?? (isWindows ? "windows-service" : "console")}
              </dd>
              <dt className="text-mist-500">Capabilities</dt>
              <dd className="truncate text-right text-mist-200">
                {capabilityLabels.length > 0 ? capabilityLabels.join(", ") : "None reported"}
              </dd>
              {isWindows ? (
                <>
                  <dt className="text-mist-500">PowerShell 7</dt>
                  <dd className="truncate text-right font-mono text-xs text-mist-100">
                    {device.capabilities.pwshVersion ?? "Not detected"}
                  </dd>
                  <dt className="text-mist-500">Windows PowerShell</dt>
                  <dd className="truncate text-right font-mono text-xs text-mist-100">
                    {device.capabilities.powershellVersion ?? "Not detected"}
                  </dd>
                </>
              ) : (
                <>
                  <dt className="text-mist-500">Bash</dt>
                  <dd className="truncate text-right font-mono text-xs text-mist-100">
                    {device.capabilities.bashVersion ?? "Not detected"}
                  </dd>
                </>
              )}
              <dt className="text-mist-500">Last seen</dt>
              <dd className="truncate text-right text-mist-100" suppressHydrationWarning>
                {formatRelativeTime(device.lastSeenAt)}
              </dd>
              <dt className="text-mist-500">Enrolled</dt>
              <dd className="truncate text-right text-mist-100">{formatDateTime(device.createdAt)}</dd>
            </dl>
            <div className="flex items-start gap-2.5 border-t border-line px-4 py-3">
              <Cpu className="mt-0.5 h-3.5 w-3.5 flex-none text-mist-500" />
              <p className="text-[11px] leading-relaxed text-mist-500">
                Scripts execute with the agent&apos;s service identity (LocalSystem on Windows, root/LaunchDaemon on
                Unix). Keep commands scoped and review the output before chaining follow-up actions.
              </p>
            </div>
          </section>

          <section className="panel overflow-hidden" data-testid="device-organization">
            <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-3.5">
              <div className="flex items-center gap-2">
                <MapPin className="h-4 w-4 text-mist-500" />
                <h2 className="text-sm font-semibold text-mist-100">Site &amp; notes</h2>
              </div>
              <Link
                to="/sites"
                className="text-[11px] font-medium text-brand-300 no-underline hover:text-brand-200"
              >
                Manage sites
              </Link>
            </div>
            <div className="space-y-3 px-4 py-3.5 text-[12.5px]">
              {orgNotice && (
                <div
                  role={orgNotice.tone === "error" ? "alert" : "status"}
                  className={`rounded-lg border px-3 py-2 text-[11.5px] leading-relaxed ${
                    orgNotice.tone === "error"
                      ? "border-red-400/25 bg-red-400/10 text-red-200"
                      : "border-emerald-400/20 bg-emerald-400/[0.06] text-emerald-100"
                  }`}
                >
                  {orgNotice.text}
                </div>
              )}
              <div>
                <label htmlFor="device-site" className="label">
                  Site
                </label>
                <div className="flex items-center gap-2">
                  <select
                    id="device-site"
                    className="input min-w-0 flex-1 py-1.5 text-xs"
                    value={selectedSiteId}
                    onChange={(event) => setSelectedSiteId(event.target.value)}
                  >
                    <option value="">Unassigned</option>
                    {sites.map((site) => (
                      <option key={site.id} value={site.id}>
                        {site.name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void handleSaveSite()}
                    disabled={!canEditDevice || siteSaving || selectedSiteId === (device.siteId ?? "")}
                    title={canEditDevice ? undefined : "Device edits are disabled for your role or workspace policy"}
                  >
                    {siteSaving ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <MapPin className="h-3.5 w-3.5" />}
                    Save
                  </button>
                </div>
              </div>
              <div>
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="device-notes" className="label">
                    <StickyNote className="mr-1 inline h-3 w-3" /> Notes
                  </label>
                  {notesUpdatedAt && (
                    <span className="mb-1.5 text-[10.5px] text-mist-500" suppressHydrationWarning>
                      Updated {formatRelativeTime(notesUpdatedAt)}
                    </span>
                  )}
                </div>
                <textarea
                  id="device-notes"
                  className="input resize-y text-xs leading-relaxed"
                  rows={5}
                  maxLength={8000}
                  value={notesText}
                  onChange={(event) => setNotesText(event.target.value)}
                  placeholder="Warranty info, installed hardware, site contact, maintenance quirks..."
                />
                <div className="mt-2 flex items-center justify-between gap-2">
                  <span className="text-[10.5px] text-mist-500">
                    {notesText.length} / 8000{notesText !== notesSaved ? " · unsaved changes" : ""}
                  </span>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => void handleSaveNotes()}
                    disabled={!canEditDevice || notesSaving || notesText === notesSaved}
                    title={canEditDevice ? undefined : "Device edits are disabled for your role or workspace policy"}
                  >
                    {notesSaving ? (
                      <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Check className="h-3.5 w-3.5" />
                    )}
                    Save notes
                  </button>
                </div>
              </div>
            </div>
          </section>

          <section className="panel overflow-hidden" data-testid="device-patch-card">
            <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-3.5">
              <div className="flex items-center gap-2">
                <Shield className="h-4 w-4 text-mist-500" />
                <h2 className="text-sm font-semibold text-mist-100">{isWindows ? "Windows updates" : "OS updates"}</h2>
                {!isWindows && <span className="badge badge-muted">Read-only</span>}
              </div>
              <Link
                to="/patches"
                search={{ device: deviceId }}
                className="text-[11px] font-medium text-brand-300 no-underline hover:text-brand-200"
              >
                View patches
              </Link>
            </div>
            <div className="space-y-3 px-4 py-3.5 text-[12.5px]">
              {patchNotice && (
                <div role="status" className={`rounded-lg border px-3 py-2 text-[11.5px] ${patchNoticeClass}`}>
                  {patchNotice.text}
                </div>
              )}
              {!patchCard ? (
                <p className="text-[11.5px] leading-relaxed text-mist-500">
                  {isWindows
                    ? "No Windows Update scan has been reported yet. Use Scan now to inventory missing updates."
                    : "No OS update scan has been reported yet. Use Scan now to inventory available updates (read-only)."}
                </p>
              ) : (
                <>
                  {patchCard.state === "error" && (
                    <div className="rounded-lg border border-red-400/25 bg-red-400/10 px-3 py-2 text-[11.5px] leading-relaxed text-red-200">
                      Last scan failed: {patchCard.error ?? "unknown error"}
                    </div>
                  )}
                  <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-xs">
                    <dt className="text-mist-500">Last scan</dt>
                    <dd className="text-right text-mist-200" suppressHydrationWarning>
                      {patchCard.scannedAt ? formatRelativeTime(patchCard.scannedAt) : "Never"}
                    </dd>
                    {patchCard.osBuild && (
                      <>
                        <dt className="text-mist-500">OS build</dt>
                        <dd className="truncate text-right font-mono text-[11px] text-mist-300" title={patchCard.osBuild}>
                          {patchCard.osBuild}
                        </dd>
                      </>
                    )}
                    <dt className="text-mist-500">Missing updates</dt>
                    <dd className="text-right font-semibold tabular-nums text-mist-100">
                      {patchCard.missingCount}
                    </dd>
                    <dt className="text-mist-500">Security / critical</dt>
                    <dd className="text-right tabular-nums text-mist-200">
                      <span className="text-amber-200">{patchCard.securityCount}</span> /{" "}
                      <span className="text-red-200">{patchCard.criticalCount}</span>
                    </dd>
                    {isWindows && (
                      <>
                        <dt className="text-mist-500">Drivers / other</dt>
                        <dd className="text-right tabular-nums text-mist-200">
                          {patchCard.driverCount} / {patchCard.otherCount}
                        </dd>
                        <dt className="text-mist-500">Reboot required</dt>
                        <dd className="text-right">
                          {patchCard.rebootRequired ? (
                            <span className="badge badge-warn">
                              <RotateCcw className="h-3 w-3" /> Yes
                            </span>
                          ) : (
                            <span className="text-emerald-300">No</span>
                          )}
                        </dd>
                      </>
                    )}
                  </dl>
                  {isWindows && (
                    <PatchRebootCountdown
                      rebootScheduledAt={patchCard.rebootScheduledAt}
                      canceling={patchCancelingReboot}
                      onCancel={() => void handleCancelPatchReboot()}
                    />
                  )}
                  {activePatchOperation && (
                    <p className="rounded-lg border border-line bg-sunken px-3 py-2 text-[11.5px] leading-relaxed text-mist-400">
                      Patch operation {activePatchOperation.status.replace(/_/g, " ")}
                      {activePatchOperation.scheduledFor
                        ? ` for ${formatDateTime(activePatchOperation.scheduledFor)}`
                        : activePatchOperation.stage
                          ? ` · ${activePatchOperation.stage.replace(/_/g, " ")}`
                          : ""}
                      .{" "}
                      <Link to="/patches" search={{ device: deviceId }} className="text-brand-300 no-underline">
                        Open patches
                      </Link>
                    </p>
                  )}
                </>
              )}
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void handlePatchScan()}
                  disabled={!canManagePatches || !supportsPatchMonitoring || !device.online || patchScanning}
                  title={
                    !supportsPatchMonitoring
                      ? "Patch monitoring is not supported on this device"
                      : !canManagePatches
                        ? "Patch operations are disabled for your role or workspace policy"
                        : device.online
                          ? isWindows
                            ? "Ask the agent to scan Windows Update now"
                            : "Ask the agent to inventory available OS updates (read-only)"
                          : "Scan requires an online device"
                  }
                  data-testid="device-patch-scan"
                >
                  {patchScanning ? (
                    <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5" />
                  )}
                  Scan now
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setPatchRebootConfirm(true)}
                  disabled={!canManagePatches || !isWindows || !capabilities.patchManagement || !device.online}
                  title={
                    !isWindows
                      ? "Restart control is only supported on Windows endpoints"
                      : !capabilities.patchManagement
                        ? "Restart control is not supported by this agent"
                        : !canManagePatches
                          ? "Patch operations are disabled for your role or workspace policy"
                          : device.online
                            ? "Restart the endpoint with a 60-second countdown"
                            : "Restart requires an online device"
                  }
                  data-testid="device-patch-reboot"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Restart device
                </button>
              </div>
            </div>
          </section>

          {supportsSoftware ? (
          <section className="panel overflow-hidden">
            <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-3.5">
              <div className="flex items-center gap-2">
                <Package className="h-4 w-4 text-mist-500" />
                <h2 className="text-sm font-semibold text-mist-100">Software</h2>
              </div>
              <Link
                to="/software"
                search={{ device: deviceId }}
                className="text-[11px] font-medium text-brand-300 no-underline hover:text-brand-200"
              >
                Manage software
              </Link>
            </div>
            <div className="space-y-4 px-4 py-3.5 text-[12.5px]">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">Installed</p>
                {installedSoftware.length === 0 ? (
                  <p className="mt-1.5 text-[11.5px] text-mist-500">No managed catalog apps installed yet.</p>
                ) : (
                  <ul className="mt-1.5 space-y-1.5">
                    {installedSoftware.map(({ app, deployment }) => (
                      <li key={app.id} className="flex items-center justify-between gap-2">
                        <span className="truncate text-mist-200">{app.name}</span>
                        <span className="flex-none font-mono text-[11px] text-mist-500">
                          {deployment?.installedVersion ? `v${deployment.installedVersion}` : "installed"}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div>
                <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">Installable</p>
                {installableSoftware.length === 0 ? (
                  <p className="mt-1.5 text-[11.5px] text-mist-500">Everything in the catalog is installed.</p>
                ) : (
                  <ul className="mt-1.5 space-y-1.5">
                    {installableSoftware.map(({ app }) => (
                      <li key={app.id} className="flex items-center justify-between gap-2">
                        <span className="truncate text-mist-300">{app.name}</span>
                        <span className="flex-none text-[11px] text-mist-500">
                          {app.latestVersion ? `v${app.latestVersion}` : "not synced"}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </section>
          ) : (
            <section className="panel overflow-hidden">
              <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-3.5">
                <div className="flex items-center gap-2">
                  <Package className="h-4 w-4 text-mist-500" />
                  <h2 className="text-sm font-semibold text-mist-100">Software</h2>
                </div>
                <span className="badge badge-muted">Windows only</span>
              </div>
              <div className="px-4 py-3.5 text-[11.5px] leading-relaxed text-mist-500">
                Catalog deployment, custom MSI/EXE packages, software policies, uninstall, and installed-software
                inventory are currently available on Windows endpoints only.
              </div>
            </section>
          )}
        </aside>
      </div>

      {supportsSoftware && (
      <section className="panel overflow-hidden" data-testid="device-software-inventory">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-4 py-3.5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Package className="h-4 w-4 text-mist-500" />
              <h2 className="text-sm font-semibold text-mist-100">Installed software inventory</h2>
              <span className="badge badge-muted">{inventoryData.items.length} apps</span>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-mist-500">
              Machine-wide applications from the Windows uninstall registry (64-bit and 32-bit). Last scan:{" "}
              <span suppressHydrationWarning>
                {inventoryData.scan?.scannedAt
                  ? formatRelativeTime(inventoryData.scan.scannedAt)
                  : "never"}
              </span>
              {inventoryData.scan
                ? ` · source ${inventoryData.scan.source} · ${inventoryData.scan.itemCount} entries`
                : " · agent 0.12.0+ reports this inventory automatically every 12 hours"}
              .
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-full max-w-[240px] sm:w-auto">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-mist-500" />
              <input
                aria-label="Search installed software"
                className="input w-full py-1.5 pl-9 text-xs"
                value={inventorySearch}
                onChange={(event) => setInventorySearch(event.target.value)}
                placeholder="Search installed software…"
              />
            </div>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void handleInventoryScan()}
              disabled={!canManageSoftware || !device.online || inventoryScanning}
              title={
                !canManageSoftware
                  ? "Software operations are disabled for your role or workspace policy"
                  : device.online
                    ? "Ask the agent to rescan installed software now"
                    : "Scan requires an online device"
              }
              data-testid="inventory-scan-now"
            >
              {inventoryScanning ? (
                <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              Scan software now
            </button>
          </div>
        </div>

        <div className="space-y-3 px-4 py-3.5">
          {inventoryNotice && (
            <div role="status" className={`rounded-lg border px-3 py-2 text-[11.5px] leading-relaxed ${inventoryNoticeClass}`}>
              {inventoryNotice.text}
            </div>
          )}
          {inventoryData.scan?.state === "error" && (
            <div
              role="alert"
              className="rounded-lg border border-red-400/25 bg-red-400/10 px-3 py-2 text-[11.5px] leading-relaxed text-red-200"
            >
              Last inventory scan failed: {inventoryData.scan.error ?? "unknown error"}. Previous inventory is kept.
            </div>
          )}

          {inventoryData.operations.length > 0 && (
            <div className="rounded-xl border border-line bg-sunken px-3 py-2.5" data-testid="inventory-operations">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">Recent uninstall operations</p>
                {activeUninstallOperation && (
                  <span className="flex items-center gap-1.5 text-[11px] text-brand-200">
                    <LoaderCircle className="h-3 w-3 animate-spin" />
                    {activeUninstallOperation.stage
                      ? activeUninstallOperation.stage.replace(/_/g, " ")
                      : activeUninstallOperation.status}
                  </span>
                )}
              </div>
              <ul className="mt-2 space-y-1.5">
                {inventoryData.operations.slice(0, 5).map((operation) => (
                  <li
                    key={operation.id}
                    className="flex flex-wrap items-start justify-between gap-2 text-[11.5px]"
                    data-operation-id={operation.id}
                  >
                    <div className="min-w-0 flex-1">
                      <span className="font-medium text-mist-200">{operation.displayName}</span>
                      {operation.message && (
                        <span className="ml-2 text-mist-500">{operation.message}</span>
                      )}
                      <span className="ml-2 text-[10.5px] text-mist-600" suppressHydrationWarning>
                        {operation.completedAt
                          ? formatRelativeTime(operation.completedAt)
                          : formatRelativeTime(operation.updatedAt)}
                      </span>
                    </div>
                    <span className={`${uninstallStatusClass(operation.status)} flex-none`}>
                      {uninstallStatusLabel(operation.status)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {inventoryData.items.length === 0 ? (
            <div className="rounded-xl border border-dashed border-line-strong bg-sunken px-5 py-8 text-center text-xs leading-relaxed text-mist-500">
              {inventoryData.scan
                ? "No installed applications were reported by the registry scan."
                : "No software inventory has been reported yet. Use Scan software now or wait for the agent's next automatic scan."}
            </div>
          ) : filteredInventory.length === 0 ? (
            <p className="px-3 py-6 text-center text-xs text-mist-500">No installed software matches “{inventorySearch}”.</p>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-line">
              <table className="w-full min-w-[960px] border-collapse text-left">
                <thead>
                  <tr className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">
                    <th className="px-4 py-2.5 font-bold">Application</th>
                    <th className="px-3 py-2.5 font-bold">Version</th>
                    <th className="px-3 py-2.5 font-bold">Installed</th>
                    <th className="px-3 py-2.5 text-right font-bold">Size</th>
                    <th className="px-3 py-2.5 font-bold">Catalog</th>
                    <th className="px-4 py-2.5 text-right font-bold">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredInventory.map((item) => (
                    <tr
                      key={item.id}
                      className="table-row-hover border-t border-line"
                      data-inventory-id={item.id}
                    >
                      <td className="px-4 py-3">
                        <p className="text-[12.5px] font-semibold text-mist-100">{item.displayName}</p>
                        <p className="mt-0.5 truncate text-[11px] text-mist-500">
                          {item.publisher || "Unknown publisher"} · {item.registryScope === "hklm64" ? "64-bit" : "32-bit"}
                          {item.installLocation ? ` · ${item.installLocation}` : ""}
                        </p>
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 font-mono text-xs text-mist-300">
                        {item.displayVersion || "—"}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 text-xs text-mist-400">{item.installDate || "—"}</td>
                      <td className="whitespace-nowrap px-3 py-3 text-right font-mono text-xs text-mist-400">
                        {formatInventorySize(item.estimatedSizeKb)}
                      </td>
                      <td className="px-3 py-3">
                        {item.catalogAppName ? (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="badge badge-run">{item.catalogAppName}</span>
                            {item.managedSource && (
                              <span className="text-[10px] uppercase tracking-[0.08em] text-mist-500">
                                {item.managedSource}
                              </span>
                            )}
                            {item.updateAvailable && item.catalogLatestVersion && (
                              <span className="text-[10.5px] text-amber-200">
                                latest v{item.catalogLatestVersion}
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="text-xs text-mist-600">—</span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">
                        <div className="flex items-center justify-end gap-1.5">
                          {item.catalogAppId && item.updateAvailable && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => void handleInventoryUpdate(item)}
                              disabled={
                                !canManageSoftware ||
                                inventoryUpdatingAppId !== null ||
                                item.managedSource === "auto" ||
                                item.managedSource === "policy"
                              }
                              aria-label={`Update ${item.displayName}`}
                              title={
                                item.managedSource === "policy"
                                  ? "This app is managed by a software policy; catalog releases roll out automatically"
                                  : item.managedSource === "auto"
                                    ? "Installed automatically and kept current by the catalog"
                                    : `Update ${item.displayName} through the managed software catalog`
                              }
                            >
                              {inventoryUpdatingAppId === item.catalogAppId ? (
                                <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Download className="h-3.5 w-3.5" />
                              )}
                              Update
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-sm text-red-200"
                            onClick={() =>
                              setUninstallDialog({
                                item,
                                confirmName: "",
                                submitting: false,
                                error: null,
                              })
                            }
                            disabled={
                              !canManageSoftware ||
                              !device.online ||
                              activeUninstallOperation !== null ||
                              item.managedSource === "auto" ||
                              item.managedSource === "policy"
                            }
                            aria-label={`Uninstall ${item.displayName}`}
                            title={
                              item.managedSource === "policy"
                                ? "Managed by a software policy; disable or delete the policy before uninstalling"
                                : item.managedSource === "auto"
                                  ? "Installed automatically on every endpoint and cannot be uninstalled"
                                  : device.online
                                    ? "Uninstall with typed device-name confirmation"
                                    : "Uninstall requires an online device"
                            }
                          >
                            <Trash2 className="h-3.5 w-3.5" /> Uninstall
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
      )}

      {supportsSoftware && uninstallDialog && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-overlay p-4" role="dialog" aria-modal="true">
          <div className="panel w-full max-w-md p-5" data-testid="uninstall-dialog">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-red-300">Uninstall software</p>
                <h2 className="mt-1 text-base font-semibold text-mist-100">Uninstall {uninstallDialog.item.displayName}?</h2>
              </div>
              <button
                type="button"
                className="rounded p-1 text-mist-500 hover:text-mist-100"
                onClick={() => setUninstallDialog(null)}
                disabled={uninstallDialog.submitting}
                aria-label="Close uninstall dialog"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-3 text-xs leading-relaxed text-mist-400">
              This runs the registered uninstaller on <strong className="text-mist-100">{device.name}</strong> as
              LocalSystem and verifies the registry entry disappears. Save work on the endpoint first. If the application
              is managed by a software policy, remove the policy before uninstalling.
            </p>
            <div className="mt-4">
              <label htmlFor="uninstall-confirm-name" className="block text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                Type <span className="font-mono normal-case text-mist-200">{device.name}</span> to confirm
              </label>
              <input
                id="uninstall-confirm-name"
                className="input mt-1.5 w-full"
                value={uninstallDialog.confirmName}
                onChange={(event) =>
                  setUninstallDialog((previous) =>
                    previous ? { ...previous, confirmName: event.target.value, error: null } : previous,
                  )
                }
                placeholder={device.name}
                disabled={uninstallDialog.submitting}
                autoComplete="off"
                data-testid="uninstall-confirm-input"
              />
            </div>
            {uninstallDialog.error && (
              <div role="alert" className="mt-3 flex items-start gap-2 rounded-lg border border-red-400/25 bg-red-400/10 px-3 py-2 text-xs text-red-200">
                <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
                <span>{uninstallDialog.error}</span>
              </div>
            )}
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setUninstallDialog(null)}
                disabled={uninstallDialog.submitting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void submitUninstallDialog()}
                disabled={uninstallDialog.submitting || uninstallDialog.confirmName.trim() !== device.name}
                data-testid="uninstall-confirm-button"
              >
                {uninstallDialog.submitting && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
                Uninstall application
              </button>
            </div>
          </div>
        </div>
      )}

      {patchRebootConfirm && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-overlay p-4" role="dialog" aria-modal="true">
          <div className="panel w-full max-w-md p-5" data-testid="device-reboot-dialog">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-amber-300">Restart endpoint</p>
                <h2 className="mt-1 text-base font-semibold text-mist-100">Restart {device.name}?</h2>
              </div>
              <button
                type="button"
                className="rounded p-1 text-mist-500 hover:text-mist-100"
                onClick={() => setPatchRebootConfirm(false)}
                disabled={patchRebootSubmitting}
                aria-label="Close restart dialog"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-3 text-xs leading-relaxed text-mist-400">
              Windows will notify signed-in users and restart in <strong className="text-mist-100">60 seconds</strong>.
              You can cancel the countdown from the Windows updates card while it is active. Save work on the endpoint
              first.
            </p>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setPatchRebootConfirm(false)}
                disabled={patchRebootSubmitting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void submitPatchReboot()}
                disabled={patchRebootSubmitting}
                data-testid="device-confirm-reboot"
              >
                {patchRebootSubmitting && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
                Restart in 60 seconds
              </button>
            </div>
          </div>
        </div>
      )}

      <RemoteAccessDialog
        remote={remote}
        resolveDevice={(deviceId) => (deviceId === device.id ? device : null)}
      />
    </div>
  );
}

function LatencyCell({
  label,
  value,
  accent = false,
  raw = false,
  testId,
}: {
  label: string;
  value: number | string | null;
  accent?: boolean;
  raw?: boolean;
  testId?: string;
}) {
  let display: string;
  if (value === null) display = "—";
  else if (typeof value === "number") display = formatDuration(value);
  else display = value;

  return (
    <div className="bg-ink-900/80 px-4 py-3" data-testid={testId}>
      <p className="text-[10px] font-bold uppercase tracking-[0.1em] text-mist-500">{label}</p>
      <p className={`mt-1 text-sm font-semibold tabular-nums ${accent ? "text-brand-300" : raw ? "font-mono text-mist-100" : "text-mist-100"}`}>
        {display}
      </p>
    </div>
  );
}
