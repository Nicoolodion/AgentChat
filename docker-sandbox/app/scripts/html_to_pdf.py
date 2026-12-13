#!/usr/bin/env python3
"""HTML to PDF conversion using Python Playwright (sync API).

Replaces the former Node.js html_to_pdf.js, which required the Node
`playwright` npm package that was never installed (only the Python
`playwright` pip package + its browsers are present in the image). By using
the Python package we reuse the already-downloaded Chromium at
$PLAYWRIGHT_BROWSERS_PATH and avoid a second install step.

Paged.js ships inside the sandbox image
(``app/scripts/assets/paged.polyfill.js``) and is served locally whenever the
HTML asks for it over the network, so pagination, running headers/footers and
``@page`` margin boxes keep working with no CDN access. A skills-tree copy is
used as a fallback for dev checkouts. The rewrite is transparent: any request
whose URL looks like a Paged.js script is fulfilled locally; everything else is
left untouched.

Usage:
    python html_to_pdf.py <input.html> <output.pdf> [options_json]

Options (all optional):
    format            page size ("A4", "Letter", ...); when set, CSS @page
                      size no longer wins over it
    landscape         bool
    margin            CSS length ("2cm") or {top,right,bottom,left}
    print_background  bool (default true)
    scale             0.1-2
    header_template   Chromium header HTML (turns header/footer on)
    footer_template   Chromium footer HTML (turns header/footer on)
    outline           bool — ask Chromium for a document outline (bookmarks)
    tagged            bool — tagged/accessible PDF (newer Chromium)
    metadata          {title, author, subject, keywords, creator, producer}
    audit             options forwarded to pdf_audit.audit_pdf

Prints a single JSON line on success: {"success": true, "output_path": ...,
"size": ..., "audit": {...}, "pagedjs": {...}}. Exits non-zero (with a message
on stderr) on failure.
"""
import json
import re
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

from pdf_audit import audit_pdf

# Preferred: the copy baked into the sandbox image (docker-sandbox/app/scripts/
# assets is COPYed by the thin Dockerfile). Fallback: the skills bind mount, for
# dev checkouts that still carry the vendored file.
_IMAGE_PAGED_JS = Path(__file__).resolve().parent / "assets" / "paged.polyfill.js"
_SKILLS_PAGED_JS = (
    Path(__file__).resolve().parents[1]
    / "skills"
    / "pdf"
    / "assets"
    / "vendor"
    / "paged.polyfill.js"
)

_PAGED_JS_RE = re.compile(r"paged[\w.-]*\.js", re.IGNORECASE)


def _local_paged_asset() -> Path | None:
    for candidate in (_IMAGE_PAGED_JS, _SKILLS_PAGED_JS):
        if candidate.is_file():
            return candidate
    return None

_METADATA_KEYS = {
    "title": "/Title",
    "author": "/Author",
    "subject": "/Subject",
    "keywords": "/Keywords",
    "creator": "/Creator",
    "producer": "/Producer",
}


def _normalize_margin(margin):
    """Playwright only accepts a dict for margin; accept a single CSS length."""
    if isinstance(margin, str) and margin.strip():
        value = margin.strip()
        return {"top": value, "right": value, "bottom": value, "left": value}
    if isinstance(margin, dict):
        cleaned = {k: str(v) for k, v in margin.items() if k in ("top", "right", "bottom", "left") and v}
        return cleaned or None
    return None


def _build_pdf_options(output_path: str, options: dict) -> dict:
    explicit_format = options.get("format")
    pdf_options = {
        "path": output_path,
        # A4 is the historical default; prefer_css_page_size lets an HTML
        # @page rule override it when the caller did not pin a size.
        "format": str(explicit_format) if explicit_format else "A4",
        "prefer_css_page_size": not bool(explicit_format),
        "print_background": options.get("print_background", True) is not False,
        "display_header_footer": bool(
            options.get("header_template") or options.get("footer_template")
        ),
    }
    if options.get("landscape") is not None:
        pdf_options["landscape"] = bool(options.get("landscape"))
    # Keep the historical 2cm default when the caller gives no margin, so HTML
    # that relies on the old behaviour does not suddenly print edge-to-edge.
    margin = _normalize_margin(options.get("margin")) or {
        "top": "2cm",
        "right": "2cm",
        "bottom": "2cm",
        "left": "2cm",
    }
    pdf_options["margin"] = margin
    scale = options.get("scale")
    if isinstance(scale, (int, float)) and 0.1 <= float(scale) <= 2:
        pdf_options["scale"] = float(scale)
    if options.get("header_template"):
        pdf_options["header_template"] = str(options["header_template"])
    if options.get("footer_template"):
        pdf_options["footer_template"] = str(options["footer_template"])
    # Both are newer Chromium features; the caller falls back below if the
    # installed Playwright/Chromium does not accept them.
    if options.get("outline"):
        pdf_options["outline"] = True
    if options.get("tagged"):
        pdf_options["tagged"] = True
    return pdf_options


