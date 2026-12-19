import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { isAdminRole, requireAdmin, requireMember, writeAudit, type MemberContext } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { executeSoftwareUninstall } from "#/server/software/uninstall";

export interface ApprovalRequestView {
  id: string;
  deviceId: string;
  deviceName: string;
  action: string;
  actionLabel: string;
  title: string;
  details: Record<string, string>;
  status: string;
  requestedBy: string;
  requestedByName: string;
  requestedByEmail: string;
  decisionNote: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  executedAt: string | null;
  createdAt: string;
  updatedAt: string;
  canDecide: boolean;
  canCancel: boolean;
  isOwnRequest: boolean;
}

export interface ApprovalsPageData {
  requests: ApprovalRequestView[];
  pendingCount: number;
  canAdmin: boolean;
  currentUserId: string;
  generatedAt: string;
}

interface ApprovalRow {
  id: string;
  tenant_id: string;
  device_id: string;
  device_name: string | null;
  action: string;
  payload_json: string;
  requested_by: string;
  requested_by_name: string | null;
  requested_by_email: string | null;
  status: string;
  decided_by: string | null;
  decided_by_name: string | null;
  decided_at: string | null;
  decision_note: string | null;
  executed_at: string | null;
  created_at: string;
  updated_at: string;
}

function parsePayload(json: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function textValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

async function loadApprovalsPage(ctx: Pick<MemberContext, "tenant" | "user" | "role">): Promise<ApprovalsPageData> {
  const rows = await env.DB.prepare(
    `SELECT a.id, a.tenant_id, a.device_id, d.name AS device_name, a.action, a.payload_json,
            a.requested_by, ru.name AS requested_by_name, ru.email AS requested_by_email,
            a.status, a.decided_by, du.name AS decided_by_name, a.decided_at, a.decision_note,
            a.executed_at, a.created_at, a.updated_at
       FROM approval_requests a
       LEFT JOIN devices d ON d.id = a.device_id AND d.tenant_id = a.tenant_id
       LEFT JOIN user ru ON ru.id = a.requested_by
       LEFT JOIN user du ON du.id = a.decided_by
      WHERE a.tenant_id = ?
      ORDER BY CASE a.status WHEN 'pending' THEN 0 ELSE 1 END, a.created_at DESC
      LIMIT 100`,
  )
    .bind(ctx.tenant.id)
    .all<ApprovalRow>();
  const canAdmin = isAdminRole(ctx.role);
  const requests: ApprovalRequestView[] = (rows.results ?? []).map((row) => {
    const payload = parsePayload(row.payload_json);
    const displayName = textValue(payload.displayName) || "Application";
    const version = textValue(payload.displayVersion);
    const publisher = textValue(payload.publisher);
    const title = row.action === "software_uninstall" ? `Uninstall ${displayName}${version ? ` ${version}` : ""}` : row.action;
    const details: Record<string, string> = {};
    if (displayName) details["Application"] = displayName;
    if (version) details["Version"] = version;
    if (publisher) details["Publisher"] = publisher;
    const isOwnRequest = row.requested_by === ctx.user.id;
    return {
      id: row.id,
      deviceId: row.device_id,
      deviceName: row.device_name ?? "Unknown device",
      action: row.action,
      actionLabel: row.action === "software_uninstall" ? "Software uninstall" : row.action,
      title,
      details,
      status: row.status,
      requestedBy: row.requested_by,
      requestedByName: row.requested_by_name ?? "Unknown user",
      requestedByEmail: row.requested_by_email ?? "",
      decisionNote: row.decision_note,
      decidedByName: row.decided_by_name,
      decidedAt: row.decided_at,
      executedAt: row.executed_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      canDecide: canAdmin && row.status === "pending" && !isOwnRequest,
      canCancel: row.status === "pending" && (isOwnRequest || canAdmin),
      isOwnRequest,
    };
  });
  return {
    requests,
    pendingCount: requests.filter((request) => request.status === "pending").length,
    canAdmin,
    currentUserId: ctx.user.id,
    generatedAt: isoNow(),
  };
}

export const getApprovalsPageFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireMember();
  return loadApprovalsPage(ctx);
});

const uninstallPayloadSchema = z.object({
  deviceId: z.string().min(1),
  inventoryId: z.string().min(1),
  confirmDeviceName: z.string().min(1).max(255),
});

const decisionSchema = z.object({
  approvalId: z.string().min(1),
  note: z.string().trim().max(500).optional(),
});

