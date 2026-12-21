import {
  claimApprovalGrant,
  completeApprovalGrant,
  createOrReusePendingApproval,
  findUsableApprovalGrant,
  restoreApprovalGrant,
  type ApprovalRequestRow,
} from "#/server/approvals/shared";
import { writeAudit } from "#/server/authz";
import { loadTenantSettings } from "#/server/settings";

export type FileTransferDirection = "upload" | "download" | "delete";

export interface FileTransferApprovalRequired {
  approvalRequired: true;
  approvalId: string;
  message: string;
}

export type FileTransferApprovalGate =
  | FileTransferApprovalRequired
  | { approvalRequired: false; grant: ApprovalRequestRow | null };

export interface FileTransferGateInput {
  tenantId: string;
  userId: string;
  device: { id: string; name: string };
  direction: FileTransferDirection;
  fileName: string;
  sizeBytes: number;
}

/**
 * Enforces the optional workspace two-person approval gate for endpoint file
 * transfers. Approval issues a 15-minute requester/device grant; the gated
 * operation consumes it atomically before dispatch and restores it on failure.
 */
export async function requireFileTransferApproval(
  env: Env,
  input: FileTransferGateInput,
): Promise<FileTransferApprovalGate> {
  const settings = await loadTenantSettings(env, input.tenantId);
  if (!settings.requireFileTransferApproval) return { approvalRequired: false, grant: null };

  const grant = await findUsableApprovalGrant(env, {
    tenantId: input.tenantId,
    userId: input.userId,
    action: "file_transfer",
    deviceId: input.device.id,
  });
  if (grant) return { approvalRequired: false, grant };

  const approval = await createOrReusePendingApproval(env, {
    tenantId: input.tenantId,
    deviceId: input.device.id,
    action: "file_transfer",
    requestedBy: input.userId,
    payload: {
      deviceId: input.device.id,
      deviceName: input.device.name,
      direction: input.direction,
      fileName: input.fileName,
      sizeBytes: input.sizeBytes,
    },
  });
  if (approval.created) {
    await writeAudit({
      tenantId: input.tenantId,
      actorUserId: input.userId,
      action: "file.approval_requested",
      targetType: "approval_request",
      targetId: approval.id,
      metadata: {
        deviceId: input.device.id,
        deviceName: input.device.name,
        direction: input.direction,
        fileName: input.fileName,
        sizeBytes: input.sizeBytes,
      },
    });
  }
  const verb = input.direction === "upload" ? "upload" : input.direction === "download" ? "download" : "delete";
  return {
    approvalRequired: true,
    approvalId: approval.id,
    message: `File ${verb} requires second-administrator approval. A different Owner/Admin must approve it on the Approvals page; retry within 15 minutes.`,
  };
}

export async function claimFileTransferGrant(env: Env, grant: ApprovalRequestRow | null): Promise<void> {
  if (grant) await claimApprovalGrant(env, grant);
}

export async function restoreFileTransferGrant(env: Env, grant: ApprovalRequestRow | null): Promise<void> {
  if (grant) await restoreApprovalGrant(env, grant);
}

export async function completeFileTransferGrant(
  env: Env,
  grant: ApprovalRequestRow | null,
  input: {
    actorUserId: string;
    transferId: string;
    deviceId: string;
    direction: FileTransferDirection;
    fileName: string;
  },
): Promise<void> {
  if (!grant) return;
  await completeApprovalGrant(env, grant, {
    transferId: input.transferId,
    deviceId: input.deviceId,
    direction: input.direction,
    fileName: input.fileName,
  });
  await writeAudit({
    tenantId: grant.tenant_id,
    actorUserId: input.actorUserId,
    action: "approval.executed",
    targetType: "approval_request",
    targetId: grant.id,
    metadata: {
      action: "file_transfer",
      deviceId: input.deviceId,
      transferId: input.transferId,
      direction: input.direction,
      fileName: input.fileName,
    },
  });
}
