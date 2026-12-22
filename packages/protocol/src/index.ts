import { z } from "zod";

export const PROTOCOL_VERSION = 1;
export const ENROLLMENT_TOKEN_PREFIX = "rmm_enr_";

/**
 * "auto" prefers PowerShell 7 (pwsh) and falls back to Windows PowerShell 5.1.
 * "powershell" forces the built-in Windows PowerShell 5.1 engine.
 * Bash is reserved for the later Linux/macOS agent.
 */
export const scriptEngineSchema = z.enum(["auto", "powershell", "bash"]);
export type ScriptEngine = z.infer<typeof scriptEngineSchema>;

export const jobStatusSchema = z.enum([
  "queued",
  "dispatched",
  "received",
  "running",
  "cancelling",
  "succeeded",
  "failed",
  "timed_out",
  "cancelled",
  "delivery_failed",
]);
export type JobStatus = z.infer<typeof jobStatusSchema>;

export const isTerminalJobStatus = (status: JobStatus): boolean =>
  status === "succeeded" ||
  status === "failed" ||
  status === "timed_out" ||
  status === "cancelled" ||
  status === "delivery_failed";

export const MAX_SCRIPT_BYTES = 64 * 1024;
export const MAX_OUTPUT_BYTES = 256 * 1024;
export const DEFAULT_TIMEOUT_SECONDS = 120;
export const MAX_TIMEOUT_SECONDS = 600;

/** A command pushed from the gateway to an agent. */
export const protocolJobSchema = z.object({
  id: z.string().min(1),
  tenantId: z.string().min(1),
  deviceId: z.string().min(1),
  kind: z.literal("command"),
  engine: scriptEngineSchema,
  script: z.string().min(1),
  timeoutSeconds: z.number().int().min(1).max(MAX_TIMEOUT_SECONDS),
  createdAt: z.string(),
});
export type ProtocolJob = z.infer<typeof protocolJobSchema>;

/** Software desired-state entries pushed from the gateway to an agent. */
export const softwareAppSchema = z.object({
  appId: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  downloadUrl: z.string().url(),
  installerType: z.enum(["msi", "exe", "zip"]),
  installArgs: z.string().default(""),
  /** Legacy built-in MSI DisplayName regex. */
  detectionPattern: z.string().optional(),
  /** Custom package registry DisplayName substring (case-insensitive). */
  detectionNameContains: z.string().optional(),
  executable: z.string().optional(),
  signerContains: z.string().optional(),
  sha256: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, "expected a hex SHA-256")
    .nullable()
    .optional(),
});
export type SoftwareApp = z.infer<typeof softwareAppSchema>;

export const softwarePhaseSchema = z.enum([
  "downloading",
  "verifying",
  "installing",
  "installed",
  "failed",
  "reboot_required",
]);
export type SoftwarePhase = z.infer<typeof softwarePhaseSchema>;

export const softwareStatusSchema = z.object({
  appId: z.string().min(1),
  targetVersion: z.string().min(1),
  phase: softwarePhaseSchema,
  installedVersion: z.string().optional(),
  progress: z.number().int().min(0).max(100).optional(),
  message: z.string().optional(),
});

export const softwareMessageSchema = z.object({
  type: z.literal("software"),
  apps: z.array(softwareAppSchema),
});

export const softwareStatusMessageSchema = z.object({
  type: z.literal("software_status"),
  ...softwareStatusSchema.shape,
});
export type SoftwareStatusMessage = z.infer<typeof softwareStatusMessageSchema>;

/** Full installed-software inventory and uninstall operations (agent 0.12.0+). */
export const softwareRegistryScopeSchema = z.enum(["hklm64", "hklm32"]);
export type SoftwareRegistryScope = z.infer<typeof softwareRegistryScopeSchema>;

