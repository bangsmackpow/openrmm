export * from "./auth-schema";

import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * Application tables. Every row carries tenant_id, which is the Better Auth
 * organization id. App timestamps are ISO-8601 UTC strings so they can be
 * read/written identically from Drizzle and the Durable Object.
 */

/**
 * Workspace-scoped security and notification settings. Absent rows fall back
 * to conservative defaults in server/settings.ts.
 */
export const tenantSettings = sqliteTable("tenant_settings", {
  tenantId: text("tenant_id").primaryKey(),
  alertEmailTo: text("alert_email_to"),
  alertMinSeverity: text("alert_min_severity").notNull().default("info"),
  notifySecurityAlerts: integer("notify_security_alerts").notNull().default(1),
  requireTwoFactor: integer("require_two_factor").notNull().default(0),
  requireUninstallApproval: integer("require_uninstall_approval").notNull().default(0),
  requireScriptApproval: integer("require_script_approval").notNull().default(0),
  requireTerminalApproval: integer("require_terminal_approval").notNull().default(0),
  requireRemoteAccessApproval: integer("require_remote_access_approval").notNull().default(0),
  requireFileTransferApproval: integer("require_file_transfer_approval").notNull().default(0),
  allowTechnicianScripts: integer("allow_technician_scripts").notNull().default(1),
  allowTechnicianTerminal: integer("allow_technician_terminal").notNull().default(1),
  allowTechnicianRemoteAccess: integer("allow_technician_remote_access").notNull().default(1),
  allowTechnicianFileTransfer: integer("allow_technician_file_transfer").notNull().default(1),
  allowTechnicianSoftware: integer("allow_technician_software").notNull().default(1),
  allowTechnicianPatches: integer("allow_technician_patches").notNull().default(1),
  allowTechnicianVulnerabilities: integer("allow_technician_vulnerabilities").notNull().default(1),
  allowTechnicianDevices: integer("allow_technician_devices").notNull().default(1),
  patchDeadlineDays: integer("patch_deadline_days").notNull().default(14),
  vulnerabilitySlaDays: integer("vulnerability_sla_days").notNull().default(7),
  updatedBy: text("updated_by"),
  updatedAt: text("updated_at").notNull(),
});

/**
 * Two-person approval requests for high-risk operations (currently software
 * uninstalls). Payloads are executed only after a different admin approves.
 */
export const approvalRequests = sqliteTable(
  "approval_requests",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    deviceId: text("device_id").notNull(),
    action: text("action").notNull(),
    payloadJson: text("payload_json").notNull(),
    reason: text("reason"),
    requestedBy: text("requested_by").notNull(),
    status: text("status").notNull().default("pending"),
    decidedBy: text("decided_by"),
    decidedAt: text("decided_at"),
    decisionNote: text("decision_note"),
    executedAt: text("executed_at"),
    resultJson: text("result_json"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("approval_requests_tenant_status_idx").on(table.tenantId, table.status),
    index("approval_requests_tenant_created_idx").on(table.tenantId, table.createdAt),
  ],
);

/**
 * Workspace report delivery subscriptions. The minute cron checks due
 * schedules (UTC) and emails generated CSV reports as attachments.
 */
export const reportSchedules = sqliteTable(
  "report_schedules",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    /** "all" (all four CSVs) or a ReportType value. */
    reportType: text("report_type").notNull().default("all"),
    /** "daily" or "weekly". */
    frequency: text("frequency").notNull().default("weekly"),
    /** UTC weekday for weekly schedules: 0 = Sunday .. 6 = Saturday. */
    weekday: integer("weekday").notNull().default(1),
    hourUtc: integer("hour_utc").notNull().default(6),
    minuteUtc: integer("minute_utc").notNull().default(0),
    /** Optional normalized recipient list; null means workspace alert recipients. */
    recipientEmails: text("recipient_emails"),
    enabled: integer("enabled").notNull().default(1),
    lastAttemptAt: text("last_attempt_at"),
    lastRunAt: text("last_run_at"),
    lastStatus: text("last_status"),
    lastError: text("last_error"),
    createdBy: text("created_by"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("report_schedules_tenant_idx").on(table.tenantId),
    uniqueIndex("report_schedules_tenant_name_uq").on(table.tenantId, table.name),
  ],
);

