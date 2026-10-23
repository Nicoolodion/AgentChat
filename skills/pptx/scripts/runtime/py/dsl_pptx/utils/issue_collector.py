"""Issue collector: logging handler that collects warnings/errors for end-of-run summary"""
import logging
import sys
from typing import List


class IssueCollector(logging.Handler):
    """Logging handler that collects WARNING+ records and prints a summary at the end."""

    def __init__(self, level: int = logging.WARNING):
        super().__init__(level=level)
        self.issues: List[logging.LogRecord] = []

    def emit(self, record: logging.LogRecord) -> None:
        if record.levelno >= self.level:
            self.issues.append(record)

    def print_summary(self) -> None:
        """Print collected issues to stderr. No-op if no issues."""
        if not self.issues:
            return
        errors = sum(1 for r in self.issues if r.levelno >= logging.ERROR)
        warnings = sum(1 for r in self.issues if r.levelno < logging.ERROR)
        print(f"Issues ({errors} error(s), {warnings} warning(s)):", file=sys.stderr)
        for record in self.issues:
            print(f"  [{record.levelname}] {record.getMessage()}", file=sys.stderr)