export const approveRequestFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => decisionSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const row = await env.DB.prepare("SELECT * FROM approval_requests WHERE id = ? AND tenant_id = ?")
      .bind(data.approvalId, ctx.tenant.id)
      .first<ApprovalRow>();
    if (!row) throw new Error("Approval request not found in this workspace.");
    if (row.status !== "pending") throw new Error("This approval request is no longer pending.");
    if (row.requested_by === ctx.user.id) {
      throw new Error("A different administrator must approve this request (two-person approval).");
    }
    const now = isoNow();
    const claimed = await env.DB.prepare(
      `UPDATE approval_requests
          SET status = 'approved', decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ?
        WHERE id = ? AND tenant_id = ? AND status = 'pending'`,
    )
      .bind(ctx.user.id, now, data.note ?? null, now, row.id, ctx.tenant.id)
      .run();
    if ((claimed.meta.changes ?? 0) === 0) {
      throw new Error("This approval request is no longer pending.");
    }

    try {
      let operationId: string | null = null;
      if (row.action === "software_uninstall") {
        const payload = uninstallPayloadSchema.parse(parsePayload(row.payload_json));
        const execution = await executeSoftwareUninstall(ctx, payload, {
          requestedBy: row.requested_by,
          approvalRequestId: row.id,
        });
        operationId = execution.operationId;
      } else {
        throw new Error(`Unsupported approval action: ${row.action}`);
      }
      const executedAt = isoNow();
      await env.DB.prepare(
        `UPDATE approval_requests
            SET status = 'executed', executed_at = ?, result_json = ?, updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status = 'approved'`,
      )
        .bind(executedAt, JSON.stringify({ operationId }), executedAt, row.id, ctx.tenant.id)
        .run();
      await writeAudit({
        tenantId: ctx.tenant.id,
        actorUserId: ctx.user.id,
        action: "approval.approved",
        targetType: "approval_request",
        targetId: row.id,
        metadata: {
          action: row.action,
          deviceId: row.device_id,
          requestedBy: row.requested_by,
          operationId,
          note: data.note ?? null,
        },
      });
      return { approved: true, operationId, page: await loadApprovalsPage(ctx) };
    } catch (error) {
      // Release the claim so an admin can retry (e.g. device offline) or reject.
      const failedAt = isoNow();
      await env.DB.prepare(
        `UPDATE approval_requests
            SET status = 'pending', decided_by = NULL, decided_at = NULL, decision_note = NULL, updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status = 'approved'`,
      )
        .bind(failedAt, row.id, ctx.tenant.id)
        .run();
      throw error;
    }
  });

export const rejectRequestFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => decisionSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const row = await env.DB.prepare("SELECT id, action, device_id, requested_by FROM approval_requests WHERE id = ? AND tenant_id = ?")
      .bind(data.approvalId, ctx.tenant.id)
      .first<{ id: string; action: string; device_id: string; requested_by: string }>();
    if (!row) throw new Error("Approval request not found in this workspace.");
    const now = isoNow();
    const updated = await env.DB.prepare(
      `UPDATE approval_requests
          SET status = 'rejected', decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ?
        WHERE id = ? AND tenant_id = ? AND status = 'pending'`,
    )
      .bind(ctx.user.id, now, data.note ?? null, now, row.id, ctx.tenant.id)
      .run();
    if ((updated.meta.changes ?? 0) === 0) throw new Error("This approval request is no longer pending.");
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "approval.rejected",
      targetType: "approval_request",
      targetId: row.id,
      metadata: { action: row.action, deviceId: row.device_id, requestedBy: row.requested_by, note: data.note ?? null },
    });
    return { rejected: true, page: await loadApprovalsPage(ctx) };
  });

export const cancelRequestFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ approvalId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireMember();
    const row = await env.DB.prepare("SELECT id, action, device_id, requested_by FROM approval_requests WHERE id = ? AND tenant_id = ?")
      .bind(data.approvalId, ctx.tenant.id)
      .first<{ id: string; action: string; device_id: string; requested_by: string }>();
    if (!row) throw new Error("Approval request not found in this workspace.");
    if (row.requested_by !== ctx.user.id && !isAdminRole(ctx.role)) {
      throw new Error("Only the requester or a workspace administrator can cancel this request.");
    }
    const now = isoNow();
    const updated = await env.DB.prepare(
      `UPDATE approval_requests SET status = 'cancelled', updated_at = ?
        WHERE id = ? AND tenant_id = ? AND status = 'pending'`,
    )
      .bind(now, row.id, ctx.tenant.id)
      .run();
    if ((updated.meta.changes ?? 0) === 0) throw new Error("This approval request is no longer pending.");
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "approval.cancelled",
      targetType: "approval_request",
      targetId: row.id,
      metadata: { action: row.action, deviceId: row.device_id, requestedBy: row.requested_by },
    });
    return { cancelled: true, page: await loadApprovalsPage(ctx) };
  });
