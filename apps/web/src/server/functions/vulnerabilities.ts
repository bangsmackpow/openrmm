import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { isAdminRole, requireAdmin, requireMember, writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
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
  status: z.enum(["open", "resolved", "all"]).default("open"),
  page: z.coerce.number().int().min(0).max(100_000).optional(),
});

function parseQuery(data: unknown) {
  const parsed = querySchema.parse(data ?? {});
  return {
    search: parsed.search ?? "",
    severity: parsed.severity ?? "",
    deviceId: parsed.deviceId ?? "",
    status: parsed.status,
    page: parsed.page ?? 0,
  };
}

async function ensureCatalogInitialized(): Promise<void> {
  try {
    const existing = await env.DB.prepare(
      "SELECT scope FROM vuln_sync_state WHERE scope LIKE 'release:%' LIMIT 1",
    ).first<{ scope: string }>();
    if (existing) return;
    await runVulnerabilityTick(env, { force: false });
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
    },
  });
  const page = await loadVulnerabilitiesPageData(
    ctx.tenant.id,
    { search: "", severity: "", deviceId: "", status: "open", page: 0 },
    isAdminRole(ctx.role),
  );
  return { page, result };
});

interface FindingWorkflowRow {
  id: string;
  device_id: string;
  device_name: string | null;
  cve_number: string;
  status: string;
  workflow_status: string;
  workflow_note: string | null;
  patch_operation_id: string | null;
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
    const ctx = await requireMember();
    if (data.action === "accept_risk" && !isAdminRole(ctx.role)) {
      throw new Error("Administrator permission is required to accept a vulnerability risk.");
    }
    const row = await env.DB.prepare(
      `SELECT v.id, v.device_id, d.name AS device_name, v.cve_number, v.status, v.workflow_status,
              v.workflow_note, v.patch_operation_id, v.kb_articles_json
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

    await env.DB.prepare(
      `UPDATE device_vulnerabilities
          SET workflow_status = ?, workflow_note = ?, workflow_updated_by = ?, workflow_updated_at = ?,
              patch_operation_id = ?, updated_at = ?
        WHERE id = ? AND tenant_id = ?`,
    )
      .bind(nextStatus, nextNote, ctx.user.id, now, nextPatchOperationId, now, row.id, ctx.tenant.id)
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
    const ctx = await requireMember();
    const row = await env.DB.prepare(
      `SELECT v.id, v.device_id, d.name AS device_name, v.cve_number, v.status, v.workflow_status,
              v.workflow_note, v.patch_operation_id, v.kb_articles_json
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
    const now = isoNow();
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
    };
  });
