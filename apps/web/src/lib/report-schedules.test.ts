import { describe, expect, it } from "vitest";
import {
  isReportScheduleDue,
  reportScheduleLabel,
  reportScheduleReportLabel,
  reportScheduleSlotUtc,
} from "./report-schedules";

describe("scheduled report timing", () => {
  it("computes the most recent daily UTC slot", () => {
    const now = Date.UTC(2026, 11, 19, 12, 30); // 2026-12-19 12:30 UTC
    expect(reportScheduleSlotUtc({ frequency: "daily", weekday: 0, hourUtc: 6, minuteUtc: 15 }, now)).toBe(
      Date.UTC(2026, 11, 19, 6, 15),
    );
    expect(reportScheduleSlotUtc({ frequency: "daily", weekday: 0, hourUtc: 18, minuteUtc: 0 }, now)).toBe(
      Date.UTC(2026, 11, 18, 18, 0),
    );
  });

  it("computes weekly slots across week boundaries and year rollover", () => {
    const now = Date.UTC(2026, 11, 19, 7, 0); // Saturday
    expect(reportScheduleSlotUtc({ frequency: "weekly", weekday: 1, hourUtc: 8, minuteUtc: 0 }, now)).toBe(
      Date.UTC(2026, 11, 14, 8, 0),
    );
    expect(reportScheduleSlotUtc({ frequency: "weekly", weekday: 6, hourUtc: 9, minuteUtc: 0 }, now)).toBe(
      Date.UTC(2026, 11, 12, 9, 0),
    );
    const newYear = Date.UTC(2027, 0, 1, 1, 0);
    expect(reportScheduleSlotUtc({ frequency: "weekly", weekday: 4, hourUtc: 6, minuteUtc: 0 }, newYear)).toBe(
      Date.UTC(2026, 11, 31, 6, 0),
    );
  });

  it("allows a 15-minute grace window and suppresses repeated attempts for the same slot", () => {
    const schedule = { enabled: true, frequency: "daily", weekday: 0, hourUtc: 6, minuteUtc: 0 };
    const slot = Date.UTC(2026, 11, 19, 6, 0);
    expect(isReportScheduleDue(schedule, slot, null)).toBe(true);
    expect(isReportScheduleDue(schedule, slot + 14 * 60_000, null)).toBe(true);
    expect(isReportScheduleDue(schedule, slot + 16 * 60_000, null)).toBe(false);
    expect(isReportScheduleDue(schedule, slot + 60_000, new Date(slot).toISOString())).toBe(false);
    expect(isReportScheduleDue({ ...schedule, enabled: false }, slot, null)).toBe(false);
    expect(
      isReportScheduleDue(schedule, Date.UTC(2026, 11, 19, 5, 59), null),
    ).toBe(false);
  });

  it("formats schedule and report labels", () => {
    expect(reportScheduleLabel({ frequency: "daily", weekday: 0, hourUtc: 6, minuteUtc: 5 })).toBe(
      "Daily at 06:05 UTC",
    );
    expect(reportScheduleLabel({ frequency: "weekly", weekday: 1, hourUtc: 14, minuteUtc: 0 })).toBe(
      "Weekly on Monday at 14:00 UTC",
    );
    expect(reportScheduleReportLabel("all")).toBe("All four CSV reports");
    expect(reportScheduleReportLabel("vulnerabilities")).toBe("Vulnerability findings");
  });
});
