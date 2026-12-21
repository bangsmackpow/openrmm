import { randomUUID } from "node:crypto";
import { isoNow } from "#/server/gateway/shared";
import { openText } from "#/server/security/data-crypto";

export const APPROVAL_ACTIONS = [
  "software_uninstall",
  "script_run",
  "remote_session",
  "terminal_session",
  "file_transfer",
] as const;
export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];

export const APPROVAL_GRANT_TTL_MS = 15 * 60 * 1000;

export const APPROVAL_ACTION_LABELS: Record<string, string> = {
  software_uninstall: "Software uninstall",
  script_run: "Script execution",
  remote_session: "Remote access session",
  terminal_session: "Interactive terminal",
  file_transfer: "Endpoint file transfer",
};

export function isGrantAction(action: string): action is "remote_session" | "terminal_session" | "file_transfer" {
  return action === "remote_session" || action === "terminal_session" || action === "file_transfer";
}

export interface ApprovalRequestRow {
  id: string;
  tenant_id: string;
  device_id: string;
  action: string;
  payload_json: string;
  reason: string | null;
  requested_by: string;
  status: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  executed_at: string | null;
  result_json: string | null;
  created_at: string;
  updated_at: string;
}

export function parseApprovalJson(json: string | null | undefined): Record<string, unknown> {
  if (!json) return {};
  try {
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function approvalText(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === "string" ? value : "";
}

export function approvalNumber(payload: Record<string, unknown>, key: string): number | null {
  const value = payload[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Returns the decrypted script body for a script approval request only when the
 * viewer is authorized to review approval content. Non-admins and non-script
 * actions never receive script text from the approvals listing.
 */
export async function resolveApprovalScriptBody(
  approvalEnv: Env,
  row: Pick<ApprovalRequestRow, "action" | "payload_json">,
  canViewScript: boolean,
): Promise<string | null> {
  if (!canViewScript || row.action !== "script_run") return null;
  const sealed = approvalText(parseApprovalJson(row.payload_json), "scriptSealed");
  if (!sealed) return null;
  return openText(approvalEnv, sealed);
}

export async function createOrReusePendingApproval(
  approvalEnv: Env,
  input: {
    tenantId: string;
    deviceId: string;
    action: ApprovalAction;
    payload: Record<string, unknown>;
    requestedBy: string;
    reason?: string | null;
    /** Stable caller-derived key for payloads containing randomized ciphertext. */
    dedupeKey?: string;
  },
): Promise<{ id: string; created: boolean }> {
  const payload = input.dedupeKey ? { ...input.payload, dedupeKey: input.dedupeKey } : input.payload;
  const payloadJson = JSON.stringify(payload);
  const existing = input.dedupeKey
    ? await approvalEnv.DB.prepare(
        `SELECT id FROM approval_requests
          WHERE tenant_id = ? AND device_id = ? AND action = ? AND requested_by = ?
            AND status = 'pending' AND json_extract(payload_json, '$.dedupeKey') = ?
          LIMIT 1`,
      )
        .bind(input.tenantId, input.deviceId, input.action, input.requestedBy, input.dedupeKey)
        .first<{ id: string }>()
    : await approvalEnv.DB.prepare(
        `SELECT id FROM approval_requests
          WHERE tenant_id = ? AND device_id = ? AND action = ? AND requested_by = ?
            AND status = 'pending' AND payload_json = ?
          LIMIT 1`,
      )
        .bind(input.tenantId, input.deviceId, input.action, input.requestedBy, payloadJson)
        .first<{ id: string }>();
  if (existing) return { id: existing.id, created: false };

  const id = `apr_${randomUUID()}`;
  const now = isoNow();
  await approvalEnv.DB.prepare(
    `INSERT INTO approval_requests
       (id, tenant_id, device_id, action, payload_json, reason, requested_by, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  )
    .bind(
      id,
      input.tenantId,
      input.deviceId,
      input.action,
      payloadJson,
      input.reason?.trim() || null,
      input.requestedBy,
      now,
      now,
    )
    .run();
  return { id, created: true };
}

export async function loadApprovalRow(
  approvalEnv: Env,
  tenantId: string,
  approvalId: string,
): Promise<ApprovalRequestRow | null> {
  return approvalEnv.DB.prepare("SELECT * FROM approval_requests WHERE id = ? AND tenant_id = ?")
    .bind(approvalId, tenantId)
    .first<ApprovalRequestRow>();
}

/**
 * Finds an approved, unexpired, unconsumed grant for the requester/device/action.
 * Expired grants are transitioned to `expired` so they do not linger as usable.
 */
export async function findUsableApprovalGrant(
  approvalEnv: Env,
  input: { tenantId: string; userId: string; action: ApprovalAction; deviceId: string },
): Promise<ApprovalRequestRow | null> {
  const rows = await approvalEnv.DB.prepare(
    `SELECT * FROM approval_requests
      WHERE tenant_id = ? AND requested_by = ? AND action = ? AND device_id = ? AND status = 'approved'
      ORDER BY updated_at DESC
      LIMIT 10`,
  )
    .bind(input.tenantId, input.userId, input.action, input.deviceId)
    .all<ApprovalRequestRow>();
  const nowMs = Date.now();
  for (const row of rows.results ?? []) {
    const result = parseApprovalJson(row.result_json);
    const expiresAt = typeof result.grantExpiresAt === "string" ? Date.parse(result.grantExpiresAt) : NaN;
    if (Number.isFinite(expiresAt) && expiresAt > nowMs) return row;
    const now = isoNow();
    await approvalEnv.DB.prepare(
      `UPDATE approval_requests SET status = 'expired', updated_at = ?
        WHERE id = ? AND tenant_id = ? AND status = 'approved'`,
    )
      .bind(now, row.id, input.tenantId)
      .run();
  }
  return null;
}

/** Atomically consumes an approved grant before starting the gated action. */
export async function claimApprovalGrant(
  approvalEnv: Env,
  row: Pick<ApprovalRequestRow, "id" | "tenant_id" | "status" | "result_json">,
): Promise<void> {
  const now = isoNow();
  const updated = await approvalEnv.DB.prepare(
    `UPDATE approval_requests SET status = 'executed', executed_at = ?, updated_at = ?
      WHERE id = ? AND tenant_id = ? AND status = 'approved'`,
  )
    .bind(now, now, row.id, row.tenant_id)
    .run();
  if ((updated.meta.changes ?? 0) === 0) {
    throw new Error("This approval has already been used or is no longer valid.");
  }
}

/** Restores a claimed grant when the gated action fails before it is dispatched. */
export async function restoreApprovalGrant(
  approvalEnv: Env,
  row: Pick<ApprovalRequestRow, "id" | "tenant_id" | "result_json">,
): Promise<void> {
  const now = isoNow();
  await approvalEnv.DB.prepare(
    `UPDATE approval_requests
        SET status = 'approved', executed_at = NULL, result_json = ?, updated_at = ?
      WHERE id = ? AND tenant_id = ? AND status = 'executed'`,
  )
    .bind(row.result_json, now, row.id, row.tenant_id)
    .run();
}

export async function completeApprovalGrant(
  approvalEnv: Env,
  row: Pick<ApprovalRequestRow, "id" | "tenant_id">,
  result: Record<string, unknown>,
): Promise<void> {
  const now = isoNow();
  await approvalEnv.DB.prepare(
    `UPDATE approval_requests
        SET status = 'executed', executed_at = COALESCE(executed_at, ?), result_json = ?, updated_at = ?
      WHERE id = ? AND tenant_id = ?`,
  )
    .bind(now, JSON.stringify(result), now, row.id, row.tenant_id)
    .run();
}

export function grantExpiryIso(nowMs = Date.now()): string {
  return new Date(nowMs + APPROVAL_GRANT_TTL_MS).toISOString();
}
