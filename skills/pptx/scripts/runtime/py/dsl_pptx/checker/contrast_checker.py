"""Contrast checker - detects low contrast between text colors and backgrounds."""
import logging
from typing import List, Optional, Tuple

from ..parser.models import (
    PPTFile,
    Page,
    Element,
    Text,
    Shape,
    Image,
    Icon,
    Table,
    Chart,
    Fill,
    SolidFill,
    GradientFill,
    ImageFillBase,
    TextContent,
)
from ..resolver.theme_resolver import ThemeResolver
from ..resolver.bounds_calculator import BoundsCalculator
from ..richtext.html_parser import RichTextParser
from ..mapping.color_utils import (
    parse_color,
    contrast_ratio,
    alpha_blend,
    blend_gradient_stops,
)
from .models import Issue, Severity, Category

logger = logging.getLogger(__name__)

RGB = Tuple[int, int, int]

CONTRAST_THRESHOLD = 1.5
IMAGE_OPAQUE = 0.75
DEFAULT_BG = "#FFFFFF"
DEFAULT_TEXT_COLOR = "#000000"
RESOLVED_MASK = 0.75


class ContrastChecker:
    """Checks text-to-background color contrast in a PPTFile."""

    def __init__(self):
        self._theme_resolver: Optional[ThemeResolver] = None

    def check(self, ppt_file: PPTFile, base_path: Optional[str] = None) -> List[Issue]:
        issues: List[Issue] = []
        if ppt_file is None:
            return issues
        theme = ppt_file.theme
        theme_resolver = ThemeResolver(theme)
        self._theme_resolver = theme_resolver
        pages = ppt_file.pages or []
        size = ppt_file.size or [1280, 720]
        for page_idx, page in enumerate(pages):
            issues.extend(self._check_page(page, page_idx, size))
        return issues

    def _check_page(self, page: Page, page_idx: int, size) -> List[Issue]:
        issues: List[Issue] = []
        elements = page.elements or []
        page_size = (float(size[0]), float(size[1])) if size else (1280.0, 720.0)
        bounds_map = BoundsCalculator(page_size, elements).calculate_all()
        for z, elem in enumerate(elements):
            if isinstance(elem, Text):
                issues.extend(self._check_text_contrast(elem, z, page, page_idx, bounds_map))
        return issues

    def _check_text_contrast(self, elem: Text, z: int, page: Page, page_idx: int,
                             bounds_map) -> List[Issue]:
        bg_rgb = self._get_effective_bg_color(elem, z, page, bounds_map)
        if bg_rgb is None:
            return []
        for text_rgb, pair_bg, text_desc in self._collect_text_color_pairs(elem, bg_rgb):
            ratio = contrast_ratio(text_rgb, pair_bg)
            if ratio < CONTRAST_THRESHOLD:
                if text_desc.startswith("inline:"):
                    message = "Inline text color has low contrast against background"
                else:
                    message = "Text color has low contrast against background"
                bg_hex = "#%02X%02X%02X" % pair_bg
                return [Issue(
                    severity=Severity.WARNING,
                    category=Category.LAYOUT,
                    issue_type="TextContrastWarning",
                    message=message,
                    page_id=page.page_id,
                    page_index=page_idx,
                    element_id=elem.element_id,
                    element_tag=type(elem).__name__,
                    attribute="contrast",
                    actual_value=f"{ratio:.1f}:1, text={text_desc} vs bg={bg_hex}",
                )]
        return []

    def _get_effective_bg_color(self, elem: Text, z: int, page: Page,
                                bounds_map) -> Optional[RGB]:
        """Determine effective background color by blending layers top-to-bottom.
        Returns None if an image layer is encountered (unknown color).
        """
        layers = self._build_bg_layer_stack(elem, z, page, bounds_map)
        if layers is None:
            return None
        return self._blend_layers(layers)

    def _build_bg_layer_stack(self, elem: Text, z: int, page: Page, bounds_map):
        """Collect fill layers from top to bottom.
        Returns list of (fill, effective_opacity) tuples.
        The text element's own fill is first, then lower z-order elements, then page bg.
        """
        layers = []
        text_rect = bounds_map.get(elem.element_id)
        own_fill = self._get_element_fill(elem)
        if own_fill is not None:
            layers.append((own_fill, self._element_opacity(elem)))
        for index in range(z - 1, -1, -1):
            other = page.elements[index]
            if other is elem:
                continue
            other_rect = bounds_map.get(getattr(other, "element_id", None))
            if not self._rects_overlap(other_rect, text_rect):
                continue
            if isinstance(other, Image):
                return None
            fill = self._get_element_fill(other)
            if fill is None:
                continue
            if isinstance(fill, ImageFillBase):
                if self._image_fill_mask_rgba(fill) is None:
                    return None
            layers.append((fill, self._element_opacity(other)))
        background = page.background
        if background is None:
            layers.append((SolidFill(color=DEFAULT_BG), 1.0))
        elif isinstance(background, ImageFillBase):
            if self._image_fill_mask_rgba(background) is None:
                return None
            layers.append((background, 1.0))
        else:
            layers.append((background, 1.0))
        return layers

    def _blend_layers(self, layers) -> RGB:
        """Blend layers from bottom to top onto default white."""
        result: RGB = (255, 255, 255)
        for fill, opacity in reversed(layers):
            rgba = self._fill_to_rgba(fill)
            if rgba is None:
                continue
            rgb, alpha = rgba
            result = alpha_blend(rgb, alpha * (opacity if opacity is not None else 1.0), result)
        return result

    def _element_opacity(self, elem) -> float:
        opacity = getattr(elem, "opacity", None)
        if opacity is None:
            return 1.0
        return float(opacity)

    def _get_element_fill(self, elem) -> Optional[Fill]:
        """Extract fill from an element."""
        if isinstance(elem, (Shape, Icon, Image, Chart)):
            return elem.fill
        if isinstance(elem, Table):
            style = elem.style
            if style:
                name = style.lstrip("$")
                styles = self._theme_resolver.theme.table_styles or {}
                table_style = styles.get(name)
                if table_style is not None:
                    return table_style.body_fill or table_style.header_fill
            return None
        return None

    def _image_fill_mask_rgba(self, fill: ImageFillBase) -> Optional[Tuple[RGB, float]]:
        """Try to extract a usable color from an ImageFill's mask.
        If the mask is opaque enough (alpha >= 0.75), it dominates the image
        and we can use the mask color for contrast checking.
        Returns (rgb, alpha) or None if the mask is absent/too transparent.
        """
        mask = fill.mask
        if not mask:
            return None
        if isinstance(mask, SolidFill):
            rgb, alpha = self._resolve_color_with_alpha(mask.color)
        elif isinstance(mask, str):
            rgb, alpha = self._resolve_color_with_alpha(mask)
        else:
            return None
        if alpha is None or alpha < IMAGE_OPAQUE:
            return None
        return (rgb, alpha)

    def _fill_to_rgba(self, fill) -> Optional[Tuple[RGB, float]]:
        """Convert a fill to (rgb, alpha). Returns None if not resolvable."""
        if isinstance(fill, SolidFill):
            return self._resolve_color_with_alpha(fill.color)
        if isinstance(fill, GradientFill):
            stops = fill.stops or []
            resolved_stops = []
            for stop in stops:
                rgb, alpha = self._resolve_color_with_alpha(stop.color)
                resolved_stops.append((stop.position, rgb, alpha))
            if not resolved_stops:
                return None
            if len(resolved_stops) == 1:
                return (resolved_stops[0][1], resolved_stops[0][2])
            area_r = area_g = area_b = area_a = 0.0
            for i in range(len(resolved_stops) - 1):
                p0, c0, a0 = resolved_stops[i]
                p1, c1, a1 = resolved_stops[i + 1]
                width = p1 - p0
                area_r += (c0[0] + c1[0]) / 2.0 * width
                area_g += (c0[1] + c1[1]) / 2.0 * width
                area_b += (c0[2] + c1[2]) / 2.0 * width
                area_a += (a0 + a1) / 2.0 * width
            span = resolved_stops[-1][0] - resolved_stops[0][0]
            if span <= 0:
                return (resolved_stops[0][1], resolved_stops[0][2])
            rgb = (round(area_r / span), round(area_g / span), round(area_b / span))
            return (rgb, area_a / span)
        if isinstance(fill, ImageFillBase):
            return self._image_fill_mask_rgba(fill)
        return None

    def _collect_text_color_pairs(self, elem: Text, elem_bg: RGB):
        """Collect (text_rgb, bg_rgb, description) triples for contrast checking.
        When an inline run has background-color, that becomes its effective bg;
        otherwise the element-level background is used.
        """
        pairs = []
        content = elem.content
        if content is None:
            return pairs
        seen = set()
        top = self._get_top_level_text_color(content)
        if top is not None:
            rgb, desc = top
            key = (rgb, elem_bg)
            if key not in seen:
                seen.add(key)
                pairs.append((rgb, elem_bg, desc))
        gradient = getattr(content, "gradient", None)
        if gradient is not None:
            text_rgb = self._gradient_to_rgb(gradient)
            if text_rgb is not None:
                desc = "gradient(#%02X%02X%02X)" % text_rgb
                key = (text_rgb, elem_bg)
                if key not in seen:
                    seen.add(key)
                    pairs.append((text_rgb, elem_bg, desc))
        raw_text = content.text
        if not isinstance(raw_text, str):
            raw_text = "" if raw_text is None else str(raw_text)
        runs = RichTextParser().parse_content(raw_text)
        for paragraph in runs:
            for run in paragraph.runs:
                inline_color = run.style.color
                if not inline_color:
                    continue
                pair = self._text_color_pair(inline_color, elem_bg, inline=True)
                if pair is None:
                    continue
                text_rgb, desc = pair
                run_bg = elem_bg
                inline_bg = run.style.background_color
                if inline_bg:
                    run_bg = self._resolve_and_parse_color(inline_bg)
                key = (text_rgb, run_bg)
                if key in seen:
                    continue
                seen.add(key)
                pairs.append((text_rgb, run_bg, desc))
        if not pairs:
            default_rgb, _ = self._resolve_color_with_alpha(DEFAULT_TEXT_COLOR)
            pairs.append((default_rgb, elem_bg, "#%02X%02X%02X" % default_rgb))
        return pairs

    def _get_top_level_text_color(self, content: TextContent):
        """Get the resolved top-level text color."""
        color_str = content.color
        style_ref = content.style
        if color_str is not None:
            return self._text_color_pair(color_str, None, style_ref=None)
        if style_ref is not None:
            style = self._theme_resolver.get_effective_text_style(style_ref=style_ref)
            effective = style.color or DEFAULT_TEXT_COLOR
            return self._text_color_pair(effective, None, style_ref=style_ref)
        rgb, _ = self._resolve_color_with_alpha(DEFAULT_TEXT_COLOR)
        return (rgb, "#%02X%02X%02X" % rgb)

    def _text_color_pair(self, color_str, bg, style_ref=None, inline=False):
        rgb, alpha = self._resolve_color_with_alpha(color_str)
        if alpha is not None and alpha < 0.1:
            return None
        if alpha is not None and alpha < 1.0:
            rgb = alpha_blend(rgb, alpha, (255, 255, 255))
        if style_ref:
            return (rgb, "style:%s(%s)" % (style_ref, "#%02X%02X%02X" % rgb))
        return (rgb, self._describe_color(color_str, rgb, inline=inline))

    def _gradient_to_rgb(self, gradient: GradientFill) -> Optional[RGB]:
        """Convert text gradient to representative RGB."""
        stops = gradient.stops or []
        if not stops:
            return None
        resolved_stops = []
        for stop in stops:
            rgb, _ = self._resolve_color_with_alpha(stop.color)
            resolved_stops.append((stop.position, rgb))
        if not resolved_stops:
            return None
        if len(resolved_stops) == 1:
            return resolved_stops[0][1]
        area_r = area_g = area_b = 0.0
        for i in range(len(resolved_stops) - 1):
            p0, c0 = resolved_stops[i]
            p1, c1 = resolved_stops[i + 1]
            width = p1 - p0
            area_r += (c0[0] + c1[0]) / 2.0 * width
            area_g += (c0[1] + c1[1]) / 2.0 * width
            area_b += (c0[2] + c1[2]) / 2.0 * width
        span = resolved_stops[-1][0] - resolved_stops[0][0]
        if span <= 0:
            return resolved_stops[0][1]
        return (round(area_r / span), round(area_g / span), round(area_b / span))

    def _describe_color(self, color_str, rgb: RGB, inline: bool = False) -> str:
        """Create a human-readable description of the color source."""
        hex_str = "#%02X%02X%02X" % rgb
        if inline:
            if color_str and color_str.startswith("$"):
                return f"inline:{color_str}({hex_str})"
            return f"inline:{hex_str}"
        if color_str and color_str.upper().startswith(hex_str):
            return color_str
        return f"{color_str}({hex_str})"

    def _resolve_and_parse_color(self, color_str) -> RGB:
        """Resolve $refs and parse to RGB tuple."""
        resolved = self._theme_resolver.resolve_color(color_str)
        r, g, b, _ = parse_color(resolved)
        return (r, g, b)

    def _resolve_color_with_alpha(self, color_str) -> Tuple[RGB, float]:
        """Resolve a color string to ((r,g,b), alpha_0_to_1)."""
        rgb = self._resolve_and_parse_color(color_str)
        resolved = self._theme_resolver.resolve_color(color_str)
        _, _, _, a = parse_color(resolved)
        alpha = 1.0 if a is None else a / 255.0
        return (rgb, alpha)

    def _rects_overlap(self, rect1, rect2) -> bool:
        """Check if two rectangles overlap."""
        if not rect1 or not rect2:
            return False
        ax, ay, aw, ah = rect1
        bx, by, bw, bh = rect2
        return ax < bx + bw and bx < ax + aw and ay < by + bh and by < ay + ah