/**
 * Latest heartbeat for each background Worker tick, surfaced by operational
 * observability and restore-drill checks.
 */
export const systemTicks = sqliteTable("system_ticks", {
  tickName: text("tick_name").primaryKey(),
  lastStartedAt: text("last_started_at").notNull(),
  lastFinishedAt: text("last_finished_at"),
  lastStatus: text("last_status").notNull().default("running"),
  lastDurationMs: integer("last_duration_ms"),
  lastSummaryJson: text("last_summary_json"),
  lastError: text("last_error"),
  updatedAt: text("updated_at").notNull(),
});

export const enrollmentTokens = sqliteTable(
  "enrollment_tokens",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    tokenHash: text("token_hash").notNull(),
    label: text("label"),
    createdBy: text("created_by").notNull(),
    createdAt: text("created_at").notNull(),
    expiresAt: text("expires_at").notNull(),
    usedAt: text("used_at"),
    usedByDeviceId: text("used_by_device_id"),
    /** 1 = single-use (default); 0 = unlimited reusable; >1 = limited reusable. */
    maxUses: integer("max_uses").notNull().default(1),
    useCount: integer("use_count").notNull().default(0),
    revokedAt: text("revoked_at"),
  },
  (table) => [
    uniqueIndex("enrollment_tokens_token_hash_uq").on(table.tokenHash),
    index("enrollment_tokens_tenant_idx").on(table.tenantId),
  ],
);

/** Workspace-scoped site/location used to organize devices and target policies. */
export const sites = sqliteTable(
  "sites",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    createdBy: text("created_by"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("sites_tenant_name_uq").on(table.tenantId, table.name),
    index("sites_tenant_idx").on(table.tenantId),
  ],
);

export const devices = sqliteTable(
  "devices",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    siteId: text("site_id"),
    name: text("name").notNull(),
    hostname: text("hostname").notNull(),
    os: text("os").notNull(),
    osVersion: text("os_version"),
    arch: text("arch").notNull(),
    agentVersion: text("agent_version").notNull(),
    protocolVersion: integer("protocol_version"),
    capabilities: text("capabilities").notNull().default("{}"),
    secretHash: text("secret_hash").notNull(),
    lanIp: text("lan_ip"),
    wanIp: text("wan_ip"),
    wanIpUpdatedAt: text("wan_ip_updated_at"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    lastSeenAt: text("last_seen_at"),
    agentUpdateStatus: text("agent_update_status"),
    agentUpdateLatestVersion: text("agent_update_latest_version"),
    agentUpdateMessage: text("agent_update_message"),
    agentUpdateCheckedAt: text("agent_update_checked_at"),
  },
  (table) => [
    index("devices_tenant_idx").on(table.tenantId),
    index("devices_tenant_site_idx").on(table.tenantId, table.siteId),
  ],
);

/** Free-form operator notes per device (AES-GCM sealed with DATA_ENCRYPTION_KEY). */
export const deviceNotes = sqliteTable(
  "device_notes",
  {
    deviceId: text("device_id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    notes: text("notes").notNull(),
    updatedBy: text("updated_by"),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("device_notes_tenant_idx").on(table.tenantId)],
);

/**
 * Custom device groups: static (explicit membership table) or smart (rule
 * evaluator). Predefined OS groups are code-defined and not stored here.
 */
export const deviceGroups = sqliteTable(
  "device_groups",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    kind: text("kind").notNull().default("static"),
    rulesJson: text("rules_json"),
    createdBy: text("created_by"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("device_groups_tenant_name_uq").on(table.tenantId, table.name),
    index("device_groups_tenant_idx").on(table.tenantId),
  ],
);

export const deviceGroupMemberships = sqliteTable(
  "device_group_memberships",
  {
    groupId: text("group_id").notNull(),
    deviceId: text("device_id").notNull(),
    tenantId: text("tenant_id").notNull(),
    addedBy: text("added_by"),
    addedAt: text("added_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.groupId, table.deviceId] }),
    index("device_group_memberships_tenant_idx").on(table.tenantId),
    index("device_group_memberships_device_idx").on(table.deviceId),
  ],
);

export const jobs = sqliteTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    deviceId: text("device_id").notNull(),
    kind: text("kind").notNull().default("command"),
    engine: text("engine").notNull().default("auto"),
    script: text("script").notNull(),
    timeoutSeconds: integer("timeout_seconds").notNull().default(120),
    status: text("status").notNull().default("queued"),
    exitCode: integer("exit_code"),
    // Preview of command output (bounded). Full output lives in R2 when
    // output_r2_key is set; see server/gateway/do.ts handleExit.
    output: text("output"),
    outputR2Key: text("output_r2_key"),
    error: text("error"),
    engineUsed: text("engine_used"),
    createdBy: text("created_by"),
    createdAt: text("created_at").notNull(),
    dispatchedAt: text("dispatched_at"),
    ackedAt: text("acked_at"),
    startedAt: text("started_at"),
    completedAt: text("completed_at"),
    cancelRequestedAt: text("cancel_requested_at"),
    durationMs: integer("duration_ms"),
  },
  (table) => [
    index("jobs_tenant_created_idx").on(table.tenantId, table.createdAt),
    index("jobs_device_created_idx").on(table.deviceId, table.createdAt),
  ],
);

