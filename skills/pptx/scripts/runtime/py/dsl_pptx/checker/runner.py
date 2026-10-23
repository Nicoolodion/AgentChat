"""Check runner - orchestrates all checkers for multi-file PPTD projects."""
import os
import traceback
from io import StringIO
from pathlib import Path

from ruamel.yaml import YAML
from ruamel.yaml.error import YAMLError

from ..parser.yaml_parser import DSLParser, ParseError
from .models import Issue, Severity, Category, CheckResult
from .yaml_format_checker import YAMLFormatChecker
from .repair_checker import RepairChecker
from .overflow_checker import OverflowChecker
from .contrast_checker import ContrastChecker


def run_checks(file_path, verbose=False, page_paths=None):
    """
    Run all checks on a multi-file .pptd project.
    Pipeline:
      1. Reject .page files (must use main entry .pptd)
      2. FormatChecker on main entry YAML
      3. Parse main entry, resolve page refs & load each .page file
      4. FormatChecker on each .page file
      5. If any YAML syntax ERROR -> stop
      6. DSLParser.parse(file_path) -> PPTFile
      7. RepairChecker (PPTFile model)
      8. OverflowChecker (PPTFile model)
    """
    result = CheckResult(file_path=file_path)

    if os.path.splitext(file_path)[1] == ".page":
        result.issues.append(Issue(
            severity=Severity.ERROR,
            category=Category.FORMAT,
            issue_type="DirectPageFileError",
            message="Cannot check .page file directly. Please pass the main entry .pptd file.",
        ))
        return result

    try:
        with open(file_path, encoding="utf-8") as f:
            content = f.read()
    except Exception as e:
        result.issues.append(Issue(
            severity=Severity.ERROR,
            category=Category.FORMAT,
            issue_type="FileReadError",
            message=f"Failed to read file: {e}",
        ))
        return result

    format_checker = YAMLFormatChecker()
    result.issues.extend(format_checker.check_root(content))

    if any(i.issue_type == "YamlSyntaxError" for i in result.issues):
        return result

    base_dir = os.path.dirname(os.path.abspath(file_path))
    try:
        yaml = YAML(typ="rt")
        root_data = yaml.load(StringIO(content))
    except YAMLError:
        root_data = None

    page_source_map = {}
    pages_data = root_data.get("pages") if isinstance(root_data, dict) else None
    if pages_data is not None:
        seq_lc = getattr(pages_data, "lc", None)
        seq_line_data = getattr(seq_lc, "data", None) if seq_lc is not None else None
        for page_index, item in enumerate(pages_data):
            page_ref = item if isinstance(item, str) else None
            if page_ref is None:
                continue
            page_id = os.path.splitext(os.path.basename(page_ref))[0]
            page_source_map[page_id] = page_ref
            if page_paths and page_ref not in page_paths:
                continue
            line = None
            if seq_line_data is not None and page_index < len(seq_line_data):
                entry = seq_line_data[page_index]
                if entry and entry[0] is not None:
                    line = entry[0] + 1
            page_file = Path(base_dir) / page_ref
            if not page_file.exists():
                result.issues.append(Issue(
                    severity=Severity.WARNING,
                    category=Category.FORMAT,
                    issue_type="PageNotFoundWarning",
                    message=f"Page file not found: {page_ref}",
                    source_file=page_ref,
                    page_index=page_index,
                    attribute="pages",
                    actual_value=page_ref,
                    line=line,
                ))
                continue
            try:
                with open(page_file, encoding="utf-8") as f:
                    page_content = f.read()
            except Exception as e:
                result.issues.append(Issue(
                    severity=Severity.WARNING,
                    category=Category.FORMAT,
                    issue_type="PageReadWarning",
                    message=f"Failed to read page file: {e}",
                    source_file=page_ref,
                    attribute="file",
                ))
                continue
            page_id = os.path.splitext(os.path.basename(page_ref))[0]
            result.issues.extend(
                format_checker.check_page(page_content, page_index, page_id, page_ref)
            )

    # A FORMAT error means we cannot trust the model: stop before parsing.
    if any(i.severity == Severity.ERROR and i.category == Category.FORMAT for i in result.issues):
        return result

    try:
        ppt_file = DSLParser().parse(file_path)
    except ParseError as e:
        result.issues.append(Issue(
            severity=Severity.ERROR,
            category=Category.FORMAT,
            issue_type="DSLParseError",
            message=f"DSL parsing failed: {e}",
            attribute=None,
            page_id=None,
        ))
        return result

    try:
        result.issues.extend(RepairChecker(base_path=base_dir).check(ppt_file))
    except Exception as e:
        if verbose:
            traceback.print_exc()
        result.issues.append(Issue(
            severity=Severity.ERROR,
            category=Category.REPAIR,
            issue_type="CheckerError",
            message=f"Repair checker failed: {type(e).__name__}: {e}",
        ))

    try:
        result.issues.extend(OverflowChecker().check(ppt_file))
    except Exception as e:
        if verbose:
            traceback.print_exc()
        result.issues.append(Issue(
            severity=Severity.WARNING,
            category=Category.OVERFLOW,
            issue_type="CheckerWarning",
            message=f"Overflow checker failed: {type(e).__name__}: {e}",
        ))

    try:
        result.issues.extend(ContrastChecker().check(ppt_file))
    except Exception as e:
        if verbose:
            traceback.print_exc()
        result.issues.append(Issue(
            severity=Severity.WARNING,
            category=Category.LAYOUT,
            issue_type="CheckerWarning",
            message=f"Contrast checker failed: {type(e).__name__}: {e}",
        ))

    for issue in result.issues:
        if issue.source_file is None and issue.page_id is not None:
            mapped = page_source_map.get(issue.page_id)
            if mapped is not None:
                issue.source_file = mapped

    return result
