import { env } from "cloudflare:workers";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { assertDeviceCapability } from "#/lib/device-capabilities";
import { writeAudit, type MemberContext } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import { loadTenantSoftwareDefinitions } from "#/server/software/custom";
import {
  loadDeviceSoftwareInventoryData,
  matchCatalogDefinition,
} from "#/server/software/inventory-data";

export const uninstallSchema = z.object({
  deviceId: z.string().min(1),
  inventoryId: z.string().min(1),
  confirmDeviceName: z.string().min(1).max(255),
});

export type SoftwareUninstallInput = z.infer<typeof uninstallSchema>;

export interface SoftwareUninstallExecutionOptions {
  /** Original requester when executing an approved request (defaults to ctx user). */
  requestedBy?: string;
  approvalRequestId?: string;
}

/**
 * Validates and dispatches one verified software uninstall. Used both by the
 * direct request path (when approval is not required) and after a second admin
 * approves an approval request.
 */
export async function executeSoftwareUninstall(
  ctx: Pick<MemberContext, "tenant" | "user">,
  data: SoftwareUninstallInput,
  options: SoftwareUninstallExecutionOptions = {},
): Promise<{ operationId: string; page: Awaited<ReturnType<typeof loadDeviceSoftwareInventoryData>> }> {
  const device = await env.DB.prepare("SELECT id, name, os, capabilities FROM devices WHERE id = ? AND tenant_id = ?")
    .bind(data.deviceId, ctx.tenant.id)
    .first<{ id: string; name: string; os: string; capabilities: string | null }>();
  if (!device) throw new Error("Device not found in this workspace.");
  assertDeviceCapability(device, "softwareManagement", "Software uninstall");
  if (data.confirmDeviceName.trim() !== device.name) {
    throw new Error(`Type the exact computer name "${device.name}" to confirm this uninstall.`);
  }

  const inventory = await env.DB.prepare(
    `SELECT id, registry_scope, registry_key, display_name, display_version, publisher
       FROM device_software_inventory
      WHERE id = ? AND tenant_id = ? AND device_id = ?`,
  )
    .bind(data.inventoryId, ctx.tenant.id, device.id)
    .first<{
      id: string;
      registry_scope: string;
      registry_key: string;
      display_name: string;
      display_version: string | null;
      publisher: string | null;
    }>();
  if (!inventory) {
    throw new Error("This application is no longer in the device's software inventory. Refresh and try again.");
  }

  const active = await env.DB.prepare(
    `SELECT id FROM software_uninstall_operations
      WHERE tenant_id = ? AND device_id = ? AND status IN ('queued', 'dispatched', 'running')
      LIMIT 1`,
  )
    .bind(ctx.tenant.id, device.id)
    .first<{ id: string }>();
  if (active) {
    throw new Error("This device already has a software uninstall in progress. Wait for it to finish.");
  }

  const definitions = await loadTenantSoftwareDefinitions(env, ctx.tenant.id);
  const definition = matchCatalogDefinition({ displayName: inventory.display_name }, definitions);
  let removedManualDeployment = false;
  if (definition) {
    const deployment = await env.DB.prepare(
      "SELECT source, status FROM device_software WHERE tenant_id = ? AND device_id = ? AND app_id = ?",
    )
      .bind(ctx.tenant.id, device.id, definition.id)
      .first<{ source: string; status: string }>();
    if (deployment?.source === "auto") {
      throw new Error("This application is installed automatically on every endpoint and cannot be uninstalled.");
    }
    if (deployment?.source === "policy") {
      const policy = await env.DB.prepare(
        `SELECT name FROM software_policies
          WHERE tenant_id = ? AND app_id = ? AND enabled = 1
          LIMIT 1`,
      )
        .bind(ctx.tenant.id, definition.id)
        .first<{ name: string }>();
      throw new Error(
        policy
          ? `This application is managed by the software policy "${policy.name}". Disable or delete that policy before uninstalling it.`
          : "This application is managed by a software policy. Disable or delete that policy before uninstalling it.",
      );
    }
    if (deployment?.source === "manual") {
      await env.DB.prepare(
        "DELETE FROM device_software WHERE tenant_id = ? AND device_id = ? AND app_id = ? AND source = 'manual'",
      )
        .bind(ctx.tenant.id, device.id, definition.id)
        .run();
      removedManualDeployment = true;
    }
  }

  let onlineIds: string[] = [];
  try {
    onlineIds = await gatewayStub(env).getOnlineDeviceIds();
  } catch {
    onlineIds = [];
  }
  if (!onlineIds.includes(device.id)) {
    if (removedManualDeployment) {
      // The manual deployment was intentionally removed; refresh desired state
      // so endpoints stop managing the app even though dispatch failed.
      try {
        await gatewayStub(env).refreshAllSoftware();
      } catch {
        // Best-effort refresh.
      }
    }
    throw new Error("Device is offline; software uninstall requires a live agent connection.");
  }

  if (removedManualDeployment) {
    try {
      await gatewayStub(env).refreshAllSoftware();
    } catch (error) {
      console.warn("software inventory: failed to refresh desired state after removing manual deployment", error);
    }
  }

  const operationId = `swu_${randomUUID()}`;
  const now = isoNow();
  await env.DB.prepare(
    `INSERT INTO software_uninstall_operations
       (id, tenant_id, device_id, inventory_id, registry_scope, registry_key, display_name, display_version,
        publisher, requested_by, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
  )
    .bind(
      operationId,
      ctx.tenant.id,
      device.id,
      inventory.id,
      inventory.registry_scope,
      inventory.registry_key,
      inventory.display_name,
      inventory.display_version,
      inventory.publisher,
      options.requestedBy ?? ctx.user.id,
      now,
      now,
    )
    .run();

  const result = await gatewayStub(env).dispatchSoftwareUninstall(ctx.tenant.id, operationId);
  if (!result.delivered) {
    const reason = result.reason ?? "Device went offline before the uninstall could be sent.";
    const failedAt = isoNow();
    await env.DB.prepare(
      `UPDATE software_uninstall_operations
          SET status = 'failed', message = ?, completed_at = ?, updated_at = ?
        WHERE id = ? AND tenant_id = ? AND status = 'queued'`,
    )
      .bind(reason, failedAt, failedAt, operationId, ctx.tenant.id)
      .run();
    throw new Error(reason);
  }

  await writeAudit({
    tenantId: ctx.tenant.id,
    actorUserId: ctx.user.id,
    action: "software.uninstall_requested",
    targetType: "software_uninstall_operation",
    targetId: operationId,
    metadata: {
      deviceId: device.id,
      deviceName: device.name,
      inventoryId: inventory.id,
      displayName: inventory.display_name,
      displayVersion: inventory.display_version,
      publisher: inventory.publisher,
      registryScope: inventory.registry_scope,
      registryKey: inventory.registry_key,
      confirmedDeviceName: data.confirmDeviceName.trim(),
      removedManualDeployment,
      ...(options.requestedBy ? { requestedBy: options.requestedBy } : {}),
      ...(options.approvalRequestId ? { approvalRequestId: options.approvalRequestId } : {}),
    },
  });

  return {
    operationId,
    page: await loadDeviceSoftwareInventoryData(ctx.tenant.id, device.id),
  };
}
