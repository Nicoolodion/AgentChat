"""PPTD file checker - static analysis for .pptd files."""

from .models import Issue, Severity, Category, CheckResult
from .runner import run_checks

__all__ = ["Issue", "Severity", "Category", "CheckResult", "run_checks"]
