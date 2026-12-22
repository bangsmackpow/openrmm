import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { assertDeviceCapability } from "#/lib/device-capabilities";
import { requireMember, requirePermission, writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import { loadTenantSettings } from "#/server/settings";
import { loadDeviceSoftwareInventoryData } from "#/server/software/inventory-data";
import { executeSoftwareUninstall, uninstallSchema } from "#/server/software/uninstall";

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
    const ctx = await requirePermission("software");
    const device = await env.DB.prepare("SELECT id, name, os, capabilities FROM devices WHERE id = ? AND tenant_id = ?")
      .bind(data.deviceId, ctx.tenant.id)
      .first<{ id: string; name: string; os: string; capabilities: string | null }>();
    if (!device) throw new Error("Device not found in this workspace.");
    assertDeviceCapability(device, "softwareManagement", "Software inventory");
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

export const requestSoftwareUninstallFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => uninstallSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requirePermission("software");
    const settings = await loadTenantSettings(env, ctx.tenant.id);
    if (!settings.requireUninstallApproval) {
      const result = await executeSoftwareUninstall(ctx, data);
      return { approvalRequired: false as const, ...result };
    }

    // Approval path: validate the target now so an admin is not asked to approve
    // an impossible uninstall, then queue a pending request for a second admin.
    const device = await env.DB.prepare("SELECT id, name, os, capabilities FROM devices WHERE id = ? AND tenant_id = ?")
      .bind(data.deviceId, ctx.tenant.id)
      .first<{ id: string; name: string; os: string; capabilities: string | null }>();
    if (!device) throw new Error("Device not found in this workspace.");
    assertDeviceCapability(device, "softwareManagement", "Software uninstall");
    if (data.confirmDeviceName.trim() !== device.name) {
      throw new Error(`Type the exact computer name "${device.name}" to confirm this uninstall.`);
    }
    const inventory = await env.DB.prepare(
      `SELECT id, display_name, display_version, publisher
         FROM device_software_inventory
        WHERE id = ? AND tenant_id = ? AND device_id = ?`,
    )
      .bind(data.inventoryId, ctx.tenant.id, device.id)
      .first<{ id: string; display_name: string; display_version: string | null; publisher: string | null }>();
    if (!inventory) {
      throw new Error("This application is no longer in the device's software inventory. Refresh and try again.");
    }
    const duplicate = await env.DB.prepare(
      `SELECT id FROM approval_requests
        WHERE tenant_id = ? AND device_id = ? AND action = 'software_uninstall' AND status = 'pending'
          AND payload_json LIKE ?
        LIMIT 1`,
    )
      .bind(ctx.tenant.id, device.id, `%"inventoryId":"${inventory.id.replace(/["\\]/g, "")}"%`)
      .first<{ id: string }>();
    if (duplicate) {
      throw new Error("An approval request for this uninstall is already pending.");
    }

    const approvalId = `apr_${randomUUID()}`;
    const now = isoNow();
    await env.DB.prepare(
      `INSERT INTO approval_requests
         (id, tenant_id, device_id, action, payload_json, requested_by, status, created_at, updated_at)
       VALUES (?, ?, ?, 'software_uninstall', ?, ?, 'pending', ?, ?)`,
    )
      .bind(
        approvalId,
        ctx.tenant.id,
        device.id,
        JSON.stringify({
          deviceId: device.id,
          inventoryId: inventory.id,
          confirmDeviceName: data.confirmDeviceName.trim(),
          displayName: inventory.display_name,
          displayVersion: inventory.display_version,
          publisher: inventory.publisher,
        }),
        ctx.user.id,
        now,
        now,
      )
      .run();
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "software.uninstall_approval_requested",
      targetType: "approval_request",
      targetId: approvalId,
      metadata: {
        deviceId: device.id,
        deviceName: device.name,
        inventoryId: inventory.id,
        displayName: inventory.display_name,
        displayVersion: inventory.display_version,
        publisher: inventory.publisher,
      },
    });
    return {
      approvalRequired: true as const,
      approvalId,
      page: await loadDeviceSoftwareInventoryData(ctx.tenant.id, device.id),
    };
  });
