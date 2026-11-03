import { describe, expect, it } from "vitest";

import {
  contentDispositionValue,
  resolveDownloadContent,
} from "@/lib/download-content";

describe("resolveDownloadContent", () => {
  it("never renders HTML inline, even when preview is requested", () => {
    const content = resolveDownloadContent("payload.html", true);
    expect(content.disposition).toBe("attachment");
    expect(content.contentType).toBe("application/octet-stream");
    expect(content.headers["X-Content-Type-Options"]).toBe("nosniff");
  });

  it("never renders SVG or script files inline", () => {
    for (const name of ["icon.svg", "app.js", "page.xhtml", "style.css"]) {
      const content = resolveDownloadContent(name, true);
      expect(content.disposition).toBe("attachment");
      expect(content.contentType).toBe("application/octet-stream");
    }
  });

  it("renders allowlisted raster images inline", () => {
    const content = resolveDownloadContent("photo.PNG", true);
    expect(content.disposition).toBe("inline");
    expect(content.contentType).toBe("image/png");
  });

  it("renders PDFs inline for the in-app viewer", () => {
    const content = resolveDownloadContent("report.pdf", true);
    expect(content.disposition).toBe("inline");
    expect(content.contentType).toBe("application/pdf");
  });

  it("serves text as inert text/plain with a sandbox CSP", () => {
    const content = resolveDownloadContent("notes.md", true);
    expect(content.disposition).toBe("inline");
    expect(content.contentType).toBe("text/plain; charset=utf-8");
    expect(content.headers["Content-Security-Policy"]).toContain("sandbox");
  });

  it("forces a download when the client did not ask for a preview", () => {
    const content = resolveDownloadContent("photo.png", false);
    expect(content.disposition).toBe("attachment");
    expect(content.contentType).toBe("application/octet-stream");
  });

  it("ignores attacker-controlled extensions with path separators", () => {
    const content = resolveDownloadContent("../../evil.html", true);
    expect(content.disposition).toBe("attachment");
  });
});

describe("contentDispositionValue", () => {
  it("strips characters that could inject a header", () => {
    const value = contentDispositionValue("attachment", 'a"\r\nSet-Cookie: x=1.txt');
    expect(value).not.toContain("\r");
    expect(value).not.toContain("\n");
    // One `_` each for the quote, CR, and LF.
    expect(value).toContain('filename="a___Set-Cookie: x=1.txt"');
    expect(value).toContain("filename*=UTF-8''");
  });
});