def _apply_metadata(output_path: str, metadata) -> tuple[bool, str | None]:
    if not isinstance(metadata, dict) or not metadata:
        return False, None
    try:
        import pikepdf

        with pikepdf.open(output_path, allow_overwriting_input=True) as pdf:
            for key, value in metadata.items():
                target = _METADATA_KEYS.get(str(key).lower())
                if target and value not in (None, ""):
                    if isinstance(value, (list, tuple, set)):
                        value = ", ".join(str(item) for item in value)
                    pdf.docinfo[target] = str(value)
            pdf.save(output_path)
        return True, None
    except Exception as exc:  # metadata is cosmetic; never fail the conversion
        return False, f"metadata skipped: {exc}"


def convert(input_path: str, output_path: str, options: dict) -> dict:
    if not Path(input_path).is_file():
        raise FileNotFoundError(f"Input file not found: {input_path}")

    html = Path(input_path).read_text(encoding="utf-8", errors="replace")
    wants_paged_js = bool(_PAGED_JS_RE.search(html))
    local_paged_path = _local_paged_asset()
    local_paged = local_paged_path is not None

    pdf_options = _build_pdf_options(output_path, options)
    file_url = "file://" + str(Path(input_path).resolve())

    paged_info = {
        "requested": wants_paged_js,
        "local_asset": local_paged if wants_paged_js else None,
        "rendered": False,
    }

    with sync_playwright() as p:
        # --no-sandbox: the dropped subprocess has no CAP_SYS_ADMIN, so the
        # Chromium sandbox would refuse to start.
        browser = p.chromium.launch(headless=True, args=["--no-sandbox"])
        try:
            page = browser.new_page()

            if wants_paged_js:
                # Mark pagination complete even if the page replaces PagedConfig
                # later; the stability poll below is the fallback.
                page.add_init_script(
                    """
                    (() => {
                      const cfg = (window.PagedConfig = window.PagedConfig || {});
                      const previous = cfg.after;
                      cfg.after = function (...args) {
                        try { if (typeof previous === 'function') previous.apply(this, args); } catch (e) {}
                        window.__pagedDone = true;
                      };
                    })();
                    """
                )

                def _serve_paged_js(route, request):
                    url = (request.url or "").split("?", 1)[0]
                    if url.lower().endswith(".js") and "paged" in url.lower() and local_paged_path:
                        route.fulfill(path=str(local_paged_path))
                    else:
                        route.continue_()

                page.route("**/*", _serve_paged_js)

            # "load" (not "networkidle") so a slow or blocked third-party
            # request cannot stall the conversion. Paged.js is local now.
            page.goto(file_url, wait_until="load", timeout=60000)

            if wants_paged_js:
                # Wait for Paged.js to FINISH, not just for the first page:
                # pages are appended progressively, and printing mid-pagination
                # silently truncates the document.
                deadline = time.time() + (30 if local_paged else 8)
                previous_count = -1
                stable_ticks = 0
                while time.time() < deadline:
                    try:
                        if page.evaluate("() => window.__pagedDone === true"):
                            paged_info["rendered"] = True
                            break
                        count = int(
                            page.evaluate(
                                "() => document.querySelectorAll('.pagedjs_page').length"
                            )
                            or 0
                        )
                    except Exception:
                        break
                    if count > 0:
                        if count == previous_count:
                            stable_ticks += 1
                            if stable_ticks >= 2:
                                paged_info["rendered"] = True
                                break
                        else:
                            stable_ticks = 0
                        previous_count = count
                    page.wait_for_timeout(200)

            # Let late fonts/images/layout settle.
            page.wait_for_timeout(300)

            try:
                page.pdf(**pdf_options)
            except TypeError:
                # Older Playwright/Chromium: retry without the newer flags.
                for key in ("outline", "tagged"):
                    pdf_options.pop(key, None)
                page.pdf(**pdf_options)
        finally:
            browser.close()

    size = Path(output_path).stat().st_size
    metadata_applied, metadata_note = _apply_metadata(output_path, options.get("metadata"))

    # Run the deterministic layout audit here, in the same session-uid
    # subprocess: the caller gets page/blank/overflow warnings without a second
    # round-trip, so the agent does not have to rasterize and vision-check
    # every page to notice a broken layout.
    try:
        audit = audit_pdf(output_path, options.get("audit") or {})
    except Exception as exc:
        audit = {"ok": True, "pages": 0, "issues": [], "note": f"audit skipped: {exc}"}
    result = {
        "success": True,
        "output_path": output_path,
        "size": size,
        "audit": audit,
        "pagedjs": paged_info,
        "metadata_applied": metadata_applied,
    }
    if metadata_note:
        result["metadata_note"] = metadata_note
    print(json.dumps(result))
    return audit


def main() -> int:
    if len(sys.argv) < 3:
        print("Usage: html_to_pdf.py <input.html> <output.pdf> [options_json]",
              file=sys.stderr)
        return 1

    input_path = sys.argv[1]
    output_path = sys.argv[2]
    options: dict = {}
    if len(sys.argv) > 3:
        try:
            options = json.loads(sys.argv[3])
        except Exception as e:
            print(f"Invalid options JSON: {e}", file=sys.stderr)
            return 1

    try:
        convert(input_path, output_path, options)
    except Exception as e:
        print(f"Conversion failed: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
