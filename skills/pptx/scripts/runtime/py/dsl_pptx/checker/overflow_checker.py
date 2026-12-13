"""Text overflow checker - detects text that overflows its bounding box."""
import logging
import math
import os
import re
from pathlib import Path
from typing import List, Optional, Tuple

from ..parser.models import PPTFile, Page, Text, VerticalAlign, parse_font_family
from ..resolver.theme_resolver import ThemeResolver
from ..resolver.bounds_calculator import BoundsCalculator
from ..richtext.html_parser import RichTextParser, Paragraph, LATEX_INLINE
from .models import Issue, Severity, Category

logger = logging.getLogger(__name__)

try:
    from PIL import ImageFont as _ImageFont
except ImportError:  # pragma: no cover
    _ImageFont = None

def _discover_fonts_dir() -> Path:
    """Locate the shared ``fonts`` directory.

    Searches upward from this file for a ``fonts`` directory so the same font
    files are found whether the package lives at ``<runtime>/dsl_pptx`` or at
    ``<runtime>/py/dsl_pptx`` (the shipped layout).
    """
    here = Path(__file__).resolve()
    for parent in here.parents:
        candidate = parent / "fonts"
        if candidate.is_dir():
            return candidate
    return here.parents[2] / "fonts"


_GLOBAL_FONTS_DIR = _discover_fonts_dir()
_DEFAULT_FALLBACK_FONT = "MiSans"
_DEFAULT_MARGIN_LR_PX = 9.6
_DEFAULT_MARGIN_TB_PX = 4.8
_DEFAULT_FONT_SIZE = 18.0
_DEFAULT_LINE_HEIGHT_MULT = 1.2
_LIST_INDENT_PX = 24.0
_BULLET_WIDTH_PX = 12.0
_UNDERFILL_MIN_RATIO = 0.4
_MIN_OVERFLOW_RATIO = 0.4
_UNDERFILL_TARGET_FACTOR = 0.85

_CJK_RANGES = (
    (0x2E80, 0x2EFF),
    (0x3000, 0x303F),
    (0x3040, 0x30FF),
    (0x3130, 0x318F),
    (0x3400, 0x4DBF),
    (0x4E00, 0x9FFF),
    (0xAC00, 0xD7AF),
    (0xF900, 0xFAFF),
    (0xFE30, 0xFE4F),
    (0xFF00, 0xFFEF),
    (0x20000, 0x2FA1F),
)


def _is_cjk(char: str) -> bool:
    """Check if a character is CJK (Chinese/Japanese/Korean)."""
    code = ord(char)
    for start, end in _CJK_RANGES:
        if start <= code <= end:
            return True
    return False


def _can_break_after(char: str) -> bool:
    """Check if line can break after this character."""
    if char in (" ", "\t", "-"):
        return True
    return _is_cjk(char)


def _norm_name(name: str) -> str:
    """Normalize a font name for comparison."""
    base = name or ""
    for ext in (".TTC", ".TTF", ".OTF", ".ttc", ".ttf", ".otf"):
        if base.endswith(ext):
            base = base[: -len(ext)]
            break
    return re.sub(r"[\s_\-]+", "", base).lower()


_SIMILAR_FONT_MAP = {
    "simsun": "nsimsun",
    "nsimsun": "nsimsun",
    "songti": "siyuansongti",
    "songtisclight": "siyuansongti",
    "songtiscregular": "siyuansongti",
    "fzsongtiii": "siyuansongti",
    "siyuansongti": "siyuansongti",
    "xiawuxinzhisong": "xiawuxinzhisong",
    "simhei": "alimamashuheiti",
    "microsoftyahei": "microsoftyahei",
    "microsoftyaheibold": "microsoftyahei",
    "pingfangsc": "alimamashuheiti",
    "stheiti": "stheitimedium",
    "stheitimedium": "stheitimedium",
    "stheitilight": "stheitilight",
    "notosanssc": "misans",
    "alimamashuheiti": "alimamashuheiti",
    "misans": "misans",
    "simkai": "alimamadongfangdakai",
    "kaiti": "alimamadongfangdakai",
    "stkaiti": "alimamadongfangdakai",
    "alimamadongfangdakai": "alimamadongfangdakai",
    "lxgwbright": "lxgwbright",
    "fangsong": "siyuansongti",
    "stfangsong": "siyuansongti",
    "helvetica": "arial",
    "arial": "arial",
    "inter": "inter",
    "liter": "liter",
    "barlow": "barlow",
    "calibri": "segoeui",
    "segoeui": "segoeui",
    "verdana": "verdana",
    "tahoma": "tahoma",
    "timesnewroman": "timesnewroman",
    "georgia": "timesnewroman",
    "oranienbaum": "oranienbaum",
    "unna": "unna",
    "sortsmillgoudy": "sortsmillgoudy",
    "quattrocentosans": "quattrocentosans",
    "hedvigletterssans": "hedvigletterssans",
}

