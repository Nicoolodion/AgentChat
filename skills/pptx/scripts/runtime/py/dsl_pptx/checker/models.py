"""Data models for pptd file checker"""
import json
from collections import Counter
from dataclasses import dataclass, field
from enum import Enum
from typing import List, Optional

_HINT = "[Hint] When fixing warnings by adjusting bounds, ensure elements still maintain proper margins from slide edges and neighboring elements."


class Severity(Enum):
    ERROR = "ERROR"
    WARNING = "WARNING"


class Category(Enum):
    FORMAT = "FORMAT"
    REPAIR = "REPAIR"
    OVERFLOW = "OVERFLOW"
    LAYOUT = "LAYOUT"


_CATEGORY_LABELS = {
    Category.FORMAT: "Format Issues",
    Category.REPAIR: "Repair Issues",
    Category.OVERFLOW: "Text Overflow Warnings",
    Category.LAYOUT: "Layout Warnings",
}


@dataclass
class Issue:
    """A single check issue with full location info for precise error reporting."""
    severity: Severity
    category: Category
    issue_type: str
    message: str
    source_file: Optional[str] = None
    page_id: Optional[str] = None
    page_index: Optional[int] = None
    element_id: Optional[str] = None
    element_tag: Optional[str] = None
    attribute: Optional[str] = None
    actual_value: Optional[str] = None
    expected: Optional[str] = None
    line: Optional[int] = None

    def to_dict(self) -> dict:
        return {
            "severity": self.severity.value,
            "category": self.category.value,
            "issue_type": self.issue_type,
            "message": self.message,
            "source_file": self.source_file,
            "page_id": self.page_id,
            "page_index": self.page_index,
            "element_id": self.element_id,
            "element_tag": self.element_tag,
            "attribute": self.attribute,
            "actual_value": self.actual_value,
            "expected": self.expected,
            "line": self.line,
        }

    def format_oneline(self) -> str:
        parts = []
        loc = self.source_file or ""
        if self.line is not None:
            loc = f"{loc}:{self.line}"
        if loc:
            parts.append(loc)
        if self.element_tag is not None and self.element_id is not None:
            parts.append(f"<{self.element_tag}>#{self.element_id}")
        elif self.element_tag is not None:
            parts.append(f"<{self.element_tag}>")
        parts.append(self.message)
        line = " ".join(parts)
        if self.attribute is not None:
            if self.actual_value is not None:
                line += f" ({self.attribute}={self.actual_value!r})"
            else:
                line += f" ({self.attribute})"
        return line

    def format_human(self) -> str:
        return f"  [{self.issue_type}] {self.format_oneline()}"


@dataclass
class CheckResult:
    """Result of checking a pptd file."""
    file_path: str
    issues: List[Issue] = field(default_factory=list)

    @property
    def error_count(self) -> int:
        return sum(1 for i in self.issues if i.severity == Severity.ERROR)

    @property
    def warning_count(self) -> int:
        return sum(1 for i in self.issues if i.severity == Severity.WARNING)

    def has_issues(self) -> bool:
        return len(self.issues) > 0

    def has_layout_or_overflow(self) -> bool:
        return any(
            i.category in (Category.OVERFLOW, Category.LAYOUT)
            for i in self.issues
        )

    def issues_by_category(self) -> dict:
        result = {}
        for cat in (Category.FORMAT, Category.REPAIR, Category.OVERFLOW, Category.LAYOUT):
            cat_issues = [i for i in self.issues if i.category == cat]
            if cat_issues:
                result[cat] = cat_issues
        return result

    def format_human(self) -> str:
        """Format full result as human-readable string."""
        lines = [f"Checking {self.file_path}..."]
        if self.has_layout_or_overflow():
            lines.append("")
            lines.append(_HINT)
        for cat, cat_issues in self.issues_by_category().items():
            lines.append("")
            lines.append(f"{_CATEGORY_LABELS[cat]} ({len(cat_issues)}):")
            lines.append("\n\n".join(issue.format_human() for issue in cat_issues))
        lines.append("")
        lines.append("---")
        if self.error_count == 0 and self.warning_count == 0:
            lines.append("Summary: 0 errors, 0 warnings")
        else:
            lines.append(f"Summary: {self.error_count} error(s), {self.warning_count} warning(s)")
        error_types = Counter(
            (issue.issue_type if issue.issue_type else "UnknownError")
            for issue in self.issues if issue.severity == Severity.ERROR
        )
        if error_types:
            lines.append("  ERROR: " + ", ".join(f"{name}({count})" for name, count in error_types.most_common()))
        warning_types = Counter(
            (issue.issue_type if issue.issue_type else "UnknownWarning")
            for issue in self.issues if issue.severity == Severity.WARNING
        )
        if warning_types:
            lines.append("  WARNING: " + ", ".join(f"{name}({count})" for name, count in warning_types.most_common()))
        return "\n".join(lines)

    def to_dict(self) -> dict:
        return {
            "file_path": self.file_path,
            "error_count": self.error_count,
            "warning_count": self.warning_count,
            "issues": [issue.to_dict() for issue in self.issues],
        }

    def to_json(self) -> str:
        """Serialize to JSON string."""
        return json.dumps(self.to_dict(), ensure_ascii=False, indent=2)
