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
# Body text below this is genuinely unreadable. Bibliographies legitimately run
# at ~7-8pt, so a higher threshold produces false positives.
TINY_TEXT_PT = 6.5

# Line-start markers. Numbers are capped at 3 digits so years ("2024.") and
# long decimal values do not read as list markers.
_LIST_MARKER_RE = re.compile(r"^(\d{1,3})[.)]\s+\S")
_BULLET_MARKER_RE = re.compile(r"^[-\u2022*\u2013\u2014]\s+\S")
# Characters that look like the end of a paragraph / list entry.
_TERMINAL_RE = re.compile(r"[.!?:;)\]}\"'\u201d\u2019\u00bb\u2026]$")
# Replacement glyphs that mean a font could not render a character (tofu).
_BAD_GLYPHS = {"\ufffd", "\x00"}
# How many trailing lines count as "the list item starts near the break".
_NEAR_BREAK_LINES = 12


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


def _line_from_words(words: list[dict]) -> dict:
    ordered = sorted(words, key=lambda w: float(w.get("x0") or 0))
    return {
        "text": " ".join(str(w.get("text") or "") for w in ordered).strip(),
        "x0": min(float(w.get("x0") or 0) for w in ordered),
        "x1": max(float(w.get("x1") or 0) for w in ordered),
        "top": min(float(w.get("top") or 0) for w in ordered),
        "bottom": max(float(w.get("bottom") or 0) for w in ordered),
    }


def _group_words(words: list[dict], y_tolerance: float = 3.0) -> list[dict]:
    """Group words into visual lines by their top coordinate."""
    rows: list[tuple[float, list[dict]]] = []
    for word in sorted(words, key=lambda w: (float(w.get("top") or 0), float(w.get("x0") or 0))):
        top = float(word.get("top") or 0)
        for row_top, row_words in rows:
            if abs(top - row_top) <= y_tolerance:
                row_words.append(word)
                break
        else:
            rows.append((top, [word]))
    return [_line_from_words(row_words) for _, row_words in rows]


def _page_segments(page: Any) -> list[list[dict]]:
    """Split a page into reading-order columns.

    Two-column documents break a list item at the bottom of the LEFT column too,
    not only at the page boundary, so each column is a separate flow segment.
    Words (not pre-merged text lines) are used so the two columns are not
    concatenated into the same line.
    """
    try:
        words = page.extract_words() or []
    except Exception:
        return []
    if not words:
        return []
    width = float(page.width or 0)
    if not width:
        return [_group_words(words)]
    left: list[dict] = []
    right: list[dict] = []
    for word in words:
        center = (float(word.get("x0") or 0) + float(word.get("x1") or 0)) / 2
        (left if center < width / 2 else right).append(word)
    if len(left) >= 3 and len(right) >= 3:
        return [_group_words(left), _group_words(right)]
    return [_group_words(words)]


def _horizontal_edges(page: Any, width: float) -> list[tuple[float, float, float]]:
    """Horizontal rule edges as (y, x0, x1), ignoring page-frame borders."""
    edges: list[tuple[float, float, float]] = []
    for line in getattr(page, "lines", None) or []:
        try:
            if abs(float(line.get("bottom", 0)) - float(line.get("top", 0))) <= 1.0:
                edges.append((float(line["top"]), float(line["x0"]), float(line["x1"])))
        except Exception:
            continue
    for rect in getattr(page, "rects", None) or []:
        try:
            x0, x1 = float(rect["x0"]), float(rect["x1"])
            edges.append((float(rect["top"]), x0, x1))
            edges.append((float(rect["bottom"]), x0, x1))
        except Exception:
            continue
    return [e for e in edges if e[1] > 8 and e[2] < width - 8]


# A section title at the top of the next page ("SECTION ONE", "Chapter 3") ends
# the previous page's content, so it is not a continuation of a list item.
_HEADING_WORD_RE = re.compile(r"^(section|chapter|part|appendix|book)\b", re.IGNORECASE)


def _looks_like_section_heading(text: str) -> bool:
    stripped = text.strip()
    if not stripped:
        return False
    words = stripped.split()
    if len(words) > 8:
        return False
    # All-caps short titles ("SECTION ONE", "APPENDIX B") are unambiguous.
    if len(stripped) >= 3 and stripped.isupper():
        return True
    return len(words) <= 4 and bool(_HEADING_WORD_RE.match(stripped))


