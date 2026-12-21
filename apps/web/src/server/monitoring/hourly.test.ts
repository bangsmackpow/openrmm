import { describe, expect, it } from "vitest";
import { downsampleMetricHistory, mergeHourlyRollup, type DeviceMetricHistoryPoint } from "./hourly";

describe("hourly metric rollups", () => {
  it("merges weighted averages and preserves peaks across 5-minute rollups", () => {
    const first = mergeHourlyRollup(null, {
      samples: 2,
      cpuAvg: 20,
      cpuMin: 10,
      cpuMax: 30,
      memoryUsedAvgPercent: 40,
      memoryUsedMaxPercent: 45,
    });
    expect(first).toEqual({
      samples: 2,
      cpuAvg: 20,
      cpuMin: 10,
      cpuMax: 30,
      memoryUsedAvgPercent: 40,
      memoryUsedMaxPercent: 45,
    });
    const second = mergeHourlyRollup(first, {
      samples: 6,
      cpuAvg: 60,
      cpuMin: 50,
      cpuMax: 70,
      memoryUsedAvgPercent: 60,
      memoryUsedMaxPercent: 65,
    });
    expect(second.samples).toBe(8);
    expect(second.cpuAvg).toBe(50);
    expect(second.cpuMin).toBe(10);
    expect(second.cpuMax).toBe(70);
    expect(second.memoryUsedAvgPercent).toBe(55);
    expect(second.memoryUsedMaxPercent).toBe(65);
  });

  it("downsamples while preserving the total sample count and maxima", () => {
    const points: DeviceMetricHistoryPoint[] = Array.from({ length: 10 }, (_, index) => ({
      ts: `2026-12-21T0${index}:00:00.000Z`,
      samples: 1,
      cpuAvg: index * 5,
      cpuMax: index * 5 + 2,
      memoryUsedAvgPercent: 50,
      memoryUsedMaxPercent: index === 7 ? 99 : 55,
    }));
    const downsampled = downsampleMetricHistory(points, 4);
    expect(downsampled.length).toBeLessThanOrEqual(4);
    expect(downsampled.reduce((sum, point) => sum + point.samples, 0)).toBe(10);
    expect(Math.max(...downsampled.map((point) => point.cpuMax))).toBe(47);
    expect(Math.max(...downsampled.map((point) => point.memoryUsedMaxPercent))).toBe(99);
    expect(downsampled[0]?.ts).toBe(points[0]?.ts);
  });
});
