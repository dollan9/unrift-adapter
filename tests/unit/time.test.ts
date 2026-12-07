import { describe, expect, it } from "vitest";
import { dateInZone, dayRange, isWithin, isValidDateString } from "../../src/time.js";

describe("time helpers", () => {
  it("derives the calendar date in a timezone", () => {
    expect(dateInZone(new Date("2026-12-07T23:30:00.000Z"), "Europe/Stockholm")).toBe(
      "2026-12-08",
    );
    expect(dateInZone(new Date("2026-07-01T22:30:00.000Z"), "Europe/Stockholm")).toBe(
      "2026-07-02",
    );
    expect(dateInZone(new Date("2026-12-07T10:00:00.000Z"), "UTC")).toBe("2026-12-07");
  });

  it("computes UTC boundaries for a local day in winter and summer", () => {
    const winter = dayRange("2026-12-07", "Europe/Stockholm");
    expect(winter.start.toISOString()).toBe("2026-12-06T23:00:00.000Z");
    expect(winter.end.toISOString()).toBe("2026-12-07T23:00:00.000Z");

    const summer = dayRange("2026-07-01", "Europe/Stockholm");
    expect(summer.start.toISOString()).toBe("2026-06-30T22:00:00.000Z");
    expect(summer.end.toISOString()).toBe("2026-07-01T22:00:00.000Z");
  });

  it("handles the spring DST transition day", () => {
    const range = dayRange("2026-03-29", "Europe/Stockholm");
    expect(range.start.toISOString()).toBe("2026-03-28T23:00:00.000Z");
    expect(range.end.toISOString()).toBe("2026-03-29T22:00:00.000Z");
    expect(range.end.getTime() - range.start.getTime()).toBe(23 * 60 * 60 * 1000);
  });

  it("validates YYYY-MM-DD strings strictly", () => {
    expect(isValidDateString("2026-12-07")).toBe(true);
    expect(isValidDateString("2024-02-29")).toBe(true);
    expect(isValidDateString("2026-02-29")).toBe(false);
    expect(isValidDateString("2026-02-30")).toBe(false);
    expect(isValidDateString("2026-13-01")).toBe(false);
    expect(isValidDateString("07-12-2026")).toBe(false);
  });

  it("checks inclusivity of the start and exclusivity of the end", () => {
    const range = dayRange("2026-12-07", "Europe/Stockholm");
    expect(isWithin(range.start.toISOString(), range)).toBe(true);
    expect(isWithin(range.end.toISOString(), range)).toBe(false);
    expect(isWithin(null, range)).toBe(false);
    expect(isWithin("not-a-date", range)).toBe(false);
  });
});