def _check_break(
    prev_lines: list[dict],
    next_lines: list[dict],
    page_no: int,
    add: Any,
) -> None:
    """Flag a list item / word that visibly continues across this break."""
    if not prev_lines or not next_lines:
        return
    prev_last = (prev_lines[-1].get("text") or "").strip()
    next_first = (next_lines[0].get("text") or "").strip()
    if not prev_last or not next_first:
        return
    if prev_last.endswith("-") and next_first[:1].islower():
        add(
            page_no,
            "hyphenated_break",
            "info",
            f"word may be split: ...{prev_last[-28:]!r} / {next_first[:28]!r}",
        )
    markers = [
        (i, int(m.group(1)))
        for i, line in enumerate(prev_lines)
        for m in [_LIST_MARKER_RE.match((line.get("text") or "").strip())]
        if m
    ]
    markers += [
        (i, 0)
        for i, line in enumerate(prev_lines)
        if _BULLET_MARKER_RE.match((line.get("text") or "").strip())
    ]
    markers.sort()
    next_marker = _LIST_MARKER_RE.match(next_first)
    if next_marker and markers:
        last_index, last_num = markers[-1]
        # The same number repeated on the next page is a duplicated item, not a
        # continuation. Only trust it when the previous item was near the break.
        if int(next_marker.group(1)) == last_num and last_index >= len(prev_lines) - _NEAR_BREAK_LINES:
            add(
                page_no,
                "duplicate_list_number",
                "warn",
                f"number {last_num} appears on both sides of the page break",
            )
    # A section title at the top of the next page means the previous page's
    # list item ended at the break; its last line was merely truncated.
    if _looks_like_section_heading(next_first):
        return
    # A completed entry ends with punctuation; a break that continues mid-entry
    # does not. A new item starts with a marker, so it is not a continuation.
    if _TERMINAL_RE.search(prev_last):
        return
    if next_marker or _BULLET_MARKER_RE.match(next_first):
        return
    if not markers:
        return
    last_index, last_num = markers[-1]
    if last_index < len(prev_lines) - _NEAR_BREAK_LINES:
        return
    label = f"item {last_num}" if last_num else "bullet item"
    add(
        page_no,
        "split_list_item",
        "warn",
        f"{label} likely continues past the break "
        f"(ends with {prev_last[-36:]!r}, resumes {next_first[:36]!r})",
    )


def _check_duplicate_numbers(lines: list[dict], page_no: int, add: Any) -> None:
    nums: list[int] = []
    for line in lines:
        m = _LIST_MARKER_RE.match((line.get("text") or "").strip())
        if m and len((line.get("text") or "").strip()) > 15:
            nums.append(int(m.group(1)))
    if len(nums) < 5:
        return
    last_pos: dict[int, int] = {}
    for pos, n in enumerate(nums):
        # Only repeated numbers that are near each other are duplicates; a
        # document may legitimately restart numbering in a later section.
        if n in last_pos and pos - last_pos[n] <= 2:
            add(page_no, "duplicate_list_number", "warn", f"number {n} repeats in sequence")
            return
        last_pos[n] = pos


