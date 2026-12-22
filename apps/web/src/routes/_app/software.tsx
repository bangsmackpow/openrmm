import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Download,
  Flame,
  Globe,
  LoaderCircle,
  Package,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  SquareTerminal,
  Trash2,
  TriangleAlert,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useAppAccess } from "#/lib/access-client";
import { friendlyError, formatDateTime, formatRelativeTime } from "#/lib/format";
import {
  detectInstallerSlices,
  suggestPackageDefaults,
  type InstallerDetection,
} from "#/lib/installer-detect";
import {
  SOFTWARE_PRESET_GROUPS,
  findSoftwarePackagePreset,
} from "#/lib/software-presets";
import { useGatewayEvents } from "#/lib/use-gateway-events";
import {
  POLICY_TARGET_TYPE_LABELS,
  POLICY_TARGET_TYPES,
  resolvePolicyTargetDeviceIds,
  type PolicyTargetType,
} from "#/lib/policy-targets";
import {
  deploySoftwareFn,
  getSoftwarePageFn,
  refreshSoftwareCatalogFn,
  type SoftwareAppView,
  type SoftwareDeploymentView,
  type SoftwarePackageView,
  type SoftwarePolicyView,
} from "#/server/functions/software";
import {
  createSoftwarePolicyFn,
  deleteSoftwarePolicyFn,
  setSoftwarePolicyEnabledFn,
  updateSoftwarePolicyFn,
} from "#/server/functions/software-policies";

export const Route = createFileRoute("/_app/software")({
  validateSearch: (search: Record<string, unknown>): { device?: string } => ({
    device: typeof search.device === "string" && search.device.trim() ? search.device : undefined,
  }),
  loader: () => getSoftwarePageFn(),
  component: SoftwarePage,
});

const ACTIVE_STATUSES = new Set(["pending", "downloading", "verifying", "installing"]);

function isActive(status: string): boolean {
  return ACTIVE_STATUSES.has(status);
}

function isInstalledDeployment(deployment: SoftwareDeploymentView): boolean {
  return deployment.installedVersion !== null && !isActive(deployment.status);
}

function statusLabel(deployment: SoftwareDeploymentView): string {
  switch (deployment.status) {
    case "pending":
      return "Queued";
    case "downloading":
      return deployment.progress !== null ? `Downloading ${deployment.progress}%` : "Downloading";
    case "verifying":
      return "Verifying";
    case "installing":
      return "Installing";
    case "installed":
      return "Installed";
    case "update_available":
      return "Update available";
    case "failed":
      return "Failed";
    case "reboot_required":
      return "Reboot required";
    default:
      return deployment.status;
  }
}

function statusBadgeClass(status: string): string {
  if (status === "installed") return "badge badge-ok";
  if (status === "failed") return "badge badge-fail";
  if (status === "update_available" || status === "reboot_required") return "badge badge-warn";
  if (isActive(status)) return "badge badge-run";
  return "badge badge-muted";
}

const MAX_PACKAGE_UPLOAD_BYTES = 100 * 1024 * 1024;
const PACKAGE_PREVIEW_SLICE_BYTES = 2 * 1024 * 1024;

function formatFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
}

interface PackageFormState {
  packageId: string | null;
  presetId: string | null;
  packageName: string;
  name: string;
  version: string;
  publisher: string;
  description: string;
  detectionName: string;
  signerContains: string;
  installArgs: string;
  file: File | null;
  detected: InstallerDetection | null;
  detecting: boolean;
  submitting: boolean;
  error: string | null;
}

function versionLine(deployment: SoftwareDeploymentView): string {
  const installed = deployment.installedVersion;
  const target = deployment.targetVersion;
  if (!installed) return `Not installed → v${target}`;
  if (installed === target) return `v${installed}`;
  if (deployment.status === "update_available" || isActive(deployment.status)) {
    return `v${installed} → v${target}`;
  }
  return `v${installed}`;
}

function AppIcon({ appId }: { appId: string }) {
  if (appId === "chrome") {
    return (
      <span className="grid h-8 w-8 flex-none place-items-center rounded-lg border border-amber-400/25 bg-amber-400/10 text-amber-300">
        <Globe className="h-4 w-4" />
      </span>
    );
  }
  if (appId === "firefox") {
    return (
      <span className="grid h-8 w-8 flex-none place-items-center rounded-lg border border-orange-400/25 bg-orange-400/10 text-orange-300">
        <Flame className="h-4 w-4" />
      </span>
    );
  }
  if (appId.startsWith("pkg_")) {
    return (
      <span className="grid h-8 w-8 flex-none place-items-center rounded-lg border border-brand-400/25 bg-brand-400/10 text-brand-300">
        <Package className="h-4 w-4" />
      </span>
    );
  }
  return (
    <span className="grid h-8 w-8 flex-none place-items-center rounded-lg border border-brand-400/25 bg-brand-400/10 text-brand-300">
      <SquareTerminal className="h-4 w-4" />
    </span>
  );
}

