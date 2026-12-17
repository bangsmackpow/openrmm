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
  "succeeded",
  "failed",
  "timed_out",
  "delivery_failed",
]);
export type JobStatus = z.infer<typeof jobStatusSchema>;

export const isTerminalJobStatus = (status: JobStatus): boolean =>
  status === "succeeded" || status === "failed" || status === "timed_out" || status === "delivery_failed";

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
  installerType: z.enum(["msi", "zip"]),
  installArgs: z.string().default(""),
  detectionPattern: z.string().optional(),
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
  softwareMessageSchema,
]);
export type ServerToAgentMessage = z.infer<typeof serverToAgentMessageSchema>;

export const agentCapabilitiesSchema = z.object({
  pwshVersion: z.string().nullable().optional(),
  powershellVersion: z.string().nullable().optional(),
  osVersion: z.string().optional(),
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
  output: z.string(),
  error: z.string().optional(),
});
export type AgentAckMessage = z.infer<typeof agentAckMessageSchema>;
export type AgentOutputMessage = z.infer<typeof agentOutputMessageSchema>;
export type AgentExitMessage = z.infer<typeof agentExitMessageSchema>;

export const agentToServerMessageSchema = z.discriminatedUnion("type", [
  agentHelloMessageSchema,
  agentAckMessageSchema,
  agentOutputMessageSchema,
  agentExitMessageSchema,
  softwareStatusMessageSchema,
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

export const telemetryRequestSchema = z.object({
  metrics: z.array(telemetryMetricSchema).max(180).default([]),
  events: z.array(telemetryEventSchema).max(500).default([]),
});
export type TelemetryRequest = z.infer<typeof telemetryRequestSchema>;

export const runCommandInputSchema = z.object({
  deviceId: z.string().min(1),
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
