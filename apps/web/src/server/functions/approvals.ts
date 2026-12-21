import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { scriptEngineSchema } from "@rmm/protocol";
import { z } from "zod";
import {
  approvalNumber,
  approvalText,
  APPROVAL_ACTION_LABELS,
  grantExpiryIso,
  isGrantAction,
  parseApprovalJson,
  resolveApprovalScriptBody,
  type ApprovalRequestRow,
} from "#/server/approvals/shared";
import { isAdminRole, requireAdmin, requireMember, writeAudit, type MemberContext } from "#/server/authz";
import { dispatchCommandJob } from "#/server/commands/dispatch";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import { openText } from "#/server/security/data-crypto";
import { executeSoftwareUninstall } from "#/server/software/uninstall";

export interface ApprovalRequestView {
  id: string;
  deviceId: string;
  deviceName: string;
  action: string;
  actionLabel: string;
  title: string;
  details: Record<string, string>;
  /** Decrypted script body for Owner/Admin review; null for other roles or non-script approvals. */
  scriptBody: string | null;
  status: string;
  requestedBy: string;
  requestedByName: string;
  requestedByEmail: string;
  decisionNote: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  executedAt: string | null;
  grantExpiresAt: string | null;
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

interface ApprovalRow extends ApprovalRequestRow {
  device_name: string | null;
  requested_by_name: string | null;
  requested_by_email: string | null;
  decided_by_name: string | null;
}

function buildTitleDetails(row: Pick<ApprovalRequestRow, "action" | "payload_json" | "reason">): {
  title: string;
  details: Record<string, string>;
} {
  const payload = parseApprovalJson(row.payload_json);
  const details: Record<string, string> = {};
  let title = APPROVAL_ACTION_LABELS[row.action] ?? row.action;

  if (row.action === "software_uninstall") {
    const displayName = approvalText(payload, "displayName") || "Application";
    const version = approvalText(payload, "displayVersion");
    const publisher = approvalText(payload, "publisher");
    title = `Uninstall ${displayName}${version ? ` ${version}` : ""}`;
    if (displayName) details["Application"] = displayName;
    if (version) details["Version"] = version;
    if (publisher) details["Publisher"] = publisher;
  } else if (row.action === "script_run") {
    const scriptName = approvalText(payload, "scriptName") || "Ad-hoc command";
    const engine = approvalText(payload, "engine") || "auto";
    const timeoutSeconds = approvalNumber(payload, "timeoutSeconds");
    const scriptChars = approvalNumber(payload, "scriptChars");
    title = `Run ${scriptName}`;
    details["Script"] = scriptName;
    details["Engine"] = engine;
    if (timeoutSeconds !== null) details["Timeout"] = `${timeoutSeconds}s`;
    if (scriptChars !== null) details["Script size"] = `${scriptChars} characters`;
  } else if (row.action === "remote_session") {
    const durationMinutes = approvalNumber(payload, "durationMinutes");
    title = "Remote access session";
    if (durationMinutes !== null) details["Duration"] = `${durationMinutes} minute${durationMinutes === 1 ? "" : "s"}`;
  } else if (row.action === "terminal_session") {
    const engine = approvalText(payload, "engine") || "auto";
    title = "Interactive terminal";
    details["Engine"] = engine;
  } else if (row.action === "file_transfer") {
    const direction = approvalText(payload, "direction");
    const fileName = approvalText(payload, "fileName") || "File";
    const sizeBytes = approvalNumber(payload, "sizeBytes");
    const verb = direction === "upload" ? "Upload" : direction === "download" ? "Download" : "Delete";
    title = `${verb} ${fileName}`;
    details["File"] = fileName;
    if (direction) details["Direction"] = direction;
    if (sizeBytes !== null && sizeBytes > 0) details["Size"] = `${sizeBytes} bytes`;
  }

  const reason = row.reason?.trim();
  if (reason) details["Reason"] = reason;
  return { title, details };
}

async function loadApprovalsPage(ctx: Pick<MemberContext, "tenant" | "user" | "role">): Promise<ApprovalsPageData> {
  const rows = await env.DB.prepare(
    `SELECT a.id, a.tenant_id, a.device_id, d.name AS device_name, a.action, a.payload_json, a.reason,
            a.requested_by, ru.name AS requested_by_name, ru.email AS requested_by_email,
            a.status, a.decided_by, du.name AS decided_by_name, a.decided_at, a.decision_note,
            a.executed_at, a.result_json, a.created_at, a.updated_at
       FROM approval_requests a
       LEFT JOIN devices d ON d.id = a.device_id AND d.tenant_id = a.tenant_id
       LEFT JOIN user ru ON ru.id = a.requested_by
       LEFT JOIN user du ON du.id = a.decided_by
      WHERE a.tenant_id = ?
      ORDER BY CASE a.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, a.created_at DESC
      LIMIT 100`,
  )
    .bind(ctx.tenant.id)
    .all<ApprovalRow>();
  const canAdmin = isAdminRole(ctx.role);
  const requests: ApprovalRequestView[] = await Promise.all(
    (rows.results ?? []).map(async (row) => {
      const { title, details } = buildTitleDetails(row);
      const scriptBody = await resolveApprovalScriptBody(env, row, canAdmin);
      const result = parseApprovalJson(row.result_json);
      const grantExpiresAt = typeof result.grantExpiresAt === "string" ? result.grantExpiresAt : null;
      const isOwnRequest = row.requested_by === ctx.user.id;
      return {
        id: row.id,
        deviceId: row.device_id,
        deviceName: row.device_name ?? "Unknown device",
        action: row.action,
        actionLabel: APPROVAL_ACTION_LABELS[row.action] ?? row.action,
        title,
        details,
        scriptBody,
        status: row.status,
        requestedBy: row.requested_by,
        requestedByName: row.requested_by_name ?? "Unknown user",
        requestedByEmail: row.requested_by_email ?? "",
        decisionNote: row.decision_note,
        decidedByName: row.decided_by_name,
        decidedAt: row.decided_at,
        executedAt: row.executed_at,
        grantExpiresAt,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        canDecide: canAdmin && row.status === "pending" && !isOwnRequest,
        canCancel: row.status === "pending" && (isOwnRequest || canAdmin),
        isOwnRequest,
      };
    }),
  );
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

async function executeApprovedScript(
  ctx: MemberContext,
  row: ApprovalRequestRow,
): Promise<{ operationId: string }> {
  const payload = parseApprovalJson(row.payload_json);
  const deviceId = approvalText(payload, "deviceId") || row.device_id;
  const device = await env.DB.prepare("SELECT id, name FROM devices WHERE id = ? AND tenant_id = ?")
    .bind(deviceId, ctx.tenant.id)
    .first<{ id: string; name: string }>();
  if (!device) throw new Error("Device not found in this workspace.");
  const onlineIds = await gatewayStub(env).getOnlineDeviceIds();
  if (!onlineIds.includes(device.id)) {
    throw new Error("Device is offline; the approved script stays pending until the endpoint reconnects.");
  }

  const scriptSealed = approvalText(payload, "scriptSealed");
  if (!scriptSealed) throw new Error("The approved script payload is missing or invalid.");
  const script = await openText(env, scriptSealed);
  if (!script.trim()) throw new Error("The approved script payload is empty.");
  const engine = scriptEngineSchema.parse(approvalText(payload, "engine") || "auto");
  const timeoutSeconds = approvalNumber(payload, "timeoutSeconds") ?? 120;
  const scriptName = approvalText(payload, "scriptName") || "Ad-hoc command";
  const result = await dispatchCommandJob(
    ctx,
    { deviceId: device.id, scriptName, script, engine, timeoutSeconds },
    { requestedBy: row.requested_by, approvalRequestId: row.id },
  );
  if (!result.delivered) {
    throw new Error(result.job.error ?? "Device went offline before the approved script could be sent.");
  }
  return { operationId: result.job.id };
}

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
      if (isGrantAction(row.action)) {
        // Remote sessions and interactive terminals use a short-lived grant:
        // the requester retries the action and the server consumes the grant.
        const expiresAt = grantExpiryIso();
        await env.DB.prepare(
          `UPDATE approval_requests SET result_json = ?, updated_at = ?
            WHERE id = ? AND tenant_id = ? AND status = 'approved'`,
        )
          .bind(JSON.stringify({ grantExpiresAt: expiresAt }), now, row.id, ctx.tenant.id)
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
            grantIssued: true,
            grantExpiresAt: expiresAt,
            note: data.note ?? null,
          },
        });
        return {
          approved: true,
          operationId: null as string | null,
          grantIssued: true,
          page: await loadApprovalsPage(ctx),
        };
      }

      let operationId: string | null = null;
      let resultJson: Record<string, unknown> = {};
      if (row.action === "software_uninstall") {
        const payload = uninstallPayloadSchema.parse(parseApprovalJson(row.payload_json));
        const execution = await executeSoftwareUninstall(ctx, payload, {
          requestedBy: row.requested_by,
          approvalRequestId: row.id,
        });
        operationId = execution.operationId;
        resultJson = { operationId };
      } else if (row.action === "script_run") {
        const execution = await executeApprovedScript(ctx, row);
        operationId = execution.operationId;
        resultJson = { jobId: execution.operationId };
      } else {
        throw new Error(`Unsupported approval action: ${row.action}`);
      }
      const executedAt = isoNow();
      await env.DB.prepare(
        `UPDATE approval_requests
            SET status = 'executed', executed_at = ?, result_json = ?, updated_at = ?
          WHERE id = ? AND tenant_id = ? AND status = 'approved'`,
      )
        .bind(executedAt, JSON.stringify(resultJson), executedAt, row.id, ctx.tenant.id)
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
      return {
        approved: true,
        operationId,
        grantIssued: false,
        page: await loadApprovalsPage(ctx),
      };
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
    const row = await env.DB.prepare(
      "SELECT id, action, device_id, requested_by FROM approval_requests WHERE id = ? AND tenant_id = ?",
    )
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
    const row = await env.DB.prepare(
      "SELECT id, action, device_id, requested_by FROM approval_requests WHERE id = ? AND tenant_id = ?",
    )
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