/** Latest known release for each built-in software catalog app. */
export const softwareReleases = sqliteTable("software_releases", {
  appId: text("app_id").primaryKey(),
  version: text("version").notNull(),
  downloadUrl: text("download_url").notNull(),
  sha256: text("sha256"),
  updatedAt: text("updated_at").notNull(),
});

/**
 * Tenant-managed software packages uploaded as MSI/EXE installers. Their id
 * doubles as the catalog app id used by software_releases, device_software,
 * and software_policies; uploaded versions publish into software_releases.
 */
export const softwarePackages = sqliteTable(
  "software_packages",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    publisher: text("publisher"),
    description: text("description"),
    /** Case-insensitive substring matched against registry DisplayName. */
    detectionName: text("detection_name").notNull(),
    /** Optional Authenticode signer subject substring required for installs/updates. */
    signerContains: text("signer_contains"),
    createdBy: text("created_by"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("software_packages_tenant_idx").on(table.tenantId)],
);

/** Immutable uploaded installer versions for a tenant software package. */
export const softwarePackageVersions = sqliteTable(
  "software_package_versions",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    packageId: text("package_id").notNull(),
    version: text("version").notNull(),
    installerType: text("installer_type").notNull(),
    installArgs: text("install_args").notNull().default(""),
    sha256: text("sha256").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    originalFileName: text("original_file_name").notNull(),
    r2Key: text("r2_key").notNull(),
    detectedFramework: text("detected_framework"),
    suggestedArgs: text("suggested_args"),
    createdBy: text("created_by"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("software_package_versions_package_version_uq").on(table.packageId, table.version),
    uniqueIndex("software_package_versions_r2_key_uq").on(table.r2Key),
    index("software_package_versions_tenant_idx").on(table.tenantId),
    index("software_package_versions_package_idx").on(table.packageId),
  ],
);

/**
 * Desired and observed software state per device. Row existence means the app
 * is desired (deployed) on that device; target_version follows the catalog's
 * latest release so updates flow through the same reconciler.
 */
export const deviceSoftware = sqliteTable(
  "device_software",
  {
    tenantId: text("tenant_id").notNull(),
    deviceId: text("device_id").notNull(),
    appId: text("app_id").notNull(),
    targetVersion: text("target_version").notNull(),
    installedVersion: text("installed_version"),
    status: text("status").notNull().default("pending"),
    progress: integer("progress"),
    message: text("message"),
    /** Why this desired-state row exists: manual deploy, software policy, or auto-install. */
    source: text("source").notNull().default("manual"),
    /** Hours a new release waits after catalog discovery before this row may update (0 = immediate). */
    rolloutDelayHours: integer("rollout_delay_hours").notNull().default(0),
    /** Earliest time this row's staged rollout becomes eligible (null = no pending gate). */
    rolloutNotBeforeAt: text("rollout_not_before_at"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.deviceId, table.appId] }),
    index("device_software_tenant_idx").on(table.tenantId),
    index("device_software_device_idx").on(table.deviceId),
  ],
);

/**
 * Persistent software deployment rules. Policy-sourced device_software rows are
 * reconciled whenever targeting data (sites, groups, devices) changes.
 */
