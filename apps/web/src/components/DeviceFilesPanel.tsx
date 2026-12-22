import {
  CircleAlert,
  Download,
  FileText,
  FolderOpen,
  LoaderCircle,
  RefreshCw,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAppAccess } from "#/lib/access-client";
import {
  formatDeviceFileSize,
  isTerminalDeviceFileTransfer,
  MAX_DEVICE_FILE_BYTES,
  normalizeDeviceFileName,
} from "#/lib/device-files";
import { friendlyError, formatDateTime } from "#/lib/format";
import {
  getFileTransferFn,
  listDeviceFilesFn,
  requestDeviceFileDeleteFn,
  requestDeviceFileDownloadFn,
  type DeviceFileTransferView,
} from "#/server/functions/files";

interface DeviceFileEntryView {
  name: string;
  sizeBytes: number;
  modifiedAt: string;
}

interface FileOperationState {
  kind: "upload" | "download" | "delete";
  fileName: string;
  status: string;
  message: string | null;
  progress: number | null;
}

const POLL_INTERVAL_MS = 700;
const TRANSFER_WAIT_MS = 10 * 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function uploadWithProgress(
  deviceId: string,
  file: File,
  onProgress: (percent: number) => void,
): Promise<DeviceFileTransferView> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(
      "POST",
      `/api/devices/${encodeURIComponent(deviceId)}/files/upload?fileName=${encodeURIComponent(file.name)}`,
    );
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.max(1, Math.min(99, Math.round((event.loaded / event.total) * 100))));
      }
    };
    xhr.onerror = () => reject(new Error("Upload failed because the network connection was interrupted."));
    xhr.onabort = () => reject(new Error("Upload was canceled."));
    xhr.onload = () => {
      let payload: { transfer?: DeviceFileTransferView; error?: string } | null = null;
      try {
        payload = JSON.parse(xhr.responseText) as { transfer?: DeviceFileTransferView; error?: string };
      } catch {
        payload = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && payload?.transfer) {
        onProgress(100);
        resolve(payload.transfer);
      } else {
        reject(new Error(payload?.error || `Upload failed with HTTP ${xhr.status}.`));
      }
    };
    xhr.send(file);
  });
}

function operationStatusText(transfer: DeviceFileTransferView): string {
  switch (transfer.status) {
    case "queued":
      return "Queued for endpoint";
    case "dispatched":
      return "Sent to endpoint";
    case "running":
      return transfer.direction === "upload"
        ? `Saving to C:\\rmm\\${transfer.fileName}`
        : transfer.direction === "download"
          ? `Reading C:\\rmm\\${transfer.fileName}`
          : `Deleting C:\\rmm\\${transfer.fileName}`;
    case "ready":
      return "Starting download";
    case "succeeded":
      if (transfer.direction === "delete") return "File deleted";
      return "Saved to C:\\rmm";
    case "failed":
      return "Transfer failed";
    case "expired":
      return "Transfer expired";
    case "interrupted":
      return "Transfer interrupted";
    default:
      return transfer.status;
  }
}

