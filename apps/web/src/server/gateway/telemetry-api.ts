import { telemetryRequestSchema } from "@rmm/protocol";
import { evaluateEvent, evaluateMetricSample, resolveAlert, type DeviceRef } from "#/server/monitoring/alerts";
import { authenticateDevice } from "./agent-api";
import { isoNow } from "./shared";

const MAX_BODY_BYTES = 512 * 1024;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

/**
 * Authenticated telemetry ingest: stores raw metric samples and curated events
 * (both deduplicated), then evaluates alert rules. Alert or email failures are
 * logged without rejecting telemetry that was already stored.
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

  const { metrics, events } = parsed.data;
  const deviceRef: DeviceRef = { tenantId: device.tenant_id, deviceId: device.id, deviceName: device.name };
  const now = isoNow();

  const metricStatements = metrics.map((sample) =>
    env.DB.prepare(
      `INSERT OR IGNORE INTO metric_samples
         (tenant_id, device_id, ts, cpu_percent, memory_total_bytes, memory_available_bytes, disks_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      device.tenant_id,
      device.id,
      sample.ts,
      sample.cpuPercent,
      sample.memoryTotalBytes,
      sample.memoryAvailableBytes,
      JSON.stringify(sample.disks),
      now,
    ),
  );
  const metricResults = metricStatements.length > 0 ? await env.DB.batch(metricStatements) : [];
  const acceptedMetrics: typeof metrics = [];
  metricResults.forEach((result, index) => {
    if ((result.meta?.changes ?? 0) > 0) {
      const sample = metrics[index];
      if (sample) acceptedMetrics.push(sample);
    }
  });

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

  // Telemetry proves the device is alive; clear any open offline alert.
  try {
    if (acceptedMetrics.length > 0 || acceptedEvents.length > 0) {
      await resolveAlert(env, device.tenant_id, device.id, "offline");
    }
  } catch (error) {
    console.error("telemetry: offline alert resolve failed", error);
  }

  for (const sample of acceptedMetrics) {
    try {
      await evaluateMetricSample(env, deviceRef, sample);
    } catch (error) {
      console.error("telemetry: metric alert evaluation failed", error);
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
    acceptedMetrics: acceptedMetrics.length,
    acceptedEvents: acceptedEvents.length,
  });
}