_FONT_EXTS = (".ttf", ".otf", ".ttc")
_WEIGHT_WORDS = {
    "bold",
    "semibold",
    "black",
    "heavy",
    "italic",
    "oblique",
    "regular",
    "medium",
    "light",
    "thin",
    "book",
    "normal",
}


def _strip_weight(name: str) -> str:
    words = [w for w in re.split(r"[\s_\-]+", name or "") if w]
    core = [w for w in words if w.lower() not in _WEIGHT_WORDS]
    return _norm_name("".join(core))


def _search_fonts_dir_exact(fonts_dir, font_family: str, bold: bool = False) -> Optional[str]:
    """Search a fonts directory for an exact match of font_family.

    Returns font file path or None.
    """
    if not fonts_dir:
        return None
    target = _strip_weight(font_family)
    if not target:
        return None
    try:
        names = os.listdir(fonts_dir)
    except OSError:
        return None
    candidates = []
    for name in sorted(names):
        stem, ext = os.path.splitext(name)
        if ext.lower() not in _FONT_EXTS:
            continue
        words = [w for w in re.split(r"[\s_\-]+", stem) if w]
        if not words:
            continue
        is_bold = any(w.lower() in ("bold", "semibold", "black", "heavy") for w in words)
        is_italic = any(w.lower() in ("italic", "oblique") for w in words)
        if _strip_weight(stem) == target:
            candidates.append((name, is_bold, is_italic))
    for name, is_bold, is_italic in candidates:
        if not is_italic and is_bold == bold:
            return os.path.join(str(fonts_dir), name)
    return None


def _find_font(font_family: str, pptd_fonts_dir=None, bold: bool = False) -> str:
    """Find a font file path for the given font family. Always returns a valid path.

    Search order:
    1. Exact match in pptd _fonts directory (if provided)
    2. Exact match in global scripts/fonts/ directory
    3. Bold fallback to regular variant of same font
    4. Similar font from _SIMILAR_FONT_MAP
    5. System fonts via matplotlib.font_manager
    6. Ultimate fallback: MiSans (default fallback font)
    """
    if pptd_fonts_dir:
        path = _search_fonts_dir_exact(pptd_fonts_dir, font_family, bold)
        if path:
            return path
    path = _search_fonts_dir_exact(_GLOBAL_FONTS_DIR, font_family, bold)
    if path:
        return path
    if bold:
        path = _search_fonts_dir_exact(_GLOBAL_FONTS_DIR, font_family, False)
        if path:
            return path
    similar = _SIMILAR_FONT_MAP.get(_norm_name(font_family))
    for name in (font_family, similar):
        if not name:
            continue
        path = _search_fonts_dir_exact(_GLOBAL_FONTS_DIR, name, bold)
        if not path and bold:
            path = _search_fonts_dir_exact(_GLOBAL_FONTS_DIR, name, False)
        if path:
            return path
    try:
        from matplotlib import font_manager  # type: ignore

        weight = "bold" if bold else "normal"
        try:
            found = font_manager.findfont(
                font_manager.FontProperties(family=font_family, weight=weight),
                fallback_to_default=False,
            )
        except Exception:
            found = None
        if found and os.path.exists(found):
            return found
    except ImportError:
        pass
    except Exception:
        pass
    path = _search_fonts_dir_exact(_GLOBAL_FONTS_DIR, _DEFAULT_FALLBACK_FONT, bold)
    if not path:
        path = _search_fonts_dir_exact(_GLOBAL_FONTS_DIR, _DEFAULT_FALLBACK_FONT, False)
    if not path:
        path = str(Path(_GLOBAL_FONTS_DIR) / (_DEFAULT_FALLBACK_FONT + ".ttf"))
    return path


