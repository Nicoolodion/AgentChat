"""Main CLI entry point."""
import argparse
import sys
import traceback
from pathlib import Path

from . import runner

_EPILOG = """Examples:
  python -m dsl_pptx.checker input.pptd
  python -m dsl_pptx.checker input.pptd --json
  python -m dsl_pptx.checker input.pptd -v

Exit codes:
  0  No issues found
  1  Issues found or error occurred
"""


def main():
    """CLI entry point for pptd file checker."""
    parser = argparse.ArgumentParser(
        description="Check .pptd files for format errors, repair issues, and text overflow",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=_EPILOG,
    )
    parser.add_argument("input", help="Input .pptd file path")
    parser.add_argument("--json", action="store_true", help="Output results as JSON")
    parser.add_argument("-v", "--verbose", action="store_true",
                        help="Enable verbose output (show tracebacks on error)")
    parser.add_argument("--pages",
                        help="Comma-separated page file paths to check (as listed in .pptd), "
                             "e.g. pages/slide_02.page,pages/slide_05.page")
    args = parser.parse_args()

    input_path = Path(args.input)
    if not input_path.exists():
        print(f"Error: File not found: {input_path}", file=sys.stderr)
        return 1
    if input_path.suffix == ".page":
        print(f"Error: Cannot check .page file directly: {input_path}", file=sys.stderr)
        print("Please pass the main entry .pptd file instead.", file=sys.stderr)
        return 1
    if input_path.suffix != ".pptd":
        print(f"Warning: File does not have .pptd extension: {input_path}", file=sys.stderr)

    page_paths = None
    if args.pages:
        page_paths = [p.strip() for p in args.pages.split(",")]

    try:
        result = runner.run_checks(args.input, verbose=args.verbose, page_paths=page_paths)
    except Exception:
        print("Error: Checker failed:", file=sys.stderr)
        if args.verbose:
            traceback.print_exc()
        return 1

    if args.json:
        print(result.to_json())
    else:
        print(result.format_human())

    return 1 if result.has_issues() else 0


if __name__ == "__main__":
    sys.exit(main())
