import { describe, expect, it } from "vitest";

import { computeNextRun, describeSchedule } from "@/lib/matrix/tasks";
import { isRuntimeMode } from "@/lib/matrix/types";

describe("matrix task scheduling", () => {
  describe("computeNextRun", () => {
    it("resolves 'immediate' to the from time", () => {
      const from = new Date("2026-06-15T10:00:00Z");
      const next = computeNextRun("immediate", from);
      expect(next?.getTime()).toBe(from.getTime());
    });

    it("resolves an ISO timestamp one-time", () => {
      const from = new Date("2026-06-15T10:00:00Z");
      const scheduled = "2026-12-24T12:30:00Z";
      const next = computeNextRun(scheduled, from);
      expect(next?.getTime()).toBe(new Date(scheduled).getTime());
    });

    it("schedules 'every day at 12:30' as 30 12 * * *", () => {
      const from = new Date("2026-06-15T10:00:00Z"); // 10:00 UTC
      const next = computeNextRun("30 12 * * *", from);
      expect(next).not.toBeNull();
      // Same day at 12:30 UTC (15 min field is 30, hour 12).
      expect(next!.getUTCHours()).toBe(12);
      expect(next!.getUTCMinutes()).toBe(30);
      expect(next!.getTime()).toBeGreaterThan(from.getTime());
    });

    it("rolls to the next day when the time already passed", () => {
      const from = new Date("2026-06-15T13:00:00Z"); // 13:00, past 12:30
      const next = computeNextRun("30 12 * * *", from);
      expect(next).not.toBeNull();
      expect(next!.getUTCDate()).toBe(16);
      expect(next!.getUTCHours()).toBe(12);
      expect(next!.getUTCMinutes()).toBe(30);
    });

    it("honors a day-of-week constraint", () => {
      // Every Monday at 09:00: 0 9 * * 1 (dow 1 = Monday)
      // 2026-06-16 is a Tuesday; next Monday is 2026-06-22.
      const from = new Date("2026-06-16T08:00:00Z");
      const next = computeNextRun("0 9 * * 1", from);
      expect(next).not.toBeNull();
      expect(next!.getUTCDay()).toBe(1);
      expect(next!.getUTCHours()).toBe(9);
      expect(next!.getUTCDate()).toBe(22);
    });

    it("supports a step minutes expression */15", () => {
      const from = new Date("2026-06-15T10:07:00Z");
      const next = computeNextRun("*/15 * * * *", from);
      expect(next).not.toBeNull();
      expect(next!.getUTCMinutes()).toBe(15);
    });

    it("returns null for a malformed cron (wrong field count)", () => {
      expect(computeNextRun("30 12 *", new Date())).toBeNull();
    });

    it("handles comma lists", () => {
      const from = new Date("2026-06-15T00:05:00Z");
      const next = computeNextRun("0,30 * * * *", from);
      expect(next).not.toBeNull();
      expect(next!.getUTCMinutes()).toBe(30);
    });
  });

  describe("describeSchedule", () => {
    it("labels immediate", () => {
      expect(describeSchedule("immediate")).toBe("immediate");
    });
    it("labels a cron expression", () => {
      expect(describeSchedule("30 12 * * *")).toBe("cron: 30 12 * * *");
    });
    it("labels an ISO timestamp", () => {
      expect(describeSchedule("2026-12-24T12:30:00Z")).toContain("once @");
    });
  });

  describe("isRuntimeMode", () => {
    it("accepts the three modes", () => {
      expect(isRuntimeMode("chat")).toBe(true);
      expect(isRuntimeMode("agent")).toBe(true);
      expect(isRuntimeMode("persona")).toBe(true);
    });
    it("rejects unknown strings", () => {
      expect(isRuntimeMode("assistant")).toBe(false);
      expect(isRuntimeMode("")).toBe(false);
    });
  });
});

describe("matrix room map parsing", () => {
  it("keeps the full room id when it contains colons", async () => {
    const { parseRoomMap } = await import("@/lib/matrix/oversight");
    const map = parseRoomMap(
      "!opaque:matrix.example.com:control,#general:matrix.example.com:general",
    );
    expect(map["!opaque:matrix.example.com"]?.role).toBe("control");
    expect(map["#general:matrix.example.com"]?.role).toBe("general");
  });
});