export const softwarePolicies = sqliteTable(
  "software_policies",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    appId: text("app_id").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id"),
    enabled: integer("enabled").notNull().default(1),
    /** Staged-rollout delay after a catalog release is published; devices matching multiple policies use the shortest delay. */
    rolloutDelayHours: integer("rollout_delay_hours").notNull().default(0),
    createdBy: text("created_by"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("software_policies_tenant_idx").on(table.tenantId)],
);

/**
 * Legacy raw metric table. No longer written by the Worker; kept until a
 * separate migration can drop it after the edge-telemetry deploy is verified
 * (dropping it earlier would break the previously deployed Worker).
 */
export const metricSamples = sqliteTable(
  "metric_samples",
  {
    tenantId: text("tenant_id").notNull(),
    deviceId: text("device_id").notNull(),
    ts: text("ts").notNull(),
    cpuPercent: real("cpu_percent").notNull(),
    memoryTotalBytes: integer("memory_total_bytes").notNull(),
    memoryAvailableBytes: integer("memory_available_bytes").notNull(),
    disksJson: text("disks_json").default("[]").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.deviceId, table.ts] })],
);

/**
 * Latest health sample per device (one row per device, overwritten by the
 * agent's heartbeat/rollup uploads). Monitoring reads this instead of scanning
 * raw metric history.
 */
export const deviceHealth = sqliteTable("device_health", {
  deviceId: text("device_id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  ts: text("ts").notNull(),
  cpuPercent: real("cpu_percent").notNull(),
  memoryTotalBytes: integer("memory_total_bytes").notNull(),
  memoryAvailableBytes: integer("memory_available_bytes").notNull(),
  disksJson: text("disks_json").notNull().default("[]"),
  updatedAt: text("updated_at").notNull(),
});

/** Agent-computed 5-minute health aggregates (one row per device per bucket). */
export const metricRollups = sqliteTable(
  "metric_rollups",
  {
    tenantId: text("tenant_id").notNull(),
    deviceId: text("device_id").notNull(),
    bucketStart: text("bucket_start").notNull(),
    samples: integer("samples").notNull(),
    cpuAvg: real("cpu_avg").notNull(),
    cpuMin: real("cpu_min").notNull(),
    cpuMax: real("cpu_max").notNull(),
    memoryUsedAvgPercent: real("memory_used_avg_percent").notNull(),
    memoryUsedMaxPercent: real("memory_used_max_percent").notNull(),
    disksJson: text("disks_json").notNull().default("[]"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.deviceId, table.bucketStart] })],
);

/** Server-rolled-up hourly CPU/memory aggregates retained for long-range charts (90 days). */
export const metricHourlyRollups = sqliteTable(
  "metric_hourly_rollups",
  {
    tenantId: text("tenant_id").notNull(),
    deviceId: text("device_id").notNull(),
    hourStart: text("hour_start").notNull(),
    samples: integer("samples").notNull(),
    cpuAvg: real("cpu_avg").notNull(),
    cpuMin: real("cpu_min").notNull(),
    cpuMax: real("cpu_max").notNull(),
    memoryUsedAvgPercent: real("memory_used_avg_percent").notNull(),
    memoryUsedMaxPercent: real("memory_used_max_percent").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.deviceId, table.hourStart] }),
    index("metric_hourly_rollups_tenant_hour_idx").on(table.tenantId, table.hourStart),
  ],
);

