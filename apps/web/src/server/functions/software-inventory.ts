import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireMember, writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import {
  loadDeviceSoftwareInventoryData,
  matchCatalogDefinition,
} from "#/server/software/inventory-data";

export type {
  DeviceSoftwareInventoryData,
  DeviceSoftwareInventoryItemView,
  DeviceSoftwareScanView,
  SoftwareUninstallOperationView,
} from "#/server/software/inventory-data";

export const getDeviceSoftwareInventoryFn = createServerFn({ method: "GET" })
  .validator((data: unknown) => z.object({ deviceId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireMember();
    const device = await env.DB.prepare("SELECT id FROM devices WHERE id = ? AND tenant_id = ?")
      .bind(data.deviceId, ctx.tenant.id)
      .first<{ id: string }>();
    if (!device) throw new Error("Device not found in this workspace.");
    return loadDeviceSoftwareInventoryData(ctx.tenant.id, device.id);
  });

export const requestSoftwareInventoryScanFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ deviceId: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireMember();
    const device = await env.DB.prepare("SELECT id, name FROM devices WHERE id = ? AND tenant_id = ?")
      .bind(data.deviceId, ctx.tenant.id)
      .first<{ id: string; name: string }>();
    if (!device) throw new Error("Device not found in this workspace.");
    const result = await gatewayStub(env).requestSoftwareInventoryScan(ctx.tenant.id, device.id);
    if (!result.delivered) {
      throw new Error(result.reason ?? "Device is offline; software inventory scan requires a live agent connection.");
    }
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "software.inventory_scan_requested",
      targetType: "device",
      targetId: device.id,
      metadata: { deviceName: device.name },
    });
    return { delivered: true };
  });

const uninstallSchema = z.object({
  deviceId: z.string().min(1),
  inventoryId: z.string().min(1),
  confirmDeviceName: z.string().min(1).max(255),
});

export const requestSoftwareUninstallFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => uninstallSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireMember();
    const device = await env.DB.prepare("SELECT id, name FROM devices WHERE id = ? AND tenant_id = ?")
      .bind(data.deviceId, ctx.tenant.id)
      .first<{ id: string; name: string }>();
    if (!device) throw new Error("Device not found in this workspace.");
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

    const definition = matchCatalogDefinition({ displayName: inventory.display_name });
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
        // Restore nothing: the manual deployment was intentionally removed; the
        // desired-state push below ensures the endpoint stops managing the app.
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
        ctx.user.id,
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
      },
    });

    return {
      operationId,
      page: await loadDeviceSoftwareInventoryData(ctx.tenant.id, device.id),
    };
  });
