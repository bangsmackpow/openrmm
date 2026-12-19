import { env, waitUntil } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { isAdminRole, requireAdmin, requireMember, requirePermission, writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import { getSoftwareDefinition } from "#/server/software/catalog";
import { invalidateThirdPartyAdvisoryCache, runThirdPartyTick } from "#/server/vulnerabilities/nvd";
import {
  PATCH_ACTIVE_STATUSES,
  PATCH_MAX_TARGETS,
  parseJsonArray,
  type PatchStatusRow,
  type StoredPatchUpdate,
} from "#/server/patches/shared";
import { parseVulnerabilityKbArticles, selectUpdatesForFindingKbs } from "#/lib/vulnerabilities";
import { loadVulnerabilitiesPageData } from "#/server/vulnerabilities/page-data";
import { runVulnerabilityTick } from "#/server/vulnerabilities/assess";

export type {
  DeviceVulnerabilitySummaryView,
  VulnerabilityCatalogStatus,
  VulnerabilityFindingView,
  VulnerabilitiesPageData,
  VulnerabilitiesSummary,
} from "#/lib/vulnerabilities";

const querySchema = z.object({
  search: z.string().trim().max(200).optional().or(z.literal("")),
  severity: z.string().trim().max(40).optional().or(z.literal("")),
  deviceId: z.string().trim().max(120).optional().or(z.literal("")),
  findingType: z.enum(["all", "os", "application"]).default("all"),
  status: z.enum(["open", "resolved", "all"]).default("open"),
  page: z.coerce.number().int().min(0).max(100_000).optional(),
});

function parseQuery(data: unknown) {
  const parsed = querySchema.parse(data ?? {});
  return {
    search: parsed.search ?? "",
    severity: parsed.severity ?? "",
    deviceId: parsed.deviceId ?? "",
    findingType: parsed.findingType,
    status: parsed.status,
    page: parsed.page ?? 0,
  };
}

function queueThirdPartySync(force: boolean): void {
  try {
    waitUntil(
      // One product per request keeps the background NVD fetch comfortably
      // inside HTTP request lifetimes; the hourly cron advances stale products
      // automatically. Admin/lazy triggers use the cache unless stale.
      runThirdPartyTick(env, { force, maxProducts: 1 })
        .then((result) => {
          console.log(
            "third-party vulnerability sync",
            JSON.stringify({
              products: result.products,
              evaluatedDevices: result.evaluatedDevices,
              findingsWritten: result.findingsWritten,
              resolved: result.resolved,
              errors: result.errors,
            }),
          );
        })
        .catch((error) => {
          console.error("third-party vulnerability sync failed", error);
        }),
    );
  } catch (error) {
    console.warn("could not queue third-party vulnerability sync", error);
  }
}

async function ensureCatalogInitialized(): Promise<void> {
  try {
    const existing = await env.DB.prepare(
      "SELECT scope FROM vuln_sync_state WHERE scope LIKE 'release:%' LIMIT 1",
    ).first<{ scope: string }>();
    if (!existing) await runVulnerabilityTick(env, { force: false });
    // Cheap when every third-party product is fresh: runThirdPartyTick returns
    // cached without network work. Otherwise this advances one stale product in
    // the background; the hourly cron drains any remaining products.
    queueThirdPartySync(false);
  } catch (error) {
    console.warn("vulnerabilities: initial catalog sync failed", error);
  }
}

export const getVulnerabilitiesPageFn = createServerFn({ method: "GET" })
  .validator((data: unknown) => parseQuery(data))
  .handler(async ({ data }) => {
    const ctx = await requireMember();
    await ensureCatalogInitialized();
    return loadVulnerabilitiesPageData(ctx.tenant.id, data, isAdminRole(ctx.role));
  });

export const syncVulnerabilityCatalogFn = createServerFn({ method: "POST" }).handler(async () => {
  const ctx = await requireAdmin();
  const result = await runVulnerabilityTick(env, { force: true });
  try {
    await invalidateThirdPartyAdvisoryCache(env);
  } catch (error) {
    console.warn("vulnerabilities: failed to invalidate third-party cache", error);
  }
  queueThirdPartySync(false);
  await writeAudit({
    tenantId: ctx.tenant.id,
    actorUserId: ctx.user.id,
    action: "vulnerability.catalog_synced",
    targetType: "vulnerability_catalog",
    targetId: result.releaseNumber ?? "unknown",
    metadata: {
      releaseNumber: result.releaseNumber,
      advisoryCount: result.advisoryCount,
      products: result.products,
      errors: result.errors,
      evaluatedDevices: result.evaluatedDevices,
      findingsWritten: result.findingsWritten,
      thirdPartySyncQueued: true,
    },
  });
  const page = await loadVulnerabilitiesPageData(
    ctx.tenant.id,
    { search: "", severity: "", deviceId: "", findingType: "all", status: "open", page: 0 },
    isAdminRole(ctx.role),
  );
  return { page, result, thirdPartySyncQueued: true };
});

interface FindingWorkflowRow {
  id: string;
  device_id: string;
  device_name: string | null;
  cve_number: string;
  finding_type: string;
  product_key: string;
  app_id: string | null;
  installed_version: string | null;
  status: string;
  workflow_status: string;
  workflow_note: string | null;
  patch_operation_id: string | null;
  remediation_ref: string | null;
  kb_articles_json: string;
}

const workflowSchema = z.object({
  findingId: z.string().min(1),
  action: z.enum(["acknowledge", "accept_risk", "reopen"]),
  note: z.string().trim().max(500).optional(),
});

export const updateFindingWorkflowFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => workflowSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requirePermission("vulnerabilities");
    if (data.action === "accept_risk" && !isAdminRole(ctx.role)) {
      throw new Error("Administrator permission is required to accept a vulnerability risk.");
    }
    const row = await env.DB.prepare(
      `SELECT v.id, v.device_id, d.name AS device_name, v.cve_number, v.finding_type, v.product_key,
              v.app_id, v.installed_version, v.status, v.workflow_status, v.workflow_note,
              v.patch_operation_id, v.remediation_ref, v.kb_articles_json
         FROM device_vulnerabilities v
         LEFT JOIN devices d ON d.id = v.device_id AND d.tenant_id = v.tenant_id
        WHERE v.id = ? AND v.tenant_id = ?`,
    )
      .bind(data.findingId, ctx.tenant.id)
      .first<FindingWorkflowRow>();
    if (!row) throw new Error("Vulnerability finding not found in this workspace.");
    if (row.status === "resolved") throw new Error("This finding is already resolved.");

    const note = data.note?.trim() ?? "";
    if (data.action === "accept_risk" && note.length < 3) {
      throw new Error("Add a short note explaining why this vulnerability risk is accepted.");
    }
    const now = isoNow();
    const nextStatus = data.action === "acknowledge" ? "acknowledged" : data.action === "accept_risk" ? "accepted_risk" : "open";
    const nextNote =
      data.action === "reopen" ? (note.length > 0 ? note : null) : note.length > 0 ? note : row.workflow_note;
    const nextPatchOperationId = data.action === "reopen" ? null : row.patch_operation_id;
    const nextRemediationRef = data.action === "reopen" ? null : row.remediation_ref;

    await env.DB.prepare(
      `UPDATE device_vulnerabilities
          SET workflow_status = ?, workflow_note = ?, workflow_updated_by = ?, workflow_updated_at = ?,
              patch_operation_id = ?, remediation_ref = ?, updated_at = ?
        WHERE id = ? AND tenant_id = ?`,
    )
      .bind(
        nextStatus,
        nextNote,
        ctx.user.id,
        now,
        nextPatchOperationId,
        nextRemediationRef,
        now,
        row.id,
        ctx.tenant.id,
      )
      .run();

    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "vulnerability.workflow_updated",
      targetType: "device_vulnerability",
      targetId: row.id,
      metadata: {
        deviceId: row.device_id,
        deviceName: row.device_name,
        cveNumber: row.cve_number,
        action: data.action,
        previousWorkflowStatus: row.workflow_status,
        workflowStatus: nextStatus,
        note: nextNote,
      },
    });

    return {
      findingId: row.id,
      workflowStatus: nextStatus,
      workflowNote: nextNote,
      workflowUpdatedAt: now,
      patchOperationId: nextPatchOperationId,
      remediationRef: nextRemediationRef,
    };
  });

