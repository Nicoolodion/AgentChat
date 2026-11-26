#!/usr/bin/env python3
"""Deterministic PDF layout audit (no vision model, no rasterizing by default).

Catches the defects that made an agent render and visually inspect every page:
blank/near-empty pages, text running outside the page box, headings orphaned at
the bottom of a page, large unexplained bottom gaps, and unreadably small body
text. `pdf_from_html` runs this automatically; `pdf_check` runs it on demand.

Usage:
    python pdf_audit.py <input.pdf> [options_json]

options_json:
    pages   "1-5,9"  restrict the audit (and previews) to these pages
    render  true     rasterize problematic pages to temp/pdfcheck/*.png
    dpi     80       preview resolution

Prints one JSON line on success. Exits non-zero on unreadable input.
"""
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any, Optional

# A page with fewer characters than this and no images is "near empty".
NEAR_EMPTY_CHARS = 160
# Bottom whitespace fraction that normally means a layout gap, not a section end.
BOTTOM_GAP_FRACTION = 0.40
# Heading detection: at least this much larger than the body median.
HEADING_SCALE = 1.25
HEADING_MIN_SIZE = 13.0
# Bottom fraction where a heading is considered orphaned.
ORPHAN_HEADING_TOP = 0.82


def parse_pages(spec: str, total: int) -> list[int]:
    """Parse a 1-based page spec ("1-5,9") into 0-based indexes."""
    if not spec or not spec.strip():
        return list(range(total))
    wanted: set[int] = set()
    for part in spec.split(","):
        part = part.strip()
        if not part:
            continue
        m = re.fullmatch(r"(\d+)(?:\s*-\s*(\d+))?", part)
        if not m:
            continue
        start = int(m.group(1))
        end = int(m.group(2) or m.group(1))
        if start > end:
            start, end = end, start
        for p in range(max(1, start), min(total, end) + 1):
            wanted.add(p - 1)
    return sorted(wanted) if wanted else list(range(total))


def _union_bbox(chars: list[dict]) -> Optional[tuple[float, float, float, float]]:
    x0 = min((c["x0"] for c in chars), default=None)
    if x0 is None:
        return None
    return (
        x0,
        min(c["top"] for c in chars),
        max(c["x1"] for c in chars),
        max(c["bottom"] for c in chars),
    )


def _median(values: list[float]) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    mid = len(ordered) // 2
    if len(ordered) % 2:
        return ordered[mid]
    return (ordered[mid - 1] + ordered[mid]) / 2


