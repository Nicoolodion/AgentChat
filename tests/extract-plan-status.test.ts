import { describe, expect, it } from "vitest";

import { extractPlanStatus } from "@/lib/agent/orchestrator";

describe("extractPlanStatus", () => {
  it("extracts the Status line from a plan", () => {
    const plan = ["# Plan", "## Step 1", "Status: In progress", "Details here"].join("\n");
    expect(extractPlanStatus(plan)).toBe("In progress");
  });

  it("is case-insensitive and tolerant of leading whitespace", () => {
    const plan = ["# Plan", "   status: Done", "## Next"].join("\n");
    expect(extractPlanStatus(plan)).toBe("Done");
  });

  it("trims surrounding whitespace from the status value", () => {
    const plan = "# Plan\nStatus:   waiting on review   \n";
    expect(extractPlanStatus(plan)).toBe("waiting on review");
  });

  it("handles CRLF line endings", () => {
    const plan = "# Plan\r\nStatus: Blocked\r\n## Notes\r\n";
    expect(extractPlanStatus(plan)).toBe("Blocked");
  });

  it("returns the last non-blank line when no Status line exists", () => {
    const plan = ["# Plan", "## Step 1", "finish the migration"].join("\n");
    expect(extractPlanStatus(plan)).toBe("finish the migration");
  });

  it("falls through to the last-line fallback when Status has an empty value", () => {
    const plan = ["# Plan", "Status:", "fallback line"].join("\n");
    expect(extractPlanStatus(plan)).toBe("fallback line");
  });

  it("returns empty string for empty / whitespace-only plans", () => {
    expect(extractPlanStatus("")).toBe("");
    expect(extractPlanStatus("   \n  \n")).toBe("");
    expect(extractPlanStatus(undefined as unknown as string)).toBe("");
    expect(extractPlanStatus(null as unknown as string)).toBe("");
  });

  it("caps the status at 200 characters", () => {
    const long = "x".repeat(500);
    const status = extractPlanStatus(`Status: ${long}`);
    expect(status.length).toBe(200);
  });

  it("uses the first Status line when multiple exist", () => {
    const plan = ["Status: First", "Status: Second"].join("\n");
    expect(extractPlanStatus(plan)).toBe("First");
  });
});
