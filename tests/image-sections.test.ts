import { describe, expect, it } from "vitest";

import { parseImageSections } from "@/lib/agent/orchestrator";

const labels = ["temp/pdfcheck/page-01.png", "temp/pdfcheck/page-02.png", "temp/pdfcheck/page-03.png"];

describe("parseImageSections", () => {
  it("splits a multi-image answer into per-image sections", () => {
    const content = [
      "Image 1 (temp/pdfcheck/page-01.png):",
      "Cover is clean.",
      "",
      "Image 2 (temp/pdfcheck/page-02.png):",
      "Column overflow at the bottom.",
      "",
      "Image 3 (temp/pdfcheck/page-03.png):",
      "Page is blank.",
    ].join("\n");

    const { sections } = parseImageSections(content, labels);
    expect(sections.size).toBe(3);
    expect(sections.get(0)).toContain("Cover");
    expect(sections.get(1)).toContain("overflow");
    expect(sections.get(2)).toContain("blank");
  });

  it("leaves a missing image unresolved instead of pretending it was covered", () => {
    const content = [
      "**Image 1 (temp/pdfcheck/page-01.png):** Cover looks fine.",
      "",
      "### Image 3 (temp/pdfcheck/page-03.png): page 3 is fine.",
    ].join("\n");

    const { sections } = parseImageSections(content, labels);
    expect(sections.size).toBe(2);
    expect(sections.has(1)).toBe(false);
  });

  it("rejects a generic answer with no per-image markers (the old single-image bug)", () => {
    const { sections } = parseImageSections(
      "I can only see one page in the image; it looks clean.",
      labels,
    );
    expect(sections.size).toBe(0);
  });

  it("extracts a cross-image synthesis and removes it from the last section", () => {
    const content = [
      "Image 1: First page.",
      "Image 2: Second page.",
      "",
      "Cross-image: Both pages use the same header.",
    ].join("\n");

    const { sections, cross } = parseImageSections(content, ["a.png", "b.png"]);
    expect(cross).toBe("Both pages use the same header.");
    expect(sections.get(1)).toBe("Second page.");
    expect(sections.get(1)).not.toContain("Cross-image");
  });

  it("ignores image numbers outside the requested range", () => {
    const content = "Image 1: fine.\nImage 9: should be ignored.";
    const { sections } = parseImageSections(content, ["a.png"]);
    expect(sections.size).toBe(1);
    expect(sections.has(8)).toBe(false);
  });
});