export function DeviceFilesPanel({
  deviceId,
  deviceName,
  online,
  isWindows = true,
}: {
  deviceId: string;
  deviceName: string;
  online: boolean;
  isWindows?: boolean;
}) {
  const access = useAppAccess();
  const canTransfer = access.permissions.fileTransfer;
  const dropFolder = isWindows ? "C:\\rmm" : "/tmp/rmm";
  const pathSeparator = isWindows ? "\\" : "/";
  const [files, setFiles] = useState<DeviceFileEntryView[]>([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [operation, setOperation] = useState<FileOperationState | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const busy = operation !== null;

  useEffect(() => {
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, [deviceId]);

  const refreshFiles = useCallback(async () => {
    if (!canTransfer) return;
    if (!online) {
      setLoadError(null);
      setLoaded(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const result = await listDeviceFilesFn({ data: { deviceId } });
      if (!mountedRef.current) return;
      setFiles(result.files);
      setLoaded(true);
    } catch (cause) {
      if (!mountedRef.current) return;
      setLoadError(friendlyError(cause));
      setLoaded(true);
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [canTransfer, deviceId, online]);

  useEffect(() => {
    if (!canTransfer) return;
    if (!online) {
      setLoaded(false);
      setFiles([]);
      setLoadError(null);
      return;
    }
    void refreshFiles();
  }, [canTransfer, online, refreshFiles]);

  async function waitForTransfer(
    transferId: string,
    kind: FileOperationState["kind"],
    fileName: string,
  ): Promise<DeviceFileTransferView> {
    const started = Date.now();
    while (Date.now() - started < TRANSFER_WAIT_MS) {
      const result = await getFileTransferFn({ data: { deviceId, transferId } });
      if (!mountedRef.current) throw new Error("File panel closed.");
      const transfer = result.transfer;
      setOperation({
        kind,
        fileName,
        status: operationStatusText(transfer),
        message: transfer.message,
        progress: null,
      });
      if (isTerminalDeviceFileTransfer(transfer.status)) return transfer;
      await sleep(POLL_INTERVAL_MS);
    }
    throw new Error("Timed out waiting for the endpoint to finish the file transfer.");
  }

  function triggerDownload(transfer: DeviceFileTransferView) {
    if (!transfer.downloadUrl) return;
    const link = document.createElement("a");
    link.href = transfer.downloadUrl;
    link.download = transfer.fileName;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  async function handleUploadFile(file: File | null) {
    if (!file || busy) return;
    if (!canTransfer) {
      setNotice({ tone: "error", text: "File transfer is disabled for your role or workspace policy." });
      return;
    }
    if (!online) {
      setNotice({ tone: "error", text: "Device is offline; uploads require a live agent connection." });
      return;
    }
    if (file.size <= 0) {
      setNotice({ tone: "error", text: "Choose a non-empty file." });
      return;
    }
    if (file.size > MAX_DEVICE_FILE_BYTES) {
      setNotice({
        tone: "error",
        text: `File exceeds the ${MAX_DEVICE_FILE_BYTES / (1024 * 1024)} MiB transfer limit.`,
      });
      return;
    }
    let fileName: string;
    try {
      fileName = normalizeDeviceFileName(file.name);
    } catch (cause) {
      setNotice({ tone: "error", text: friendlyError(cause) });
      return;
    }
    setNotice(null);
    setDeleteConfirm(null);
    setOperation({
      kind: "upload",
      fileName,
      status: "Uploading to gateway",
      message: null,
      progress: 0,
    });
    try {
      const created = await uploadWithProgress(deviceId, file, (percent) => {
        setOperation((previous) =>
          previous ? { ...previous, progress: percent, status: `Uploading to gateway (${percent}%)` } : previous,
        );
      });
      setOperation({
        kind: "upload",
        fileName,
        status: operationStatusText(created),
        message: created.message,
        progress: null,
      });
      const finished = await waitForTransfer(created.id, "upload", fileName);
      if (finished.status !== "succeeded") {
        throw new Error(finished.message || "The endpoint did not confirm the upload.");
      }
      setNotice({
        tone: "ok",
        text: `Uploaded ${fileName} (${formatDeviceFileSize(finished.sizeBytes || file.size)}) to ${deviceName}'s C:\\rmm folder.`,
      });
      await refreshFiles();
    } catch (cause) {
      setNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setOperation(null);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  async function handleDownload(fileName: string) {
    if (busy || !online) return;
    setNotice(null);
    setDeleteConfirm(null);
    setOperation({
      kind: "download",
      fileName,
      status: "Requesting file from endpoint",
      message: null,
      progress: null,
    });
    try {
      const response = await requestDeviceFileDownloadFn({ data: { deviceId, fileName } });
      if (response.approvalRequired) {
        setNotice({ tone: "error", text: response.message });
        return;
      }
      const created = { transfer: response.transfer };
      setOperation({
        kind: "download",
        fileName,
        status: operationStatusText(created.transfer),
        message: created.transfer.message,
        progress: null,
      });
      const finished = await waitForTransfer(created.transfer.id, "download", fileName);
      if (finished.status !== "ready" || !finished.downloadUrl) {
        throw new Error(finished.message || "The endpoint did not prepare the download.");
      }
      triggerDownload(finished);
      setNotice({
        tone: "ok",
        text: `Downloading ${fileName} (${formatDeviceFileSize(finished.sizeBytes)}) from ${deviceName}.`,
      });
    } catch (cause) {
      setNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setOperation(null);
    }
  }

  async function confirmDelete() {
    if (!deleteConfirm || busy || !online) return;
    const fileName = deleteConfirm;
    setDeleteConfirm(null);
    setNotice(null);
    setOperation({
      kind: "delete",
      fileName,
      status: "Deleting from endpoint",
      message: null,
      progress: null,
    });
    try {
      const response = await requestDeviceFileDeleteFn({ data: { deviceId, fileName } });
      if (response.approvalRequired) {
        setNotice({ tone: "error", text: response.message });
        return;
      }
      const created = { transfer: response.transfer };
      setOperation({
        kind: "delete",
        fileName,
        status: operationStatusText(created.transfer),
        message: created.transfer.message,
        progress: null,
      });
      const finished = await waitForTransfer(created.transfer.id, "delete", fileName);
      if (finished.status !== "succeeded") {
        throw new Error(finished.message || "The endpoint did not confirm deletion.");
      }
      setNotice({ tone: "ok", text: `Deleted ${fileName} from ${deviceName}'s ${dropFolder} folder.` });
      setFiles((previous) => previous.filter((file) => file.name !== fileName));
      await refreshFiles();
    } catch (cause) {
      setNotice({ tone: "error", text: friendlyError(cause) });
    } finally {
      setOperation(null);
    }
  }

  return (
    <section className="panel overflow-hidden" data-testid="device-files" id="device-files">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-4 py-3.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <FolderOpen className="h-4 w-4 text-brand-300" />
            <h2 className="text-sm font-semibold text-mist-100">Endpoint files</h2>
            <span className="badge badge-muted font-mono">{dropFolder}</span>
            <span className="text-[11px] text-mist-500">max 100 MiB per file</span>
          </div>
          <p className="mt-1 max-w-2xl text-xs leading-relaxed text-mist-500">
            Upload files for {deviceName} or download and delete existing files in the fixed {dropFolder} drop folder.
            No other endpoint folders are accessible. Transfers are audited and SHA-256 verified.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void refreshFiles()}
            disabled={!canTransfer || !online || loading || busy}
            title={!online ? "Listing files requires an online device" : `Refresh ${dropFolder}`}
            data-testid="device-file-refresh"
          >
            {loading ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            Refresh
          </button>
        </div>
      </div>

      <div className="space-y-3 px-4 py-3.5">
        {!canTransfer && (
          <div
            className="rounded-lg border border-line bg-sunken px-3 py-2.5 text-xs leading-relaxed text-mist-400"
            data-testid="device-files-disabled"
          >
            File transfer is disabled for your role or workspace policy. Owners/Admins can enable the technician
            capability on Workspace settings.
          </div>
        )}

        {canTransfer && !online && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-400/20 bg-amber-400/[0.07] px-3 py-2.5 text-xs leading-relaxed text-amber-100">
            <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none text-amber-300" />
            <span>Device is offline. File listing and transfers resume automatically when the agent reconnects.</span>
          </div>
        )}

        {canTransfer && (
          <div
            className={`rounded-lg border border-dashed px-4 py-4 text-center text-xs transition-colors ${
              dragActive ? "border-brand-400/60 bg-brand-400/[0.08]" : "border-line-strong bg-sunken"
            } ${!online || busy ? "opacity-60" : ""}`}
            onDragOver={(event) => {
              if (!online || busy) return;
              event.preventDefault();
              setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragActive(false);
              if (!online || busy) return;
              const file = event.dataTransfer.files?.[0] ?? null;
              void handleUploadFile(file);
            }}
          >
            <Upload className="mx-auto h-4 w-4 text-brand-300" />
            <p className="mt-1.5 text-mist-300">
              Drop a file here or{" "}
              <label
                htmlFor="device-file-upload"
                className={`font-semibold text-brand-300 ${!online || busy ? "" : "cursor-pointer hover:text-brand-200"}`}
              >
                choose a file
              </label>
              <span className="text-mist-500"> to save it to {dropFolder}.</span>
            </p>
            <p className="mt-0.5 text-[11px] text-mist-500">
              Existing files with the same name are overwritten atomically after verification.
            </p>
            <input
              ref={inputRef}
              id="device-file-upload"
              type="file"
              className="sr-only"
              onChange={(event) => void handleUploadFile(event.target.files?.[0] ?? null)}
              disabled={!online || busy}
              data-testid="device-file-input"
            />
          </div>
        )}

        {operation && (
          <div
            role="status"
            data-testid="device-file-operation"
            className="rounded-lg border border-brand-400/25 bg-brand-400/[0.06] px-3.5 py-3 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-2 font-medium text-mist-100">
                <LoaderCircle className="h-3.5 w-3.5 animate-spin text-brand-300" />
                {operation.kind === "upload" ? "Upload" : operation.kind === "download" ? "Download" : "Delete"}:{" "}
                {operation.fileName}
              </span>
              <span className="text-[11px] text-mist-400">{operation.status}</span>
            </div>
            {operation.progress !== null && (
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-sunken">
                <div
                  className="h-full rounded-full bg-brand-400 transition-[width]"
                  style={{ width: `${operation.progress}%` }}
                />
              </div>
            )}
            {operation.message && <p className="mt-1.5 text-[11px] text-mist-400">{operation.message}</p>}
          </div>
        )}

        {notice && (
          <div
            role={notice.tone === "error" ? "alert" : "status"}
            data-testid="device-files-notice"
            className={`flex items-start justify-between gap-3 rounded-lg border px-3 py-2 text-[11.5px] leading-relaxed ${
              notice.tone === "error"
                ? "border-red-400/25 bg-red-400/10 text-red-200"
                : "border-emerald-400/20 bg-emerald-400/[0.06] text-emerald-100"
            }`}
          >
            <span>{notice.text}</span>
            <button
              type="button"
              className="opacity-70 hover:opacity-100"
              onClick={() => setNotice(null)}
              aria-label="Dismiss file notice"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {canTransfer && loadError && (
          <div
            role="alert"
            data-testid="device-files-error"
            className="flex items-start gap-2 rounded-lg border border-red-400/25 bg-red-400/10 px-3 py-2 text-[11.5px] leading-relaxed text-red-200"
          >
            <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
            <span>{loadError}</span>
          </div>
        )}

        {canTransfer && loaded && !loadError && files.length === 0 && (
          <div className="rounded-lg border border-line bg-sunken px-4 py-6 text-center text-xs text-mist-500">
            No files in {dropFolder} yet. Upload a file to make it available on {deviceName}.
          </div>
        )}

        {canTransfer && files.length > 0 && (
          <div className="overflow-x-auto rounded-lg border border-line" data-testid="device-files-list">
            <table className="w-full min-w-[560px] border-collapse text-left">
              <thead>
                <tr className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">
                  <th className="px-3 py-2 font-bold">File in {dropFolder}</th>
                  <th className="px-3 py-2 text-right font-bold">Size</th>
                  <th className="px-3 py-2 font-bold">Modified</th>
                  <th className="px-3 py-2 text-right font-bold">Actions</th>
                </tr>
              </thead>
              <tbody>
                {files.map((file) => (
                  <tr
                    key={file.name}
                    className="table-row-hover border-t border-line"
                    data-testid="device-file-row"
                    data-file-name={file.name}
                  >
                    <td className="px-3 py-2.5">
                      <span className="flex items-center gap-2 text-xs font-medium text-mist-100">
                        <FileText className="h-3.5 w-3.5 flex-none text-mist-500" />
                        <span className="break-all">{file.name}</span>
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-[11px] text-mist-400">
                      {formatDeviceFileSize(file.sizeBytes)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-[11px] text-mist-500">
                      {formatDateTime(file.modifiedAt)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5">
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => void handleDownload(file.name)}
                          disabled={!online || busy}
                          aria-label={`Download ${file.name}`}
                        >
                          <Download className="h-3.5 w-3.5" /> Download
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm text-red-200"
                          onClick={() => setDeleteConfirm(file.name)}
                          disabled={!online || busy}
                          aria-label={`Delete ${file.name}`}
                        >
                          <Trash2 className="h-3.5 w-3.5" /> Delete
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

      {deleteConfirm && (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-overlay p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Delete endpoint file"
        >
          <div className="panel w-full max-w-md p-5" data-testid="device-file-delete-dialog">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-red-300">Delete endpoint file</p>
                <h2 className="mt-1 break-all text-base font-semibold text-mist-100">
                  Delete {dropFolder}{pathSeparator}{deleteConfirm}?
                </h2>
              </div>
              <button
                type="button"
                className="rounded p-1 text-mist-500 hover:text-mist-100"
                onClick={() => setDeleteConfirm(null)}
                aria-label="Close delete file dialog"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-3 text-xs leading-relaxed text-mist-400">
              This permanently removes <strong className="text-mist-100">{deleteConfirm}</strong> from{" "}
              {deviceName}&apos;s {dropFolder} folder. This action is audited.
            </p>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button type="button" className="btn btn-sm" onClick={() => setDeleteConfirm(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm text-white"
                onClick={() => void confirmDelete()}
                data-testid="device-file-delete-confirm"
              >
                <Trash2 className="h-3.5 w-3.5" /> Delete file
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

export function DeviceFilesDialog({
  deviceId,
  deviceName,
  online,
  isWindows = true,
  onClose,
}: {
  deviceId: string;
  deviceName: string;
  online: boolean;
  isWindows?: boolean;
  onClose: () => void;
}) {
  return (
    <div
      className="fixed inset-0 z-[60] grid place-items-center bg-overlay p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Endpoint files"
      data-testid="remote-files-dialog"
    >
      <div className="relative max-h-[92vh] w-full max-w-3xl overflow-y-auto">
        <button
          type="button"
          className="btn btn-sm btn-icon absolute right-3 top-3 z-10"
          onClick={onClose}
          aria-label="Close endpoint files"
        >
          <X className="h-4 w-4" />
        </button>
        <DeviceFilesPanel deviceId={deviceId} deviceName={deviceName} online={online} isWindows={isWindows} />
      </div>
    </div>
  );
}