export const softwareInventoryItemSchema = z.object({
  registryScope: softwareRegistryScopeSchema,
  registryKey: z.string().min(1).max(512),
  displayName: z.string().min(1).max(300),
  displayVersion: z.string().max(120).optional(),
  publisher: z.string().max(300).optional(),
  installDate: z.string().max(32).optional(),
  estimatedSizeKb: z.number().int().nonnegative().optional(),
  installLocation: z.string().max(1000).optional(),
});
export type SoftwareInventoryItem = z.infer<typeof softwareInventoryItemSchema>;

export const softwareInventoryUploadSchema = z.object({
  scannedAt: z.string().min(1),
  source: z.enum(["scheduled", "manual", "post_uninstall"]).default("scheduled"),
  ok: z.boolean(),
  error: z.string().max(2000).optional(),
  items: z.array(softwareInventoryItemSchema).max(1500).default([]),
});
export type SoftwareInventoryUpload = z.infer<typeof softwareInventoryUploadSchema>;

export const softwareInventoryScanMessageSchema = z.object({ type: z.literal("software_inventory_scan") });
export type SoftwareInventoryScanMessage = z.infer<typeof softwareInventoryScanMessageSchema>;

export const softwareUninstallMessageSchema = z.object({
  type: z.literal("software_uninstall"),
  operationId: z.string().min(1).max(128),
  registryScope: softwareRegistryScopeSchema,
  registryKey: z.string().min(1).max(512),
});
export type SoftwareUninstallMessage = z.infer<typeof softwareUninstallMessageSchema>;

export const softwareUninstallStatusMessageSchema = z.object({
  type: z.literal("software_uninstall_status"),
  operationId: z.string().min(1).max(128),
  status: z.enum(["running", "succeeded", "failed", "verification_failed"]),
  stage: z.string().max(200).default(""),
  message: z.string().max(1000).optional(),
  removed: z.boolean().optional(),
  rebootRequired: z.boolean().optional(),
});
export type SoftwareUninstallStatusMessage = z.infer<typeof softwareUninstallStatusMessageSchema>;

/** Monitoring thresholds and collection settings pushed from the server. */
export const monitoringPolicySchema = z.object({
  revision: z.number().int().positive(),
  cpuPercent: z.number().min(1).max(100),
  memoryPercent: z.number().min(1).max(100),
  streakSamples: z.number().int().min(1).max(60),
  diskFreePercent: z.number().min(0).max(100),
  diskFreeBytes: z.number().int().nonnegative(),
  collectSystemEvents: z.boolean(),
  collectApplicationEvents: z.boolean(),
  collectSecurityEvents: z.boolean(),
  collectDefenderEvents: z.boolean(),
  collectionIntervalSeconds: z.number().int().min(30).max(300),
  rollupIntervalSeconds: z.number().int().min(60).max(3600),
});
export type MonitoringPolicy = z.infer<typeof monitoringPolicySchema>;

/** Tenant-configured endpoint checks evaluated by agent 0.19.0+ on each cycle. */
export const monitoringCheckKindSchema = z.enum([
  "service",
  "process",
  "port",
  "http",
  "tcp",
  "certificate",
  "backup_file",
  "scheduled_task",
  "defender",
]);
export type MonitoringCheckKind = z.infer<typeof monitoringCheckKindSchema>;
export const monitoringCheckSeveritySchema = z.enum(["warning", "critical"]);
export type MonitoringCheckSeverity = z.infer<typeof monitoringCheckSeveritySchema>;

export const monitoringAgentCheckSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(100),
  kind: monitoringCheckKindSchema,
  /**
   * Service/process/task name, port number, URL, host:port, absolute backup
   * path, or Defender aspect (full, realtime, signatures).
   */
  target: z.string().min(1).max(500),
  /**
   * Service: running or stopped. Certificate/defender signatures: maximum
   * days remaining or signature age. Backup file: maximum age in hours.
   * Empty for other kinds.
   */
  expected: z.string().max(64).default(""),
});
export type MonitoringAgentCheck = z.infer<typeof monitoringAgentCheckSchema>;

