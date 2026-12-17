export * from "./auth-schema";

import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * Application tables. Every row carries tenant_id, which is the Better Auth
 * organization id. App timestamps are ISO-8601 UTC strings so they can be
 * read/written identically from Drizzle and the Durable Object.
 */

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
  },
  (table) => [
    uniqueIndex("enrollment_tokens_token_hash_uq").on(table.tokenHash),
    index("enrollment_tokens_tenant_idx").on(table.tenantId),
  ],
);

export const devices = sqliteTable(
  "devices",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    hostname: text("hostname").notNull(),
    os: text("os").notNull(),
    osVersion: text("os_version"),
    arch: text("arch").notNull(),
    agentVersion: text("agent_version").notNull(),
    protocolVersion: integer("protocol_version"),
    capabilities: text("capabilities").notNull().default("{}"),
    secretHash: text("secret_hash").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    lastSeenAt: text("last_seen_at"),
  },
  (table) => [index("devices_tenant_idx").on(table.tenantId)],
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
    output: text("output"),
    error: text("error"),
    engineUsed: text("engine_used"),
    createdBy: text("created_by"),
    createdAt: text("created_at").notNull(),
    dispatchedAt: text("dispatched_at"),
    ackedAt: text("acked_at"),
    startedAt: text("started_at"),
    completedAt: text("completed_at"),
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
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.deviceId, table.appId] }),
    index("device_software_tenant_idx").on(table.tenantId),
    index("device_software_device_idx").on(table.deviceId),
  ],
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