/** Per-tenant monitoring policy pushed to agents; absent rows use defaults. */
export const monitoringPolicies = sqliteTable("monitoring_policies", {
  tenantId: text("tenant_id").primaryKey(),
  policyJson: text("policy_json").notNull(),
  revision: integer("revision").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/** Tenant-configured endpoint checks (service/process/port/http/tcp) evaluated by agents. */
export const monitoringChecks = sqliteTable(
  "monitoring_checks",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    /** Null means every Windows endpoint; otherwise one specific device. */
    deviceId: text("device_id"),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    target: text("target").notNull(),
    /** Service checks: running or stopped. Empty for other kinds. */
    expected: text("expected").notNull().default(""),
    severity: text("severity").notNull().default("warning"),
    enabled: integer("enabled").notNull().default(1),
    createdBy: text("created_by"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("monitoring_checks_tenant_idx").on(table.tenantId),
    index("monitoring_checks_device_idx").on(table.deviceId),
  ],
);

/** Per-device maintenance windows during which alert emails/recovery notices are suppressed. */
export const deviceMaintenanceWindows = sqliteTable(
  "device_maintenance_windows",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    deviceId: text("device_id").notNull(),
    reason: text("reason"),
    startsAt: text("starts_at").notNull(),
    endsAt: text("ends_at").notNull(),
    createdBy: text("created_by"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("device_maintenance_tenant_device_idx").on(table.tenantId, table.deviceId, table.endsAt),
  ],
);

/** Curated major Windows events. Deduplicated by device/channel/record id. */
export const events = sqliteTable(
  "events",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    deviceId: text("device_id").notNull(),
    ts: text("ts").notNull(),
    channel: text("channel").notNull(),
    provider: text("provider").notNull(),
    eventId: integer("event_id").notNull(),
    level: integer("level").notNull(),
    recordId: integer("record_id").notNull(),
    message: text("message"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("events_device_channel_record_uq").on(table.deviceId, table.channel, table.recordId),
    index("events_tenant_ts_idx").on(table.tenantId, table.ts),
    index("events_ts_idx").on(table.ts),
  ],
);

/**
 * Current alert state per device/rule. One row per fingerprint so repeated
 * events while open do not send duplicate emails. Event/hardware alerts are
 * resolved manually in the console; metric/offline alerts resolve automatically.
 */
export const alerts = sqliteTable(
  "alerts",
  {
    fingerprint: text("fingerprint").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    deviceId: text("device_id").notNull(),
    ruleKey: text("rule_key").notNull(),
    severity: text("severity").notNull(),
    title: text("title").notNull(),
    detail: text("detail").notNull(),
    evidenceJson: text("evidence_json"),
    status: text("status").notNull().default("open"),
    openedAt: text("opened_at").notNull(),
    resolvedAt: text("resolved_at"),
    lastNotifiedAt: text("last_notified_at"),
    notifyError: text("notify_error"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("alerts_tenant_status_idx").on(table.tenantId, table.status),
    index("alerts_device_idx").on(table.deviceId),
  ],
);

/** Consecutive-sample counters for CPU/memory threshold rules. */
export const alertCounters = sqliteTable(
  "alert_counters",
  {
    tenantId: text("tenant_id").notNull(),
    deviceId: text("device_id").notNull(),
    ruleKey: text("rule_key").notNull(),
    count: integer("count").notNull().default(0),
    lastTs: text("last_ts").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.deviceId, table.ruleKey] })],
);

/** Workspace-shared scripts saved from the Scripts page. */
export const customScripts = sqliteTable(
  "custom_scripts",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    script: text("script").notNull(),
    engine: text("engine").notNull().default("auto"),
    timeoutSeconds: integer("timeout_seconds").notNull().default(120),
    createdBy: text("created_by"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("custom_scripts_tenant_name_uq").on(table.tenantId, table.name),
    index("custom_scripts_tenant_idx").on(table.tenantId),
  ],
);

/** Short-lived, on-demand remote VNC sessions requested from the portal. */
export const remoteSessions = sqliteTable(
  "remote_sessions",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    deviceId: text("device_id").notNull(),
    requestedBy: text("requested_by").notNull(),
    status: text("status").notNull().default("requested"),
    serverTokenHash: text("server_token_hash").notNull(),
    expiresAt: text("expires_at").notNull(),
    /** Pinned SHA-256 of the endpoint's ephemeral VeNCrypt TLS certificate. */
    tlsFingerprint: text("tls_fingerprint"),
    createdAt: text("created_at").notNull(),
    startedAt: text("started_at"),
    endedAt: text("ended_at"),
    endedReason: text("ended_reason"),
  },
  (table) => [index("remote_sessions_tenant_created_idx").on(table.tenantId, table.createdAt)],
);