export const agentMonitoringPolicySchema = monitoringPolicySchema.extend({
  checks: z.array(monitoringAgentCheckSchema).max(50).default([]),
});
export type AgentMonitoringPolicy = z.infer<typeof agentMonitoringPolicySchema>;

/** Defaults shared by the server and a newly started agent. */
export const DEFAULT_MONITORING_POLICY: MonitoringPolicy = {
  revision: 1,
  cpuPercent: 90,
  memoryPercent: 95,
  streakSamples: 3,
  diskFreePercent: 10,
  diskFreeBytes: 5 * 1024 ** 3,
  collectSystemEvents: true,
  collectApplicationEvents: true,
  collectSecurityEvents: true,
  collectDefenderEvents: true,
  collectionIntervalSeconds: 60,
  rollupIntervalSeconds: 300,
};

export const monitoringPolicyMessageSchema = z.object({
  type: z.literal("monitoring_policy"),
  policy: agentMonitoringPolicySchema,
});
export type MonitoringPolicyMessage = z.infer<typeof monitoringPolicyMessageSchema>;

export const jobCancelMessageSchema = z.object({
  type: z.literal("cancel"),
  jobId: z.string().min(1),
});
export type JobCancelMessage = z.infer<typeof jobCancelMessageSchema>;

/** One-shot, short-lived on-demand VNC session pushed from the portal. */
export const remoteSessionStartSchema = z.object({
  id: z.string().min(1),
  relayUrl: z.string().url(),
  token: z.string().min(1),
  expiresAt: z.string().min(1),
});
export type RemoteSessionStart = z.infer<typeof remoteSessionStartSchema>;

export const remoteSessionMessageSchema = z.object({
  type: z.literal("remote_session"),
  session: remoteSessionStartSchema,
});

export const remoteSessionStatusMessageSchema = z.object({
  type: z.literal("remote_session_status"),
  sessionId: z.string().min(1),
  status: z.enum(["started", "failed"]),
  message: z.string().max(500).optional(),
  /** SHA-256 fingerprint of the session's ephemeral VeNCrypt TLS certificate. */
  fingerprint: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
});
export type RemoteSessionStatusMessage = z.infer<typeof remoteSessionStatusMessageSchema>;

/** Files in the endpoint's fixed C:\rmm drop folder (agent 0.13.0+). */
export const deviceFileEntrySchema = z.object({
  name: z.string().min(1).max(200),
  sizeBytes: z.number().int().nonnegative(),
  modifiedAt: z.string().min(1).max(64),
});
export type DeviceFileEntry = z.infer<typeof deviceFileEntrySchema>;

export const deviceFileListRequestMessageSchema = z.object({
  type: z.literal("file_list_request"),
  requestId: z.string().min(1).max(128),
});
export type DeviceFileListRequestMessage = z.infer<typeof deviceFileListRequestMessageSchema>;

export const deviceFileListResponseMessageSchema = z.object({
  type: z.literal("file_list_response"),
  requestId: z.string().min(1).max(128),
  files: z.array(deviceFileEntrySchema).max(500).default([]),
  error: z.string().max(500).optional(),
});
export type DeviceFileListResponseMessage = z.infer<typeof deviceFileListResponseMessageSchema>;

export const deviceFileTransferMessageSchema = z.object({
  type: z.literal("file_transfer"),
  transferId: z.string().min(1).max(128),
  direction: z.enum(["upload", "download", "delete"]),
  fileName: z.string().min(1).max(200),
  sizeBytes: z.number().int().nonnegative().optional(),
  sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
});
export type DeviceFileTransferMessage = z.infer<typeof deviceFileTransferMessageSchema>;

