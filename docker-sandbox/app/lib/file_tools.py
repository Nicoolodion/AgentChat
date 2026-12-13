"""
Pure helpers for the agent file-editing and content-search tools.

Kept free of Flask / sandbox-server imports so the logic can be unit-tested
without booting the API server (mirroring egress_policy.py / python_exec.py).
The server routes (/file/edit, /file/search) do path resolution + I/O and call
into these functions.
"""

import difflib
import json
import os
import re
from typing import Any, Iterable, Optional

# Cap on how many replacement operations a single file_edit call may contain.
MAX_EDITS = 100

# Lines longer than this are returned trimmed so a single minified file cannot
# blow the tool-result budget.
MAX_MATCH_LINE_CHARS = 500


class EditError(Exception):
    """Invalid edit request or an edit that cannot be applied."""

    def __init__(self, message: str, status: int = 400, code: str = "edit_error"):
        super().__init__(message)
        self.status = status
        self.code = code


class PatternError(Exception):
    """Invalid search regex / glob pattern."""


def _normalize_ws(text: str) -> str:
    """Collapse every whitespace run to one space (for a mismatch hint only)."""
    return re.sub(r"\s+", " ", text).strip()


def _not_found_hint(content: str, old: str) -> str:
    """A short, actionable explanation for an old_string that did not match.

    The two real-world failures are (a) the same text with different
    indentation/line-ending whitespace and (b) a nearby line that was edited
    from memory. Report whichever applies instead of a bare "not found".
    """
    normalized = _normalize_ws(old)
    if normalized and normalized in _normalize_ws(content):
        return (
            "Hint: the text exists but whitespace differs. Copy the region "
            "verbatim from file_read (indentation and line breaks included)."
        )
    first_line = next((line.strip() for line in old.splitlines() if line.strip()), "")
    if not first_line:
        return ""
    candidates = [line.strip() for line in content.splitlines() if line.strip()]
    # A single-line needle is often just a fragment of a longer line.
    fragment = next((line for line in candidates if first_line in line), None)
    if fragment:
        if len(fragment) > 160:
            fragment = fragment[:157] + "..."
        return f"Hint: it appears inside this line: {fragment!r}; copy that line exactly."
    matches = difflib.get_close_matches(first_line, candidates, n=1, cutoff=0.6)
    if matches:
        snippet = matches[0]
        if len(snippet) > 160:
            snippet = snippet[:157] + "..."
        return f"Hint: the closest line in the file is {snippet!r}; copy it exactly."
    return ""


def apply_edits(content: str, edits: list[dict[str, Any]]) -> tuple[str, int]:
    """Apply exact-string replacements to ``content`` atomically.

    ``edits`` is a list of dicts::

        {"old_string": str, "new_string": str,
         "replace_all": bool = False, "expected_replacements": int | None}

    Edits are applied in order against the working copy. If ANY edit fails
    (string not found, ambiguous without ``replace_all``, or an
    ``expected_replacements`` mismatch) the whole call raises and the caller
    must not write anything — i.e. all-or-nothing.

    Returns ``(new_content, total_replacements)``.

    An empty ``old_string`` is rejected: it would match at every position and
    is never what the caller means.
    """
    if not isinstance(edits, list) or not edits:
        raise EditError("'edits' must be a non-empty array")
    if len(edits) > MAX_EDITS:
        raise EditError(f"Too many edits ({len(edits)}); the maximum is {MAX_EDITS}")

    result = content
    total = 0

    for i, edit in enumerate(edits):
        if not isinstance(edit, dict):
            raise EditError(f"edits[{i}] must be an object")

        old = edit.get("old_string")
        new = edit.get("new_string")
        if not isinstance(old, str) or old == "":
            raise EditError(f"edits[{i}].old_string must be a non-empty string")
        if not isinstance(new, str):
            raise EditError(f"edits[{i}].new_string must be a string")

        replace_all = bool(edit.get("replace_all", False))
        expected = edit.get("expected_replacements")

        count = result.count(old)
        if count == 0:
            hint = _not_found_hint(result, old)
            raise EditError(
                f"edits[{i}]: old_string was not found in the file. It must match "
                f"EXACTLY, including whitespace/indentation."
                + (f" {hint}" if hint else ""),
                status=422,
                code="not_found",
            )

        if expected is not None:
            try:
                expected_int = int(expected)
            except (TypeError, ValueError):
                raise EditError(
                    f"edits[{i}].expected_replacements must be an integer"
                )
            if count != expected_int:
                raise EditError(
                    f"edits[{i}]: expected {expected_int} occurrence(s) of "
                    f"old_string but found {count}.",
                    status=409,
                    code="count_mismatch",
                )

        if count > 1 and not replace_all:
            raise EditError(
                f"edits[{i}]: old_string matches {count} times. Include more "
                f"surrounding context to make it unique, or pass "
                f"replace_all=true to replace every occurrence.",
                status=409,
                code="ambiguous",
            )

        if replace_all:
            result = result.replace(old, new)
            total += count
        else:
            result = result.replace(old, new, 1)
            total += 1

    return result, total


