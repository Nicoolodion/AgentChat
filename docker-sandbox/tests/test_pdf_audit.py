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
