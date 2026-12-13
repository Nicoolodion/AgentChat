---
skill: pdf
description: "Generate PDF documents from HTML using Playwright + Paged.js. Paged.js is served locally by the sandbox, so pagination, headers/footers and page numbers work offline. Page setup (size, orientation, margins, scale) and PDF metadata can be set directly on the pdf_from_html tool."
routes:
  - name: HTML-to-PDF
    condition: "User wants a formatted PDF report, documentation, or book"
    reference: "references/html-route.md"
dependencies:
  - name: "playwright"
    check: "npx playwright --version"
  - name: "nodejs"
    check: "node --version"
quality_standards:
  - "Use Paged.js for pagination control"
  - "Include @page CSS rules for margins"
  - "Cover page with title, date, and author"
  - "Headers and footers with page numbers"
  - "Print-optimized typography"
---

# PDF Skill

## Routing

**HTML-to-PDF** (`references/html-route.md`) — The default and recommended route.

Generate a well-structured HTML file with CSS print styling, then convert to PDF using the sandbox's `pdf_from_html` tool (which uses Playwright + Paged.js).

## File Structure

```
pdf/
├── SKILL.md                       ← This file (routing + rules)
├── references/
│   └── html-route.md              → HTML-to-PDF patterns and examples
├── scripts/
│   └── html_to_pdf.py             → Playwright conversion script
└── assets/
    └── templates/
        ├── cover-styles/          → Sample cover page CSS
        └── DNS_AdGuard_Dokumentation.html  → Production example
```

## Workflow

1. Read `references/html-route.md` for the full pattern guide
2. Create an HTML file in the workspace `output/` directory
3. Add the Paged.js script tag and `@page` CSS rules. The sandbox ships the polyfill in its image (`app/scripts/assets/paged.polyfill.js`) and serves it for any Paged.js script URL, so no network/CDN access is required.
4. Call `pdf_from_html` to convert. Prefer its `page_size`, `orientation`, `margin`, `print_background` and `scale` arguments over fighting CSS page setup; use `metadata` for title/author/subject. `pagedjs.rendered` in the result tells you whether Paged.js actually ran.
5. Verify the output PDF with its deterministic audit (or `pdf_check`). Read the issue list and the per-page geometry (content bottom, column ends, boxed elements) instead of re-measuring with pdfplumber. Use `render=true` only for a genuinely visual question and batch the page previews into ONE `image_analyze` call (up to 15).

## Quality Standards

- **Paged.js integration**: Include `<script src="https://unpkg.com/pagedjs/dist/paged.polyfill.js"></script>` for automatic pagination. The sandbox serves this locally from its image (offline-safe); the URL is only a stable identifier.
- **Page setup**: set `page_size`, `orientation`, `margin`, `print_background` and `scale` on the `pdf_from_html` call when you need to override the CSS `@page` rule.
- **Cover page**: First page should be visually distinct (larger title, subtitle, date)
- **Print typography**: Use pt units, avoid viewport-relative sizing
- **Color**: Ensure grayscale readability; avoid pure black backgrounds
- **Page breaks**: Use `break-before: page` for major sections

## Example Quick Start

Create `output/report.html`:

```html
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <title>Report</title>
  <script src="https://unpkg.com/pagedjs/dist/paged.polyfill.js"></script>
  <style>
    @page { size: A4; margin: 2cm; }
    @page :first { margin-top: 0; }
    body { font-family: Georgia, serif; line-height: 1.6; }
    h1 { break-before: page; }
  </style>
</head>
<body>
  <h1>Title</h1>
  <p>Content...</p>
</body>
</html>
```

Then call `pdf_from_html` with `html_path: "output/report.html"` and `output_path: "output/report.pdf"`.