const remediateSchema = z.object({
  findingId: z.string().min(1),
  rebootMode: z.enum(["never", "if_required"]).default("never"),
});

const ACTIVE_PATCH_STATUS_SQL = PATCH_ACTIVE_STATUSES.map((status) => `'${status}'`).join(", ");

export const remediateFindingFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => remediateSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requirePermission("vulnerabilities");
    const row = await env.DB.prepare(
      `SELECT v.id, v.device_id, d.name AS device_name, v.cve_number, v.finding_type, v.product_key,
              v.app_id, v.installed_version, v.status, v.workflow_status, v.workflow_note,
              v.patch_operation_id, v.remediation_ref, v.kb_articles_json
         FROM device_vulnerabilities v
         LEFT JOIN devices d ON d.id = v.device_id AND d.tenant_id = v.tenant_id
        WHERE v.id = ? AND v.tenant_id = ?`,
    )
      .bind(data.findingId, ctx.tenant.id)
      .first<FindingWorkflowRow>();
    if (!row) throw new Error("Vulnerability finding not found in this workspace.");
    if (row.status !== "open") throw new Error("This finding is already resolved.");
    if (row.workflow_status === "accepted_risk") {
      throw new Error("This finding is marked accepted risk. Reopen it before requesting remediation.");
    }

    const now = isoNow();

    // Application findings remediate through the managed software catalog: one
    // desired-state row retargets the app to the latest release and the normal
    // software pipeline pushes/installs it; the next inventory scan resolves it.
    if (row.finding_type === "application") {
      const appId = row.app_id?.trim();
      if (!appId) throw new Error("This application finding is not linked to a managed catalog app.");
      const definition = getSoftwareDefinition(appId);
      if (!definition) {
        throw new Error(`The affected application (${appId}) is not in the managed software catalog.`);
      }
      const release = await env.DB.prepare("SELECT version FROM software_releases WHERE app_id = ?")
        .bind(definition.id)
        .first<{ version: string }>();
      if (!release) {
        throw new Error(
          `No catalog release is available for ${definition.name} yet. Refresh software versions and try again.`,
        );
      }
      const device = await env.DB.prepare("SELECT id FROM devices WHERE id = ? AND tenant_id = ?")
        .bind(row.device_id, ctx.tenant.id)
        .first<{ id: string }>();
      if (!device) throw new Error("Device not found in this workspace.");
      await env.DB.prepare(
        `INSERT INTO device_software
           (tenant_id, device_id, app_id, target_version, installed_version, status, progress, message, source,
            rollout_delay_hours, rollout_not_before_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', NULL, NULL, 'manual', 0, NULL, ?, ?)
         ON CONFLICT(device_id, app_id) DO UPDATE SET
           target_version = excluded.target_version,
           status = 'pending',
           progress = NULL,
           message = NULL,
           rollout_delay_hours = 0,
           rollout_not_before_at = NULL,
           updated_at = excluded.updated_at`,
      )
        .bind(
          ctx.tenant.id,
          row.device_id,
          definition.id,
          release.version,
          row.installed_version ?? null,
          now,
          now,
        )
        .run();
      try {
        await gatewayStub(env).refreshAllSoftware();
      } catch (error) {
        console.warn("vulnerability remediation: failed to push software state", error);
      }
      const remediationRef = `${definition.id}@${release.version}`;
      await env.DB.prepare(
        `UPDATE device_vulnerabilities
            SET workflow_status = 'remediating', remediation_ref = ?, patch_operation_id = NULL,
                workflow_updated_by = ?, workflow_updated_at = ?, updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status = 'open'`,
      )
        .bind(remediationRef, ctx.user.id, now, now, row.id, ctx.tenant.id)
        .run();
      await writeAudit({
        tenantId: ctx.tenant.id,
        actorUserId: ctx.user.id,
        action: "vulnerability.remediation_requested",
        targetType: "software",
        targetId: definition.id,
        metadata: {
          findingId: row.id,
          findingType: "application",
          deviceId: row.device_id,
          deviceName: row.device_name,
          cveNumber: row.cve_number,
          appId: definition.id,
          appName: definition.name,
          installedVersion: row.installed_version,
          targetVersion: release.version,
          remediationRef,
        },
      });
      return {
        findingId: row.id,
        operationId: null as string | null,
        updateCount: 0,
        workflowStatus: "remediating",
        remediationType: "application_update",
        appId: definition.id,
        targetVersion: release.version,
      };
    }

    let onlineIds: string[] = [];
    try {
      onlineIds = await gatewayStub(env).getOnlineDeviceIds();
    } catch {
      onlineIds = [];
    }
    if (!onlineIds.includes(row.device_id)) {
      throw new Error("Device is offline; remediation requires a live agent connection.");
    }

    const statusRow = await env.DB.prepare(
      "SELECT * FROM device_patch_status WHERE device_id = ? AND tenant_id = ?",
    )
      .bind(row.device_id, ctx.tenant.id)
      .first<PatchStatusRow>();
    if (!statusRow || statusRow.state !== "ok") {
      throw new Error("No successful Windows Update scan is available for this device. Run Scan now first.");
    }

    const kbArticles = parseVulnerabilityKbArticles(row.kb_articles_json);
    const kbLabels = kbArticles
      .map((article) => article.articleName)
      .filter((name): name is string => Boolean(name && name.trim()));
    if (kbLabels.length === 0) {
      throw new Error("This finding does not list a remediation KB article.");
    }
    const missing = parseJsonArray<StoredPatchUpdate>(statusRow.missing_json);
    const matched = selectUpdatesForFindingKbs(missing, kbArticles);
    if (matched.length === 0) {
      throw new Error(
        `No matching missing Windows update was found for ${kbLabels.join(", ")} in the latest patch scan. Run Scan now and try again.`,
      );
    }
    if (matched.length > PATCH_MAX_TARGETS) {
      throw new Error(`This remediation needs more than ${PATCH_MAX_TARGETS} updates; install them from Patches instead.`);
    }

    const active = await env.DB.prepare(
      `SELECT id FROM patch_operations
        WHERE tenant_id = ? AND device_id = ? AND status IN (${ACTIVE_PATCH_STATUS_SQL})
        LIMIT 1`,
    )
      .bind(ctx.tenant.id, row.device_id)
      .first<{ id: string }>();
    if (active) {
      throw new Error("This device already has a scheduled or running patch operation. Wait for it to finish or cancel it first.");
    }

    const operationId = `pat_${randomUUID()}`;
    await env.DB.prepare(
      `INSERT INTO patch_operations
         (id, tenant_id, device_id, requested_by, action, status, scheduled_for, reboot_mode, targets_json,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, 'install', 'queued', NULL, ?, ?, ?, ?)`,
    )
      .bind(
        operationId,
        ctx.tenant.id,
        row.device_id,
        ctx.user.id,
        data.rebootMode,
        JSON.stringify(matched),
        now,
        now,
      )
      .run();

    const dispatchResult = await gatewayStub(env).dispatchPatchOperation(ctx.tenant.id, operationId);
    if (!dispatchResult.delivered) {
      const reason = dispatchResult.reason ?? "Device went offline before the remediation could be sent.";
      const failedAt = isoNow();
      await env.DB.prepare(
        `UPDATE patch_operations
            SET status = 'failed', error = ?, completed_at = ?, updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status = 'queued'`,
      )
        .bind(reason, failedAt, failedAt, operationId, ctx.tenant.id)
        .run();
      throw new Error(reason);
    }

    await env.DB.prepare(
      `UPDATE device_vulnerabilities
          SET workflow_status = 'remediating', patch_operation_id = ?, workflow_updated_by = ?,
              workflow_updated_at = ?, updated_at = ?
        WHERE id = ? AND tenant_id = ? AND status = 'open'`,
    )
      .bind(operationId, ctx.user.id, now, now, row.id, ctx.tenant.id)
      .run();

    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "vulnerability.remediation_requested",
      targetType: "patch_operation",
      targetId: operationId,
      metadata: {
        findingId: row.id,
        deviceId: row.device_id,
        deviceName: row.device_name,
        cveNumber: row.cve_number,
        kbArticles: kbLabels,
        updateCount: matched.length,
        updateIds: matched.map((update) => update.updateId),
        rebootMode: data.rebootMode,
      },
    });
    try {
      await gatewayStub(env).broadcastPatchOperation(ctx.tenant.id, row.device_id, operationId);
    } catch {
      // Best-effort dashboard refresh.
    }
    return {
      findingId: row.id,
      operationId,
      updateCount: matched.length,
      workflowStatus: "remediating",
      remediationType: "windows_update",
      appId: null,
      targetVersion: null,
    };
  });