/** Upload/download/delete operations scoped to the endpoint's fixed C:\rmm folder. */
export const deviceFileTransfers = sqliteTable(
  "device_file_transfers",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    deviceId: text("device_id").notNull(),
    /** upload (console -> endpoint), download (endpoint -> console), delete. */
    direction: text("direction").notNull(),
    fileName: text("file_name").notNull(),
    sizeBytes: integer("size_bytes").notNull().default(0),
    sha256: text("sha256"),
    r2Key: text("r2_key"),
    status: text("status").notNull().default("queued"),
    message: text("message"),
    requestedBy: text("requested_by").notNull(),
    expiresAt: text("expires_at").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    dispatchedAt: text("dispatched_at"),
    startedAt: text("started_at"),
    completedAt: text("completed_at"),
  },
  (table) => [
    index("device_file_transfers_tenant_created_idx").on(table.tenantId, table.createdAt),
    index("device_file_transfers_device_created_idx").on(table.deviceId, table.createdAt),
    index("device_file_transfers_status_idx").on(table.status),
  ],
);

/**
 * Latest Windows Update scan per device: one row per device, overwritten as
 * scans upload. Failed scans keep the previous successful inventory and only
 * set state='error' so operators can still see the last known missing list.
 */
export const devicePatchStatus = sqliteTable(
  "device_patch_status",
  {
    deviceId: text("device_id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    state: text("state").notNull().default("ok"),
    error: text("error"),
    source: text("source").notNull().default("scheduled"),
    scannedAt: text("scanned_at"),
    uploadedAt: text("uploaded_at"),
    osCaption: text("os_caption"),
    osBuild: text("os_build"),
    rebootRequired: integer("reboot_required").notNull().default(0),
    rebootScheduledAt: text("reboot_scheduled_at"),
    missingCount: integer("missing_count").notNull().default(0),
    securityCount: integer("security_count").notNull().default(0),
    criticalCount: integer("critical_count").notNull().default(0),
    driverCount: integer("driver_count").notNull().default(0),
    otherCount: integer("other_count").notNull().default(0),
    missingJson: text("missing_json").notNull().default("[]"),
    recentInstalledJson: text("recent_installed_json").notNull().default("[]"),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("device_patch_status_tenant_idx").on(table.tenantId)],
);

/** Patch install/schedule operations and their agent-reported results. */
export const patchOperations = sqliteTable(
  "patch_operations",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    deviceId: text("device_id").notNull(),
    requestedBy: text("requested_by"),
    action: text("action").notNull().default("install"),
    status: text("status").notNull().default("queued"),
    scheduledFor: text("scheduled_for"),
    rebootMode: text("reboot_mode").notNull().default("never"),
    targetsJson: text("targets_json").notNull().default("[]"),
    stage: text("stage"),
    progress: integer("progress"),
    resultsJson: text("results_json"),
    message: text("message"),
    error: text("error"),
    rebootRequired: integer("reboot_required").notNull().default(0),
    createdAt: text("created_at").notNull(),
    dispatchedAt: text("dispatched_at"),
    startedAt: text("started_at"),
    completedAt: text("completed_at"),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("patch_operations_tenant_created_idx").on(table.tenantId, table.createdAt),
    index("patch_operations_device_created_idx").on(table.deviceId, table.createdAt),
    index("patch_operations_status_scheduled_idx").on(table.status, table.scheduledFor),
  ],
);

/**
 * Automatic patch installation policies. A device uses its highest-precedence
 * matching enabled policy; eligible updates are auto-installed after the
 * deferral period measured from when the update was first seen missing.
 */
export const patchPolicies = sqliteTable(
  "patch_policies",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id"),
    enabled: integer("enabled").notNull().default(1),
    precedence: integer("precedence").notNull().default(100),
    deferralDays: integer("deferral_days").notNull().default(0),
    updateScope: text("update_scope").notNull().default("security_critical"),
    rebootMode: text("reboot_mode").notNull().default("never"),
    /** Comma-separated day numbers (0=Sunday..6=Saturday); empty means any day. */
    maintenanceDays: text("maintenance_days").notNull().default(""),
    maintenanceStartMinute: integer("maintenance_start_minute"),
    maintenanceEndMinute: integer("maintenance_end_minute"),
    maintenanceTimezone: text("maintenance_timezone").notNull().default("UTC"),
    /** Days after first seen missing before a policy update is overdue (0 = workspace setting). */
    deadlineDays: integer("deadline_days").notNull().default(0),
    createdBy: text("created_by"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("patch_policies_tenant_idx").on(table.tenantId)],
);

export const auditEvents = sqliteTable(
  "audit_events",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    actorUserId: text("actor_user_id"),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    metadataJson: text("metadata_json"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("audit_tenant_created_idx").on(table.tenantId, table.createdAt)],
);