def build_edits_from_args(data: dict[str, Any]) -> list[dict[str, Any]]:
    """Normalize a /file/edit request body into the ``edits`` array shape.

    Supports either a single ``old_string``/``new_string`` pair (with optional
    ``replace_all`` / ``expected_replacements``) or a full ``edits`` array.
    """

    raw_edits = data.get("edits")
    if raw_edits is not None:
        # Models sometimes send the edits array as a JSON-encoded string. Parse
        # it instead of failing with a schema-looking error.
        if isinstance(raw_edits, str):
            try:
                raw_edits = json.loads(raw_edits)
            except json.JSONDecodeError as exc:
                raise EditError(
                    f"'edits' was a string but is not valid JSON ({exc}); "
                    f"pass a real array of {{old_string,new_string}} objects"
                )
        if isinstance(raw_edits, dict):
            raw_edits = [raw_edits]
        if not isinstance(raw_edits, list) or not raw_edits:
            raise EditError(
                f"'edits' must be a non-empty array (received "
                f"{type(raw_edits).__name__})"
            )
        return raw_edits

    if not isinstance(data.get("old_string"), str):
        raise EditError(
            "Provide either 'edits' (array) or a string 'old_string'/'new_string' pair"
        )

    return [
        {
            "old_string": data.get("old_string"),
            "new_string": data.get("new_string"),
            "replace_all": bool(data.get("replace_all", False)),
            "expected_replacements": data.get("expected_replacements"),
        }
    ]


def compile_search_pattern(
    pattern: str,
    *,
    ignore_case: bool = False,
    fixed_string: bool = False,
) -> re.Pattern[str]:
    """Compile the user's search pattern (regex by default, literal if fixed)."""
    if not isinstance(pattern, str) or pattern == "":
        raise PatternError("pattern must be a non-empty string")
    source = re.escape(pattern) if fixed_string else pattern
    flags = re.IGNORECASE if ignore_case else 0
    try:
        return re.compile(source, flags)
    except re.error as e:
        raise PatternError(str(e))


def glob_to_regex(pattern: str) -> re.Pattern[str]:
    """Translate a shell-style glob into an anchored regex with ``**`` support.

    - ``*``  matches within a path segment (does not cross ``/``)
    - ``?``  matches a single non-``/`` character
    - ``[abc]`` / ``[!abc]`` character classes are supported
    - ``**`` crosses path separators, and ``**/`` also matches zero dirs

    Matching is done against a POSIX-style relative path (``/`` separators).
    """
    if not isinstance(pattern, str) or pattern == "":
        raise PatternError("glob must be a non-empty string")

    out: list[str] = ["^"]
    i = 0
    n = len(pattern)
    while i < n:
        if pattern.startswith("**/", i):
            out.append("(?:.*/)?")
            i += 3
            continue
        c = pattern[i]
        if c == "*":
            out.append("[^/]*")
            i += 1
            continue
        if c == "?":
            out.append("[^/]")
            i += 1
            continue
        if c == "[":
            j = i + 1
            if j < n and pattern[j] in ("!", "^"):
                j += 1
            if j < n and pattern[j] == "]":
                j += 1
            while j < n and pattern[j] != "]":
                j += 1
            if j >= n:
                # Unterminated class: treat '[' literally.
                out.append(re.escape(c))
                i += 1
                continue
            inner = pattern[i + 1 : j]
            if inner.startswith("!"):
                inner = "^" + inner[1:]
            out.append("[" + inner + "]")
            i = j + 1
            continue
        out.append(re.escape(c))
        i += 1

    out.append("$")
    try:
        return re.compile("".join(out))
    except re.error as e:
        raise PatternError(str(e))


def glob_matches(glob_re: re.Pattern[str], rel_path: str) -> bool:
    """True when a glob matches the full relative path OR just its basename.

    Matching the basename too makes ``*.ts`` behave as expected without the
    caller worrying about directory depth.
    """
    posix = rel_path.replace(os.sep, "/")
    if glob_re.match(posix):
        return True
    base = posix.rsplit("/", 1)[-1]
    return bool(glob_re.match(base))


def is_probably_binary(blob: bytes) -> bool:
    """Heuristic: a NUL byte in the leading bytes means binary (skip it)."""
    return b"\x00" in blob[:8192]


def clip_line(line: str, limit: int = MAX_MATCH_LINE_CHARS) -> str:
    """Trim an over-long line for the search result payload."""
    line = line.rstrip("\n").rstrip("\r")
    if len(line) <= limit:
        return line
    return line[:limit] + "…"


def find_matches(
    lines: Iterable[str],
    pattern: re.Pattern[str],
    *,
    context: int = 0,
) -> list[dict[str, Any]]:
    """Find regex matches in an iterable of lines.

    Returns a list of ``{line, column, text, context_before, context_after}``
    records (1-based line / column). ``context`` lines of surrounding text are
    included when requested.
    """
    lines = list(lines)
    results: list[dict[str, Any]] = []
    for idx, line in enumerate(lines):
        for m in pattern.finditer(line):
            entry: dict[str, Any] = {
                "line": idx + 1,
                "column": m.start() + 1,
                "text": clip_line(line),
            }
            if context > 0:
                before = lines[max(0, idx - context) : idx]
                after = lines[idx + 1 : idx + 1 + context]
                if before:
                    entry["context_before"] = [clip_line(l) for l in before]
                if after:
                    entry["context_after"] = [clip_line(l) for l in after]
            results.append(entry)
    return results


def display_path(abs_path: str, root: str, *, is_skills: bool = False) -> str:
    """Path shown to the agent: workspace-relative, or /app/skills-absolute."""
    try:
        rel = os.path.relpath(abs_path, root).replace(os.sep, "/")
    except ValueError:
        rel = os.path.basename(abs_path)
    if is_skills:
        return "/app/skills/" + rel.lstrip("/")
    return rel


__all__ = [
    "EditError",
    "PatternError",
    "MAX_EDITS",
    "apply_edits",
    "build_edits_from_args",
    "compile_search_pattern",
    "glob_to_regex",
    "glob_matches",
    "is_probably_binary",
    "clip_line",
    "find_matches",
    "display_path",
]
