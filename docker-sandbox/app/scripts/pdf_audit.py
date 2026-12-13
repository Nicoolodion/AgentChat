#!/usr/bin/env python3
"""Deterministic PDF layout audit (no vision model, no rasterizing by default).

Catches the defects that made an agent render and visually inspect every page:
blank/near-empty pages, text or boxed elements running outside the page,
content colliding with a running footer, overlapping text, imbalanced columns,
headings orphaned at the bottom of a page, unexplained bottom gaps, and
unreadably small body text. Per-page geometry (content bottom, column ends,
boxed elements) is returned for every audited page so the agent does not have to
re-derive it with pdfplumber. `pdf_from_html` runs this automatically;
`pdf_check` runs it on demand.

Usage:
    python pdf_audit.py <input.pdf> [options_json]

options_json:
    pages   "1-5,9"  restrict the audit (and previews) to these pages
    render  true     rasterize flagged pages (or all audited pages when clean)
    dpi     100      preview resolution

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
# Text within this fraction of the top/bottom edge is running furniture
# (header/footer) when the same text repeats on more than one page. Excluding it
# keeps the content-bottom/fill metrics meaningful; a footer used to dominate the
# page bbox and hide an underfilled or overflowing body.
EDGE_BAND_FRACTION = 0.06
# A page whose real content ends above this fraction of the height is
# underfilled. This is an advisory note, not a failure: covers and section
# dividers are legitimately short.
UNDERFILL_FRACTION = 0.72
# Two genuine side-by-side columns whose bottoms differ by more than this
# fraction of the page height are visually imbalanced.
COLUMN_IMBALANCE_FRACTION = 0.08
# Two text lines whose boxes overlap by more than this many points vertically
# and at least 8 points horizontally are drawn on top of each other.
TEXT_OVERLAP_MIN_PT = 2.0
# Boxes/lines crossing the page edge by more than this many points are clipped.
GRAPHIC_EDGE_TOLERANCE_PT = 2.0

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


def _furniture_signature(text: str) -> str:
    """Normalize a running header/footer so page numbers still match.

    ``"ROMANTIK · HANDOUT · 7"`` and ``"… · 8"`` share one signature.
    """
    return re.sub(r"\d+", "#", (text or "").strip().lower())


def _in_edge_band(line: dict, height: float) -> bool:
    if not height:
        return False
    try:
        top = float(line.get("top") or 0)
        bottom = float(line.get("bottom") or 0)
    except (TypeError, ValueError):
        return False
    return top < height * EDGE_BAND_FRACTION or bottom > height * (1 - EDGE_BAND_FRACTION)


def _is_furniture(line: dict, height: float, signatures: set[str]) -> bool:
    """True for repeated running header/footer text, not page content."""
    if not signatures or not _in_edge_band(line, height):
        return False
    return _furniture_signature(line.get("text") or "") in signatures


def _content_bbox(lines: list[dict]) -> Optional[tuple[float, float, float, float]]:
    """Union bbox of the given visual lines (x0, top, x1, bottom)."""
    if not lines:
        return None
    return (
        min(float(line.get("x0") or 0) for line in lines),
        min(float(line.get("top") or 0) for line in lines),
        max(float(line.get("x1") or 0) for line in lines),
        max(float(line.get("bottom") or 0) for line in lines),
    )


def _is_page_frame(rect: dict, width: float, height: float) -> bool:
    """A full-page background/border rectangle, not a content element."""
    try:
        w = float(rect["x1"]) - float(rect["x0"])
        h = float(rect["bottom"]) - float(rect["top"])
    except (KeyError, TypeError, ValueError):
        return False
    return (w >= width * 0.9 and h >= height * 0.9) or (h <= 1.0 and w >= width * 0.9)


def _graphic_outside(rect: dict, width: float, height: float) -> bool:
    """A rect/line that is clipped by the page edge."""
    try:
        return (
            float(rect["x0"]) < -GRAPHIC_EDGE_TOLERANCE_PT
            or float(rect["top"]) < -GRAPHIC_EDGE_TOLERANCE_PT
            or float(rect["x1"]) > width + GRAPHIC_EDGE_TOLERANCE_PT
            or float(rect["bottom"]) > height + GRAPHIC_EDGE_TOLERANCE_PT
        )
    except (KeyError, TypeError, ValueError):
        return False


def _is_genuine_two_column(segments: list[list[dict]]) -> bool:
    """True only when two real columns are separated by a vertical gutter.

    A full-width table row crosses the centre, so the left segment's x1 ends up
    to the right of the right segment's x0 and this returns False. Without that
    guard every table page would look like an imbalanced two-column layout.
    """
    if len(segments) != 2:
        return False
    left, right = segments
    if len(left) < 3 or len(right) < 3:
        return False
    try:
        return max(float(l.get("x1") or 0) for l in left) < min(
            float(r.get("x0") or 0) for r in right
        ) - 4
    except (TypeError, ValueError):
        return False


def _overlapping_line_pairs(lines: list[dict]) -> list[tuple[dict, dict]]:
    """Visual line pairs that are drawn on top of each other."""
    ordered = sorted(lines, key=lambda l: (float(l.get("top") or 0), float(l.get("x0") or 0)))
    pairs: list[tuple[dict, dict]] = []
    for i, first in enumerate(ordered):
        for second in ordered[i + 1 : i + 3]:
            try:
                v = min(float(first["bottom"]), float(second["bottom"])) - max(
                    float(first["top"]), float(second["top"])
                )
                h = min(float(first["x1"]), float(second["x1"])) - max(
                    float(first["x0"]), float(second["x0"])
                )
            except (KeyError, TypeError, ValueError):
                continue
            if v > TEXT_OVERLAP_MIN_PT and h > 8:
                pairs.append((first, second))
    return pairs


def audit_pdf(input_path: str, options: Optional[dict] = None) -> dict[str, Any]:
    options = options or {}
    want_render = bool(options.get("render"))
    dpi = int(options.get("dpi") or 100)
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
    geometry_by_idx: dict[int, dict[str, Any]] = {}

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

            # First pass: extract the raw geometry so running headers/footers can
            # be recognized across pages before per-page checks run.
            pages_data: list[dict[str, Any]] = []
            for idx in selected:
                page = pdf.pages[idx]
                width = float(page.width or 0)
                height = float(page.height or 0)
                rects: list[dict[str, float]] = []
                for raw in getattr(page, "rects", None) or []:
                    try:
                        rects.append(
                            {
                                "x0": float(raw["x0"]),
                                "top": float(raw["top"]),
                                "x1": float(raw["x1"]),
                                "bottom": float(raw["bottom"]),
                            }
                        )
                    except (KeyError, TypeError, ValueError):
                        continue
                line_graphics: list[dict[str, float]] = []
                for raw in getattr(page, "lines", None) or []:
                    try:
                        line_graphics.append(
                            {
                                "x0": float(raw["x0"]),
                                "top": float(raw["top"]),
                                "x1": float(raw["x1"]),
                                "bottom": float(raw["bottom"]),
                            }
                        )
                    except (KeyError, TypeError, ValueError):
                        continue
                pages_data.append(
                    {
                        "idx": idx,
                        "no": idx + 1,
                        "page": page,
                        "width": width,
                        "height": height,
                        "chars": page.chars or [],
                        "images": page.images or [],
                        "segments": _page_segments(page),
                        "rects": rects,
                        "lines": line_graphics,
                    }
                )

            # Running headers/footers: edge-band text that repeats on at least
            # two audited pages. Excluding this furniture is what makes the
            # content-bottom/fill numbers meaningful on a page with a footer.
            signature_pages: dict[str, set[int]] = {}
            for pd in pages_data:
                for segment in pd["segments"]:
                    for line in segment:
                        if not _in_edge_band(line, pd["height"]):
                            continue
                        sig = _furniture_signature(line.get("text") or "")
                        if sig:
                            signature_pages.setdefault(sig, set()).add(pd["no"])
            furniture = {sig for sig, pgs in signature_pages.items() if len(pgs) >= 2}

            for pd in pages_data:
                page_no = pd["no"]
                width = pd["width"]
                height = pd["height"]
                chars = pd["chars"]
                images = pd["images"]
                n = len(chars)
                sizes = [float(c.get("size") or 0) for c in chars]
                body = _median(sizes)

                content_segments: list[list[dict]] = []
                content_lines: list[dict] = []
                furniture_lines: list[dict] = []
                for segment in pd["segments"]:
                    kept: list[dict] = []
                    for line in segment:
                        if _is_furniture(line, height, furniture):
                            furniture_lines.append(line)
                        else:
                            kept.append(line)
                            content_lines.append(line)
                    content_segments.append(kept)

                cbox = _content_bbox(content_lines)
                fill = (
                    ((cbox[2] - cbox[0]) * (cbox[3] - cbox[1])) / (width * height)
                    if cbox and width and height
                    else 0.0
                )
                text_bottom = cbox[3] if cbox else 0.0
                bottom_frac = (text_bottom / height) if height else 0.0

                bottom_furniture = [
                    line
                    for line in furniture_lines
                    if float(line.get("bottom") or 0) > height * (1 - EDGE_BAND_FRACTION)
                ]
                footer_top = (
                    min(float(line.get("top") or 0) for line in bottom_furniture)
                    if bottom_furniture
                    else None
                )

                def add(
                    code: str,
                    severity: str,
                    detail: str,
                    _page_no: int = page_no,
                ) -> None:
                    record(_page_no, code, severity, detail)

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

                    bad_glyphs = sum(1 for c in chars if c.get("text") in _BAD_GLYPHS)
                    if bad_glyphs:
                        add(
                            "missing_glyph",
                            "warn",
                            f"{bad_glyphs} character(s) rendered as a replacement glyph (font gap)",
                        )

                # A colored box / rule that is clipped by the page edge is a
                # real layout error even when the text inside it stays on-page.
                # This is exactly the "keybox runs past the bottom edge" defect
                # that the text-only overflow check used to miss.
                outside_graphics = 0
                for rect in pd["rects"]:
                    if _is_page_frame(rect, width, height):
                        continue
                    if _graphic_outside(rect, width, height):
                        outside_graphics += 1
                for line in pd["lines"]:
                    if _graphic_outside(line, width, height):
                        outside_graphics += 1
                if outside_graphics:
                    add(
                        "graphic_overflow",
                        "error",
                        f"{outside_graphics} box/line element(s) extend outside the "
                        f"{width:.0f}x{height:.0f} page",
                    )

                # Content that reaches into the running footer's band collides
                # with it even when everything is technically inside the page.
                if footer_top is not None:
                    colliding = [
                        line
                        for line in content_lines
                        if float(line.get("top") or 0) >= footer_top - 1.0
                    ]
                    if colliding:
                        coll_bottom = max(
                            float(line.get("bottom") or 0) for line in colliding
                        )
                        add(
                            "footer_collision",
                            "error",
                            f"content runs into the footer zone (content bottom "
                            f"{coll_bottom:.0f}pt, footer top {footer_top:.0f}pt)",
                        )

                if cbox and n >= NEAR_EMPTY_CHARS:
                    if bottom_frac < 1 - BOTTOM_GAP_FRACTION and page_no > 1:
                        add(
                            "large_bottom_gap",
                            "info",
                            f"content ends at {bottom_frac * 100:.0f}% of the page",
                        )
                    elif bottom_frac < UNDERFILL_FRACTION and not images:
                        add(
                            "underfilled_page",
                            "info",
                            f"content ends at {bottom_frac * 100:.0f}% of the page "
                            f"(underfilled; ignore for a cover or section divider)",
                        )

                if footer_top is None and cbox and bottom_frac > 0.98:
                    add(
                        "content_near_page_edge",
                        "warn",
                        f"content reaches {bottom_frac * 100:.0f}% of the page height",
                    )

                if chars and body and body < TINY_TEXT_PT:
                    add("tiny_text", "warn", f"median font size {body:.1f}pt")

                if sizes and width and height:
                    threshold = max(HEADING_MIN_SIZE, body * HEADING_SCALE)
                    large_at_bottom = sum(
                        1
                        for c in chars
                        if (c.get("size") or 0) >= threshold
                        and c["top"] > height * ORPHAN_HEADING_TOP
                    )
                    if large_at_bottom >= 2:
                        add(
                            "heading_orphan",
                            "warn",
                            "heading-like text sits in the bottom 18% of the page",
                        )

                all_content = [line for segment in content_segments for line in segment]
                _check_duplicate_numbers(all_content, page_no, record)

                # Text drawn on top of other text (absolute-positioned boxes,
                # negative margins, overlapping columns).
                for segment in content_segments:
                    overlaps = _overlapping_line_pairs(segment)
                    if overlaps:
                        a, b = overlaps[0]
                        add(
                            "text_overlap",
                            "error",
                            f"two text lines overlap "
                            f"({(a.get('text') or '')[:28]!r} / {(b.get('text') or '')[:28]!r})",
                        )
                        break

                # Genuine two-column pages with visibly unequal column ends.
                col_bottoms: Optional[list[float]] = None
                if _is_genuine_two_column(content_segments):
                    left, right = content_segments
                    if len(left) >= 5 and len(right) >= 5:
                        lb = max(float(line.get("bottom") or 0) for line in left)
                        rb = max(float(line.get("bottom") or 0) for line in right)
                        col_bottoms = [lb, rb]
                        diff = abs(lb - rb)
                        if height and diff > height * COLUMN_IMBALANCE_FRACTION:
                            add(
                                "column_imbalance",
                                "warn",
                                f"columns end at {lb / height * 100:.0f}% and "
                                f"{rb / height * 100:.0f}% (difference {diff:.0f}pt)",
                            )

                # A list item can also break between the columns of one page.
                if len(content_segments) == 2:
                    _check_break(content_segments[0], content_segments[1], page_no, record)

                segments_by_idx[pd["idx"]] = content_segments
                edges_by_idx[pd["idx"]] = _horizontal_edges(pd["page"], width)
                stats_by_idx[pd["idx"]] = [
                    n,
                    round(fill, 2),
                    round(bottom_frac, 2),
                    len(images),
                ]

                boxes: list[list[float]] = []
                for rect in pd["rects"]:
                    if _is_page_frame(rect, width, height):
                        continue
                    box_w = rect["x1"] - rect["x0"]
                    box_h = rect["bottom"] - rect["top"]
                    if box_h >= 6 and box_w >= width * 0.25:
                        boxes.append(
                            [round(rect["top"]), round(rect["bottom"]), round(box_w)]
                        )
                boxes.sort(key=lambda b: b[0])
                # Free space between the content above the lowest box and that
                # box's top. This is the metric agents used to re-derive by hand
                # ("content max 774, box top 723, gap 25pt"). Lines inside the
                # box are excluded so the value is the actual gap.
                gap_to_box: Optional[float] = None
                if boxes:
                    lowest_box = max(boxes, key=lambda b: b[1])
                    box_top = lowest_box[0]
                    above = [
                        float(line.get("bottom") or 0)
                        for line in content_lines
                        if float(line.get("bottom") or 0) <= box_top + 1
                    ]
                    if above and box_top > 0:
                        gap_to_box = round(box_top - max(above), 1)
                # The other half of the same manual check: how much free space
                # is left between the last content line and the footer.
                gap_to_footer: Optional[float] = None
                if footer_top is not None:
                    above_footer = [
                        float(line.get("bottom") or 0)
                        for line in content_lines
                        if float(line.get("bottom") or 0) <= footer_top + 1
                    ]
                    if above_footer:
                        gap_to_footer = round(footer_top - max(above_footer), 1)
                geometry_by_idx[pd["idx"]] = {
                    "page": page_no,
                    "chars": n,
                    "fill": round(fill, 2),
                    "text_bottom": round(bottom_frac, 2),
                    "images": len(images),
                    "columns": [round(v, 1) for v in col_bottoms] if col_bottoms else None,
                    "footer_top": round(footer_top, 1) if footer_top is not None else None,
                    "page_height": round(height, 1),
                    "boxes": boxes[:8],
                    "gap_to_box": gap_to_box,
                    "gap_to_footer": gap_to_footer,
                }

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
            # render=true is an explicit visual request. A clean audit used to
            # render nothing, which forced a second call just to get previews.
            render_pages = sorted(important)[:12] or [p + 1 for p in selected][:12]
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
        "geometry": [
            geometry_by_idx[idx] for idx in selected if idx in geometry_by_idx
        ][:40],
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
            "geometry": [],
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
                preview: dict[str, Any] = {"page": page_no, "path": str(png)}
                # Report the raster dimensions so the agent does not guess pixel
                # coordinates (e.g. getpixel(x, 1100) on a 936 px tall render).
                try:
                    with open(png, "rb") as fh:
                        head = fh.read(24)
                    if head[:8] == b"\x89PNG\r\n\x1a\n" and len(head) >= 24:
                        preview["width"] = int.from_bytes(head[16:20], "big")
                        preview["height"] = int.from_bytes(head[20:24], "big")
                except OSError:
                    pass
                preview["dpi"] = dpi
                results.append(preview)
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