/** Full installed-software inventory per device, refreshed from agent registry scans. */
export const deviceSoftwareInventory = sqliteTable(
  "device_software_inventory",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    deviceId: text("device_id").notNull(),
    registryScope: text("registry_scope").notNull(),
    registryKey: text("registry_key").notNull(),
    displayName: text("display_name").notNull(),
    displayVersion: text("display_version"),
    publisher: text("publisher"),
    installDate: text("install_date"),
    estimatedSizeKb: integer("estimated_size_kb"),
    installLocation: text("install_location"),
    firstSeenAt: text("first_seen_at").notNull(),
    lastSeenAt: text("last_seen_at").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("device_software_inventory_device_key_uq").on(
      table.deviceId,
      table.registryScope,
      table.registryKey,
    ),
    index("device_software_inventory_tenant_idx").on(table.tenantId),
    index("device_software_inventory_device_name_idx").on(table.deviceId, table.displayName),
  ],
);

/** Latest inventory scan state per device (one row, overwritten on each upload). */
export const deviceSoftwareScans = sqliteTable(
  "device_software_scans",
  {
    deviceId: text("device_id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    state: text("state").notNull().default("ok"),
    error: text("error"),
    source: text("source").notNull().default("scheduled"),
    scannedAt: text("scanned_at"),
    uploadedAt: text("uploaded_at"),
    itemCount: integer("item_count").notNull().default(0),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("device_software_scans_tenant_idx").on(table.tenantId)],
);

/** Requested uninstall operations and their agent-reported verification status. */
export const softwareUninstallOperations = sqliteTable(
  "software_uninstall_operations",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    deviceId: text("device_id").notNull(),
    inventoryId: text("inventory_id").notNull(),
    registryScope: text("registry_scope").notNull(),
    registryKey: text("registry_key").notNull(),
    displayName: text("display_name").notNull(),
    displayVersion: text("display_version"),
    publisher: text("publisher"),
    requestedBy: text("requested_by"),
    status: text("status").notNull().default("queued"),
    stage: text("stage"),
    message: text("message"),
    removed: integer("removed").notNull().default(0),
    rebootRequired: integer("reboot_required").notNull().default(0),
    createdAt: text("created_at").notNull(),
    dispatchedAt: text("dispatched_at"),
    startedAt: text("started_at"),
    completedAt: text("completed_at"),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("software_uninstall_ops_tenant_created_idx").on(table.tenantId, table.createdAt),
    index("software_uninstall_ops_device_created_idx").on(table.deviceId, table.createdAt),
    index("software_uninstall_ops_status_idx").on(table.status),
  ],
);

/** Microsoft Security Update Guide sync checkpoints (release advisories + per-product affected data). */
export const vulnSyncState = sqliteTable("vuln_sync_state", {
  scope: text("scope").primaryKey(),
  syncedAt: text("synced_at").notNull(),
  detailsJson: text("details_json"),
});

/** CVE advisory metadata from the latest Microsoft Security Update Guide release. */
export const vulnAdvisories = sqliteTable(
  "vuln_advisories",
  {
    releaseNumber: text("release_number").notNull(),
    cveNumber: text("cve_number").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    severity: text("severity"),
    baseScore: real("base_score"),
    impact: text("impact"),
    exploited: text("exploited"),
    publiclyDisclosed: text("publicly_disclosed"),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.releaseNumber, table.cveNumber] }),
    index("vuln_advisories_release_idx").on(table.releaseNumber),
  ],
);

/** Per-product CVE fixed builds and remediation KBs for supported Windows versions. */
export const vulnAffectedProducts = sqliteTable(
  "vuln_affected_products",
  {
    id: text("id").primaryKey(),
    releaseNumber: text("release_number").notNull(),
    productName: text("product_name").notNull(),
    cveNumber: text("cve_number").notNull(),
    architecture: text("architecture"),
    baseProductVersion: text("base_product_version"),
    severity: text("severity"),
    kbArticlesJson: text("kb_articles_json").notNull().default("[]"),
    syncedAt: text("synced_at").notNull(),
  },
  (table) => [
    index("vuln_affected_release_product_idx").on(table.releaseNumber, table.productName),
    index("vuln_affected_cve_idx").on(table.cveNumber),
  ],
);