function SoftwarePage() {
  const initial = Route.useLoaderData();
  const search = Route.useSearch();
  const navigate = useNavigate();
  const [data, setData] = useState(initial);
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [deploying, setDeploying] = useState<string | null>(null);
  const [deployErrors, setDeployErrors] = useState<Record<string, string>>({});
  const [refreshingCatalog, setRefreshingCatalog] = useState(false);
  const [syncNotice, setSyncNotice] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [query, setQuery] = useState("");
  const [expandedApp, setExpandedApp] = useState<string | null>(null);
  const [policyForm, setPolicyForm] = useState<{
    policyId: string | null;
    name: string;
    appId: string;
    targetType: PolicyTargetType;
    targetId: string;
    rolloutDelayHours: string;
    enabled: boolean;
    submitting: boolean;
    error: string | null;
  } | null>(null);
  const [policyBusy, setPolicyBusy] = useState<string | null>(null);
  const [policyNotice, setPolicyNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [packageForm, setPackageForm] = useState<PackageFormState | null>(null);
  const [packageNotice, setPackageNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const scheduledRefresh = useRef<number | null>(null);

  const selectedDeviceId = search.device && data.devices.some((device) => device.id === search.device) ? search.device : null;
  const selectedDevice = selectedDeviceId ? data.devices.find((device) => device.id === selectedDeviceId) ?? null : null;
  const selectedDeviceIsWindows = selectedDevice ? selectedDevice.os.trim().toLowerCase().includes("windows") : true;

  async function refreshPage(showError = false) {
    try {
      const next = await getSoftwarePageFn();
      setData(next);
    } catch (cause) {
      if (showError) {
        setSyncNotice({ tone: "error", text: friendlyError(cause) });
      }
    }
  }

  function scheduleRefresh() {
    if (scheduledRefresh.current) return;
    scheduledRefresh.current = window.setTimeout(() => {
      scheduledRefresh.current = null;
      void refreshPage();
    }, 300);
  }

  useEffect(() => {
    setHydrated(true);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshPage();
    }, 30_000);
    return () => {
      window.clearInterval(timer);
      if (scheduledRefresh.current) window.clearTimeout(scheduledRefresh.current);
    };
  }, []);

  useGatewayEvents((event) => {
    if (event.type === "software.update" || event.type === "device.presence") {
      scheduleRefresh();
    }
  });

  async function handleRefreshCatalog() {
    setRefreshingCatalog(true);
    setSyncNotice(null);
    try {
      const response = await refreshSoftwareCatalogFn();
      setData(response.page);
      const { changed, errors } = response.result;
      const failedNames = Object.keys(errors);
      if (failedNames.length > 0) {
        const details = failedNames.map((id) => `${id}: ${errors[id]}`).join("; ");
        setSyncNotice({
          tone: changed.length > 0 ? "warn" : "error",
          text:
            changed.length > 0
              ? `Updated ${changed.join(", ")}, but some feeds failed — ${details}`
              : `Could not refresh any feed. Previous versions were kept — ${details}`,
        });
      } else if (changed.length > 0) {
        setSyncNotice({ tone: "ok", text: `Catalog updated: ${changed.join(", ")}. Managed devices will be retargeted.` });
      } else {
        setSyncNotice({ tone: "ok", text: "All catalog apps are already on the latest release." });
      }
    } catch (cause) {
      setSyncNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setRefreshingCatalog(false);
    }
  }

  async function deploy(appId: string, deviceIds: string[] | "all"): Promise<boolean> {
    setDeploying(deviceIds === "all" ? `${appId}:all` : appId);
    setDeployErrors((previous) => ({ ...previous, [appId]: "" }));
    try {
      const page =
        deviceIds === "all"
          ? await deploySoftwareFn({ data: { appId, allDevices: true } })
          : await deploySoftwareFn({ data: { appId, deviceIds } });
      setData(page);
      return true;
    } catch (cause) {
      setDeployErrors((previous) => ({ ...previous, [appId]: friendlyError(cause) }));
      return false;
    } finally {
      setDeploying(null);
    }
  }

  async function handleCatalogDeploy(app: SoftwareAppView) {
    const target = selected[app.id];
    if (!target) return;
    const ok = await deploy(app.id, target === "__all__" ? "all" : [target]);
    if (ok) setSelected((previous) => ({ ...previous, [app.id]: "" }));
  }

  function selectDevice(deviceId: string) {
    void navigate({ to: "/software", search: deviceId ? { device: deviceId } : {} });
  }

  function openCreatePolicy() {
    setPolicyNotice(null);
    setPolicyForm({
      policyId: null,
      name: "",
      appId: data.apps[0]?.id ?? "chrome",
      targetType: "all",
      targetId: "",
      rolloutDelayHours: "0",
      enabled: true,
      submitting: false,
      error: null,
    });
  }

  function openEditPolicy(policy: SoftwarePolicyView) {
    setPolicyNotice(null);
    setPolicyForm({
      policyId: policy.id,
      name: policy.name,
      appId: policy.appId,
      targetType: policy.targetType,
      targetId: policy.targetId ?? "",
      rolloutDelayHours: String(policy.rolloutDelayHours),
      enabled: policy.enabled,
      submitting: false,
      error: null,
    });
  }

  async function submitPolicyForm() {
    if (!policyForm) return;
    const name = policyForm.name.trim();
    if (name.length < 2) {
      setPolicyForm((previous) =>
        previous ? { ...previous, error: "Policy name must be at least 2 characters." } : previous,
      );
      return;
    }
    if (policyForm.targetType !== "all" && !policyForm.targetId) {
      setPolicyForm((previous) =>
        previous ? { ...previous, error: "Choose a target for this policy." } : previous,
      );
      return;
    }
    const rolloutDelayHours = Number(policyForm.rolloutDelayHours);
    if (!Number.isInteger(rolloutDelayHours) || rolloutDelayHours < 0 || rolloutDelayHours > 24 * 14) {
      setPolicyForm((previous) =>
        previous ? { ...previous, error: "Rollout delay must be a whole number of hours from 0 to 336." } : previous,
      );
      return;
    }
    setPolicyForm((previous) => (previous ? { ...previous, submitting: true, error: null } : previous));
    const payload = {
      name,
      appId: policyForm.appId,
      targetType: policyForm.targetType,
      targetId: policyForm.targetType === "all" ? null : policyForm.targetId,
      rolloutDelayHours,
      enabled: policyForm.enabled,
    };
    try {
      const response = policyForm.policyId
        ? await updateSoftwarePolicyFn({ data: { policyId: policyForm.policyId, ...payload } })
        : await createSoftwarePolicyFn({ data: payload });
      setData(response.page);
      const action = policyForm.policyId ? "updated" : "created";
      setPolicyNotice({ tone: "ok", text: `Software policy "${name}" ${action}.` });
      setPolicyForm(null);
    } catch (cause) {
      setPolicyForm((previous) =>
        previous ? { ...previous, submitting: false, error: friendlyError(cause) } : previous,
      );
    }
  }

  async function togglePolicy(policy: SoftwarePolicyView) {
    setPolicyBusy(`toggle:${policy.id}`);
    setPolicyNotice(null);
    try {
      const response = await setSoftwarePolicyEnabledFn({
        data: { policyId: policy.id, enabled: !policy.enabled },
      });
      setData(response.page);
      setPolicyNotice({
        tone: "ok",
        text: `Software policy "${policy.name}" ${policy.enabled ? "disabled" : "enabled"}.`,
      });
    } catch (cause) {
      setPolicyNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setPolicyBusy(null);
    }
  }

  async function removePolicy(policy: SoftwarePolicyView) {
    if (
      !window.confirm(
        `Delete software policy "${policy.name}"? Policy-managed deployments for ${policy.appName} on ${policy.targetLabel} will stop being managed. Existing installations are not uninstalled, and manual deployments are kept.`,
      )
    ) {
      return;
    }
    setPolicyBusy(`delete:${policy.id}`);
    setPolicyNotice(null);
    try {
      const response = await deleteSoftwarePolicyFn({ data: { policyId: policy.id } });
      setData(response.page);
      setPolicyNotice({ tone: "ok", text: `Software policy "${policy.name}" deleted.` });
    } catch (cause) {
      setPolicyNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setPolicyBusy(null);
    }
  }

  function openNewPackage() {
    setPackageNotice(null);
    setPackageForm({
      packageId: null,
      presetId: null,
      packageName: "",
      name: "",
      version: "",
      publisher: "",
      description: "",
      detectionName: "",
      signerContains: "",
      installArgs: "",
      file: null,
      detected: null,
      detecting: false,
      submitting: false,
      error: null,
    });
  }

  function openNewPackageVersion(pkg: SoftwarePackageView) {
    setPackageNotice(null);
    setPackageForm({
      packageId: pkg.id,
      presetId: null,
      packageName: pkg.name,
      name: pkg.name,
      version: "",
      publisher: pkg.publisher ?? "",
      description: pkg.description ?? "",
      detectionName: pkg.detectionName,
      signerContains: pkg.signerContains ?? "",
      installArgs: "",
      file: null,
      detected: null,
      detecting: false,
      submitting: false,
      error: null,
    });
  }

  function applyPackagePreset(presetId: string) {
    const preset = findSoftwarePackagePreset(presetId);
    setPackageForm((previous) => {
      if (!previous || previous.packageId) return previous;
      if (!preset) {
        return {
          ...previous,
          presetId: null,
          name: "",
          publisher: "",
          description: "",
          detectionName: "",
          signerContains: "",
          installArgs: "",
          error: null,
        };
      }
      const detected = previous.detected;
      let installArgs = preset.installArgs;
      if (detected) {
        if (detected.installerType === "exe" && preset.expectedInstallerType !== "exe") {
          installArgs = detected.defaultInstallArgs;
        } else if (detected.installerType === "msi" && preset.expectedInstallerType === "exe") {
          installArgs = "";
        }
      }
      return {
        ...previous,
        presetId: preset.id,
        name: preset.name,
        publisher: preset.publisher,
        description: preset.description,
        detectionName: preset.detectionName,
        signerContains: preset.signerContains,
        installArgs,
        error: null,
      };
    });
  }

  async function selectPackageFile(file: File | null) {
    const detectionBeforeFile = packageForm?.detected ?? null;
    if (!file) {
      setPackageForm((previous) =>
        previous ? { ...previous, file: null, detected: null, detecting: false, error: null } : previous,
      );
      return;
    }
    if (file.size <= 0) {
      setPackageForm((previous) =>
        previous ? { ...previous, file: null, detected: null, error: "Choose a non-empty MSI or EXE installer." } : previous,
      );
      return;
    }
    if (file.size > MAX_PACKAGE_UPLOAD_BYTES) {
      setPackageForm((previous) =>
        previous
          ? {
              ...previous,
              file: null,
              detected: null,
              error: `Installer exceeds the ${MAX_PACKAGE_UPLOAD_BYTES / (1024 * 1024)} MiB upload limit.`,
            }
          : previous,
      );
      return;
    }
    setPackageForm((previous) =>
      previous ? { ...previous, file, detected: null, detecting: true, error: null } : previous,
    );
    try {
      const headEnd = Math.min(file.size, PACKAGE_PREVIEW_SLICE_BYTES);
      const slices = [new Uint8Array(await file.slice(0, headEnd).arrayBuffer())];
      const tailStart = Math.max(headEnd, file.size - PACKAGE_PREVIEW_SLICE_BYTES);
      if (tailStart < file.size) {
        slices.push(new Uint8Array(await file.slice(tailStart).arrayBuffer()));
      }
      const detection = detectInstallerSlices(slices);
      if (!detection) throw new Error("Unsupported file: choose a Windows MSI or EXE installer.");
      setPackageForm((previous) => {
        if (!previous) return previous;
        const defaults = suggestPackageDefaults(file.name);
        const preset = findSoftwarePackagePreset(previous.presetId);
        const next: PackageFormState = {
          ...previous,
          file,
          detected: detection,
          detecting: false,
          error: null,
        };
        if (!previous.packageId) {
          if (!previous.name.trim()) next.name = defaults.name;
          if (!previous.detectionName.trim()) next.detectionName = defaults.detectionName;
          if (!previous.version.trim()) next.version = defaults.version;
        }
        if (preset) {
          const detectionMismatch = preset.expectedInstallerType !== detection.installerType;
          const previousMismatch = detectionBeforeFile
            ? preset.expectedInstallerType !== detectionBeforeFile.installerType
            : false;
          if (detectionMismatch || previousMismatch) {
            next.installArgs = detection.installerType === "exe" ? detection.defaultInstallArgs : "";
          }
        } else if (detection.installerType === "exe" && !previous.installArgs.trim()) {
          next.installArgs = detection.defaultInstallArgs;
        }
        return next;
      });
    } catch (cause) {
      setPackageForm((previous) =>
        previous
          ? { ...previous, file: null, detected: null, detecting: false, error: friendlyError(cause) }
          : previous,
      );
    }
  }

  async function submitPackage() {
    if (!packageForm || packageForm.submitting) return;
    const fail = (message: string) =>
      setPackageForm((previous) => (previous ? { ...previous, submitting: false, error: message } : previous));
    if (!packageForm.file) return fail("Choose an MSI or EXE installer file.");
    if (packageForm.detecting) return fail("Wait for installer detection to finish.");
    if (!packageForm.detected) return fail("Choose a supported Windows MSI or EXE installer.");
    if (!packageForm.packageId) {
      if (packageForm.name.trim().length < 2) return fail("Package name must be at least 2 characters.");
      if (packageForm.publisher.trim().length > 120) return fail("Publisher must be at most 120 characters.");
      if (packageForm.description.trim().length > 500) return fail("Description must be at most 500 characters.");
    }
    if (packageForm.version.trim().length < 1) return fail("Enter the package version.");
    if (!/^[0-9A-Za-z][0-9A-Za-z._+-]{0,59}$/.test(packageForm.version.trim())) {
      return fail("Version must start with a letter or number and use only letters, numbers, dots, underscores, plus, or hyphens.");
    }
    if (packageForm.detectionName.trim().length < 2) {
      return fail("Enter a detection name of at least 2 characters that matches the installed app's registry DisplayName.");
    }
    if (packageForm.signerContains.trim().length > 200) return fail("Signer filter must be at most 200 characters.");
    if (packageForm.installArgs.length > 500) return fail("Install arguments must be at most 500 characters.");

    setPackageForm((previous) => (previous ? { ...previous, submitting: true, error: null } : previous));
    const params = new URLSearchParams();
    params.set("version", packageForm.version.trim());
    params.set("fileName", packageForm.file.name);
    params.set("installArgs", packageForm.installArgs);
    if (packageForm.packageId) {
      params.set("packageId", packageForm.packageId);
    } else {
      params.set("name", packageForm.name.trim());
      params.set("publisher", packageForm.publisher.trim());
      params.set("description", packageForm.description.trim());
      params.set("detectionName", packageForm.detectionName.trim());
      params.set("signerContains", packageForm.signerContains.trim());
    }
    try {
      const response = await fetch(`/api/software/packages/upload?${params.toString()}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: packageForm.file,
      });
      const payload = (await response.json().catch(() => null)) as
        | { error?: string; packageName?: string; version?: string; detection?: InstallerDetection }
        | null;
      if (!response.ok) throw new Error(payload?.error || `Upload failed with HTTP ${response.status}.`);
      const page = await getSoftwarePageFn();
      setData(page);
      const packageLabel = packageForm.packageId ? packageForm.packageName : packageForm.name.trim();
      setPackageNotice({
        tone: "ok",
        text: packageForm.packageId
          ? `Uploaded ${packageLabel} v${packageForm.version.trim()} (${payload?.detection?.framework ?? packageForm.detected.framework}). Existing policies using this package will stage the new version according to their rollout delays.`
          : `Uploaded ${packageLabel} v${packageForm.version.trim()} (${payload?.detection?.framework ?? packageForm.detected.framework}). Deploy it from the applications table or target it with a software policy.`,
      });
      setPackageForm(null);
    } catch (cause) {
      setPackageForm((previous) =>
        previous ? { ...previous, submitting: false, error: friendlyError(cause) } : previous,
      );
    }
  }

  const policyPreviewCount = useMemo(() => {
    if (!policyForm || policyForm.targetType === "all") return data.devices.length;
    if (!policyForm.targetId) return 0;
    const groupMemberIds = new Map(data.groups.map((group) => [group.id, group.memberIds]));
    return resolvePolicyTargetDeviceIds(
      { targetType: policyForm.targetType, targetId: policyForm.targetId || null },
      data.devices,
      groupMemberIds,
    ).length;
  }, [policyForm, data.devices, data.groups]);

  const normalizedQuery = query.trim().toLowerCase();
  function matchesQuery(app: SoftwareAppView): boolean {
    if (!normalizedQuery) return true;
    return `${app.name} ${app.publisher} ${app.channel} ${app.description}`.toLowerCase().includes(normalizedQuery);
  }

  const activePreset = findSoftwarePackagePreset(packageForm?.presetId);
  const presetTypeMismatch =
    activePreset && packageForm?.detected && activePreset.expectedInstallerType !== packageForm.detected.installerType
      ? activePreset
      : null;

  const totals = useMemo(() => {
    let managed = 0;
    let installed = 0;
    for (const app of data.apps) {
      managed += app.deployments.length;
      installed += app.deployments.filter(isInstalledDeployment).length;
    }
    return { managed, installed };
  }, [data.apps]);

  return (
    <div className="fade-in space-y-6" data-page="software" data-hydrated={hydrated}>
      <header className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Deploy + update</p>
          <h1 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">
            {selectedDevice ? (
              <span className="flex flex-wrap items-center gap-2">
                <span>Software for</span>
                <span className="inline-flex items-center gap-2">
                  <span className={`dot h-2 w-2 ${selectedDevice.online ? "dot-on" : "dot-off"}`} />
                  {selectedDevice.name}
                </span>
              </span>
            ) : (
              "Software"
            )}
          </h1>
          <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-mist-500">
            {selectedDevice
              ? selectedDeviceIsWindows
                ? `Review what is already installed on ${selectedDevice.name} and install additional catalog software.`
                : `${selectedDevice.name} runs ${selectedDevice.os}. Software deployment, custom packages, and inventory are currently available on Windows endpoints only.`
              : "Catalog apps and custom MSI/EXE packages for Windows endpoints. Open a device's software view to install what is missing."}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="sr-only" htmlFor="software-device-select">
            Device
          </label>
          <select
            id="software-device-select"
            className="input w-auto max-w-[240px] py-1.5 text-xs"
            value={selectedDeviceId ?? ""}
            onChange={(event) => selectDevice(event.target.value)}
          >
            <option value="">All applications</option>
            {data.devices.map((device) => (
              <option key={device.id} value={device.id}>
                {device.name}
                {device.online ? "" : " · offline"}
              </option>
            ))}
          </select>
          {!selectedDevice && (
            <span className="hidden items-center gap-2 text-xs text-mist-500 sm:flex">
              <span className="dot dot-on" /> {totals.installed} of {totals.managed} deployments current
            </span>
          )}
          <button
            type="button"
            onClick={() => void handleRefreshCatalog()}
            disabled={!data.canAdmin || refreshingCatalog}
            className="btn"
            title={data.canAdmin ? "Check vendor release feeds now" : "Only Owners/Admins can refresh catalog versions"}
          >
            {refreshingCatalog ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            {refreshingCatalog ? "Checking vendor feeds…" : "Refresh versions"}
          </button>
        </div>
      </header>

      {syncNotice && (
        <div
          role="status"
          className={`flex items-start gap-2.5 rounded-xl border px-4 py-3 text-sm ${
            syncNotice.tone === "ok"
              ? "border-emerald-400/20 bg-emerald-400/[0.07] text-emerald-100"
              : syncNotice.tone === "warn"
                ? "border-amber-400/20 bg-amber-400/[0.07] text-amber-100"
                : "border-red-400/25 bg-red-400/10 text-red-200"
          }`}
        >
          {syncNotice.tone === "ok" ? (
            <Check className="mt-0.5 h-4 w-4 flex-none text-emerald-300" />
          ) : (
            <TriangleAlert className="mt-0.5 h-4 w-4 flex-none" />
          )}
          <span className="leading-relaxed">{syncNotice.text}</span>
        </div>
      )}

      {selectedDevice ? (
        selectedDeviceIsWindows ? (
          <DeviceSoftwareView
            device={selectedDevice}
            apps={data.apps}
            query={query}
            onQueryChange={setQuery}
            matchesQuery={matchesQuery}
            deploying={deploying}
            deployErrors={deployErrors}
            deploy={deploy}
            onBack={() => selectDevice("")}
          />
        ) : (
          <section className="panel px-5 py-10 text-center" data-testid="software-unsupported-platform">
            <Package className="mx-auto h-5 w-5 text-mist-500" />
            <h2 className="mt-2.5 text-sm font-semibold text-mist-100">
              Software management is not available on this platform yet
            </h2>
            <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-mist-500">
              {selectedDevice.name} runs {selectedDevice.os}. Catalog apps, custom MSI/EXE packages, software
              policies, and uninstall-registry inventory are currently supported on Windows endpoints only.
            </p>
            <button type="button" onClick={() => selectDevice("")} className="btn btn-sm mt-4">
              All applications
            </button>
          </section>
        )
      ) : (
        <>
          <CatalogSoftwareView
            apps={data.apps}
            devices={data.devices}
            query={query}
            onQueryChange={setQuery}
            matchesQuery={matchesQuery}
            expandedApp={expandedApp}
            onToggleApp={(appId) => setExpandedApp((current) => (current === appId ? null : appId))}
            selected={selected}
            onSelectTarget={(appId, value) => setSelected((previous) => ({ ...previous, [appId]: value }))}
            deploying={deploying}
            deployErrors={deployErrors}
            onDeploy={handleCatalogDeploy}
          />
          <CustomSoftwarePackagesPanel
            packages={data.customPackages}
            canAdmin={data.canAdmin}
            notice={packageNotice}
            onDismissNotice={() => setPackageNotice(null)}
            onAddPackage={openNewPackage}
            onNewVersion={openNewPackageVersion}
          />
          <SoftwarePoliciesPanel
            policies={data.policies}
            canAdmin={data.canAdmin}
            busy={policyBusy}
            notice={policyNotice}
            onDismissNotice={() => setPolicyNotice(null)}
            onCreate={openCreatePolicy}
            onEdit={openEditPolicy}
            onToggle={(policy) => void togglePolicy(policy)}
            onDelete={(policy) => void removePolicy(policy)}
          />
        </>
      )}

      <p className="text-[11px] leading-relaxed text-mist-500">
        The catalog refreshes from vendor release feeds automatically every six hours. Vendors can publish a new release
        at any time; click <strong className="font-semibold text-mist-300">Refresh versions</strong> to check now.
        Installation and updates run only on Windows endpoints where the app is deployed here; Linux and macOS agents
        are skipped by all-device deployments until native software management lands. Installed counts cover the managed
        catalog and custom packages; full endpoint software inventory is available on each Windows device page.
      </p>

      {packageForm && (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-overlay p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Custom software package"
        >
          <div
            className="panel max-h-[92vh] w-full max-w-xl overflow-y-auto p-5"
            data-testid="software-package-dialog"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-brand-300">Custom package</p>
                <h2 className="mt-1 text-base font-semibold text-mist-100">
                  {packageForm.packageId ? `Upload new version · ${packageForm.packageName}` : "Upload MSI or EXE package"}
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-mist-500">
                  The installer is stored in R2, SHA-256 verified, and published as the next catalog version for this
                  package. Only signed-in workspace Owners/Admins can upload packages.
                </p>
              </div>
              <button
                type="button"
                className="rounded p-1 text-mist-500 hover:text-mist-100"
                onClick={() => setPackageForm(null)}
                disabled={packageForm.submitting}
                aria-label="Close package dialog"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 space-y-3">
              {!packageForm.packageId && (
                <div>
                  <label htmlFor="software-package-preset" className="label">
                    Start from a common SMB preset (optional)
                  </label>
                  <select
                    id="software-package-preset"
                    className="input"
                    value={packageForm.presetId ?? ""}
                    onChange={(event) => applyPackagePreset(event.target.value)}
                    disabled={packageForm.submitting}
                    data-testid="software-package-preset"
                  >
                    <option value="">Blank / custom package</option>
                    {SOFTWARE_PRESET_GROUPS.map((group) => (
                      <optgroup key={group.category} label={group.category}>
                        {group.presets.map((preset) => (
                          <option key={preset.id} value={preset.id}>
                            {preset.name}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                  <p className="mt-1 text-[11px] leading-relaxed text-mist-500">
                    Presets pre-fill package metadata, detection name, and silent-switch guidance. Installer binaries
                    are never bundled; upload your licensed MSI or EXE below.
                  </p>
                  {activePreset && (
                    <div
                      data-testid="software-package-preset-info"
                      className="mt-2 rounded-lg border border-line bg-sunken px-3.5 py-3 text-xs leading-relaxed text-mist-300"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="badge badge-run">
                          {activePreset.expectedInstallerType === "msi" ? "MSI preferred" : "EXE"}
                        </span>
                        <span className="font-semibold text-mist-100">{activePreset.name}</span>
                        <span className="text-[11px] text-mist-500">{activePreset.category}</span>
                      </div>
                      <p className="mt-1.5 text-[11px] text-mist-400">
                        Silent baseline:{" "}
                        <code className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono text-[11px] text-mist-200">
                          {activePreset.suggestedSwitches}
                        </code>
                      </p>
                      <p className="mt-1.5">{activePreset.guidance}</p>
                      {activePreset.uploadSizeWarning && (
                        <p
                          role="note"
                          data-testid="software-package-preset-size-warning"
                          className="mt-1.5 flex items-start gap-1.5 text-[11px] text-amber-300"
                        >
                          <TriangleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
                          <span>{activePreset.uploadSizeWarning}</span>
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}

              <div>
                <label htmlFor="software-package-file" className="label">
                  Installer file (MSI or EXE, max 100 MiB)
                </label>
                <div className="rounded-lg border border-dashed border-line-strong bg-sunken p-3">
                  <input
                    id="software-package-file"
                    type="file"
                    accept=".msi,.exe,application/x-msi,application/x-msdownload,application/octet-stream"
                    className="block w-full text-xs text-mist-300 file:mr-3 file:rounded-md file:border file:border-line-strong file:bg-surface-subtle file:px-3 file:py-1.5 file:text-xs file:font-semibold file:text-mist-100"
                    onChange={(event) => void selectPackageFile(event.target.files?.[0] ?? null)}
                    disabled={packageForm.submitting || packageForm.detecting}
                    data-testid="software-package-file"
                  />
                  {packageForm.file && (
                    <p className="mt-2 text-[11px] text-mist-500">
                      Selected <span className="font-medium text-mist-300">{packageForm.file.name}</span> ·{" "}
                      {formatFileSize(packageForm.file.size)}
                    </p>
                  )}
                  {packageForm.detecting && (
                    <p className="mt-2 flex items-center gap-1.5 text-[11px] text-mist-400">
                      <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> Detecting installer and silent switches…
                    </p>
                  )}
                </div>
              </div>

              {packageForm.detected && (
                <div
                  data-testid="software-package-detected"
                  className="rounded-lg border border-brand-400/25 bg-brand-400/[0.06] px-3.5 py-3 text-xs leading-relaxed text-mist-300"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="badge badge-run">
                      {packageForm.detected.installerType === "msi" ? "MSI" : "EXE"}
                    </span>
                    <span className="font-semibold text-mist-100">{packageForm.detected.framework}</span>
                    <span className="badge badge-muted">{packageForm.detected.confidence} confidence</span>
                  </div>
                  <p className="mt-1.5">{packageForm.detected.note}</p>
                  {packageForm.detected.suggestedSwitches && (
                    <p className="mt-1.5 text-[11px] text-mist-400">
                      Suggested switches:{" "}
                      <code className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[11px] text-mist-200">
                        {packageForm.detected.suggestedSwitches}
                      </code>
                    </p>
                  )}
                  <p className="mt-1 break-all font-mono text-[10.5px] text-mist-500">
                    {packageForm.detected.installerType === "msi"
                      ? `msiexec /i "${packageForm.file?.name ?? "installer.msi"}" /qn /norestart${packageForm.installArgs.trim() ? ` ${packageForm.installArgs.trim()}` : ""}`
                      : `"${packageForm.file?.name ?? "installer.exe"}"${packageForm.installArgs.trim() ? ` ${packageForm.installArgs.trim()}` : " (enter silent switches)"}`}
                  </p>
                  {presetTypeMismatch && (
                    <p
                      role="alert"
                      data-testid="software-package-preset-mismatch"
                      className="mt-2 flex items-start gap-1.5 rounded border border-amber-400/25 bg-amber-400/10 px-2 py-1.5 text-[11px] text-amber-200"
                    >
                      <TriangleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
                      <span>
                        Preset expects {presetTypeMismatch.expectedInstallerType.toUpperCase()} but this file was
                        detected as {packageForm.detected.installerType.toUpperCase()}. Confirm this is the intended
                        variant and review the install arguments (or choose Blank / custom package).
                      </span>
                    </p>
                  )}
                </div>
              )}

              {!packageForm.packageId && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="software-package-name" className="label">
                      Package name
                    </label>
                    <input
                      id="software-package-name"
                      className="input"
                      value={packageForm.name}
                      maxLength={80}
                      onChange={(event) =>
                        setPackageForm((previous) =>
                          previous ? { ...previous, name: event.target.value, error: null } : previous,
                        )
                      }
                      placeholder="e.g. 7-Zip"
                      data-testid="software-package-name"
                      disabled={packageForm.submitting}
                    />
                  </div>
                  <div>
                    <label htmlFor="software-package-version" className="label">
                      Version
                    </label>
                    <input
                      id="software-package-version"
                      className="input"
                      value={packageForm.version}
                      maxLength={60}
                      onChange={(event) =>
                        setPackageForm((previous) =>
                          previous ? { ...previous, version: event.target.value, error: null } : previous,
                        )
                      }
                      placeholder="e.g. 24.09"
                      data-testid="software-package-version"
                      disabled={packageForm.submitting}
                    />
                  </div>
                </div>
              )}

              {packageForm.packageId && (
                <div>
                  <label htmlFor="software-package-version" className="label">
                    New version
                  </label>
                  <input
                    id="software-package-version"
                    className="input"
                    value={packageForm.version}
                    maxLength={60}
                    onChange={(event) =>
                      setPackageForm((previous) =>
                        previous ? { ...previous, version: event.target.value, error: null } : previous,
                      )
                    }
                    placeholder="Must be greater than the current latest version"
                    data-testid="software-package-version"
                    disabled={packageForm.submitting}
                  />
                </div>
              )}

              {!packageForm.packageId && (
                <>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div>
                      <label htmlFor="software-package-publisher" className="label">
                        Publisher (optional)
                      </label>
                      <input
                        id="software-package-publisher"
                        className="input"
                        value={packageForm.publisher}
                        maxLength={120}
                        onChange={(event) =>
                          setPackageForm((previous) =>
                            previous ? { ...previous, publisher: event.target.value, error: null } : previous,
                          )
                        }
                        placeholder="e.g. Igor Pavlov"
                        data-testid="software-package-publisher"
                        disabled={packageForm.submitting}
                      />
                    </div>
                    <div>
                      <label htmlFor="software-package-detection" className="label">
                        Detection name contains
                      </label>
                      <input
                        id="software-package-detection"
                        className="input"
                        value={packageForm.detectionName}
                        maxLength={200}
                        onChange={(event) =>
                          setPackageForm((previous) =>
                            previous ? { ...previous, detectionName: event.target.value, error: null } : previous,
                          )
                        }
                        placeholder="Registry DisplayName text, e.g. 7-Zip"
                        data-testid="software-package-detection"
                        disabled={packageForm.submitting}
                      />
                    </div>
                  </div>
                  <p className="-mt-1 text-[11px] leading-relaxed text-mist-500">
                    Matched case-insensitively against the installed application's uninstall-registry DisplayName to
                    detect/verify the installed version.
                  </p>
                  <div>
                    <label htmlFor="software-package-description" className="label">
                      Description (optional)
                    </label>
                    <input
                      id="software-package-description"
                      className="input"
                      value={packageForm.description}
                      maxLength={500}
                      onChange={(event) =>
                        setPackageForm((previous) =>
                          previous ? { ...previous, description: event.target.value, error: null } : previous,
                        )
                      }
                      placeholder="What this package is used for"
                      data-testid="software-package-description"
                      disabled={packageForm.submitting}
                    />
                  </div>
                  <div>
                    <label htmlFor="software-package-signer" className="label">
                      Required Authenticode signer (optional)
                    </label>
                    <input
                      id="software-package-signer"
                      className="input"
                      value={packageForm.signerContains}
                      maxLength={200}
                      onChange={(event) =>
                        setPackageForm((previous) =>
                          previous ? { ...previous, signerContains: event.target.value, error: null } : previous,
                        )
                      }
                      placeholder="e.g. Google LLC"
                      data-testid="software-package-signer"
                      disabled={packageForm.submitting}
                    />
                    <p className="mt-1 text-[11px] leading-relaxed text-mist-500">
                      When set, the agent rejects installers without a valid Authenticode signature whose subject contains
                      this text.
                    </p>
                  </div>
                </>
              )}

              <div>
                <label htmlFor="software-package-install-args" className="label">
                  {packageForm.detected?.installerType === "msi"
                    ? "Extra MSI arguments (optional)"
                    : "Silent install arguments"}
                </label>
                <input
                  id="software-package-install-args"
                  className="input font-mono text-xs"
                  value={packageForm.installArgs}
                  maxLength={500}
                  onChange={(event) =>
                    setPackageForm((previous) =>
                      previous ? { ...previous, installArgs: event.target.value, error: null } : previous,
                    )
                  }
                  placeholder={
                    packageForm.detected?.installerType === "msi"
                      ? "Agent adds /qn /norestart automatically; add extra properties if needed"
                      : "e.g. /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-"
                  }
                  data-testid="software-package-install-args"
                  disabled={packageForm.submitting}
                />
                <p className="mt-1 text-[11px] leading-relaxed text-mist-500">
                  {packageForm.detected?.installerType === "msi"
                    ? "MSI packages always run as msiexec /i <file> /qn /norestart plus any extra arguments entered here."
                    : "EXE packages run with exactly these arguments. The suggested switches are pre-filled from installer detection and remain editable."}
                </p>
              </div>

              {packageForm.error && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-lg border border-red-400/25 bg-red-400/10 px-3 py-2 text-xs text-red-200"
                >
                  <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
                  <span>{packageForm.error}</span>
                </div>
              )}

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setPackageForm(null)}
                  disabled={packageForm.submitting}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => void submitPackage()}
                  disabled={packageForm.submitting || packageForm.detecting || !packageForm.file}
                  data-testid="software-package-submit"
                >
                  {packageForm.submitting ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
                  {packageForm.packageId ? "Upload version" : "Upload package"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {policyForm && (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-overlay p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Software policy"
        >
          <div className="panel w-full max-w-lg p-5" data-testid="software-policy-dialog">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-brand-300">Software policy</p>
                <h2 className="mt-1 text-base font-semibold text-mist-100">
                  {policyForm.policyId ? "Edit software policy" : "New software policy"}
                </h2>
              </div>
              <button
                type="button"
                className="rounded p-1 text-mist-500 hover:text-mist-100"
                onClick={() => setPolicyForm(null)}
                disabled={policyForm.submitting}
                aria-label="Close software policy dialog"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 space-y-3">
              <div>
                <label htmlFor="software-policy-name" className="block text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                  Policy name
                </label>
                <input
                  id="software-policy-name"
                  className="input mt-1.5 w-full"
                  value={policyForm.name}
                  onChange={(event) =>
                    setPolicyForm((previous) =>
                      previous ? { ...previous, name: event.target.value, error: null } : previous,
                    )
                  }
                  placeholder="e.g. Chrome for front desk"
                  disabled={policyForm.submitting}
                  autoFocus
                />
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="software-policy-app" className="block text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                    Application
                  </label>
                  <select
                    id="software-policy-app"
                    className="input mt-1.5 w-full"
                    value={policyForm.appId}
                    onChange={(event) =>
                      setPolicyForm((previous) =>
                        previous ? { ...previous, appId: event.target.value, error: null } : previous,
                      )
                    }
                    disabled={policyForm.submitting}
                  >
                    {data.apps.map((app) => (
                      <option key={app.id} value={app.id}>
                        {app.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="software-policy-target-type" className="block text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                    Target type
                  </label>
                  <select
                    id="software-policy-target-type"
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
              </div>

              {policyForm.targetType !== "all" && (
                <div>
                  <label htmlFor="software-policy-target" className="block text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                    {POLICY_TARGET_TYPE_LABELS[policyForm.targetType]} target
                  </label>
                  <select
                    id="software-policy-target"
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

              <p className="text-[11px] leading-relaxed text-mist-500">
                {policyForm.targetType === "all"
                  ? `Targets every enrolled device (${data.devices.length}).`
                  : policyForm.targetId
                    ? `Currently matches ${policyPreviewCount} device${policyPreviewCount === 1 ? "" : "s"}.`
                    : "Choose a target to preview the current match count."}
              </p>

              <div>
                <label htmlFor="software-policy-rollout" className="block text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">
                  Rollout delay (hours)
                </label>
                <input
                  id="software-policy-rollout"
                  type="number"
                  min={0}
                  max={24 * 14}
                  className="input mt-1.5 w-full"
                  value={policyForm.rolloutDelayHours}
                  onChange={(event) =>
                    setPolicyForm((previous) =>
                      previous ? { ...previous, rolloutDelayHours: event.target.value, error: null } : previous,
                    )
                  }
                  disabled={policyForm.submitting}
                  data-testid="software-policy-rollout-delay"
                />
                <p className="mt-1 text-[11px] leading-relaxed text-mist-500">
                  0 updates immediately when a catalog release is discovered. Build staged rollout rings by targeting a
                  pilot site/group with 0 and broader rings with longer delays (for example 24-168 hours). If multiple
                  policies match a device, the shortest delay wins. Manual deployments bypass policy delays.
                </p>
              </div>

              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-line bg-sunken px-3 py-2.5">
                <input
                  id="software-policy-enabled"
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
                    Enabled policies create and maintain desired-state deployments for matching devices and push updates
                    to online agents.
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
                onClick={() => void submitPolicyForm()}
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

function CustomSoftwarePackagesPanel({
  packages,
  canAdmin,
  notice,
  onDismissNotice,
  onAddPackage,
  onNewVersion,
}: {
  packages: SoftwarePackageView[];
  canAdmin: boolean;
  notice: { tone: "ok" | "error"; text: string } | null;
  onDismissNotice: () => void;
  onAddPackage: () => void;
  onNewVersion: (pkg: SoftwarePackageView) => void;
}) {
  return (
    <section className="panel overflow-hidden" data-testid="software-custom-packages">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3.5">
        <div>
          <h2 className="text-sm font-semibold text-mist-100">Custom packages</h2>
          <p className="mt-0.5 max-w-3xl text-xs leading-relaxed text-mist-500">
            Start from common SMB presets or upload tenant-managed MSI/EXE installers, detect silent switches
            automatically, then deploy them to devices or target them with software policies, rollout rings, and
            inventory-based updates.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[11px] text-mist-500">
            {packages.length} package{packages.length === 1 ? "" : "s"}
          </span>
          {canAdmin && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={onAddPackage}
              data-testid="software-package-new"
            >
              <Plus className="h-3.5 w-3.5" /> Add package
            </button>
          )}
        </div>
      </div>
      {notice && (
        <div
          role="status"
          data-testid="software-package-notice"
          className={`flex items-start justify-between gap-3 border-b px-5 py-2.5 text-xs ${
            notice.tone === "error"
              ? "border-red-400/20 bg-red-400/10 text-red-200"
              : "border-emerald-400/20 bg-emerald-400/[0.06] text-emerald-100"
          }`}
        >
          <span>{notice.text}</span>
          <button type="button" onClick={onDismissNotice} className="opacity-70 hover:opacity-100" aria-label="Dismiss package notice">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      {packages.length === 0 ? (
        <div className="px-5 py-7 text-center">
          <p className="text-sm font-medium text-mist-300">No custom packages yet</p>
          <p className="mx-auto mt-1 max-w-lg text-xs leading-relaxed text-mist-500">
            Add an MSI or EXE installer to manage applications beyond the built-in catalog. Choose a common SMB preset
            to prefill metadata and silent-switch guidance; detection reviews the uploaded file.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[880px] border-collapse text-left">
            <thead>
              <tr className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">
                <th className="px-5 py-2.5 font-bold">Package</th>
                <th className="px-3 py-2.5 font-bold">Latest</th>
                <th className="px-3 py-2.5 font-bold">Installer</th>
                <th className="px-3 py-2.5 font-bold">Detection</th>
                <th className="px-3 py-2.5 text-right font-bold">Deployed</th>
                {canAdmin && <th className="px-5 py-2.5 text-right font-bold">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {packages.map((pkg) => {
                const latest = pkg.versions.find((version) => version.isLatest) ?? pkg.versions[0] ?? null;
                return (
                  <tr key={pkg.id} className="table-row-hover border-t border-line align-top" data-package-id={pkg.id}>
                    <td className="px-5 py-3">
                      <div className="flex items-start gap-3">
                        <span className="grid h-8 w-8 flex-none place-items-center rounded-lg border border-brand-400/25 bg-brand-400/10 text-brand-300">
                          <Package className="h-4 w-4" />
                        </span>
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-mist-100">{pkg.name}</p>
                          <p className="mt-0.5 text-[11px] text-mist-500">
                            {[pkg.publisher, pkg.description].filter(Boolean).join(" · ") || "Tenant-managed package"}
                          </p>
                          {pkg.versions.length > 0 && (
                            <details className="mt-1 text-[10.5px] text-mist-500">
                              <summary className="cursor-pointer select-none hover:text-mist-300">
                                {pkg.versions.length} version{pkg.versions.length === 1 ? "" : "s"}
                              </summary>
                              <ul className="mt-1 space-y-0.5 font-mono">
                                {pkg.versions.map((version) => (
                                  <li key={version.id}>
                                    v{version.version} · {version.installerType.toUpperCase()} ·{" "}
                                    {version.detectedFramework ?? "detected"} · {formatFileSize(version.sizeBytes)}
                                  </li>
                                ))}
                              </ul>
                            </details>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 font-mono text-xs text-mist-300">
                      {pkg.latestVersion ? `v${pkg.latestVersion}` : "—"}
                      {latest && (
                        <p className="mt-0.5 max-w-[160px] truncate text-[10px] text-mist-500" title={latest.fileName}>
                          {latest.fileName}
                        </p>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-xs text-mist-300">
                      {latest ? (
                        <>
                          <span className="badge badge-muted">{latest.installerType.toUpperCase()}</span>
                          <p className="mt-1 max-w-[210px] truncate font-mono text-[10px] text-mist-500" title={latest.installArgs}>
                            {latest.installArgs || (latest.installerType === "msi" ? "/qn /norestart" : "no arguments")}
                          </p>
                          {latest.detectedFramework && (
                            <p className="mt-0.5 text-[10.5px] text-mist-500">{latest.detectedFramework}</p>
                          )}
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="px-3 py-3 text-xs text-mist-300">
                      <p className="max-w-[180px] break-words">{pkg.detectionName}</p>
                      {pkg.signerContains && (
                        <p className="mt-0.5 text-[10px] text-mist-500">Signer: {pkg.signerContains}</p>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-right font-mono text-xs text-mist-200">
                      {pkg.deployedDeviceCount}
                    </td>
                    {canAdmin && (
                      <td className="whitespace-nowrap px-5 py-3 text-right">
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => onNewVersion(pkg)}
                        >
                          <Upload className="h-3.5 w-3.5" /> New version
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function SoftwarePoliciesPanel({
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
  policies: SoftwarePolicyView[];
  canAdmin: boolean;
  busy: string | null;
  notice: { tone: "ok" | "error"; text: string } | null;
  onDismissNotice: () => void;
  onCreate: () => void;
  onEdit: (policy: SoftwarePolicyView) => void;
  onToggle: (policy: SoftwarePolicyView) => void;
  onDelete: (policy: SoftwarePolicyView) => void;
}) {
  return (
    <section className="panel overflow-hidden" data-testid="software-policies">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3.5">
        <div>
          <h2 className="text-sm font-semibold text-mist-100">Software policies</h2>
          <p className="mt-0.5 max-w-3xl text-xs leading-relaxed text-mist-500">
            Persistent deployment rules targeting all devices, a site, a group, or one device. Policies reconcile
            automatically when site assignments or group membership change. Deleting a policy stops managing the app but
            does not uninstall it.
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
          className={`flex items-start justify-between gap-3 border-b px-5 py-2.5 text-xs ${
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
        <p className="px-5 py-7 text-center text-xs text-mist-500">
          No software policies yet.{canAdmin ? " Create one to keep catalog apps deployed on a site, group, or device." : ""}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[820px] border-collapse text-left">
            <thead>
              <tr className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">
                <th className="px-5 py-2.5 font-bold">Policy</th>
                <th className="px-3 py-2.5 font-bold">Application</th>
                <th className="px-3 py-2.5 font-bold">Target</th>
                <th className="px-3 py-2.5 text-right font-bold">Matches</th>
                <th className="px-3 py-2.5 font-bold">Rollout</th>
                <th className="px-3 py-2.5 font-bold">Status</th>
                <th className="px-3 py-2.5 font-bold">Updated</th>
                {canAdmin && <th className="px-5 py-2.5 text-right font-bold">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {policies.map((policy) => {
                const rowBusy = busy === `toggle:${policy.id}` || busy === `delete:${policy.id}`;
                return (
                  <tr key={policy.id} className="table-row-hover border-t border-line" data-policy-id={policy.id}>
                    <td className="px-5 py-3">
                      <p className="text-sm font-semibold text-mist-100">{policy.name}</p>
                    </td>
                    <td className="px-3 py-3 text-xs text-mist-300">{policy.appName}</td>
                    <td className="px-3 py-3">
                      <p className="text-xs text-mist-200">{policy.targetLabel}</p>
                      <p className="mt-0.5 text-[10px] uppercase tracking-[0.08em] text-mist-500">
                        {POLICY_TARGET_TYPE_LABELS[policy.targetType]}
                      </p>
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-right font-mono text-xs text-mist-200">
                      {policy.matchedDeviceCount}
                    </td>
                    <td className="whitespace-nowrap px-3 py-3">
                      <span className={`badge ${policy.rolloutDelayHours > 0 ? "badge-warn" : "badge-muted"}`}>
                        {policy.rolloutDelayHours > 0 ? `${policy.rolloutDelayHours}h delay` : "Immediate"}
                      </span>
                    </td>
                    <td className="px-3 py-3">
                      <span className={policy.enabled ? "badge badge-ok" : "badge badge-muted"}>
                        {policy.enabled ? "Enabled" : "Disabled"}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-[11px] text-mist-500" suppressHydrationWarning>
                      {formatRelativeTime(policy.updatedAt)}
                    </td>
                    {canAdmin && (
                      <td className="whitespace-nowrap px-5 py-3">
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
                            {rowBusy && busy?.startsWith("toggle") ? (
                              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                            ) : null}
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
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function CatalogSoftwareView({
  apps,
  devices,
  query,
  onQueryChange,
  matchesQuery,
  expandedApp,
  onToggleApp,
  selected,
  onSelectTarget,
  deploying,
  deployErrors,
  onDeploy,
}: {
  apps: SoftwareAppView[];
  devices: Array<{ id: string; name: string; online: boolean }>;
  query: string;
  onQueryChange: (value: string) => void;
  matchesQuery: (app: SoftwareAppView) => boolean;
  expandedApp: string | null;
  onToggleApp: (appId: string) => void;
  selected: Record<string, string>;
  onSelectTarget: (appId: string, value: string) => void;
  deploying: string | null;
  deployErrors: Record<string, string>;
  onDeploy: (app: SoftwareAppView) => Promise<void>;
}) {
  const visibleApps = apps.filter(matchesQuery);
  return (
    <section className="panel overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3.5">
        <div className="flex items-center gap-2 text-xs text-mist-500">
          <span className="font-bold uppercase tracking-[0.14em] text-mist-400">Applications</span>
          <span>
            {visibleApps.length}
            {query.trim() ? ` of ${apps.length}` : ""} catalog app{apps.length === 1 ? "" : "s"}
          </span>
        </div>
        <div className="relative w-full max-w-xs">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-mist-500" />
          <input
            className="input w-full py-1.5 pl-9 text-xs"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder="Filter applications…"
          />
        </div>
      </div>
      {visibleApps.length === 0 ? (
        <p className="px-5 py-10 text-center text-sm text-mist-500">No applications match “{query}”.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[820px] border-collapse text-left">
            <thead>
              <tr className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">
                <th className="px-5 py-2.5 font-bold">Application</th>
                <th className="px-3 py-2.5 font-bold">Latest</th>
                <th className="px-3 py-2.5 text-right font-bold">Devices installed</th>
                <th className="px-3 py-2.5 text-right font-bold">Managed</th>
                <th className="px-5 py-2.5 text-right font-bold">
                  <span className="sr-only">Manage</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {visibleApps.map((app) => {
                const installedCount = app.deployments.filter(isInstalledDeployment).length;
                const activeCount = app.deployments.filter((deployment) => isActive(deployment.status)).length;
                const failedCount = app.deployments.filter((deployment) => deployment.status === "failed").length;
                const expanded = expandedApp === app.id;
                const failure = deployErrors[app.id];
                const busy = deploying === app.id;
                return (
                  <CatalogAppRows
                    key={app.id}
                    app={app}
                    devices={devices}
                    installedCount={installedCount}
                    activeCount={activeCount}
                    failedCount={failedCount}
                    expanded={expanded}
                    onToggle={() => onToggleApp(app.id)}
                    selectedTarget={selected[app.id] ?? ""}
                    onSelectTarget={(value) => onSelectTarget(app.id, value)}
                    busy={busy || deploying === `${app.id}:all`}
                    failure={failure}
                    onDeploy={() => void onDeploy(app)}
                  />
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function CatalogAppRows({
  app,
  devices,
  installedCount,
  activeCount,
  failedCount,
  expanded,
  onToggle,
  selectedTarget,
  onSelectTarget,
  busy,
  failure,
  onDeploy,
}: {
  app: SoftwareAppView;
  devices: Array<{ id: string; name: string; online: boolean }>;
  installedCount: number;
  activeCount: number;
  failedCount: number;
  expanded: boolean;
  onToggle: () => void;
  selectedTarget: string;
  onSelectTarget: (value: string) => void;
  busy: boolean;
  failure: string | undefined;
  onDeploy: () => void;
}) {
  const access = useAppAccess();
  const canDeploy = access.permissions.software;
  return (
    <>
      <tr className="table-row-hover border-t border-line" data-app-id={app.id}>
        <td className="px-5 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <AppIcon appId={app.id} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate text-sm font-semibold text-mist-100">{app.name}</span>
                {app.autoInstall && (
                  <span className="badge badge-ok flex-none" title="Installed automatically on every enrolled endpoint">
                    <Check className="h-3 w-3" /> Auto
                  </span>
                )}
              </div>
              <p className="mt-0.5 truncate text-[11px] text-mist-500">
                {app.publisher} · {app.channel}
              </p>
            </div>
          </div>
        </td>
        <td className="whitespace-nowrap px-3 py-3 font-mono text-xs text-mist-300">
          {app.latestVersion ? `v${app.latestVersion}` : <span className="text-mist-500">Not synced</span>}
        </td>
        <td className="whitespace-nowrap px-3 py-3 text-right">
          <span className="font-mono text-sm font-semibold text-mist-100">{installedCount}</span>
          <span className="ml-1 text-[11px] text-mist-500">/ {devices.length}</span>
        </td>
        <td className="whitespace-nowrap px-3 py-3 text-right">
          <span className="text-[11px] text-mist-500">
            {app.deployments.length === 0
              ? "—"
              : activeCount > 0
                ? `${activeCount} active`
                : failedCount > 0
                  ? `${failedCount} failed`
                  : `${app.deployments.length} device${app.deployments.length === 1 ? "" : "s"}`}
          </span>
        </td>
        <td className="px-5 py-3 text-right">
          <button type="button" onClick={onToggle} className="btn btn-sm" aria-expanded={expanded}>
            {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            Manage
          </button>
        </td>
      </tr>
      {expanded && (
        <tr className="border-t border-line bg-sunken">
          <td colSpan={5} className="px-5 py-4">
            <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">Deploy to</p>
                <div className="mt-2 flex max-w-xl gap-2">
                  <select
                    aria-label={`Deploy ${app.name} to`}
                    className="input min-w-0 flex-1 py-1.5 text-xs"
                    value={selectedTarget}
                    disabled={!canDeploy || devices.length === 0 || busy}
                    onChange={(event) => onSelectTarget(event.target.value)}
                  >
                    <option value="" disabled>
                      {devices.length === 0 ? "No devices enrolled" : "Choose device…"}
                    </option>
                    <option value="__all__">All enrolled devices ({devices.length})</option>
                    {devices.map((device) => (
                      <option key={device.id} value={device.id}>
                        {device.name}
                        {device.online ? "" : " · offline"}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!canDeploy || !selectedTarget || busy || !app.latestVersion}
                    onClick={onDeploy}
                    title={canDeploy ? undefined : "Software deployment is disabled for your role or workspace policy"}
                  >
                    {busy ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                    Deploy
                  </button>
                </div>
                <p className="mt-2 text-[11px] leading-relaxed text-mist-500">
                  Online devices receive the desired state immediately; offline devices apply it when they reconnect.
                </p>
                {failure && (
                  <div
                    role="alert"
                    className="mt-3 flex max-w-xl items-start gap-2 rounded-lg border border-red-400/25 bg-red-400/10 px-3 py-2 text-xs text-red-200"
                  >
                    <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
                    <span>{failure}</span>
                  </div>
                )}
              </div>
              <div>
                <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-mist-500">Devices</p>
                {app.deployments.length === 0 ? (
                  <p className="mt-2 rounded-xl border border-dashed border-line-strong bg-sunken px-3 py-4 text-xs leading-relaxed text-mist-500">
                    Not deployed to any device yet.
                  </p>
                ) : (
                  <ul className="mt-2 max-h-[260px] space-y-2 overflow-y-auto pr-1">
                    {app.deployments.map((deployment) => (
                      <li
                        key={deployment.deviceId}
                        className="rounded-lg border border-line bg-surface-subtle px-3 py-2.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="flex flex-wrap items-center gap-2 text-[12px] font-semibold text-mist-100">
                              <span className={`dot h-1.5 w-1.5 ${deployment.online ? "dot-on" : "dot-off"}`} />
                              <span className="truncate">{deployment.deviceName}</span>
                              {deployment.source === "policy" && (
                                <span className="badge badge-run" title="Applied by a software policy">
                                  Policy
                                </span>
                              )}
                            </p>
                            <p className="mt-0.5 truncate font-mono text-[10.5px] text-mist-500" suppressHydrationWarning>
                              {versionLine(deployment)} · {formatRelativeTime(deployment.updatedAt)}
                            </p>
                            {deployment.rolloutNotBeforeAt && (
                              <p className="mt-0.5 text-[10.5px] text-amber-200" suppressHydrationWarning>
                                Staged rollout: eligible {formatDateTime(deployment.rolloutNotBeforeAt)}
                              </p>
                            )}
                          </div>
                          <span className={`${statusBadgeClass(deployment.status)} flex-none`}>
                            {isActive(deployment.status) && <LoaderCircle className="h-3 w-3 animate-spin" aria-hidden="true" />}
                            {statusLabel(deployment)}
                          </span>
                        </div>
                        {deployment.message && (
                          <p
                            className={`mt-1.5 break-words text-[11px] leading-relaxed ${
                              deployment.status === "failed" ? "text-red-300" : "text-mist-500"
                            }`}
                          >
                            {deployment.message}
                          </p>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

function DeviceSoftwareView({
  device,
  apps,
  query,
  onQueryChange,
  matchesQuery,
  deploying,
  deployErrors,
  deploy,
  onBack,
}: {
  device: { id: string; name: string; online: boolean };
  apps: SoftwareAppView[];
  query: string;
  onQueryChange: (value: string) => void;
  matchesQuery: (app: SoftwareAppView) => boolean;
  deploying: string | null;
  deployErrors: Record<string, string>;
  deploy: (appId: string, deviceIds: string[]) => Promise<boolean>;
  onBack: () => void;
}) {
  const rows = apps
    .map((app) => ({ app, deployment: app.deployments.find((deployment) => deployment.deviceId === device.id) ?? null }))
    .filter(({ app }) => matchesQuery(app));
  const installedRows = rows.filter(({ deployment }) => deployment && isInstalledDeployment(deployment));
  const pendingRows = rows.filter(
    ({ deployment }) => deployment && !isInstalledDeployment(deployment) && deployment.status !== "failed",
  );
  const failedRows = rows.filter(({ deployment }) => deployment && !isInstalledDeployment(deployment) && deployment.status === "failed");
  const installableRows = rows.filter(({ deployment }) => !deployment);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button type="button" onClick={onBack} className="btn btn-sm">
          <ChevronDown className="h-3.5 w-3.5 rotate-90" /> All applications
        </button>
        <div className="relative w-full max-w-sm">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-mist-500" />
          <input
            className="input w-full py-1.5 pl-9 text-xs"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder="Search software…"
          />
        </div>
      </div>

      <SoftwareGroup
        title="Installed on this device"
        subtitle="Managed catalog apps with a detected installation"
        emptyText={`No catalog software is installed on ${device.name} yet.`}
      >
        {installedRows.map(({ app, deployment }) => (
          <SoftwareRow
            key={app.id}
            app={app}
            deployment={deployment!}
            device={device}
            busy={deploying === app.id}
            error={deployErrors[app.id]}
            onInstall={() => void deploy(app.id, [device.id])}
          />
        ))}
      </SoftwareGroup>

      {(pendingRows.length > 0 || failedRows.length > 0) && (
        <SoftwareGroup
          title="In progress / needs attention"
          subtitle="Requested but not yet installed"
          emptyText=""
        >
          {[...pendingRows, ...failedRows].map(({ app, deployment }) => (
            <SoftwareRow
              key={app.id}
              app={app}
              deployment={deployment!}
              device={device}
              busy={deploying === app.id}
              error={deployErrors[app.id]}
              onInstall={() => void deploy(app.id, [device.id])}
            />
          ))}
        </SoftwareGroup>
      )}

      <SoftwareGroup
        title="Installable on this device"
        subtitle="Catalog apps that are not installed or requested yet"
        emptyText={query.trim() ? `No installable software matches "${query}".` : "Everything in the catalog is already installed on this device."}
        counts={installableRows.length}
      >
        {installableRows.map(({ app }) => (
          <SoftwareRow
            key={app.id}
            app={app}
            deployment={null}
            device={device}
            busy={deploying === app.id}
            error={deployErrors[app.id]}
            onInstall={() => void deploy(app.id, [device.id])}
          />
        ))}
      </SoftwareGroup>

      {query.trim() && rows.length === 0 && (
        <p className="text-center text-sm text-mist-500">No software matches “{query}”.</p>
      )}
      <p className="text-[11px] leading-relaxed text-mist-500">
        Installs and updates run on {device.name} through the existing desired-state pipeline. Offline endpoints apply
        the change when they next connect.
      </p>
    </div>
  );
}

function SoftwareGroup({
  title,
  subtitle,
  emptyText,
  counts,
  children,
}: {
  title: string;
  subtitle: string;
  emptyText: string;
  counts?: number;
  children: React.ReactNode;
}) {
  const hasChildren = Array.isArray(children) ? children.length > 0 : Boolean(children);
  return (
    <section className="panel overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-5 py-3.5">
        <div>
          <h2 className="text-sm font-semibold text-mist-100">{title}</h2>
          <p className="mt-0.5 text-xs text-mist-500">{subtitle}</p>
        </div>
        {typeof counts === "number" && <span className="font-mono text-xs text-mist-500">{counts}</span>}
      </div>
      {hasChildren ? (
        <ul className="divide-y divide-line">{children}</ul>
      ) : (
        emptyText && <p className="px-5 py-7 text-center text-xs text-mist-500">{emptyText}</p>
      )}
    </section>
  );
}

function SoftwareRow({
  app,
  deployment,
  device,
  busy,
  error,
  onInstall,
}: {
  app: SoftwareAppView;
  deployment: SoftwareDeploymentView | null;
  device: { id: string; name: string; online: boolean };
  busy: boolean;
  error: string | undefined;
  onInstall: () => void;
}) {
  const access = useAppAccess();
  const canDeploy = access.permissions.software;
  const upToDate = deployment?.status === "installed" && deployment.installedVersion === deployment.targetVersion;
  const actionLabel = !deployment
    ? "Install"
    : deployment.status === "failed"
      ? "Retry"
      : deployment.status === "update_available"
        ? "Update"
        : "Reinstall";
  return (
    <li className="px-5 py-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <AppIcon appId={app.id} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="truncate text-sm font-semibold text-mist-100">{app.name}</span>
              {app.autoInstall && <span className="badge badge-ok">Auto</span>}
              {deployment && <span className={statusBadgeClass(deployment.status)}>{statusLabel(deployment)}</span>}
            </div>
            <p className="mt-0.5 truncate text-[11px] text-mist-500">
              {app.publisher} · {app.channel} · {app.latestVersion ? `latest v${app.latestVersion}` : "version not synced"}
            </p>
            {deployment && (
              <p className="mt-1 font-mono text-[11px] text-mist-400" suppressHydrationWarning>
                {versionLine(deployment)} · updated {formatRelativeTime(deployment.updatedAt)}
              </p>
            )}
            {deployment?.rolloutNotBeforeAt && (
              <p className="mt-0.5 text-[10.5px] text-amber-200" suppressHydrationWarning>
                Staged rollout: eligible {formatDateTime(deployment.rolloutNotBeforeAt)}
              </p>
            )}
            {deployment?.message && (
              <p className={`mt-1 text-[11px] leading-relaxed ${deployment.status === "failed" ? "text-red-300" : "text-mist-500"}`}>
                {deployment.message}
              </p>
            )}
          </div>
        </div>
        <div className="flex flex-none items-center gap-2">
          {deployment && isActive(deployment.status) ? (
            <span className="text-xs text-mist-500">
              <LoaderCircle className="mr-1 inline h-3.5 w-3.5 animate-spin" />
              Working…
            </span>
          ) : deployedAndCurrent(upToDate, deployment) ? (
            <span className="badge badge-ok">
              <Check className="h-3 w-3" /> Up to date
            </span>
          ) : (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!canDeploy || busy || !app.latestVersion}
              onClick={onInstall}
              title={
                canDeploy
                  ? `${actionLabel} on ${device.name}`
                  : "Software deployment is disabled for your role or workspace policy"
              }
            >
              {busy ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
              {actionLabel}
            </button>
          )}
        </div>
      </div>
      {error && (
        <div
          role="alert"
          className="mt-2 flex items-start gap-2 rounded-lg border border-red-400/25 bg-red-400/10 px-3 py-2 text-xs text-red-200"
        >
          <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
          <span>{error}</span>
        </div>
      )}
    </li>
  );
}

function deployedAndCurrent(upToDate: boolean, deployment: SoftwareDeploymentView | null): boolean {
  return Boolean(deployment && upToDate && isInstalledDeployment(deployment));
}
