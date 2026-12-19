import { patchScanUploadSchema } from "@rmm/protocol";
import { computePatchCounts, parseJsonArray, type StoredPatchUpdate } from "#/server/patches/shared";
import { runVulnerabilityTick } from "#/server/vulnerabilities/assess";
import { authenticateDevice, recordDeviceWanIp } from "./agent-api";
import { isoNow } from "./shared";
import { gatewayStub } from "./stub";

const MAX_BODY_BYTES = 512 * 1024;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

/**
 * Authenticated Windows patch scan upload from an agent. The latest successful
 * missing-update list is stored on device_patch_status; failed scans keep the
 * previous inventory and only record the error state.
 */
export async function handlePatchUpload(request: Request, env: Env): Promise<Response> {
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
  const parsed = patchScanUploadSchema.safeParse(raw);
  if (!parsed.success) {
    return json(
      { error: "invalid_request", issues: parsed.error.issues.slice(0, 5).map((issue) => issue.message) },
      400,
    );
  }

  const input = parsed.data;
  const now = isoNow();
  await recordDeviceWanIp(env, request, device);

  if (!input.ok) {
    const error = (input.error ?? "Windows Update scan failed.").slice(0, 2000);
    await env.DB.prepare(
      `INSERT INTO device_patch_status
         (device_id, tenant_id, state, error, source, uploaded_at, updated_at)
       VALUES (?, ?, 'error', ?, ?, ?, ?)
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
    // Preserve each missing update's first-seen timestamp across scans so patch
    // policy deferral periods measure how long an update has been missing.
    const previous = await env.DB.prepare(
      "SELECT missing_json FROM device_patch_status WHERE device_id = ? AND tenant_id = ?",
    )
      .bind(device.id, device.tenant_id)
      .first<{ missing_json: string }>();
    const previousFirstSeen = new Map<string, string>();
    for (const item of parseJsonArray<StoredPatchUpdate>(previous?.missing_json)) {
      if (item.updateId && item.firstSeenAt) {
        previousFirstSeen.set(item.updateId.toLowerCase(), item.firstSeenAt);
      }
    }
    const storedUpdates: StoredPatchUpdate[] = input.updates.map((update) => ({
      ...update,
      firstSeenAt: previousFirstSeen.get(update.updateId.toLowerCase()) ?? now,
    }));
    const counts = computePatchCounts(storedUpdates);
    const missingJson = JSON.stringify(storedUpdates);
    const recentJson = JSON.stringify(input.recentInstalled);
    await env.DB.prepare(
      `INSERT INTO device_patch_status
         (device_id, tenant_id, state, error, source, scanned_at, uploaded_at, os_caption, os_build,
          reboot_required, reboot_scheduled_at, missing_count, security_count, critical_count, driver_count,
          other_count, missing_json, recent_installed_json, updated_at)
       VALUES (?, ?, 'ok', NULL, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(device_id) DO UPDATE SET
         tenant_id = excluded.tenant_id,
         state = 'ok',
         error = NULL,
         source = excluded.source,
         scanned_at = excluded.scanned_at,
         uploaded_at = excluded.uploaded_at,
         os_caption = excluded.os_caption,
         os_build = excluded.os_build,
         reboot_required = excluded.reboot_required,
         reboot_scheduled_at = CASE
           WHEN excluded.reboot_required = 0 THEN NULL
           ELSE device_patch_status.reboot_scheduled_at
         END,
         missing_count = excluded.missing_count,
         security_count = excluded.security_count,
         critical_count = excluded.critical_count,
         driver_count = excluded.driver_count,
         other_count = excluded.other_count,
         missing_json = excluded.missing_json,
         recent_installed_json = excluded.recent_installed_json,
         updated_at = excluded.updated_at`,
    )
      .bind(
        device.id,
        device.tenant_id,
        input.source,
        input.scannedAt,
        now,
        input.osCaption ?? null,
        input.osBuild ?? null,
        input.rebootRequired ? 1 : 0,
        counts.missingCount,
        counts.securityCount,
        counts.criticalCount,
        counts.driverCount,
        counts.otherCount,
        missingJson,
        recentJson,
        now,
      )
      .run();
  }

  if (input.ok) {
    // Reassess this device against the cached Microsoft catalog immediately so
    // patched CVEs resolve right after the post-install scan (and one-click
    // remediation shows resolution without waiting for the six-hour cron).
    // Skip when the release catalog is missing or stale; the cron will refresh.
    try {
      const release = await env.DB.prepare(
        "SELECT synced_at FROM vuln_sync_state WHERE scope LIKE 'release:%' ORDER BY synced_at DESC LIMIT 1",
      ).first<{ synced_at: string }>();
      const syncedMs = release ? Date.parse(release.synced_at) : NaN;
      if (Number.isFinite(syncedMs) && Date.now() - syncedMs < 24 * 60 * 60 * 1000) {
        await runVulnerabilityTick(env, { deviceIds: [device.id] });
      }
    } catch (error) {
      console.warn("patch upload: vulnerability reassessment failed", error);
    }
  }

  try {
    await gatewayStub(env).broadcastPatchStatus(device.tenant_id, device.id);
  } catch (error) {
    console.warn("failed to broadcast patch status", error);
  }
  return json({ ok: true });
}