export const deviceFileTransferStatusMessageSchema = z.object({
  type: z.literal("file_transfer_status"),
  transferId: z.string().min(1).max(128),
  status: z.enum(["running", "succeeded", "failed"]),
  message: z.string().max(500).optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
});
export type DeviceFileTransferStatusMessage = z.infer<typeof deviceFileTransferStatusMessageSchema>;

/** Interactive PowerShell/terminal session relayed over the agent control socket. */
export const terminalOpenMessageSchema = z.object({
  type: z.literal("terminal_open"),
  terminalId: z.string().min(1).max(128),
  engine: scriptEngineSchema.default("auto"),
});
export type TerminalOpenMessage = z.infer<typeof terminalOpenMessageSchema>;

export const terminalInputMessageSchema = z.object({
  type: z.literal("terminal_input"),
  terminalId: z.string().min(1).max(128),
  data: z.string().min(1).max(64 * 1024),
});
export type TerminalInputMessage = z.infer<typeof terminalInputMessageSchema>;

export const terminalInterruptMessageSchema = z.object({
  type: z.literal("terminal_interrupt"),
  terminalId: z.string().min(1).max(128),
});
export type TerminalInterruptMessage = z.infer<typeof terminalInterruptMessageSchema>;

export const terminalCloseMessageSchema = z.object({
  type: z.literal("terminal_close"),
  terminalId: z.string().min(1).max(128),
});
export type TerminalCloseMessage = z.infer<typeof terminalCloseMessageSchema>;

/** Browser terminal socket frames (server-to-browser). */
export const terminalOpenedMessageSchema = z.object({
  type: z.literal("terminal_opened"),
  terminalId: z.string().min(1),
  engine: z.string().min(1),
  version: z.string().optional(),
  pid: z.number().int().positive().optional(),
});
export type TerminalOpenedMessage = z.infer<typeof terminalOpenedMessageSchema>;

export const terminalOutputMessageSchema = z.object({
  type: z.literal("terminal_output"),
  terminalId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  stream: z.enum(["stdout", "stderr"]),
  data: z.string(),
});
export type TerminalOutputMessage = z.infer<typeof terminalOutputMessageSchema>;

export const terminalExitMessageSchema = z.object({
  type: z.literal("terminal_exit"),
  terminalId: z.string().min(1),
  exitCode: z.number().int(),
  error: z.string().optional(),
});
export type TerminalExitMessage = z.infer<typeof terminalExitMessageSchema>;

/** Keepalive response for the browser terminal socket. */
export const terminalPongMessageSchema = z.object({
  type: z.literal("pong"),
});
export type TerminalPongMessage = z.infer<typeof terminalPongMessageSchema>;

export const terminalServerMessageSchema = z.discriminatedUnion("type", [
  terminalOpenedMessageSchema,
  terminalOutputMessageSchema,
  terminalExitMessageSchema,
  terminalPongMessageSchema,
]);
export type TerminalServerMessage = z.infer<typeof terminalServerMessageSchema>;

/** Browser terminal socket frames (browser-to-server). */
export const terminalClientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("input"), data: z.string().min(1).max(64 * 1024) }),
  z.object({ type: z.literal("interrupt") }),
  z.object({ type: z.literal("ping") }),
  z.object({ type: z.literal("close") }),
]);
export type TerminalClientMessage = z.infer<typeof terminalClientMessageSchema>;

/** Windows patch management: agent scan payloads, install targets, and status frames. */
export const patchTargetSchema = z.object({
  updateId: z.string().min(1).max(128),
  revisionNumber: z.number().int().nonnegative(),
});
export type PatchTarget = z.infer<typeof patchTargetSchema>;

export const patchUpdateSchema = z.object({
  updateId: z.string().min(1).max(128),
  revisionNumber: z.number().int().nonnegative(),
  kbIds: z.array(z.string().max(32)).max(20).default([]),
  title: z.string().max(500),
  categories: z.array(z.string().max(100)).max(12).default([]),
  severity: z.string().max(64).optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  rebootBehavior: z.string().max(64).optional(),
  isDriver: z.boolean().default(false),
  isDownloaded: z.boolean().default(false),
});
export type PatchUpdate = z.infer<typeof patchUpdateSchema>;

