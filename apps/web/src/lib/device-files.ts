export const MAX_DEVICE_FILE_BYTES = 100 * 1024 * 1024;
export const DEVICE_FILE_NAME_MAX_LENGTH = 180;
/** How long a queued/running transfer and its temporary R2 object remain valid. */
export const DEVICE_FILE_TRANSFER_TTL_MS = 60 * 60 * 1000;

const INVALID_WINDOWS_FILENAME_CHARS = /[\u0000-\u001f\u007f<>:"/\\|?*]/;
const WINDOWS_RESERVED_BASENAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Validates a flat filename intended for C:\rmm. Rejects traversal, Windows
 * reserved device names, invalid characters, trailing dots, and the agent's
 * internal temp-file prefix. Returns the trimmed filename.
 */
export function normalizeDeviceFileName(value: string): string {
  const name = value.trim();
  if (!name) throw new Error("File name is required.");
  if (name.length > DEVICE_FILE_NAME_MAX_LENGTH) {
    throw new Error(`File name must be at most ${DEVICE_FILE_NAME_MAX_LENGTH} characters.`);
  }
  if (INVALID_WINDOWS_FILENAME_CHARS.test(name)) {
    throw new Error('File name contains characters that are not allowed on Windows (<>:"/\\|?* or control characters).');
  }
  if (name === "." || name === ".." || name.endsWith(".")) {
    throw new Error("File name cannot be '.' or '..' or end with a dot.");
  }
  if (name.startsWith(".rmm-")) {
    throw new Error("File name uses a prefix reserved for OpenRMM temporary files.");
  }
  const baseName = name.split(".")[0] ?? name;
  if (WINDOWS_RESERVED_BASENAME.test(baseName)) {
    throw new Error(`File name "${name}" uses a reserved Windows device name.`);
  }
  return name;
}

export type DeviceFileTransferStatus =
  | "queued"
  | "dispatched"
  | "running"
  | "ready"
  | "succeeded"
  | "failed"
  | "expired"
  | "interrupted";

export function isActiveDeviceFileTransfer(status: string): boolean {
  return status === "queued" || status === "dispatched" || status === "running";
}

export function isTerminalDeviceFileTransfer(status: string): boolean {
  return (
    status === "ready" ||
    status === "succeeded" ||
    status === "failed" ||
    status === "expired" ||
    status === "interrupted"
  );
}

export function formatDeviceFileSize(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "-";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
}
