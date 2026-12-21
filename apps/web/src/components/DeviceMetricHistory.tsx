import { Activity, CircleAlert, LoaderCircle, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { friendlyError } from "#/lib/format";
import {
  getDeviceMetricHistoryFn,
  type DeviceMetricHistory as DeviceMetricHistoryData,
  type MetricHistoryRange,
} from "#/server/functions/monitoring";

const RANGE_OPTIONS: Array<{ value: MetricHistoryRange; label: string }> = [
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
  { value: "90d", label: "90d" },
];

const CHART_WIDTH = 640;
const CHART_HEIGHT = 150;
const PAD_LEFT = 34;
const PAD_RIGHT = 10;
const PAD_TOP = 10;
const PAD_BOTTOM = 22;

function polyline(values: number[]): string {
  if (values.length === 0) return "";
  const plotWidth = CHART_WIDTH - PAD_LEFT - PAD_RIGHT;
  const plotHeight = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM;
  const step = values.length > 1 ? plotWidth / (values.length - 1) : 0;
  return values
    .map((value, index) => {
      const x = PAD_LEFT + index * step;
      const y = PAD_TOP + (1 - Math.max(0, Math.min(100, value)) / 100) * plotHeight;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

function formatAxisTime(ts: string, range: MetricHistoryRange): string {
  const date = new Date(ts);
  if (!Number.isFinite(date.getTime())) return "";
  if (range === "24h") {
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

function MetricChart({
  title,
  avg,
  max,
  testId,
}: {
  title: string;
  avg: number[];
  max: number[];
  testId: string;
}) {
  const avgPoints = useMemo(() => polyline(avg), [avg]);
  const maxPoints = useMemo(() => polyline(max), [max]);
  return (
    <div className="rounded-lg border border-line bg-sunken p-3" data-testid={testId}>
      <div className="mb-1 flex items-center justify-between text-[11px]">
        <span className="font-semibold text-mist-200">{title}</span>
        <span className="flex items-center gap-3 text-mist-500">
          <span className="flex items-center gap-1"><span className="inline-block h-0.5 w-4 bg-emerald-400" /> avg</span>
          <span className="flex items-center gap-1"><span className="inline-block h-0.5 w-4 border-t border-dashed border-amber-400" /> peak</span>
        </span>
      </div>
      <svg viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`} className="h-[150px] w-full" role="img" aria-label={title}>
        {[0, 25, 50, 75, 100].map((tick) => {
          const y = PAD_TOP + (1 - tick / 100) * (CHART_HEIGHT - PAD_TOP - PAD_BOTTOM);
          return (
            <g key={tick}>
              <line x1={PAD_LEFT} x2={CHART_WIDTH - PAD_RIGHT} y1={y} y2={y} stroke="currentColor" strokeOpacity="0.12" strokeWidth="1" className="text-mist-400" />
              <text x={PAD_LEFT - 5} y={y + 3} textAnchor="end" fontSize="9" fill="currentColor" fillOpacity="0.5" className="text-mist-400">{tick}%</text>
            </g>
          );
        })}
        {maxPoints && <polyline points={maxPoints} fill="none" stroke="rgb(251 191 36)" strokeWidth="1" strokeDasharray="3 3" strokeOpacity="0.7" />}
        {avgPoints && <polyline points={avgPoints} fill="none" stroke="rgb(52 211 153)" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />}
      </svg>
    </div>
  );
}

export function DeviceMetricHistory({ deviceId }: { deviceId: string }) {
  const [range, setRange] = useState<MetricHistoryRange>("24h");
  const [data, setData] = useState<DeviceMetricHistoryData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    getDeviceMetricHistoryFn({ data: { deviceId, range } })
      .then((result) => {
        if (!active) return;
        setData(result);
      })
      .catch((cause) => {
        if (!active) return;
        setError(friendlyError(cause));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [deviceId, range, refreshTick]);

  const points = data?.points ?? [];
  const cpuAvg = points.map((point) => point.cpuAvg);
  const cpuMax = points.map((point) => point.cpuMax);
  const memAvg = points.map((point) => point.memoryUsedAvgPercent);
  const memMax = points.map((point) => point.memoryUsedMaxPercent);
  const firstTs = points[0]?.ts ?? "";
  const lastTs = points[points.length - 1]?.ts ?? "";

  return (
    <section className="panel overflow-hidden" data-testid="device-metric-history">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-4 py-3.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Activity className="h-4 w-4 text-brand-300" />
            <h2 className="text-sm font-semibold text-mist-100">Performance history</h2>
            {data && (
              <span className="badge badge-muted">
                {points.length} point{points.length === 1 ? "" : "s"} · {data.source === "5m" ? "5-minute" : "hourly"} rollups
              </span>
            )}
          </div>
          <p className="mt-1 text-xs leading-relaxed text-mist-500">
            CPU and memory trend from agent rollups. 5-minute points cover 24h; hourly points are retained for 90 days.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {RANGE_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              className={`btn btn-sm ${range === option.value ? "btn-primary" : ""}`}
              onClick={() => setRange(option.value)}
              data-testid={`history-range-${option.value}`}
              aria-pressed={range === option.value}
            >
              {option.label}
            </button>
          ))}
          <button
            type="button"
            className="btn btn-sm btn-icon"
            onClick={() => setRefreshTick((value) => value + 1)}
            disabled={loading}
            title="Refresh history"
            aria-label="Refresh performance history"
          >
            {loading ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>
      <div className="space-y-3 px-4 py-3.5">
        {error && (
          <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-400/25 bg-red-400/10 px-3 py-2 text-xs text-red-200">
            <CircleAlert className="mt-0.5 h-3.5 w-3.5 flex-none" />
            <span>{error}</span>
          </div>
        )}
        {loading && !data ? (
          <div className="flex items-center justify-center gap-2 py-8 text-xs text-mist-500">
            <LoaderCircle className="h-4 w-4 animate-spin" /> Loading history.
          </div>
        ) : points.length === 0 ? (
          <div className="rounded-lg border border-line bg-sunken px-4 py-7 text-center text-xs text-mist-500">
            No rollup data for this range yet. History appears after the agent uploads its next rollup.
          </div>
        ) : (
          <>
            <div className="grid gap-3 lg:grid-cols-2">
              <MetricChart title="CPU usage (%)" avg={cpuAvg} max={cpuMax} testId="history-chart-cpu" />
              <MetricChart title="Memory used (%)" avg={memAvg} max={memMax} testId="history-chart-memory" />
            </div>
            <div className="flex justify-between text-[10.5px] text-mist-500">
              <span>{formatAxisTime(firstTs, range)}</span>
              <span>{formatAxisTime(lastTs, range)}</span>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
