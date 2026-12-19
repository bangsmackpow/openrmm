import { randomUUID } from "node:crypto";
import { softwareInventoryUploadSchema, type SoftwareInventoryItem } from "@rmm/protocol";
import { runThirdPartyAssessmentForDevices } from "#/server/vulnerabilities/third-party-assess";
import { authenticateDevice, recordDeviceWanIp } from "./agent-api";
import { isoNow } from "./shared";
import { gatewayStub } from "./stub";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_INVENTORY_ITEMS = 1500;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

interface ExistingInventoryRow {
  id: string;
  registry_scope: string;
  registry_key: string;
  first_seen_at: string;
}

function inventoryKey(scope: string, key: string): string {
  return `${scope}\u0000${key}`;
}

function cleanOptional(value: string | undefined, max: number): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function normalizeItems(items: SoftwareInventoryItem[]): SoftwareInventoryItem[] {
  const byKey = new Map<string, SoftwareInventoryItem>();
  for (const item of items) {
    const registryKey = item.registryKey.trim();
    const displayName = item.displayName.trim();
    if (!registryKey || !displayName) continue;
    const normalized: SoftwareInventoryItem = {
      registryScope: item.registryScope,
      registryKey: registryKey.slice(0, 512),
      displayName: displayName.slice(0, 300),
      ...(cleanOptional(item.displayVersion, 120) ? { displayVersion: cleanOptional(item.displayVersion, 120)! } : {}),
      ...(cleanOptional(item.publisher, 300) ? { publisher: cleanOptional(item.publisher, 300)! } : {}),
      ...(cleanOptional(item.installDate, 32) ? { installDate: cleanOptional(item.installDate, 32)! } : {}),
      ...(typeof item.estimatedSizeKb === "number" && Number.isFinite(item.estimatedSizeKb) && item.estimatedSizeKb >= 0
        ? { estimatedSizeKb: Math.floor(item.estimatedSizeKb) }
        : {}),
      ...(cleanOptional(item.installLocation, 1000) ? { installLocation: cleanOptional(item.installLocation, 1000)! } : {}),
    };
    byKey.set(inventoryKey(normalized.registryScope, normalized.registryKey), normalized);
  }
  return [...byKey.values()].slice(0, MAX_INVENTORY_ITEMS);
}

/**
 * Authenticated full software inventory upload from an agent
 * (POST /agent/v1/software/inventory). Successful scans reconcile the device's
 * inventory rows (preserving stable ids and firstSeenAt for unchanged registry
 * entries); failed scans keep the last known inventory and only record error
 * state.
 */
export async function handleSoftwareInventoryUpload(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const device = await authenticateDevice(request, env);
  if (!device) return json({ error: "unauthorized" }, 401);

  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
    return json({ error: "payload_too_large" }, 413);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  const parsed = softwareInventoryUploadSchema.safeParse(raw);
  if (!parsed.success) {
    return json(
      { error: "invalid_request", issues: parsed.error.issues.slice(0, 5).map((issue) => issue.message) },
      400,
    );
  }

  const input = parsed.data;
  const now = isoNow();
  await recordDeviceWanIp(env, request, device);
  const scannedAt = Number.isFinite(Date.parse(input.scannedAt)) ? new Date(input.scannedAt).toISOString() : now;
  const items = input.ok ? normalizeItems(input.items) : [];

  if (!input.ok) {
    const error = (input.error ?? "Software inventory scan failed.").slice(0, 2000);
    await env.DB.prepare(
      `INSERT INTO device_software_scans
         (device_id, tenant_id, state, error, source, uploaded_at, item_count, updated_at)
       VALUES (?, ?, 'error', ?, ?, ?, 0, ?)
       ON CONFLICT(device_id) DO UPDATE SET
         tenant_id = excluded.tenant_id,
         state = 'error',
         error = excluded.error,
         source = excluded.source,
         uploaded_at = excluded.uploaded_at,
         updated_at = excluded.updated_at`,
    )
      .bind(device.id, device.tenant_id, error, input.source, now, now)
      .run();
  } else {
    const existingRows = await env.DB.prepare(
      `SELECT id, registry_scope, registry_key, first_seen_at
         FROM device_software_inventory
        WHERE tenant_id = ? AND device_id = ?`,
    )
      .bind(device.tenant_id, device.id)
      .all<ExistingInventoryRow>();
    const existingByKey = new Map(
      (existingRows.results ?? []).map((row) => [inventoryKey(row.registry_scope, row.registry_key), row]),
    );

    const statements: D1PreparedStatement[] = [];
    const currentKeys = new Set<string>();
    for (const item of items) {
      const key = inventoryKey(item.registryScope, item.registryKey);
      currentKeys.add(key);
      const existing = existingByKey.get(key);
      statements.push(
        env.DB.prepare(
          `INSERT INTO device_software_inventory
             (id, tenant_id, device_id, registry_scope, registry_key, display_name, display_version,
              publisher, install_date, estimated_size_kb, install_location, first_seen_at, last_seen_at,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(device_id, registry_scope, registry_key) DO UPDATE SET
             tenant_id = excluded.tenant_id,
             display_name = excluded.display_name,
             display_version = excluded.display_version,
             publisher = excluded.publisher,
             install_date = excluded.install_date,
             estimated_size_kb = excluded.estimated_size_kb,
             install_location = excluded.install_location,
             last_seen_at = excluded.last_seen_at,
             updated_at = excluded.updated_at`,
        ).bind(
          existing?.id ?? `swi_${randomUUID()}`,
          device.tenant_id,
          device.id,
          item.registryScope,
          item.registryKey,
          item.displayName,
          item.displayVersion ?? null,
          item.publisher ?? null,
          item.installDate ?? null,
          item.estimatedSizeKb ?? null,
          item.installLocation ?? null,
          existing?.first_seen_at ?? now,
          now,
          now,
          now,
        ),
      );
    }
    for (const [key, existing] of existingByKey) {
      if (currentKeys.has(key)) continue;
      statements.push(
        env.DB.prepare(
          "DELETE FROM device_software_inventory WHERE id = ? AND tenant_id = ? AND device_id = ?",
        ).bind(existing.id, device.tenant_id, device.id),
      );
    }
    statements.push(
      env.DB.prepare(
        `INSERT INTO device_software_scans
           (device_id, tenant_id, state, error, source, scanned_at, uploaded_at, item_count, updated_at)
         VALUES (?, ?, 'ok', NULL, ?, ?, ?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET
           tenant_id = excluded.tenant_id,
           state = 'ok',
           error = NULL,
           source = excluded.source,
           scanned_at = excluded.scanned_at,
           uploaded_at = excluded.uploaded_at,
           item_count = excluded.item_count,
           updated_at = excluded.updated_at`,
      ).bind(device.id, device.tenant_id, input.source, scannedAt, now, items.length, now),
    );
    for (let index = 0; index < statements.length; index += 40) {
      await env.DB.batch(statements.slice(index, index + 40));
    }
    // Reassess this device's third-party application findings from the fresh
    // inventory so remediated app CVEs resolve immediately after the update scan.
    try {
      await runThirdPartyAssessmentForDevices(env, { tenantId: device.tenant_id, deviceIds: [device.id] });
    } catch (error) {
      console.warn("software inventory: third-party vulnerability reassessment failed", error);
    }
  }

  try {
    await gatewayStub(env).broadcastSoftwareInventory(device.tenant_id, device.id);
  } catch (error) {
    console.warn("failed to broadcast software inventory", error);
  }
  return json({ ok: true, itemCount: input.ok ? items.length : undefined });
}