export const patchInstalledSchema = z.object({
  kbId: z.string().max(32).optional(),
  title: z.string().max(500).optional(),
  installedOn: z.string().max(64).optional(),
});
export type PatchInstalled = z.infer<typeof patchInstalledSchema>;

export const patchScanUploadSchema = z.object({
  scannedAt: z.string().min(1),
  source: z.enum(["scheduled", "manual", "post_install"]).default("scheduled"),
  ok: z.boolean(),
  error: z.string().max(2000).optional(),
  osCaption: z.string().max(200).optional(),
  osBuild: z.string().max(64).optional(),
  rebootRequired: z.boolean().default(false),
  updates: z.array(patchUpdateSchema).max(500).default([]),
  recentInstalled: z.array(patchInstalledSchema).max(20).default([]),
});
export type PatchScanUpload = z.infer<typeof patchScanUploadSchema>;

export const patchScanMessageSchema = z.object({ type: z.literal("patch_scan") });
export type PatchScanMessage = z.infer<typeof patchScanMessageSchema>;

export const patchInstallMessageSchema = z.object({
  type: z.literal("patch_install"),
  operationId: z.string().min(1).max(128),
  updates: z.array(patchTargetSchema).min(1).max(100),
  rebootMode: z.enum(["never", "if_required"]).default("never"),
});
export type PatchInstallMessage = z.infer<typeof patchInstallMessageSchema>;

export const patchCancelMessageSchema = z.object({
  type: z.literal("patch_cancel"),
  operationId: z.string().min(1).max(128),
});
export type PatchCancelMessage = z.infer<typeof patchCancelMessageSchema>;

export const patchRebootMessageSchema = z.object({
  type: z.literal("patch_reboot"),
  delaySeconds: z.number().int().min(1).max(300).default(60),
});
export type PatchRebootMessage = z.infer<typeof patchRebootMessageSchema>;

export const patchRebootCancelMessageSchema = z.object({ type: z.literal("patch_reboot_cancel") });
export type PatchRebootCancelMessage = z.infer<typeof patchRebootCancelMessageSchema>;

export const patchUpdateResultSchema = z.object({
  updateId: z.string().min(1).max(128),
  revisionNumber: z.number().int().nonnegative().optional(),
  kbIds: z.array(z.string().max(32)).max(20).default([]),
  title: z.string().max(500).optional(),
  resultCode: z.number().int().optional(),
  result: z.enum(["succeeded", "succeededWithErrors", "failed", "aborted", "skipped"]),
  hresult: z.string().max(64).optional(),
  error: z.string().max(1000).optional(),
});
export type PatchUpdateResult = z.infer<typeof patchUpdateResultSchema>;

export const patchOperationStatusMessageSchema = z.object({
  type: z.literal("patch_operation_status"),
  operationId: z.string().min(1).max(128),
  status: z.enum(["running", "succeeded", "partial", "failed", "cancelled", "interrupted"]),
  stage: z.string().max(200).default(""),
  progress: z.number().int().min(0).max(100).nullable().optional(),
  message: z.string().max(1000).optional(),
  error: z.string().max(2000).optional(),
  rebootRequired: z.boolean().optional(),
  rebootScheduledAt: z.string().max(64).optional(),
  results: z.array(patchUpdateResultSchema).max(150).optional(),
});
export type PatchOperationStatusMessage = z.infer<typeof patchOperationStatusMessageSchema>;