/** Per-device assessment status (assessed / unsupported OS / missing scan / pending sync). */
export const deviceVulnerabilityStatus = sqliteTable(
  "device_vulnerability_status",
  {
    deviceId: text("device_id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    releaseNumber: text("release_number"),
    productName: text("product_name"),
    installedBuild: text("installed_build"),
    status: text("status").notNull().default("pending_sync"),
    openCount: integer("open_count").notNull().default(0),
    criticalCount: integer("critical_count").notNull().default(0),
    importantCount: integer("important_count").notNull().default(0),
    evaluatedAt: text("evaluated_at"),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("device_vulnerability_status_tenant_idx").on(table.tenantId)],
);

/** Open/resolved CVE findings per device from the latest assessment. */
export const deviceVulnerabilities = sqliteTable(
  "device_vulnerabilities",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    deviceId: text("device_id").notNull(),
    cveNumber: text("cve_number").notNull(),
    /** "os" (Microsoft Security Update Guide Windows) or "application" (third-party advisory feed). */
    findingType: text("finding_type").notNull().default("os"),
    /** Stable product scope within a finding type ("windows-os", "app:chrome", etc.). */
    productKey: text("product_key").notNull().default("windows-os"),
    title: text("title").notNull(),
    description: text("description"),
    severity: text("severity"),
    baseScore: real("base_score"),
    impact: text("impact"),
    exploited: text("exploited"),
    publiclyDisclosed: text("publicly_disclosed"),
    releaseNumber: text("release_number").notNull(),
    productName: text("product_name"),
    appId: text("app_id"),
    vendor: text("vendor"),
    installedBuild: text("installed_build"),
    fixedBuild: text("fixed_build"),
    installedVersion: text("installed_version"),
    fixedVersion: text("fixed_version"),
    kbArticlesJson: text("kb_articles_json").notNull().default("[]"),
    /** Machine status: open or resolved (auto-resolved when build reaches fixed build). */
    status: text("status").notNull().default("open"),
    /** Operator workflow: open, acknowledged, accepted_risk, remediating, resolved. */
    workflowStatus: text("workflow_status").notNull().default("open"),
    workflowUpdatedBy: text("workflow_updated_by"),
    workflowUpdatedAt: text("workflow_updated_at"),
    workflowNote: text("workflow_note"),
    patchOperationId: text("patch_operation_id"),
    /** App catalog target when a finding was remediated via software update. */
    remediationRef: text("remediation_ref"),
    detectedAt: text("detected_at").notNull(),
    resolvedAt: text("resolved_at"),
    lastEvaluatedAt: text("last_evaluated_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("device_vulnerabilities_device_finding_uq").on(
      table.deviceId,
      table.findingType,
      table.productKey,
      table.cveNumber,
    ),
    index("device_vulnerabilities_tenant_status_idx").on(table.tenantId, table.status),
    index("device_vulnerabilities_tenant_type_status_idx").on(table.tenantId, table.findingType, table.status),
    index("device_vulnerabilities_device_idx").on(table.deviceId),
    index("device_vulnerabilities_severity_idx").on(table.severity),
  ],
);

/** Latest NVD advisory metadata for supported third-party application products. */
export const thirdPartyAdvisories = sqliteTable(
  "third_party_advisories",
  {
    productKey: text("product_key").notNull(),
    cveNumber: text("cve_number").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    severity: text("severity"),
    baseScore: real("base_score"),
    publishedAt: text("published_at"),
    modifiedAt: text("modified_at"),
    advisoryUrl: text("advisory_url"),
    /** JSON: { ranges: VersionRange[], exactVersions: string[], anyVersion: boolean }. */
    rangesJson: text("ranges_json").notNull().default("{}"),
    referencesJson: text("references_json").notNull().default("[]"),
    syncedAt: text("synced_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.productKey, table.cveNumber] }),
    index("third_party_advisories_product_idx").on(table.productKey),
  ],
);

/** Per-product NVD sync checkpoints (24-hour cache). */
export const thirdPartySyncState = sqliteTable("third_party_sync_state", {
  productKey: text("product_key").primaryKey(),
  syncedAt: text("synced_at").notNull(),
  detailsJson: text("details_json"),
});