def audit_pdf(input_path: str, options: Optional[dict] = None) -> dict[str, Any]:
    options = options or {}
    want_render = bool(options.get("render"))
    dpi = int(options.get("dpi") or 80)
    # Automatic audits (pdf_from_html) should stay cheap on very large PDFs;
    # an explicit pages= spec always wins.
    max_pages = max(1, min(int(options.get("max_pages") or 60), 500))
    try:
        import pdfplumber  # type: ignore
    except Exception:
        return _audit_with_pypdf(input_path)

    issues: list[dict[str, Any]] = []
    stats: list[list[Any]] = []
    flagged: list[int] = []

    try:
        with pdfplumber.open(input_path) as pdf:
            total = len(pdf.pages)
            page_spec = str(options.get("pages") or "")
            selected = parse_pages(page_spec, total)
            if page_spec.strip():
                selected = selected[:500]
            else:
                selected = selected[:max_pages]
            page_size = [round(pdf.pages[0].width, 1), round(pdf.pages[0].height, 1)]
            for idx in selected:
                page = pdf.pages[idx]
                page_no = idx + 1
                chars = page.chars or []
                images = page.images or []
                width = float(page.width or 0)
                height = float(page.height or 0)
                n = len(chars)
                bbox = _union_bbox(chars)
                fill = (
                    ((bbox[2] - bbox[0]) * (bbox[3] - bbox[1])) / (width * height)
                    if bbox and width and height
                    else 0.0
                )
                bottom = (bbox[3] / height) if bbox and height else 0.0
                sizes = [float(c.get("size") or 0) for c in chars]
                body = _median(sizes)

                page_issues = 0

                def add(code: str, severity: str, detail: str) -> None:
                    nonlocal page_issues
                    page_issues += 1
                    issues.append(
                        {"page": page_no, "code": code, "severity": severity, "detail": detail}
                    )

                if n == 0 and not images:
                    add("blank_page", "error", "no text and no images")
                elif n > 0 and n < NEAR_EMPTY_CHARS and not images and page_no > 1:
                    add(
                        "near_empty_page",
                        "warn",
                        f"only {n} characters and no images",
                    )

                if chars:
                    overflow = 0
                    for c in chars:
                        if (
                            c["x1"] > width + 1
                            or c["x0"] < -1
                            or c["bottom"] > height + 1
                            or c["top"] < -1
                        ):
                            overflow += 1
                    if overflow:
                        add(
                            "text_overflow",
                            "error",
                            f"{overflow} character(s) outside the {width:.0f}x{height:.0f} page box",
                        )

                    if bottom and (height - bbox[3]) / height > BOTTOM_GAP_FRACTION:
                        add(
                            "large_bottom_gap",
                            "info",
                            f"content ends at {bottom * 100:.0f}% of the page",
                        )

                if chars and body and body < 7.5:
                    add("tiny_text", "warn", f"median font size {body:.1f}pt")

                if sizes and width and height:
                    threshold = max(HEADING_MIN_SIZE, body * HEADING_SCALE)
                    large_at_bottom = sum(
                        1
                        for c in chars
                        if (c.get("size") or 0) >= threshold and c["top"] > height * ORPHAN_HEADING_TOP
                    )
                    if large_at_bottom >= 2:
                        add(
                            "heading_orphan",
                            "warn",
                            "heading-like text sits in the bottom 18% of the page",
                        )

                if page_issues:
                    flagged.append(page_no)
                    stats.append(
                        [
                            page_no,
                            n,
                            round(fill, 2),
                            round(bottom, 2),
                            len(images),
                        ]
                    )
    except Exception as exc:  # unreadable/encrypted PDF
        return {"ok": False, "error": f"PDF audit failed: {exc}", "pages": 0, "issues": []}

    errors = [i for i in issues if i["severity"] == "error"]
    warns = [i for i in issues if i["severity"] == "warn"]
    previews: list[dict[str, Any]] = []
    if want_render:
        render_pages = sorted(set(flagged))[:12]
        if render_pages:
            previews = _render_pages(input_path, render_pages, dpi)
    payload: dict[str, Any] = {
        "ok": not errors and not warns,
        "pages": total,
        "page_size": page_size,
        "issues": issues[:40],
        "stats": stats[:40],
        "previews": previews,
    }
    if len(selected) < total:
        payload["audited"] = len(selected)
        payload["note"] = (
            f"audited the first {len(selected)} of {total} pages; pass pages= to audit another range"
        )
    return payload


def _audit_with_pypdf(input_path: str) -> dict[str, Any]:
    """Minimal fallback when pdfplumber is unavailable (page count only)."""
    try:
        from pypdf import PdfReader  # type: ignore

        reader = PdfReader(input_path)
        return {
            "ok": True,
            "pages": len(reader.pages),
            "issues": [],
            "stats": [],
            "previews": [],
            "note": "pdfplumber unavailable: page count only",
        }
    except Exception as exc:
        return {"ok": False, "error": f"PDF audit failed: {exc}", "pages": 0, "issues": []}


def _render_pages(input_path: str, pages: list[int], dpi: int) -> list[dict[str, Any]]:
    """Rasterize the given 1-based pages into temp/pdfcheck/page-<n>.png."""
    import shutil

    pdftoppm = shutil.which("pdftoppm")
    if not pdftoppm:
        return []
    out_dir = Path("temp") / "pdfcheck"
    for old in out_dir.glob("page-*.png"):
        try:
            old.unlink()
        except Exception:
            pass
    out_dir.mkdir(parents=True, exist_ok=True)
    results: list[dict[str, Any]] = []
    for page_no in pages:
        stem = out_dir / f"page-{page_no:02d}"
        try:
            subprocess.run(
                [
                    pdftoppm,
                    "-r",
                    str(max(40, min(dpi, 200))),
                    "-png",
                    "-f",
                    str(page_no),
                    "-l",
                    str(page_no),
                    "-singlefile",
                    input_path,
                    str(stem),
                ],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=60,
            )
            png = stem.with_suffix(".png")
            if png.exists():
                results.append({"page": page_no, "path": str(png)})
        except Exception:
            continue
    return results


def main() -> int:
    if len(sys.argv) < 2:
        print("Usage: pdf_audit.py <input.pdf> [options_json]", file=sys.stderr)
        return 1
    input_path = sys.argv[1]
    options: dict = {}
    if len(sys.argv) > 2:
        try:
            options = json.loads(sys.argv[2])
        except Exception as exc:
            print(f"Invalid options JSON: {exc}", file=sys.stderr)
            return 1
    if not os.path.isfile(input_path):
        print(f"Input file not found: {input_path}", file=sys.stderr)
        return 1
    print(json.dumps(audit_pdf(input_path, options)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
