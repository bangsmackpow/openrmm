import type { TelemetryRollup } from "@rmm/protocol";
import { isoNow } from "#/server/gateway/shared";

export const HOURLY_ROLLUP_RETENTION_DAYS = 90;
const MAX_HISTORY_POINTS = 180;

export type MetricHistoryRange = "24h" | "7d" | "30d" | "90d";

export interface HourlyRollup {
  hourStart: string;
  samples: number;
  cpuAvg: number;
  cpuMin: number;
  cpuMax: number;
  memoryUsedAvgPercent: number;
  memoryUsedMaxPercent: number;
}

export interface DeviceMetricHistoryPoint {
  ts: string;
  samples: number;
  cpuAvg: number;
  cpuMax: number;
  memoryUsedAvgPercent: number;
  memoryUsedMaxPercent: number;
}

/** Weighted merge of a 5-minute agent rollup into an hourly aggregate. */
export function mergeHourlyRollup(
  existing: Omit<HourlyRollup, "hourStart"> | null,
  rollup: {
    samples: number;
    cpuAvg: number;
    cpuMin: number;
    cpuMax: number;
    memoryUsedAvgPercent: number;
    memoryUsedMaxPercent: number;
  },
): Omit<HourlyRollup, "hourStart"> {
  const samples = Math.max(1, Math.round(rollup.samples));
  if (!existing || existing.samples <= 0) {
    return {
      samples,
      cpuAvg: rollup.cpuAvg,
      cpuMin: rollup.cpuMin,
      cpuMax: rollup.cpuMax,
      memoryUsedAvgPercent: rollup.memoryUsedAvgPercent,
      memoryUsedMaxPercent: rollup.memoryUsedMaxPercent,
    };
  }
  const total = existing.samples + samples;
  return {
    samples: total,
    cpuAvg: (existing.cpuAvg * existing.samples + rollup.cpuAvg * samples) / total,
    cpuMin: Math.min(existing.cpuMin, rollup.cpuMin),
    cpuMax: Math.max(existing.cpuMax, rollup.cpuMax),
    memoryUsedAvgPercent:
      (existing.memoryUsedAvgPercent * existing.samples + rollup.memoryUsedAvgPercent * samples) / total,
    memoryUsedMaxPercent: Math.max(existing.memoryUsedMaxPercent, rollup.memoryUsedMaxPercent),
  };
}

function hourStartFor(bucketStart: string): string | null {
  const timestamp = Date.parse(bucketStart);
  if (!Number.isFinite(timestamp)) return null;
  const date = new Date(timestamp);
  date.setUTCMinutes(0, 0, 0);
  return date.toISOString();
}

/** Upsert one agent 5-minute rollup into the hourly retention table. */
export async function recordHourlyRollup(
  env: Env,
  tenantId: string,
  deviceId: string,
  rollup: TelemetryRollup,
): Promise<void> {
  const hourStart = hourStartFor(rollup.bucketStart);
  if (!hourStart) return;
  const existing = await env.DB.prepare(
    `SELECT samples, cpu_avg, cpu_min, cpu_max, memory_used_avg_percent, memory_used_max_percent
       FROM metric_hourly_rollups
      WHERE device_id = ? AND hour_start = ?`,
  )
    .bind(deviceId, hourStart)
    .first<{
      samples: number;
      cpu_avg: number;
      cpu_min: number;
      cpu_max: number;
      memory_used_avg_percent: number;
      memory_used_max_percent: number;
    }>();
  const merged = mergeHourlyRollup(
    existing
      ? {
          samples: existing.samples,
          cpuAvg: existing.cpu_avg,
          cpuMin: existing.cpu_min,
          cpuMax: existing.cpu_max,
          memoryUsedAvgPercent: existing.memory_used_avg_percent,
          memoryUsedMaxPercent: existing.memory_used_max_percent,
        }
      : null,
    rollup,
  );
  await env.DB.prepare(
    `INSERT INTO metric_hourly_rollups
       (tenant_id, device_id, hour_start, samples, cpu_avg, cpu_min, cpu_max,
        memory_used_avg_percent, memory_used_max_percent, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(device_id, hour_start) DO UPDATE SET
       tenant_id = excluded.tenant_id,
       samples = excluded.samples,
       cpu_avg = excluded.cpu_avg,
       cpu_min = excluded.cpu_min,
       cpu_max = excluded.cpu_max,
       memory_used_avg_percent = excluded.memory_used_avg_percent,
       memory_used_max_percent = excluded.memory_used_max_percent,
       created_at = excluded.created_at`,
  )
    .bind(
      tenantId,
      deviceId,
      hourStart,
      merged.samples,
      merged.cpuAvg,
      merged.cpuMin,
      merged.cpuMax,
      merged.memoryUsedAvgPercent,
      merged.memoryUsedMaxPercent,
      isoNow(),
    )
    .run();
}