export const serverToAgentMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("job"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    job: protocolJobSchema,
  }),
  z.object({
    type: z.literal("ping"),
    at: z.string(),
  }),
  jobCancelMessageSchema,
  softwareMessageSchema,
  monitoringPolicyMessageSchema,
  remoteSessionMessageSchema,
  terminalOpenMessageSchema,
  terminalInputMessageSchema,
  terminalInterruptMessageSchema,
  terminalCloseMessageSchema,
  patchScanMessageSchema,
  patchInstallMessageSchema,
  patchCancelMessageSchema,
  patchRebootMessageSchema,
  patchRebootCancelMessageSchema,
  softwareInventoryScanMessageSchema,
  softwareUninstallMessageSchema,
  deviceFileListRequestMessageSchema,
  deviceFileTransferMessageSchema,
]);
export type ServerToAgentMessage = z.infer<typeof serverToAgentMessageSchema>;

export const agentCapabilitiesSchema = z.object({
  pwshVersion: z.string().nullable().optional(),
  powershellVersion: z.string().nullable().optional(),
  bashVersion: z.string().nullable().optional(),
  osVersion: z.string().optional(),
  lanIp: z.string().max(64).optional(),
  serviceManager: z.string().max(32).optional(),
  remoteDesktop: z.boolean().optional(),
  patchManagement: z.boolean().optional(),
  readOnlyPatchMonitoring: z.boolean().optional(),
  softwareManagement: z.boolean().optional(),
  terminal: z.boolean().optional(),
});
export type AgentCapabilities = z.infer<typeof agentCapabilitiesSchema>;

export const agentHelloMessageSchema = z.object({
  type: z.literal("hello"),
  protocolVersion: z.number().int(),
  agentVersion: z.string(),
  hostname: z.string(),
  os: z.string(),
  arch: z.string(),
  capabilities: agentCapabilitiesSchema.default({}),
});
export type AgentHelloMessage = z.infer<typeof agentHelloMessageSchema>;

export const agentAckMessageSchema = z.object({
  type: z.literal("ack"),
  jobId: z.string().min(1),
  phase: z.enum(["received", "started"]),
  at: z.string(),
  engine: z.string().optional(),
  pid: z.number().int().positive().optional(),
});

export const agentOutputMessageSchema = z.object({
  type: z.literal("output"),
  jobId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  stream: z.enum(["stdout", "stderr"]),
  data: z.string(),
});

export const agentExitMessageSchema = z.object({
  type: z.literal("exit"),
  jobId: z.string().min(1),
  exitCode: z.number().int(),
  durationMs: z.number().int().nonnegative(),
  timedOut: z.boolean(),
  canceled: z.boolean().optional(),
  output: z.string(),
  error: z.string().optional(),
});
export type AgentAckMessage = z.infer<typeof agentAckMessageSchema>;
export type AgentOutputMessage = z.infer<typeof agentOutputMessageSchema>;
export type AgentExitMessage = z.infer<typeof agentExitMessageSchema>;

/** Agent reply to the gateway's application-level liveness ping. */
export const agentPongMessageSchema = z.object({
  type: z.literal("pong"),
  at: z.string().max(64),
});
export type AgentPongMessage = z.infer<typeof agentPongMessageSchema>;

/** Self-reported result of the agent's automatic update check. */
export const agentUpdateStatusMessageSchema = z.object({
  type: z.literal("agent_update_status"),
  status: z.enum(["disabled", "pending", "up_to_date", "update_available", "staged", "failed"]),
  currentVersion: z.string().min(1).max(64),
  latestVersion: z.string().max(64).nullable().optional(),
  message: z.string().max(500).optional(),
  checkedAt: z.string().max(64).optional(),
});
export type AgentUpdateStatusMessage = z.infer<typeof agentUpdateStatusMessageSchema>;

