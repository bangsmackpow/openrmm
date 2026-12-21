import { telemetryRequestSchema } from "@rmm/protocol";
import {
  evaluateEvent,
  evaluateMetricSample,
  metricTransitionRule,
  openAlert,
  resolveAlert,
  type DeviceRef,
} from "#/server/monitoring/alerts";
import { loadTenantCheckMap } from "#/server/monitoring/checks";
import { recordHourlyRollup } from "#/server/monitoring/hourly";
import { getMonitoringPolicy } from "#/server/monitoring/policy";
import { authenticateDevice, recordDeviceWanIp } from "./agent-api";
import { isoNow } from "./shared";

const MAX_BODY_BYTES = 512 * 1024;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

/**
 * Authenticated telemetry ingest.
 *
 * Agents v0.4.0+ evaluate metric thresholds locally and send state transitions
 * (open/resolved) plus 5-minute rollups and a periodic latest-health heartbeat.
 * Older agents still send raw 60-second samples; those are evaluated server-side
 * with the tenant's monitoring policy. Event rules remain server-evaluated.
 *
 * Alert or email failures are logged without rejecting telemetry that was
 * already stored.
 */
export async function handleTelemetry(request: Request, env: Env): Promise<Response> {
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
  const parsed = telemetryRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return json({ error: "invalid_request", issues: parsed.error.issues.slice(0, 5).map((issue) => issue.message) }, 400);
  }

  const { metrics, events, rollups, transitions, policyRevision, lanIp } = parsed.data;
  const edgeMode = policyRevision !== undefined;
  const deviceRef: DeviceRef = { tenantId: device.tenant_id, deviceId: device.id, deviceName: device.name };
  const now = isoNow();

  if (lanIp?.trim()) {
    const nextLanIp = lanIp.trim().slice(0, 64);
    await env.DB.prepare(
      `UPDATE devices SET lan_ip = ?, updated_at = ?
        WHERE id = ? AND tenant_id = ? AND (lan_ip IS NULL OR lan_ip != ?)`,
    )
      .bind(nextLanIp, now, device.id, device.tenant_id, nextLanIp)
      .run();
  }
  await recordDeviceWanIp(env, request, device);

  // Any telemetry proves the agent is alive. Throttle updates to once every
  // two minutes so high-frequency event bursts do not amplify D1 writes.
  const lastSeenCutoff = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  await env.DB.prepare(
    `UPDATE devices SET last_seen_at = ?
      WHERE id = ? AND tenant_id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)`,
  )
    .bind(now, device.id, device.tenant_id, lastSeenCutoff)
    .run();

  // Latest-health heartbeat: one row per device, overwritten in place. The
  // agent sends the latest sample with its periodic rollup upload.
  let acceptedMetrics = 0;
  const validMetrics = metrics.filter((sample) => !Number.isNaN(Date.parse(sample.ts)));
  const heartbeat = validMetrics[validMetrics.length - 1];
  if (heartbeat) {
    await env.DB.prepare(
      `INSERT INTO device_health
         (device_id, tenant_id, ts, cpu_percent, memory_total_bytes, memory_available_bytes, disks_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(device_id) DO UPDATE SET
         tenant_id = excluded.tenant_id,
         ts = excluded.ts,
         cpu_percent = excluded.cpu_percent,
         memory_total_bytes = excluded.memory_total_bytes,
         memory_available_bytes = excluded.memory_available_bytes,
         disks_json = excluded.disks_json,
         updated_at = excluded.updated_at
       WHERE excluded.ts >= device_health.ts`,
    )
      .bind(
        device.id,
        device.tenant_id,
        heartbeat.ts,
        heartbeat.cpuPercent,
        heartbeat.memoryTotalBytes,
        heartbeat.memoryAvailableBytes,
        JSON.stringify(heartbeat.disks),
        now,
      )
      .run();
    acceptedMetrics = validMetrics.length;
  }

  // 5-minute aggregates computed on the endpoint.
  let acceptedRollups = 0;
  const validRollups = rollups.filter((rollup) => !Number.isNaN(Date.parse(rollup.bucketStart)));
  const rollupStatements = validRollups
    .map((rollup) =>
      env.DB.prepare(
        `INSERT INTO metric_rollups
           (tenant_id, device_id, bucket_start, samples, cpu_avg, cpu_min, cpu_max,
            memory_used_avg_percent, memory_used_max_percent, disks_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(device_id, bucket_start) DO UPDATE SET
           tenant_id = excluded.tenant_id,
           samples = excluded.samples,
           cpu_avg = excluded.cpu_avg,
           cpu_min = excluded.cpu_min,
           cpu_max = excluded.cpu_max,
           memory_used_avg_percent = excluded.memory_used_avg_percent,
           memory_used_max_percent = excluded.memory_used_max_percent,
           disks_json = excluded.disks_json,
           created_at = excluded.created_at`,
      ).bind(
        device.tenant_id,
        device.id,
        rollup.bucketStart,
        rollup.samples,
        rollup.cpuAvg,
        rollup.cpuMin,
        rollup.cpuMax,
        rollup.memoryUsedAvgPercent,
        rollup.memoryUsedMaxPercent,
        JSON.stringify(rollup.disks),
        now,
      ),
    );
  if (rollupStatements.length > 0) {
    await env.DB.batch(rollupStatements);
    acceptedRollups = rollupStatements.length;
    for (const rollup of validRollups) {
      try {
        await recordHourlyRollup(env, device.tenant_id, device.id, rollup);
      } catch (error) {
        console.error("telemetry: hourly rollup merge failed", error);
      }
    }
  }

  const eventStatements = events.map((event) =>
    env.DB.prepare(
      `INSERT OR IGNORE INTO events
         (id, tenant_id, device_id, ts, channel, provider, event_id, level, record_id, message, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      `evt_${crypto.randomUUID()}`,
      device.tenant_id,
      device.id,
      event.ts,
      event.channel,
      event.provider,
      event.eventId,
      event.level,
      event.recordId,
      event.message ?? null,
      now,
    ),
  );
  const eventResults = eventStatements.length > 0 ? await env.DB.batch(eventStatements) : [];
  const acceptedEvents: typeof events = [];
  eventResults.forEach((result, index) => {
    if ((result.meta?.changes ?? 0) > 0) {
      const event = events[index];
      if (event) acceptedEvents.push(event);
    }
  });

  // Edge-evaluated metric/check transitions: the server still owns the alert
  // record, dedupe, email notification, and resolution state.
  let acceptedTransitions = 0;
  let tenantChecks: Awaited<ReturnType<typeof loadTenantCheckMap>> | null = null;
  for (const transition of transitions) {
    try {
      if (transition.ruleKey.startsWith("check:")) {
        if (transition.status === "resolved") {
          await resolveAlert(env, device.tenant_id, device.id, transition.ruleKey);
          acceptedTransitions += 1;
          continue;
        }
        if (!tenantChecks) tenantChecks = await loadTenantCheckMap(env, device.tenant_id);
        const check = tenantChecks.get(transition.ruleKey.slice("check:".length));
        if (!check || !check.enabled) continue;
        if (check.device_id && check.device_id !== device.id) continue;
        await openAlert(env, {
          ...deviceRef,
          ruleKey: transition.ruleKey,
          severity: check.severity === "critical" ? "critical" : "warning",
          title: `${check.name} check failed`,
          detail: transition.detail,
          evidenceJson: transition.evidence ? JSON.stringify(transition.evidence) : undefined,
        });
        acceptedTransitions += 1;
        continue;
      }
      const rule = metricTransitionRule(transition.ruleKey);
      if (!rule) continue;
      if (transition.status === "open") {
        await openAlert(env, {
          ...deviceRef,
          ruleKey: transition.ruleKey,
          severity: rule.severity,
          title: rule.title,
          detail: transition.detail,
          evidenceJson: transition.evidence ? JSON.stringify(transition.evidence) : undefined,
        });
      } else {
        await resolveAlert(env, device.tenant_id, device.id, transition.ruleKey);
      }
      acceptedTransitions += 1;
    } catch (error) {
      console.error("telemetry: transition evaluation failed", error);
    }
  }

  // Any telemetry (including an edge heartbeat) proves the device is alive;
  // clear any open offline alert.
  try {
    if (edgeMode || acceptedMetrics > 0 || acceptedEvents.length > 0 || acceptedRollups > 0 || acceptedTransitions > 0) {
      await resolveAlert(env, device.tenant_id, device.id, "offline");
    }
  } catch (error) {
    console.error("telemetry: offline alert resolve failed", error);
  }

  // Legacy raw agents keep server-side metric alert evaluation using the
  // tenant's policy. Edge agents own metric evaluation and send transitions.
  if (!edgeMode && validMetrics.length > 0) {
    let policy = null;
    try {
      policy = await getMonitoringPolicy(env, device.tenant_id);
    } catch (error) {
      console.error("telemetry: policy load failed; using defaults", error);
    }
    for (const sample of validMetrics) {
      try {
        await evaluateMetricSample(env, deviceRef, sample, policy ?? undefined);
      } catch (error) {
        console.error("telemetry: metric alert evaluation failed", error);
      }
    }
  }
  for (const event of acceptedEvents) {
    try {
      await evaluateEvent(env, deviceRef, event);
    } catch (error) {
      console.error("telemetry: event alert evaluation failed", error);
    }
  }

  return json({
    ok: true,
    acceptedMetrics,
    acceptedEvents: acceptedEvents.length,
    acceptedRollups,
    acceptedTransitions,
  });
}
