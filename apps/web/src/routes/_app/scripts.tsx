import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import type { JobView, ScriptEngine } from "@rmm/protocol";
import { isTerminalJobStatus } from "@rmm/protocol";
import {
  Check,
  CircleAlert,
  Clock,
  LoaderCircle,
  Play,
  RefreshCw,
  Save,
  SquareTerminal,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { JobStatusBadge } from "#/components/JobStatusBadge";
import { useAppAccess } from "#/lib/access-client";
import { firstLine, formatDuration, formatRelativeTime, friendlyError, stageMs } from "#/lib/format";
import { useGatewayEvents } from "#/lib/use-gateway-events";
import {
  cancelJobFn,
  getJobOutputFn,
  listDeviceJobsFn,
  runCommandFn,
} from "#/server/functions/devices";
import {
  deleteCustomScriptFn,
  getScriptsPageFn,
  saveCustomScriptFn,
  type CustomScriptView,
} from "#/server/functions/scripts";

export const Route = createFileRoute("/_app/scripts")({
  validateSearch: (search: Record<string, unknown>): { device?: string } => ({
    device: typeof search.device === "string" && search.device.trim() ? search.device : undefined,
  }),
  loader: () => getScriptsPageFn(),
  component: ScriptsPage,
});

const TIMEOUT_OPTIONS = [30, 60, 120, 300, 600];

function isActiveJob(status: JobView["status"]): boolean {
  return !isTerminalJobStatus(status);
}

function sortJobs(list: JobView[]): JobView[] {
  return [...list].sort((left, right) => right.createdAt.localeCompare(left.createdAt)).slice(0, 20);
}

function ScriptsPage() {
  const initial = Route.useLoaderData();
  const search = Route.useSearch();
  const navigate = useNavigate();
  const access = useAppAccess();
  const canManageScripts = access.permissions.scripts;

  const [devices, setDevices] = useState(initial.devices);
  const [builtIns] = useState(initial.builtIns);
  const [customScripts, setCustomScripts] = useState<CustomScriptView[]>(initial.customScripts);
  const [hydrated, setHydrated] = useState(false);

  const initialScript = initial.builtIns[0] ?? null;
  const [selectedScriptId, setSelectedScriptId] = useState(initialScript?.id ?? "");
  const [script, setScript] = useState(initialScript?.script ?? "");
  const [engine, setEngine] = useState<ScriptEngine>(initialScript?.engine ?? "auto");
  const [timeoutSeconds, setTimeoutSeconds] = useState(initialScript?.timeoutSeconds ?? 120);

  const [jobs, setJobs] = useState<JobView[]>([]);
  const [jobsLoading, setJobsLoading] = useState(false);
  const [jobsError, setJobsError] = useState<string | null>(null);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const selectedJobIdRef = useRef<string | null>(selectedJobId);
  const [liveOutput, setLiveOutput] = useState("");
  const [fullOutput, setFullOutput] = useState<{ jobId: string; text: string } | null>(null);
  const [loadingFullOutput, setLoadingFullOutput] = useState(false);

  const [runError, setRunError] = useState<string | null>(null);
  const [runNotice, setRunNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [cancellingJobId, setCancellingJobId] = useState<string | null>(null);
  const [jobActionError, setJobActionError] = useState<string | null>(null);

  const [saveOpen, setSaveOpen] = useState(false);
  const [saveName, setSaveName] = useState("");
  const [saveDescription, setSaveDescription] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const requestedDeviceId = search.device && devices.some((device) => device.id === search.device) ? search.device : null;
  const selectedDeviceId =
    requestedDeviceId ?? devices.find((device) => device.online)?.id ?? devices[0]?.id ?? null;
  const selectedDevice = useMemo(
    () => devices.find((device) => device.id === selectedDeviceId) ?? null,
    [devices, selectedDeviceId],
  );

  const selectedCustom = customScripts.find((entry) => entry.id === selectedScriptId) ?? null;
  const selectedBuiltIn = builtIns.find((entry) => entry.id === selectedScriptId) ?? null;
  const selectedIsWindows = selectedDevice ? selectedDevice.os.trim().toLowerCase().includes("windows") : true;
  const selectedBuiltInUnsupported = Boolean(selectedBuiltIn && !selectedIsWindows);

  useEffect(() => {
    if (!selectedIsWindows && engine === "powershell") setEngine("bash");
  }, [selectedIsWindows, engine]);

  useEffect(() => {
    setHydrated(true);
  }, []);

  useEffect(() => {
    selectedJobIdRef.current = selectedJobId;
  }, [selectedJobId]);

  useEffect(() => {
    setJobs([]);
    setSelectedJobId(null);
    setLiveOutput("");
    setFullOutput(null);
    setRunError(null);
    setJobActionError(null);
    if (!selectedDeviceId) return;
    let active = true;
    setJobsLoading(true);
    setJobsError(null);
    void listDeviceJobsFn({ data: { deviceId: selectedDeviceId } })
      .then((result) => {
        if (!active) return;
        setJobs(sortJobs(result.jobs));
      })
      .catch((cause) => {
        if (active) setJobsError(friendlyError(cause));
      })
      .finally(() => {
        if (active) setJobsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selectedDeviceId]);

  async function refreshJobs(silent = false) {
    if (!selectedDeviceId) return;
    if (!silent) setJobsLoading(true);
    try {
      const result = await listDeviceJobsFn({ data: { deviceId: selectedDeviceId } });
      setJobs(sortJobs(result.jobs));
      setJobsError(null);
    } catch (cause) {
      if (!silent) setJobsError(friendlyError(cause));
    } finally {
      if (!silent) setJobsLoading(false);
    }
  }

  useEffect(() => {
    if (!jobs.some((job) => isActiveJob(job.status))) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshJobs(true);
    }, 5000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobs]);

  function upsertJob(job: JobView) {
    setJobs((previous) => {
      const exists = previous.some((item) => item.id === job.id);
      const next = exists
        ? previous.map((item) => (item.id === job.id ? { ...item, ...job, output: job.output ?? item.output } : item))
        : [job, ...previous];
      return sortJobs(next);
    });
  }

  useGatewayEvents((event) => {
    if (event.type === "device.presence") {
      setDevices((previous) =>
        previous.map((device) =>
          device.id === event.deviceId ? { ...device, online: event.online } : device,
        ),
      );
      return;
    }
    if (event.type === "job.update" || event.type === "job.exit") {
      if (event.job.deviceId === selectedDeviceId) upsertJob(event.job);
      return;
    }
    if (event.type === "job.output") {
      if (event.deviceId === selectedDeviceId && selectedJobIdRef.current === event.jobId) {
        setLiveOutput((previous) => previous + event.data);
      }
    }
  });

  function selectDevice(deviceId: string) {
    setRunNotice(null);
    setRunError(null);
    void navigate({ to: "/scripts", search: deviceId ? { device: deviceId } : {} });
  }

  function handleSelectScript(scriptId: string) {
    setSelectedScriptId(scriptId);
    setSaveOpen(false);
    setSaveError(null);
    setRunError(null);
    setRunNotice(null);
    if (scriptId === "") {
      setScript("");
      setEngine(selectedIsWindows ? "auto" : "bash");
      setTimeoutSeconds(120);
      return;
    }
    const builtIn = builtIns.find((entry) => entry.id === scriptId);
    if (builtIn) {
      setScript(builtIn.script);
      setEngine(builtIn.engine);
      setTimeoutSeconds(builtIn.timeoutSeconds);
      return;
    }
    const custom = customScripts.find((entry) => entry.id === scriptId);
    if (custom) {
      setScript(custom.script);
      setEngine(custom.engine);
      setTimeoutSeconds(custom.timeoutSeconds);
    }
  }

  async function selectJob(job: JobView) {
    setSelectedJobId(job.id);
    selectedJobIdRef.current = job.id;
    setLiveOutput("");
    setJobActionError(null);
    setRunError(null);
    if (job.outputTruncated && isTerminalJobStatus(job.status)) {
      setLoadingFullOutput(true);
      try {
        const result = await getJobOutputFn({ data: { jobId: job.id } });
        setFullOutput({ jobId: job.id, text: result.output });
      } catch {
        setFullOutput(null);
      } finally {
        setLoadingFullOutput(false);
      }
    } else {
      setFullOutput(null);
    }
  }

  async function executeRun() {
    if (!selectedDeviceId || !script.trim()) return;
    setConfirmOpen(false);
    setSubmitting(true);
    setRunError(null);
    setRunNotice(null);
    setJobActionError(null);
    try {
      const scriptName = selectedBuiltIn?.name ?? selectedCustom?.name ?? "Ad-hoc command";
      const result = await runCommandFn({
        data: { deviceId: selectedDeviceId, scriptName, script, engine, timeoutSeconds },
      });
      if (result.approvalRequired) {
        setRunNotice(result.message);
        return;
      }
      upsertJob(result.job);
      setSelectedJobId(result.job.id);
      selectedJobIdRef.current = result.job.id;
      setLiveOutput("");
      setFullOutput(null);
      if (!result.delivered) {
        setRunError(result.job.error ?? "The device is offline; the script was not queued.");
      }
    } catch (cause) {
      setRunError(friendlyError(cause));
    } finally {
      setSubmitting(false);
    }
  }

  function handleRunClick() {
    if (!canManageScripts || !script.trim() || !selectedDevice?.online || selectedBuiltInUnsupported) return;
    if (selectedBuiltIn?.mutates) {
      setConfirmOpen(true);
      return;
    }
    void executeRun();
  }

  async function handleCancelJob(jobId: string) {
    setCancellingJobId(jobId);
    setJobActionError(null);
    try {
      const result = await cancelJobFn({ data: { jobId } });
      if (!result.delivered) {
        setJobActionError(result.reason ?? "Cancel could not be delivered.");
      } else {
        setJobs((previous) =>
          previous.map((job) => (job.id === jobId && isActiveJob(job.status) ? { ...job, status: "cancelling" } : job)),
        );
      }
    } catch (cause) {
      setJobActionError(friendlyError(cause));
    } finally {
      setCancellingJobId(null);
    }
  }

  async function handleSaveCustom() {
    const name = saveName.trim();
    if (!name) {
      setSaveError("Give the script a name.");
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const result = await saveCustomScriptFn({
        data: {
          name,
          description: saveDescription.trim() || undefined,
          script,
          engine,
          timeoutSeconds,
        },
      });
      setCustomScripts((previous) => [...previous, result.script].sort((a, b) => a.name.localeCompare(b.name)));
      setSelectedScriptId(result.script.id);
      setSaveOpen(false);
      setSaveName("");
      setSaveDescription("");
    } catch (cause) {
      setSaveError(friendlyError(cause));
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteCustom() {
    if (!selectedCustom) return;
    setDeleting(true);
    setSaveError(null);
    try {
      await deleteCustomScriptFn({ data: { id: selectedCustom.id } });
      setCustomScripts((previous) => previous.filter((entry) => entry.id !== selectedCustom.id));
      setSelectedScriptId("");
      setScript("");
      setEngine("auto");
      setTimeoutSeconds(120);
    } catch (cause) {
      setSaveError(friendlyError(cause));
    } finally {
      setDeleting(false);
    }
  }

  const selectedJob = useMemo(() => jobs.find((job) => job.id === selectedJobId) ?? null, [jobs, selectedJobId]);
  const selectedActive = selectedJob ? isActiveJob(selectedJob.status) : false;
  const loadedFullOutput = selectedJob && fullOutput?.jobId === selectedJob.id ? fullOutput.text : null;
  const selectedOutput = selectedJob
    ? selectedJob.status === "delivery_failed"
      ? ""
      : selectedActive
        ? liveOutput || selectedJob.output || ""
        : (loadedFullOutput ?? (liveOutput || selectedJob.output || ""))
    : "";

  return (
    <div className="fade-in space-y-6" data-page="scripts" data-hydrated={hydrated}>
      <header className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Runbook</p>
          <h1 className="mt-1.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">Scripts</h1>
          <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-mist-500">
            Run curated Windows PowerShell diagnostics and maintenance scripts, or write and save your own PowerShell
            for Windows or Bash for Linux/macOS on a selected device.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-xs text-mist-500" htmlFor="scripts-device-select">
            Device
          </label>
          <select
            id="scripts-device-select"
            className="input w-auto max-w-[260px] py-1.5 text-xs"
            value={selectedDeviceId ?? ""}
            disabled={devices.length === 0}
            onChange={(event) => selectDevice(event.target.value)}
          >
            {devices.length === 0 && <option value="">No devices enrolled</option>}
            {devices.map((device) => (
              <option key={device.id} value={device.id}>
                {device.name}
                {device.online ? "" : " · offline"}
              </option>
            ))}
          </select>
          {selectedDevice && (
            <span className={selectedDevice.online ? "badge badge-ok" : "badge badge-muted"}>
              <span className={`dot h-1.5 w-1.5 ${selectedDevice.online ? "dot-on" : "dot-off"}`} />
              {selectedDevice.online ? "Online" : "Offline"}
            </span>
          )}
        </div>
      </header>

      {!canManageScripts && (
        <div
          role="status"
          data-testid="scripts-read-only"
          className="rounded-xl border border-line bg-surface-subtle px-4 py-3 text-xs leading-relaxed text-mist-400"
        >
          Scripts are read-only for your role or workspace policy. You can inspect scripts and run history, but
          running, saving, deleting, or cancelling commands is disabled.
        </div>
      )}

      {devices.length === 0 ? (
        <section className="panel px-6 py-12 text-center">
          <SquareTerminal className="mx-auto h-6 w-6 text-mist-500" />
          <h2 className="mt-3 text-base font-semibold text-mist-100">No devices enrolled</h2>
          <p className="mx-auto mt-1.5 max-w-sm text-sm text-mist-500">
            Enroll a Windows, Linux, or macOS endpoint on the Devices page first, then come back to run scripts on it.
          </p>
          <Link to="/devices" className="btn btn-primary mt-5 no-underline">
            Go to Devices
          </Link>
        </section>
      ) : (
        <div className="grid gap-5 xl:grid-cols-[minmax(0,1.08fr)_minmax(0,0.92fr)]">
          <div className="min-w-0 space-y-5">
            <section className="panel overflow-hidden">
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-4 py-3.5">
                <div className="min-w-0">
                  <h2 className="text-sm font-semibold text-mist-100">Script</h2>
                  <p className="mt-0.5 text-xs text-mist-500">
                    {selectedBuiltIn?.description ??
                      selectedCustom?.description ??
                      "Choose a saved script or write your own below."}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <label className="sr-only" htmlFor="script-library">
                    Script library
                  </label>
                  <select
                    id="script-library"
                    className="input w-auto max-w-[260px] py-1.5 text-xs"
                    value={selectedScriptId}
                    onChange={(event) => handleSelectScript(event.target.value)}
                  >
                    <option value="">Custom script (blank)</option>
                    <optgroup label="Diagnostics (Windows PowerShell)">
                      {builtIns
                        .filter((entry) => entry.category === "diagnostics")
                        .map((entry) => (
                          <option key={entry.id} value={entry.id}>
                            {entry.name}
                          </option>
                        ))}
                    </optgroup>
                    <optgroup label="Maintenance (Windows PowerShell)">
                      {builtIns
                        .filter((entry) => entry.category === "maintenance")
                        .map((entry) => (
                          <option key={entry.id} value={entry.id}>
                            {entry.name}
                            {entry.mutates ? " (changes endpoint)" : ""}
                          </option>
                        ))}
                    </optgroup>
                    {customScripts.length > 0 && (
                      <optgroup label="Saved custom scripts">
                        {customScripts.map((entry) => (
                          <option key={entry.id} value={entry.id}>
                            {entry.name}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                  {selectedCustom && (
                    <button
                      type="button"
                      className="btn btn-sm text-red-200"
                      onClick={() => void handleDeleteCustom()}
                      disabled={deleting || !canManageScripts}
                      title={`Delete saved script ${selectedCustom.name}`}
                    >
                      {deleting ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                      Delete
                    </button>
                  )}
                </div>
              </div>

              <div className="space-y-4 p-5">
                {selectedBuiltIn?.mutates && (
                  <div className="flex items-start gap-2.5 rounded-xl border border-amber-400/20 bg-amber-400/[0.07] px-3.5 py-2.5 text-xs leading-relaxed text-amber-100">
                    <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none text-amber-300" />
                    This script changes the endpoint. Running it will ask for confirmation.
                  </div>
                )}
                {selectedBuiltInUnsupported && (
                  <div
                    className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-amber-400/20 bg-amber-400/[0.07] px-3.5 py-2.5 text-xs leading-relaxed text-amber-100"
                    data-testid="scripts-built-in-unsupported"
                  >
                    <span className="flex min-w-0 flex-1 items-start gap-2.5">
                      <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none text-amber-300" />
                      <span>
                        Built-in scripts are Windows PowerShell scripts. For{" "}
                        {selectedDevice?.name ?? "this endpoint"} ({selectedDevice?.os ?? "Linux/macOS"}), choose
                        &quot;Custom script (blank)&quot; and write a Bash script.
                      </span>
                    </span>
                    <button type="button" className="btn btn-sm flex-none" onClick={() => handleSelectScript("")}>
                      Use blank Bash script
                    </button>
                  </div>
                )}

                <div>
                  <label htmlFor="script-editor" className="label">
                    Script body
                  </label>
                  <textarea
                    id="script-editor"
                    value={script}
                    onChange={(event) => setScript(event.target.value)}
                    spellCheck={false}
                    rows={14}
                    className="input input-mono resize-y"
                    placeholder={
                      selectedIsWindows
                        ? "Write a PowerShell script…"
                        : "Write a Bash script for this Linux/macOS endpoint…"
                    }
                  />
                </div>

                <div className="flex flex-wrap items-end justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <div>
                      <label htmlFor="script-engine" className="label">
                        Engine
                      </label>
                      <select
                        id="script-engine"
                        className="input w-auto py-1.5 text-xs"
                        value={engine}
                        onChange={(event) => setEngine(event.target.value as ScriptEngine)}
                      >
                        <option value="auto">
                          {selectedIsWindows
                            ? "Auto · PowerShell 7/5.1 (Windows) or Bash (Linux/macOS)"
                            : "Auto · Bash (Linux/macOS)"}
                        </option>
                        {selectedIsWindows && <option value="powershell">Windows PowerShell 5.1</option>}
                        <option value="bash">Bash</option>
                      </select>
                    </div>
                    <div>
                      <label htmlFor="script-timeout" className="label">
                        Timeout
                      </label>
                      <select
                        id="script-timeout"
                        className="input w-auto py-1.5 text-xs"
                        value={timeoutSeconds}
                        onChange={(event) => setTimeoutSeconds(Number(event.target.value))}
                      >
                        {TIMEOUT_OPTIONS.map((seconds) => (
                          <option key={seconds} value={seconds}>
                            {seconds >= 60 ? `${seconds / 60} min` : `${seconds}s`}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        setSaveOpen((open) => !open);
                        setSaveError(null);
                      }}
                      disabled={!canManageScripts || !script.trim()}
                    >
                      <Save className="h-3.5 w-3.5" />
                      Save as custom script
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={handleRunClick}
                      disabled={
                        !canManageScripts ||
                        submitting ||
                        !script.trim() ||
                        !selectedDevice?.online ||
                        selectedBuiltInUnsupported
                      }
                      title={
                        !canManageScripts
                          ? "Workspace policy disables technician script execution"
                          : selectedBuiltInUnsupported
                            ? "Built-in scripts are Windows PowerShell only; choose a custom Bash script for this endpoint"
                            : !selectedDevice?.online
                              ? "The selected device is offline"
                              : "Run on selected device"
                      }
                    >
                      {submitting ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                      {submitting ? "Sending…" : "Run script"}
                    </button>
                  </div>
                </div>

                {!selectedDevice?.online && (
                  <p className="text-xs text-amber-200">
                    {selectedDevice?.name ?? "This device"} is offline. Interactive scripts cannot be queued until the
                    agent reconnects.
                  </p>
                )}

                {saveOpen && (
                  <div className="rounded-xl border border-line bg-sunken p-4">
                    <p className="text-xs font-semibold text-mist-200">Save custom script</p>
                    <div className="mt-3 grid gap-3 sm:grid-cols-2">
                      <div>
                        <label htmlFor="save-script-name" className="label">
                          Name
                        </label>
                        <input
                          id="save-script-name"
                          className="input py-1.5 text-xs"
                          value={saveName}
                          maxLength={80}
                          onChange={(event) => setSaveName(event.target.value)}
                          placeholder="e.g. Restart print queue on Floor 2"
                        />
                      </div>
                      <div>
                        <label htmlFor="save-script-description" className="label">
                          Description <span className="font-normal normal-case tracking-normal text-mist-500">(optional)</span>
                        </label>
                        <input
                          id="save-script-description"
                          className="input py-1.5 text-xs"
                          value={saveDescription}
                          maxLength={240}
                          onChange={(event) => setSaveDescription(event.target.value)}
                          placeholder="What it does"
                        />
                      </div>
                    </div>
                    {saveError && (
                      <p role="alert" className="mt-2 text-xs text-red-300">
                        {saveError}
                      </p>
                    )}
                    <div className="mt-3 flex items-center gap-2">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => void handleSaveCustom()}
                        disabled={!canManageScripts || saving || !saveName.trim()}
                      >
                        {saving ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                        Save script
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          setSaveOpen(false);
                          setSaveError(null);
                        }}
                        disabled={saving}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {runNotice && (
                  <div
                    role="status"
                    data-testid="script-approval-notice"
                    className="flex items-start gap-2.5 rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-3.5 py-3 text-sm text-amber-100"
                  >
                    <CircleAlert className="mt-0.5 h-4 w-4 flex-none" />
                    <span>{runNotice}</span>
                  </div>
                )}
                {runError && (
                  <div
                    role="alert"
                    className="flex items-start gap-2.5 rounded-xl border border-red-400/25 bg-red-400/10 px-3.5 py-3 text-sm text-red-200"
                  >
                    <CircleAlert className="mt-0.5 h-4 w-4 flex-none" />
                    <span>{runError}</span>
                  </div>
                )}
              </div>
            </section>

            <section className="panel overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3.5">
                <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                  <h2 className="text-sm font-semibold text-mist-100">Output</h2>
                  {selectedJob && <JobStatusBadge status={selectedJob.status} />}
                  {selectedActive && <span className="text-xs text-brand-300">streaming…</span>}
                </div>
                <div className="flex items-center gap-2">
                  {selectedJob && isActiveJob(selectedJob.status) && selectedJob.status !== "cancelling" && (
                    <button
                      type="button"
                      className="btn btn-sm text-red-200"
                      onClick={() => void handleCancelJob(selectedJob.id)}
                      disabled={!canManageScripts || cancellingJobId === selectedJob.id}
                      title="Stop the running script on the endpoint"
                    >
                      {cancellingJobId === selectedJob.id ? (
                        <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <X className="h-3.5 w-3.5" />
                      )}
                      Cancel run
                    </button>
                  )}
                  {selectedJob?.outputTruncated && loadedFullOutput === null && !selectedActive && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void selectJob(selectedJob)}
                      disabled={loadingFullOutput}
                    >
                      {loadingFullOutput ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : null}
                      Load full output
                    </button>
                  )}
                </div>
              </div>

              <div className="p-5">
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
                    <SquareTerminal className="h-5 w-5 text-mist-500" />
                    <p className="mt-2.5 text-sm font-medium text-mist-300">No run selected</p>
                    <p className="mt-1 max-w-xs text-xs leading-relaxed text-mist-500">
                      Run a script on {selectedDevice?.name ?? "the selected device"}, or pick a previous run from the
                      history.
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-mist-500">
                      <span className="truncate font-mono">
                        {selectedJob.id} · {firstLine(selectedJob.script, 90)}
                      </span>
                      <span className="flex items-center gap-3">
                        <span suppressHydrationWarning>{formatRelativeTime(selectedJob.createdAt)}</span>
                        {selectedJob.durationMs !== null && <span>{formatDuration(selectedJob.durationMs)}</span>}
                        {selectedJob.exitCode !== null && <span>exit {selectedJob.exitCode}</span>}
                      </span>
                    </div>
                    <div className="term max-h-[420px] min-h-[170px] p-4" aria-live="polite" data-testid="script-output">
                      {selectedOutput ? (
                        selectedOutput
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
                        <span className="text-amber-300">
                          {selectedJob.error ?? "Command timed out before producing output."}
                        </span>
                      ) : (
                        <span className="text-mist-500">(no output)</span>
                      )}
                      {selectedActive && selectedOutput && (
                        <span className="ml-0.5 inline-block h-4 w-2 animate-pulse bg-brand-300 align-middle" />
                      )}
                    </div>
                    {selectedJob.error && selectedJob.status !== "delivery_failed" && selectedJob.status !== "timed_out" && (
                      <p className="mt-3 text-xs leading-relaxed text-amber-200">{selectedJob.error}</p>
                    )}
                  </>
                )}
              </div>
            </section>
          </div>

          <aside className="min-w-0">
            <section className="panel overflow-hidden">
              <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3.5">
                <div>
                  <h2 className="text-sm font-semibold text-mist-100">Recent runs</h2>
                  <p className="mt-0.5 text-xs text-mist-500">{selectedDevice?.name ?? "Selected device"}</p>
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void refreshJobs()}
                  disabled={jobsLoading}
                  title="Refresh recent runs"
                >
                  {jobsLoading ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                </button>
              </div>
              {jobsError && (
                <p role="alert" className="px-5 py-3 text-xs text-red-300">
                  {jobsError}
                </p>
              )}
              {jobs.length === 0 ? (
                <p className="px-5 py-10 text-center text-xs text-mist-500">
                  {jobsLoading ? "Loading runs…" : "No script runs yet on this device."}
                </p>
              ) : (
                <ul className="max-h-[640px] divide-y divide-line overflow-y-auto">
                  {jobs.map((job) => (
                    <li key={job.id} className="flex items-start gap-2 px-4 py-3">
                      <button
                        type="button"
                        onClick={() => void selectJob(job)}
                        className={`min-w-0 flex-1 border-0 bg-transparent p-0 text-left ${
                          selectedJobId === job.id ? "text-brand-300" : "text-mist-200"
                        }`}
                      >
                        <span className="flex flex-wrap items-center gap-2">
                          <JobStatusBadge status={job.status} />
                          <span className="text-[11px] text-mist-500" suppressHydrationWarning>
                            {formatRelativeTime(job.createdAt)}
                          </span>
                        </span>
                        <span className="mt-1.5 block truncate font-mono text-[11px]">{firstLine(job.script, 80)}</span>
                        <span className="mt-1 flex items-center gap-2 text-[10.5px] text-mist-500">
                          <Clock className="h-3 w-3" />
                          {job.durationMs !== null
                            ? formatDuration(job.durationMs)
                            : stageMs(job.createdAt, job.startedAt) !== null
                              ? `started ${formatDuration(stageMs(job.createdAt, job.startedAt))}`
                              : job.status === "delivery_failed"
                                ? "not delivered"
                                : "waiting"}
                        </span>
                      </button>
                      {isActiveJob(job.status) && job.status !== "cancelling" && (
                        <button
                          type="button"
                          className="btn btn-sm flex-none px-2 text-red-200"
                          onClick={() => void handleCancelJob(job.id)}
                          disabled={!canManageScripts || cancellingJobId === job.id}
                          title="Cancel run"
                        >
                          {cancellingJobId === job.id ? (
                            <LoaderCircle className="h-3 w-3 animate-spin" />
                          ) : (
                            <X className="h-3 w-3" />
                          )}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </aside>
        </div>
      )}

      {confirmOpen && selectedBuiltIn && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-overlay p-4" role="dialog" aria-modal="true">
          <div className="panel w-full max-w-md p-5">
            <div className="flex items-start gap-3">
              <span className="grid h-9 w-9 flex-none place-items-center rounded-xl border border-amber-400/25 bg-amber-400/10 text-amber-300">
                <CircleAlert className="h-4 w-4" />
              </span>
              <div>
                <h2 className="text-sm font-semibold text-mist-100">Run {selectedBuiltIn.name}?</h2>
                <p className="mt-1 text-xs leading-relaxed text-mist-500">
                  This script changes endpoint state on <strong className="font-semibold text-mist-300">{selectedDevice?.name}</strong>.
                  {selectedBuiltIn.description ? ` ${selectedBuiltIn.description}` : ""}
                </p>
              </div>
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" className="btn btn-sm" onClick={() => setConfirmOpen(false)}>
                Cancel
              </button>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void executeRun()}>
                <Check className="h-3.5 w-3.5" /> Run anyway
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