export const agentToServerMessageSchema = z.discriminatedUnion("type", [
  agentHelloMessageSchema,
  agentAckMessageSchema,
  agentOutputMessageSchema,
  agentExitMessageSchema,
  agentPongMessageSchema,
  agentUpdateStatusMessageSchema,
  softwareStatusMessageSchema,
  softwareUninstallStatusMessageSchema,
  remoteSessionStatusMessageSchema,
  terminalOpenedMessageSchema,
  terminalOutputMessageSchema,
  terminalExitMessageSchema,
  deviceFileListResponseMessageSchema,
  deviceFileTransferStatusMessageSchema,
  patchOperationStatusMessageSchema,
]);
export type AgentToServerMessage = z.infer<typeof agentToServerMessageSchema>;

/** Job row returned to the console API. */
export const jobViewSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  deviceId: z.string(),
  kind: z.string(),
  engine: scriptEngineSchema,
  script: z.string(),
  status: jobStatusSchema,
  timeoutSeconds: z.number().int(),
  exitCode: z.number().int().nullable(),
  output: z.string().nullable(),
  outputTruncated: z.boolean().default(false),
  error: z.string().nullable(),
  engineUsed: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  dispatchedAt: z.string().nullable(),
  ackedAt: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  durationMs: z.number().int().nullable(),
});
export type JobView = z.infer<typeof jobViewSchema>;

/** One device's desired/observed state for a catalog application. */
export const softwareViewSchema = z.object({
  tenantId: z.string(),
  deviceId: z.string(),
  appId: z.string(),
  targetVersion: z.string(),
  installedVersion: z.string().nullable(),
  status: z.string(),
  progress: z.number().int().nullable(),
  message: z.string().nullable(),
  updatedAt: z.string(),
});
export type SoftwareView = z.infer<typeof softwareViewSchema>;

/** Messages pushed from the gateway Durable Object to console websockets. */
export const gatewayEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("job.update"), job: jobViewSchema }),
  z.object({
    type: z.literal("job.output"),
    jobId: z.string(),
    deviceId: z.string(),
    seq: z.number().int().nonnegative(),
    stream: z.enum(["stdout", "stderr"]),
    data: z.string(),
  }),
  z.object({ type: z.literal("job.exit"), job: jobViewSchema }),
  z.object({
    type: z.literal("device.presence"),
    deviceId: z.string(),
    online: z.boolean(),
    at: z.string(),
  }),
  z.object({ type: z.literal("software.update"), software: softwareViewSchema }),
  z.object({ type: z.literal("software.inventory"), deviceId: z.string() }),
  z.object({ type: z.literal("software.uninstall"), operationId: z.string(), deviceId: z.string() }),
  z.object({ type: z.literal("patch.status"), deviceId: z.string() }),
  z.object({ type: z.literal("patch.operation"), operationId: z.string(), deviceId: z.string() }),
]);
export type GatewayEvent = z.infer<typeof gatewayEventSchema>;

export const enrollRequestSchema = z.object({
  token: z.string().startsWith(ENROLLMENT_TOKEN_PREFIX),
  name: z.string().min(1).max(100),
  hostname: z.string().min(1).max(255),
  os: z.string().min(1).max(64),
  arch: z.string().min(1).max(64),
  agentVersion: z.string().min(1).max(64),
  capabilities: agentCapabilitiesSchema.default({}),
});
export type EnrollRequest = z.infer<typeof enrollRequestSchema>;

export const enrollResponseSchema = z.object({
  deviceId: z.string(),
  deviceSecret: z.string(),
  tenantId: z.string(),
  serverTime: z.string(),
});
export type EnrollResponse = z.infer<typeof enrollResponseSchema>;

/** Telemetry uploaded by agents over authenticated HTTPS. */
export const telemetryDiskSchema = z.object({
  mount: z.string().min(1).max(32),
  totalBytes: z.number().int().nonnegative(),
  freeBytes: z.number().int().nonnegative(),
});
export type TelemetryDisk = z.infer<typeof telemetryDiskSchema>;

