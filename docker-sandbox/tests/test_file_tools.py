"""Unit tests for the file-edit / content-search helpers (pure logic)."""
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app" / "lib"))

import file_tools  # noqa: E402


# ── apply_edits ───────────────────────────────────────────────────────────────

def test_single_edit():
    out, total = file_tools.apply_edits("hello world", [
        {"old_string": "world", "new_string": "there"}
    ])
    assert out == "hello there"
    assert total == 1


def test_edit_not_found_raises():
    with pytest.raises(file_tools.EditError) as ei:
        file_tools.apply_edits("abc", [{"old_string": "zzz", "new_string": "y"}])
    assert ei.value.status == 422
    assert ei.value.code == "not_found"


def test_ambiguous_edit_requires_replace_all():
    with pytest.raises(file_tools.EditError) as ei:
        file_tools.apply_edits("a a", [{"old_string": "a", "new_string": "b"}])
    assert ei.value.code == "ambiguous"

    out, total = file_tools.apply_edits(
        "a a", [{"old_string": "a", "new_string": "b", "replace_all": True}]
    )
    assert out == "b b"
    assert total == 2


def test_expected_replacements_mismatch():
    with pytest.raises(file_tools.EditError) as ei:
        file_tools.apply_edits("a a", [
            {"old_string": "a", "new_string": "b", "replace_all": True,
             "expected_replacements": 3}
        ])
    assert ei.value.code == "count_mismatch"


def test_multiedit_is_all_or_nothing():
    # First edit would succeed, second cannot; the call must raise.
    with pytest.raises(file_tools.EditError):
        file_tools.apply_edits("abc", [
            {"old_string": "abc", "new_string": "xyz"},
            {"old_string": "nope", "new_string": "y"},
        ])


def test_empty_old_string_rejected():
    with pytest.raises(file_tools.EditError):
        file_tools.apply_edits("abc", [{"old_string": "", "new_string": "x"}])


def test_build_edits_from_args_single_and_array():
    single = file_tools.build_edits_from_args(
        {"old_string": "a", "new_string": "b", "replace_all": True}
    )
    assert single[0]["replace_all"] is True

    multi = file_tools.build_edits_from_args(
        {"edits": [{"old_string": "a", "new_string": "b"}]}
    )
    assert len(multi) == 1


def test_build_edits_from_args_accepts_a_json_string():
    # Regression: this exact shape (the whole array JSON-encoded as a string)
    # failed with "edits[0].old_string must be a non-empty string".
    edits = file_tools.build_edits_from_args(
        {"edits": '[{"old_string": "a", "new_string": "b"}]'}
    )
    assert edits == [{"old_string": "a", "new_string": "b"}]


def test_build_edits_from_args_rejects_invalid_json_string():
    with pytest.raises(file_tools.EditError):
        file_tools.build_edits_from_args({"edits": "not json"})


def test_build_edits_from_args_requires_a_usable_shape():
    with pytest.raises(file_tools.EditError):
        file_tools.build_edits_from_args({})


def test_not_found_hint_explains_whitespace_difference():
    with pytest.raises(file_tools.EditError) as ei:
        file_tools.apply_edits(
            "<p>Volksgut: Lied, Märchen und Sage.</p>",
            [{"old_string": "<p>Volksgut:  Lied, Märchen und Sage.</p>", "new_string": "x"}],
        )
    assert "whitespace differs" in str(ei.value)


def test_not_found_hint_reports_a_fragment_line():
    with pytest.raises(file_tools.EditError) as ei:
        file_tools.apply_edits(
            "<div>Der Merksatz steht hier.</div>",
            [{"old_string": "Merksatz steht hier!", "new_string": "x"}],
        )
    message = str(ei.value)
    assert "appears inside this line" in message or "closest line" in message


# ── glob ──────────────────────────────────────────────────────────────────────

def test_glob_basename_and_path():
    g = file_tools.glob_to_regex("*.ts")
    assert file_tools.glob_matches(g, "src/a.ts")
    assert not file_tools.glob_matches(g, "src/a.tsx")


def test_glob_double_star():
    g = file_tools.glob_to_regex("src/**/*.py")
    assert file_tools.glob_matches(g, "src/a.py")
    assert file_tools.glob_matches(g, "src/x/y/a.py")
    assert not file_tools.glob_matches(g, "lib/a.py")


def test_glob_leading_double_star_zero_dirs():
    g = file_tools.glob_to_regex("**/*.md")
    assert file_tools.glob_matches(g, "a.md")
    assert file_tools.glob_matches(g, "d/e/a.md")


def test_glob_character_class():
    g = file_tools.glob_to_regex("[!a]*.txt")
    assert file_tools.glob_matches(g, "b.txt")
    assert not file_tools.glob_matches(g, "a.txt")


# ── search helpers ────────────────────────────────────────────────────────────

def test_compile_pattern_regex_and_literal():
    p = file_tools.compile_search_pattern("a.c")
    assert p.search("abc")
    lit = file_tools.compile_search_pattern("a.c", fixed_string=True)
    assert lit.search("a.c")
    assert not lit.search("abc")


def test_compile_pattern_case_insensitive():
    p = file_tools.compile_search_pattern("abc", ignore_case=True)
    assert p.search("ABC")


def test_compile_bad_regex_raises():
    with pytest.raises(file_tools.PatternError):
        file_tools.compile_search_pattern("(")


def test_find_matches_with_context():
    lines = ["one", "two", "three", "four"]
    p = file_tools.compile_search_pattern("three")
    out = file_tools.find_matches(lines, p, context=1)
    assert len(out) == 1
    assert out[0]["line"] == 3
    assert out[0]["context_before"] == ["two"]
    assert out[0]["context_after"] == ["four"]


def test_is_probably_binary():
    assert file_tools.is_probably_binary(b"\x00\x01\x02")
    assert not file_tools.is_probably_binary(b"hello text")


def test_display_path_workspace_and_skills():
    assert file_tools.display_path("/w/sid/src/a.ts", "/w/sid") == "src/a.ts"
    assert (
        file_tools.display_path("/app/skills/docx/SKILL.md", "/app/skills", is_skills=True)
        == "/app/skills/docx/SKILL.md"
    )