class OverflowChecker:
    """Checks for text overflow in Text elements using Pillow font measurement."""

    def __init__(self):
        self._font_cache = {}
        self._font_path_cache = {}
        self._cjk_support_cache = {}
        self._fonts_dir = None

    def check(self, ppt_file: PPTFile) -> List[Issue]:
        issues: List[Issue] = []
        theme_resolver = ThemeResolver(ppt_file.theme)
        size = tuple(ppt_file.size) if ppt_file.size else (1280, 720)
        for page_idx, page in enumerate(ppt_file.pages):
            self._check_page(page_idx, page, theme_resolver, size, issues)
        return issues

    def _check_page(self, page_idx, page, theme_resolver, size, issues):
        try:
            bounds_map = BoundsCalculator(size, page.elements).calculate_all()
        except Exception as e:
            issues.append(Issue(
                severity=Severity.WARNING,
                category=Category.OVERFLOW,
                issue_type="BoundsCalcWarning",
                message=f"Bounds calculation failed, skipping overflow check: {e}",
                page_id=getattr(page, "page_id", None),
                page_index=page_idx,
            ))
            return
        for elem in page.elements:
            if not isinstance(elem, Text):
                continue
            content = elem.content
            if content is None:
                continue
            raw_bounds = getattr(elem, "bounds", None)
            if raw_bounds is None:
                bounds = (0.0, 0.0, 100.0, 100.0)
            else:
                bounds = bounds_map.get(elem.element_id)
            if bounds is None:
                continue
            issues.extend(self._check_text_overflow(page_idx, page, elem, bounds, theme_resolver))

    def _check_text_overflow(self, page_idx, page, elem, bounds, theme_resolver):
        issues: List[Issue] = []
        content = elem.content
        text = content.text
        if text is None:
            return issues
        if not isinstance(text, str):
            text = str(text)
        if not text.strip():
            return issues
        box_w = bounds[2] - 2 * _DEFAULT_MARGIN_LR_PX
        box_h = bounds[3] - 2 * _DEFAULT_MARGIN_TB_PX
        vertical = None
        align = content.align
        if align is not None:
            if isinstance(align, (list, tuple)):
                vertical = align[1] if len(align) > 1 else None
            else:
                vertical = getattr(align, "vertical", None)
        direction = getattr(content, "text_direction", None)
        if direction in ("vertical", "vertical-rl", "vertical-lr", "vert"):
            return issues
        vertical_middle = vertical == VerticalAlign.MIDDLE or vertical == "middle"
        if box_w <= 0:
            return issues
        style = theme_resolver.get_effective_text_style(
            style_ref=content.style,
            inline_color=content.color,
            inline_font_size=content.font_size,
            inline_font_family=content.font_family,
            inline_line_height=content.line_height,
            inline_line_height_px=content.line_height_px,
            inline_letter_spacing=content.letter_spacing,
            inline_margin_top=content.margin_top,
        )
        font_size = style.font_size if style.font_size else _DEFAULT_FONT_SIZE
        base_font_family = style.font_family or _DEFAULT_FALLBACK_FONT
        wrap = True if content.wrap is None else bool(content.wrap)
        paragraphs = RichTextParser().parse_content(text)
        total_lines = 0
        total_height = 0.0
        max_line_width = 0.0
        min_line_height = None
        tracked_upper_label = None
        for idx, para in enumerate(paragraphs):
            if para.letter_spacing is not None:
                letter_spacing = para.letter_spacing
            else:
                letter_spacing = style.letter_spacing or 0.0
            if para.line_height_px is not None:
                lh_override = para.line_height_px
            else:
                lh_override = style.line_height_px
            lh_mult = style.line_height if style.line_height else 1.0
            box_eff = box_w
            if para.is_list_item:
                box_eff = box_w - (_BULLET_WIDTH_PX + para.list_level * _LIST_INDENT_PX)
            lines, line_h, line_w = self._measure_paragraph(
                para, box_eff, wrap, base_font_family, font_size,
                letter_spacing, lh_override, lh_mult,
            )
            if not wrap and letter_spacing and box_eff > 0 and line_w >= box_eff * 0.9:
                plain = "".join((run.text or "") for run in (para.runs or [])).strip()
                if (
                    len(plain) >= 4
                    and len(plain) <= 30
                    and plain == plain.upper()
                    and any(c.isalpha() for c in plain)
                ):
                    tracked_upper_label = (plain[:40], letter_spacing, line_w, box_eff)
            total_lines += lines
            total_height += lines * line_h
            if line_w > max_line_width:
                max_line_width = line_w
            if lines > 0 and (min_line_height is None or line_h < min_line_height):
                min_line_height = line_h
            if idx > 0 and para.margin_top:
                total_height += para.margin_top
        if style.margin_top:
            total_height += style.margin_top
        if vertical_middle and total_lines == 1:
            box_h = bounds[3]
        if max_line_width <= 0 and total_height <= 0:
            return issues
        page_id = getattr(page, "page_id", None)
        source_file = getattr(page, "source_file", None)
        element_id = elem.element_id
        if not wrap and max_line_width > box_w:
            overflow = max_line_width - box_w
            pct = overflow / box_w * 100.0
            suggested = box_w / max_line_width * 100.0
            issues.append(Issue(
                severity=Severity.WARNING,
                category=Category.OVERFLOW,
                issue_type="TextOverflowWarning",
                message=(
                    f"Text width overflows by {pct:.1f}% ({overflow:.1f}px). "
                    f"Suggested: reduce content to ~{suggested:.0f}%, or set wrap: true "
                    f"to enable multi-line layout (adjust box height and layout accordingly)"
                ),
                source_file=source_file,
                page_id=page_id,
                page_index=page_idx,
                element_id=element_id,
                element_tag="Text",
                attribute="TextContent",
                actual_value=f"text width {max_line_width:.1f}px",
                expected=f"<= box width {box_w:.1f}px",
            ))
        if total_height > box_h:
            per_line = total_height / total_lines if total_lines else total_height
            overflow = total_height - box_h
            tolerance = _MIN_OVERFLOW_RATIO * (min_line_height if min_line_height else per_line)
            if overflow >= tolerance:
                pct = overflow / box_h * 100.0
                suggested = box_h / total_height * 100.0
                suggested_font = font_size * box_h / total_height
                issues.append(Issue(
                    severity=Severity.WARNING,
                    category=Category.OVERFLOW,
                    issue_type="TextOverflowWarning",
                    message=(
                        f"Text height overflows by {pct:.1f}% ({overflow:.1f}px). "
                        f"Suggested: reduce content to ~{suggested:.0f}%, or decrease fontSize "
                        f"to ~{suggested_font:.1f}px"
                    ),
                    source_file=source_file,
                    page_id=page_id,
                    page_index=page_idx,
                    element_id=element_id,
                    element_tag="Text",
                    attribute="TextContent",
                    actual_value=f"text height {total_height:.1f}px ({total_lines} lines x ~{per_line:.1f}px)",
                    expected=f"<= box height {box_h:.1f}px",
                ))
        elif wrap and box_h > 0 and total_height > 0:
            ratio = total_height / box_h
            if ratio < _UNDERFILL_MIN_RATIO:
                unused = box_h - total_height
                fill_pct = total_height / box_h * 100.0
                add_pct = unused / total_height * 100.0
                suggested_font = font_size * box_h / total_height * _UNDERFILL_TARGET_FACTOR
                issues.append(Issue(
                    severity=Severity.WARNING,
                    category=Category.OVERFLOW,
                    issue_type="TextUnderfillWarning",
                    message=(
                        f"Text only fills {fill_pct:.0f}% of box height ({unused:.0f}px unused). "
                        f"Suggested: add ~{add_pct:.0f}% more content, or increase fontSize "
                        f"to ~{suggested_font:.1f}px"
                    ),
                    source_file=source_file,
                    page_id=page_id,
                    page_index=page_idx,
                    element_id=element_id,
                    element_tag="Text",
                    attribute="TextContent",
                    actual_value=f"text height {total_height:.1f}px, box height {box_h:.1f}px",
                    expected="fill ratio >= 40%",
                ))
        if tracked_upper_label:
            label, spacing, line_w, track_box = tracked_upper_label
            fill = (line_w / track_box * 100.0) if track_box else 0.0
            issues.append(Issue(
                severity=Severity.WARNING,
                category=Category.OVERFLOW,
                issue_type="LetterSpacingClipWarning",
                message=(
                    f"Tracked all-caps label '{label}' uses letterSpacing {spacing:g}px and fills "
                    f"{fill:.0f}% of its text box. The LibreOffice/PPT renderer can drop the trailing "
                    "glyph even when the measured width fits. Remove letterSpacing, add right "
                    "padding/widen the box, or append a trailing space; verify the label is complete "
                    "in the rendered PDF."
                ),
                source_file=source_file,
                page_id=page_id,
                page_index=page_idx,
                element_id=element_id,
                element_tag="Text",
                attribute="TextContent.letterSpacing",
                actual_value=f"{label!r}, letterSpacing {spacing:g}px, width {line_w:.0f}/{track_box:.0f}px",
                expected="no tracking on short all-caps labels (renderer clips the last glyph)",
            ))
        return issues

    def _measure_paragraph(self, para, box_width, wrap, base_font_family, base_font_size,
                           letter_spacing, line_height_override, line_height_mult):
        """Measure a paragraph, return (line_count, line_height_in_px, max_line_width)."""
        base_latin_path, base_cjk_path = self._get_font_pair(base_font_family, False)
        bold_latin_path, bold_cjk_path = self._get_font_pair(base_font_family, True)
        runs = para.runs or []
        run_infos = []
        max_font_size = 0.0
        for run in runs:
            size = run.style.font_size if run.style.font_size else base_font_size
            if size > max_font_size:
                max_font_size = size
            family = run.style.font_family
            if family:
                latin_path, cjk_path = self._get_font_pair(family, bool(run.style.bold))
            elif run.style.bold:
                latin_path, cjk_path = bold_latin_path, bold_cjk_path
            else:
                latin_path, cjk_path = base_latin_path, base_cjk_path
            if run.is_latex:
                run_infos.append((run.text, True, size, latin_path, cjk_path))
                continue
            matches = list(LATEX_INLINE.finditer(run.text))
            if not matches:
                run_infos.append((run.text, False, size, latin_path, cjk_path))
                continue
            last = 0
            for match in matches:
                if match.start() > last:
                    run_infos.append((run.text[last:match.start()], False, size, latin_path, cjk_path))
                run_infos.append((match.group(1), True, size, latin_path, cjk_path))
                last = match.end()
            if last < len(run.text):
                run_infos.append((run.text[last:], False, size, latin_path, cjk_path))
        if line_height_override is not None:
            line_height = line_height_override
        else:
            if max_font_size <= 0:
                max_font_size = base_font_size
            line_height = max_font_size * line_height_mult * _DEFAULT_LINE_HEIGHT_MULT
        state = {"line": 1, "x": 0.0, "max": 0.0, "buf": [], "buf_w": 0.0}

        def end_line():
            if state["x"] > state["max"]:
                state["max"] = state["x"]
            state["line"] += 1
            state["x"] = 0.0

        def place(seg_width):
            x = state["x"]
            lines = state["line"]
            if wrap and x + seg_width > box_width:
                if seg_width <= box_width:
                    if x > state["max"]:
                        state["max"] = x
                    lines += 1
                    x = seg_width
                else:
                    if x > state["max"]:
                        state["max"] = x
                    if x > 0:
                        lines += 1
                        x = 0.0
                    if box_width > 0:
                        n = int(math.ceil(seg_width / box_width))
                    else:
                        n = 1
                    if n > 1 and box_width > state["max"]:
                        state["max"] = box_width
                    lines += n - 1
                    x = seg_width - (n - 1) * box_width
            else:
                x += seg_width
            state["x"] = x
            state["line"] = lines

        def flush():
            if not state["buf"]:
                return
            place(state["buf_w"])
            state["buf"] = []
            state["buf_w"] = 0.0

        for text, is_latex, size, latin_path, cjk_path in run_infos:
            if is_latex:
                flush()
                place(self._estimate_latex_width(text, size))
                continue
            latin_font = self._get_pil_font(latin_path, size)
            cjk_font = self._get_pil_font(cjk_path, size)
            for ch in text:
                if ch == "\n":
                    flush()
                    end_line()
                    continue
                if _is_cjk(ch):
                    char_w = cjk_font.getlength(ch)
                else:
                    char_w = latin_font.getlength(ch)
                state["buf"].append(ch)
                state["buf_w"] += char_w + letter_spacing
                if _can_break_after(ch):
                    flush()
        flush()
        if state["x"] > state["max"]:
            state["max"] = state["x"]
        return state["line"], line_height, state["max"]

    def _place_segment(self, current_x, seg_width, box_width, line_count):
        """Place a text segment (word / latex block), wrapping if needed.

        Handles forced line breaks when a single segment exceeds box_width.
        Returns (new_current_x, new_line_count).
        """
        if current_x + seg_width <= box_width:
            return current_x + seg_width, line_count
        if seg_width <= box_width:
            return seg_width, line_count + 1
        if current_x > 0:
            line_count += 1
            current_x = 0.0
        if box_width > 0:
            n = int(math.ceil(seg_width / box_width))
        else:
            n = 1
        return seg_width - (n - 1) * box_width, line_count + n - 1

    def _get_font_path(self, font_name, bold=False):
        key = (_norm_name(font_name), bool(bold))
        cached = self._font_path_cache.get(key)
        if cached is not None:
            return cached
        path = _find_font(font_name, self._fonts_dir, bold)
        self._font_path_cache[key] = path
        return path

    def _get_font_pair(self, font_family, bold=False):
        """Resolve comma-separated font_family to (latin_font_path, cjk_font_path).

        Splits the fontFamily string, resolves each name, then detects which
        font supports CJK characters and which is best for Latin.  This avoids
        relying on a fixed ordering convention.
        """
        latin_name, ea_name = parse_font_family(font_family)
        latin_path = self._get_font_path(latin_name, bold)
        cjk_path = self._get_font_path(ea_name, bold)
        latin_has = self._font_has_cjk(latin_path)
        cjk_has = self._font_has_cjk(cjk_path)
        if latin_has and not cjk_has:
            return cjk_path, latin_path
        return latin_path, cjk_path

    def _font_has_cjk(self, font_path):
        """Check if a font file contains CJK Unified Ideographs via its cmap table."""
        if not font_path:
            return False
        cached = self._cjk_support_cache.get(font_path)
        if cached is not None:
            return cached
        result = False
        try:
            from fontTools.ttLib import TTFont  # type: ignore

            font = TTFont(font_path, fontNumber=0, lazy=True)
            cmap = font.getBestCmap()
            result = any(0x4E00 <= code <= 0x9FFF for code in cmap)
            font.close()
        except Exception:
            result = False
        self._cjk_support_cache[font_path] = result
        return result

    def _get_pil_font(self, font_path, size_px):
        size = int(size_px)
        key = (font_path, size)
        font = self._font_cache.get(key)
        if font is None:
            if _ImageFont is None:
                font = None
            else:
                try:
                    font = _ImageFont.truetype(font_path, size)
                except Exception:
                    try:
                        font = _ImageFont.load_default()
                    except Exception:
                        font = None
            self._font_cache[key] = font
        return font

    def _estimate_latex_width(self, latex_text, font_size):
        """Estimate the rendered width of a LaTeX formula in pixels.

        Strips LaTeX command names and structural characters to count visible
        characters, then applies heuristic scaling factors.
        """
        text = re.sub(r"\\[a-zA-Z]+", "", latex_text)
        text = text.replace("{", "").replace("}", "").replace("^", "").replace("_", "")
        count = len(text)
        factor = 0.4 if "\\frac" in latex_text else 0.5
        width = font_size * count * factor
        minimum = font_size * 1.5
        return width if width > minimum else minimum