/** Downsamples history to at most maxPoints buckets, preserving averages and maxima. */
export function downsampleMetricHistory(
  points: DeviceMetricHistoryPoint[],
  maxPoints = MAX_HISTORY_POINTS,
): DeviceMetricHistoryPoint[] {
  if (points.length <= maxPoints || maxPoints < 1) return points;
  const bucketSize = Math.ceil(points.length / maxPoints);
  const output: DeviceMetricHistoryPoint[] = [];
  for (let i = 0; i < points.length; i += bucketSize) {
    const bucket = points.slice(i, i + bucketSize);
    const samples = bucket.reduce((sum, point) => sum + Math.max(1, point.samples), 0);
    const weighted = (pick: (point: DeviceMetricHistoryPoint) => number) =>
      bucket.reduce((sum, point) => sum + pick(point) * Math.max(1, point.samples), 0) / samples;
    output.push({
      ts: bucket[0]!.ts,
      samples,
      cpuAvg: weighted((point) => point.cpuAvg),
      cpuMax: Math.max(...bucket.map((point) => point.cpuMax)),
      memoryUsedAvgPercent: weighted((point) => point.memoryUsedAvgPercent),
      memoryUsedMaxPercent: Math.max(...bucket.map((point) => point.memoryUsedMaxPercent)),
    });
  }
  return output;
}

interface RollupHistoryRow {
  bucket_start?: string;
  hour_start?: string;
  samples: number;
  cpu_avg: number;
  cpu_max: number;
  memory_used_avg_percent: number;
  memory_used_max_percent: number;
}

export interface DeviceMetricHistory {
  range: MetricHistoryRange;
  source: "5m" | "hourly";
  points: DeviceMetricHistoryPoint[];
  generatedAt: string;
}

export async function loadDeviceMetricHistory(
  env: Env,
  tenantId: string,
  deviceId: string,
  range: MetricHistoryRange,
  nowMs = Date.now(),
): Promise<DeviceMetricHistory> {
  const hours = range === "24h" ? 24 : range === "7d" ? 24 * 7 : range === "30d" ? 24 * 30 : 24 * 90;
  const cutoff = new Date(nowMs - hours * 60 * 60 * 1000).toISOString();
  let rows: RollupHistoryRow[];
  let source: "5m" | "hourly";
  if (range === "24h") {
    source = "5m";
    const result = await env.DB.prepare(
      `SELECT bucket_start, samples, cpu_avg, cpu_max, memory_used_avg_percent, memory_used_max_percent
         FROM metric_rollups
        WHERE tenant_id = ? AND device_id = ? AND bucket_start >= ?
        ORDER BY bucket_start ASC`,
    )
      .bind(tenantId, deviceId, cutoff)
      .all<RollupHistoryRow>();
    rows = result.results ?? [];
  } else {
    source = "hourly";
    const result = await env.DB.prepare(
      `SELECT hour_start, samples, cpu_avg, cpu_max, memory_used_avg_percent, memory_used_max_percent
         FROM metric_hourly_rollups
        WHERE tenant_id = ? AND device_id = ? AND hour_start >= ?
        ORDER BY hour_start ASC`,
    )
      .bind(tenantId, deviceId, cutoff)
      .all<RollupHistoryRow>();
    rows = result.results ?? [];
  }
  const points = rows.map((row) => ({
    ts: row.bucket_start ?? row.hour_start ?? "",
    samples: row.samples,
    cpuAvg: row.cpu_avg,
    cpuMax: row.cpu_max,
    memoryUsedAvgPercent: row.memory_used_avg_percent,
    memoryUsedMaxPercent: row.memory_used_max_percent,
  }));
  return {
    range,
    source,
    points: downsampleMetricHistory(points),
    generatedAt: isoNow(),
  };
}
