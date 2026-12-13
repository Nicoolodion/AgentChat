"""Unit tests for the PDF audit page-break heuristics (pure logic)."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app" / "scripts"))

import pdf_audit  # noqa: E402


def _lines(*texts: str) -> list[dict]:
    return [{"text": text} for text in texts]


def _run(prev_lines: list[dict], next_lines: list[dict]) -> list[tuple]:
    issues: list[tuple] = []

    def add(page_no, code, severity, detail):
        issues.append((page_no, code, severity, detail))

    pdf_audit._check_break(prev_lines, next_lines, 1, add)
    return issues


def _codes(issues: list[tuple]) -> set[str]:
    return {issue[1] for issue in issues}


def test_section_heading_on_next_page_is_not_a_split_item():
    # Regression: the demo bullet ended with a truncated line, and the next page
    # started with its running section title rather than the item's continuation.
    issues = _run(
        _lines(
            "Some earlier prose that fills the page.",
            "- A list item that runs to the margin or closing page. If page two renders",
        ),
        _lines("SECTION ONE", "The real content resumes below the running header."),
    )
    assert "split_list_item" not in _codes(issues)


def test_lowercase_continuation_still_flags_a_split_item():
    issues = _run(
        _lines(
            "Some earlier prose that fills the page.",
            "- A list item that runs to the margin and",
        ),
        _lines("continues here with lowercase prose."),
    )
    assert "split_list_item" in _codes(issues)


def test_terminal_punctuation_ends_the_item():
    issues = _run(
        _lines("- A complete item that ends cleanly."),
        _lines("A new paragraph starts on the next page."),
    )
    assert "split_list_item" not in _codes(issues)


def test_chapter_heading_is_detected():
    assert pdf_audit._looks_like_section_heading("SECTION ONE")
    assert pdf_audit._looks_like_section_heading("Chapter 3")
    assert not pdf_audit._looks_like_section_heading("continues here with prose")


# ── geometry / furniture ─────────────────────────────────────────────────────

def _line(text, x0=40, top=100, x1=300, bottom=112):
    return {"text": text, "x0": x0, "top": top, "x1": x1, "bottom": bottom}


def test_furniture_signature_ignores_page_numbers():
    assert pdf_audit._furniture_signature("ROMANTIK · HANDOUT · 7") == (
        pdf_audit._furniture_signature("romantik · handout · 8")
    )


def test_edge_band_detects_header_and_footer():
    assert pdf_audit._in_edge_band(_line("header", top=10, bottom=20), 842)
    assert pdf_audit._in_edge_band(_line("footer", top=810, bottom=818), 842)
    assert not pdf_audit._in_edge_band(_line("body", top=400, bottom=412), 842)


def test_is_furniture_requires_a_repeated_signature():
    sigs = {pdf_audit._furniture_signature("ROMANTIK · HANDOUT · #")}
    assert pdf_audit._is_furniture(_line("ROMANTIK · HANDOUT · 7", top=810, bottom=818), 842, sigs)
    assert not pdf_audit._is_furniture(
        _line("ROMANTIK · HANDOUT · 7", top=400, bottom=412), 842, sigs
    )


def test_genuine_two_column_rejects_full_width_rows():
    left = [_line("L", x0=40, x1=280) for _ in range(6)]
    right = [_line("R", x0=310, x1=550) for _ in range(6)]
    assert pdf_audit._is_genuine_two_column([left, right])
    full_width = [_line("table row spans both halves", x0=40, x1=550)]
    assert not pdf_audit._is_genuine_two_column([left + full_width, right + full_width])


def test_overlapping_lines_are_detected():
    pairs = pdf_audit._overlapping_line_pairs(
        [
            _line("first", top=100, bottom=112),
            _line("second", top=104, bottom=116),
        ]
    )
    assert len(pairs) == 1


def test_stacked_lines_are_not_overlapping():
    assert not pdf_audit._overlapping_line_pairs(
        [
            _line("first", top=100, bottom=112),
            _line("second", top=116, bottom=128),
        ]
    )


def test_graphic_overflow_and_page_frame():
    page = {"x0": 0, "top": 0, "x1": 595, "bottom": 842}
    assert pdf_audit._graphic_outside(
        {"x0": 40, "top": 723, "x1": 527, "bottom": 867}, 595, 842
    )
    assert not pdf_audit._graphic_outside(page, 595, 842)
    assert pdf_audit._is_page_frame(page, 595, 842)
    assert not pdf_audit._is_page_frame(
        {"x0": 40, "top": 723, "x1": 527, "bottom": 786}, 595, 842
    )
