"""kimi_pptd - unified CLI entry point for convert / screenshot / check"""
import sys

USAGE = """Usage: kimi_pptd <command> [args...]

Commands:
  convert      Convert between DSL (.pptd) and PPTX formats
  screenshot   Convert PPTX/PPTD to PNG screenshots
  check        Check .pptd files for format errors

Examples:
  kimi_pptd convert input.pptd -o output.pptx
  kimi_pptd screenshot input.pptx -o slides/
  kimi_pptd check input.pptd
"""


def main():
    argv = sys.argv[1:]

    if not argv or argv[0] in ("-h", "--help"):
        print(USAGE)
        return 0

    command = argv[0]
    rest = argv[1:]

    if command == "convert":
        from dsl_pptx.main import main as convert_main
        sys.argv = ["kimi_pptd convert"] + rest
        return convert_main()
    elif command == "screenshot":
        from dsl_pptx.view import main as screenshot_main
        sys.argv = ["kimi_pptd screenshot"] + rest
        return screenshot_main()
    elif command == "check":
        from dsl_pptx.checker.main import main as check_main
        sys.argv = ["kimi_pptd check"] + rest
        return check_main()
    else:
        print("Unknown command: " + command)
        print(USAGE)
        return 1


if __name__ == "__main__":
    sys.exit(main())
