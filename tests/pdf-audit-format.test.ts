import { describe, expect, it } from "vitest";

import { formatPdfAudit } from "@/lib/agent/orchestrator";

describe("formatPdfAudit", () => {
  it("never reports a missing audit as OK", () => {
    expect(formatPdfAudit(undefined)).toMatch(/MISSING/i);
  });

  it("treats an audit without a page count as incomplete, not OK", () => {
    const text = formatPdfAudit({
      ok: true,
      issues: [],
    });
    expect(text).toMatch(/INCOMPLETE/i);
    expect(text).not.toMatch(/: OK/i);
  });

  it("reports a clean complete audit with its page count", () => {
    const text = formatPdfAudit({ ok: true, pages: 7, issues: [] });
    expect(text).toContain("7 pages");
    expect(text).toContain("OK");
  });

  it("leads with the error count when the audit found errors", () => {
    const text = formatPdfAudit({
      ok: false,
      pages: 7,
      issues: [
        { page: 3, code: "text_overflow", severity: "error", detail: "12 characters below the footer" },
      ],
    });
    expect(text).toMatch(/FOUND 1 ERROR/i);
    expect(text).toContain("p3");
    expect(text).toContain("text_overflow");
  });

  it("flags a failed audit that carries no issue details", () => {
    const text = formatPdfAudit({ ok: false, pages: 7, issues: [] });
    expect(text).toMatch(/FAILED/i);
  });
});