def _check_table_boundary(
    prev_edges: list[tuple[float, float, float]],
    prev_height: float,
    next_edges: list[tuple[float, float, float]],
    page_no: int,
    add: Any,
) -> None:
    """A ruled table row that is cut exactly at the page edge."""
    bottoms = [e for e in prev_edges if e[0] > prev_height - 3]
    tops = [e for e in next_edges if e[0] < 3]
    for _, ax0, ax1 in bottoms:
        for _, bx0, bx1 in tops:
            overlap = min(ax1, bx1) - max(ax0, bx0)
            narrower = min(ax1 - ax0, bx1 - bx0)
            if overlap >= 20 and narrower > 0 and overlap >= 0.3 * narrower:
                add(
                    page_no,
                    "possible_split_table_row",
                    "info",
                    f"a {overlap:.0f}pt-wide ruled row touches both page edges — check that it is not cut in half",
                )
                return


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
    stats_by_idx: dict[int, list[Any]] = {}
    segments_by_idx: dict[int, list[list[dict]]] = {}
    edges_by_idx: dict[int, list[tuple[float, float, float]]] = {}

    def record(page_no: int, code: str, severity: str, detail: str) -> None:
        issues.append(
            {"page": page_no, "code": code, "severity": severity, "detail": detail}
        )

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
                segments = _page_segments(page)
                lines = [line for segment in segments for line in segment]

                def add(code: str, severity: str, detail: str) -> None:
                    record(page_no, code, severity, detail)

                if n == 0 and not images:
                    add("blank_page", "error", "no text and no images")
                elif n > 0 and n < NEAR_EMPTY_CHARS and not images and page_no > 1:
                    add("near_empty_page", "warn", f"only {n} characters and no images")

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

                    bad_glyphs = sum(1 for c in chars if c.get("text") in _BAD_GLYPHS)
                    if bad_glyphs:
                        add(
                            "missing_glyph",
                            "warn",
                            f"{bad_glyphs} character(s) rendered as a replacement glyph (font gap)",
                        )

                if chars and body and body < TINY_TEXT_PT:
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

                _check_duplicate_numbers(lines, page_no, record)

                # A list item can also break between the columns of one page.
                if len(segments) == 2:
                    _check_break(segments[0], segments[1], page_no, record)

                segments_by_idx[idx] = segments
                edges_by_idx[idx] = _horizontal_edges(page, width)
                stats_by_idx[idx] = [n, round(fill, 2), round(bottom, 2), len(images)]

            # Page boundary: end of the last column -> start of the next page.
            for a, b in zip(selected, selected[1:]):
                if b != a + 1:
                    continue
                page_no = a + 1
                prev_segs = segments_by_idx.get(a, [])
                next_segs = segments_by_idx.get(b, [])
                if prev_segs and next_segs:
                    _check_break(prev_segs[-1], next_segs[0], page_no, record)
                prev_height = float(getattr(pdf.pages[a], "height", 0) or 0)
                _check_table_boundary(
                    edges_by_idx.get(a, []),
                    prev_height,
                    edges_by_idx.get(b, []),
                    page_no,
                    record,
                )
    except Exception as exc:  # unreadable/encrypted PDF
        return {"ok": False, "error": f"PDF audit failed: {exc}", "pages": 0, "issues": []}

    errors = [i for i in issues if i["severity"] == "error"]
    warns = [i for i in issues if i["severity"] == "warn"]
    infos = [i for i in issues if i["severity"] == "info"]

    # Stats for every page that ended up with an issue (including boundary checks).
    pages_with_issues: list[int] = []
    for issue in issues:
        if issue["page"] not in pages_with_issues:
            pages_with_issues.append(issue["page"])
    pages_with_issues.sort()
    stats = [
        [p] + stats_by_idx[p - 1]
        for p in pages_with_issues
        if (p - 1) in stats_by_idx
    ]

    previews: list[dict[str, Any]] = []
    if want_render:
        if page_spec.strip():
            render_pages = [p + 1 for p in selected][:12]
        else:
            important = {i["page"] for i in issues if i["severity"] != "info"}
            render_pages = sorted(important)[:12]
        if render_pages:
            previews = _render_pages(input_path, render_pages, dpi)

    # Show errors first so a long note/issue list cannot push them past the cap.
    severity_rank = {"error": 0, "warn": 1, "info": 2}
    ordered = sorted(issues, key=lambda i: (severity_rank.get(i["severity"], 3), i["page"]))

    # ok means "no errors": warnings (near-empty pages, tiny text) and notes
    # (bottom gaps) are reported in issues but must not fail a document on their
    # own — a reference list at 7.4pt is intentional, not a defect.
    payload: dict[str, Any] = {
        "ok": not errors,
        "counts": {"error": len(errors), "warn": len(warns), "info": len(infos)},
        "pages": total,
        "page_size": page_size,
        "issues": ordered[:40],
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
    out_dir.mkdir(parents=True, exist_ok=True)
    results: list[dict[str, Any]] = []
    for page_no in pages:
        stem = out_dir / f"page-{page_no:02d}"
        # Only replace the pages being re-rendered. Wiping the whole directory
        # used to delete images the client had just been told to inspect, which
        # then failed with a confusing "File not found".
        try:
            stem.with_suffix(".png").unlink(missing_ok=True)
        except Exception:
            pass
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
