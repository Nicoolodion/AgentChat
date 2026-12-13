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

  it("renders per-page geometry so the agent does not need pdfplumber", () => {
    const text = formatPdfAudit({
      ok: true,
      pages: 2,
      issues: [],
      geometry: [
        {
          page: 1,
          chars: 1200,
          fill: 0.6,
          text_bottom: 0.8,
          images: 0,
          columns: [660, 640],
          page_height: 842,
          boxes: [[723, 786, 487]],
          gap_to_box: 50,
          gap_to_footer: 20,
        },
        {
          page: 2,
          chars: 900,
          fill: 0.5,
          text_bottom: 0.72,
          images: 1,
          columns: null,
          page_height: 842,
          boxes: [],
        },
      ],
    });
    expect(text).toContain("Page geometry");
    expect(text).toContain("p1: content to 80%");
    expect(text).toContain("columns 78% / 76%");
    expect(text).toContain("lowest box 86%-93%");
    expect(text).toContain("gap to footer 20pt");
    expect(text).toContain("gap to box 50pt");
    expect(text).toContain("p2: content to 72%, 1 image(s)");
  });
});