export const telemetryMetricSchema = z.object({
  ts: z.string().min(1),
  cpuPercent: z.number().min(0).max(100),
  memoryTotalBytes: z.number().int().nonnegative(),
  memoryAvailableBytes: z.number().int().nonnegative(),
  disks: z.array(telemetryDiskSchema).max(64),
});
export type TelemetryMetric = z.infer<typeof telemetryMetricSchema>;

export const telemetryEventSchema = z.object({
  ts: z.string().min(1),
  channel: z.string().min(1).max(160),
  provider: z.string().min(1).max(200),
  eventId: z.number().int().min(0).max(65535),
  level: z.number().int().min(0).max(5),
  recordId: z.number().int().nonnegative(),
  message: z.string().max(1000).optional(),
});
export type TelemetryEvent = z.infer<typeof telemetryEventSchema>;

export const telemetryDiskRollupSchema = z.object({
  mount: z.string().min(1).max(32),
  totalBytes: z.number().int().nonnegative(),
  freeBytesMin: z.number().int().nonnegative(),
});
export type TelemetryDiskRollup = z.infer<typeof telemetryDiskRollupSchema>;

export const telemetryRollupSchema = z.object({
  bucketStart: z.string().min(1),
  samples: z.number().int().positive(),
  cpuAvg: z.number().min(0).max(100),
  cpuMin: z.number().min(0).max(100),
  cpuMax: z.number().min(0).max(100),
  memoryUsedAvgPercent: z.number().min(0).max(100),
  memoryUsedMaxPercent: z.number().min(0).max(100),
  disks: z.array(telemetryDiskRollupSchema).max(64),
});
export type TelemetryRollup = z.infer<typeof telemetryRollupSchema>;

export const telemetryEvidenceSchema = z.object({
  metrics: z.array(telemetryMetricSchema).max(30),
  events: z.array(telemetryEventSchema).max(20),
});
export type TelemetryEvidence = z.infer<typeof telemetryEvidenceSchema>;

/** A local alert state transition produced by an edge-evaluating agent. */
export const telemetryTransitionSchema = z.object({
  ts: z.string().min(1),
  ruleKey: z.string().min(1).max(128),
  status: z.enum(["open", "resolved"]),
  detail: z.string().max(2000),
  evidence: telemetryEvidenceSchema.optional(),
});
export type TelemetryTransition = z.infer<typeof telemetryTransitionSchema>;

export const telemetryRequestSchema = z.object({
  metrics: z.array(telemetryMetricSchema).max(180).default([]),
  events: z.array(telemetryEventSchema).max(500).default([]),
  rollups: z.array(telemetryRollupSchema).max(24).default([]),
  transitions: z.array(telemetryTransitionSchema).max(64).default([]),
  // Primary LAN IPv4 reported by agents that support it (v0.6.0+).
  lanIp: z.string().max(64).optional(),
  // Present from agents that evaluate metric thresholds locally (v0.4.0+).
  policyRevision: z.number().int().positive().optional(),
});
export type TelemetryRequest = z.infer<typeof telemetryRequestSchema>;

export const runCommandInputSchema = z.object({
  deviceId: z.string().min(1),
  /** Optional operator-facing label (saved/built-in script name) for approval records. */
  scriptName: z.string().trim().max(120).optional(),
  script: z
    .string()
    .min(1)
    .refine((value) => new TextEncoder().encode(value).length <= MAX_SCRIPT_BYTES, {
      message: `Script exceeds ${MAX_SCRIPT_BYTES} bytes`,
    }),
  engine: scriptEngineSchema.default("auto"),
  timeoutSeconds: z.number().int().min(1).max(MAX_TIMEOUT_SECONDS).default(DEFAULT_TIMEOUT_SECONDS),
});
export type RunCommandInput = z.infer<typeof runCommandInputSchema>;

export const DEVICE_AUTH_HEADER = "authorization";
export const REALTIME_TICKET_TTL_SECONDS = 300;
export const TERMINAL_TICKET_TTL_SECONDS = 300;
