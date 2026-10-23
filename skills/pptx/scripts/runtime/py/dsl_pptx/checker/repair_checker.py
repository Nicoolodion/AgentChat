"""Repair checker - validates PPTFile model for issues that cause PPTX repair."""
import logging
import os
import re
from typing import Dict, List, Optional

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
    Border,
    Shadow,
    TextContent,
    Cell,
    ColorStop,
    AxisLabelConfig,
    AxisLineConfig,
    AxisTitleConfig,
    TableStyleConfig,
    ChartOptions,
    SeriesStyleConfig,
    MarkerConfig,
    LegendConfig,
)
from ..resolver.theme_resolver import ThemeResolver
from ..resolver.bounds_calculator import BoundsCalculator
from ..mapping.shape_mapping import SHAPE_MAPPING, CONNECTOR_SHAPES
from .models import Issue, Severity, Category

try:
    from ..resolver.theme_resolver import CircularRefError
except Exception:  # pragma: no cover - the resolver may not define it
    class CircularRefError(Exception):
        pass

logger = logging.getLogger(__name__)

COLOR_RE = re.compile(r"^(#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8}|\$.+)$")
ICON_NAME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9]*:[a-zA-Z][a-zA-Z0-9_-]*$")
INLINE_COLOR_REF_RE = re.compile(r"color:\s*(\$[a-zA-Z_][\w]*)")


class RepairChecker:
    """Checks parsed PPTFile model for issues that would cause PPTX repair problems."""

    def __init__(self, base_path: str = ""):
        self.base_path = base_path
        self.issues: List[Issue] = []
        self.theme = None
        self.theme_colors: Dict[str, str] = {}
        self.table_styles: Dict[str, TableStyleConfig] = {}
        self.available_colors: List[str] = []
        self.available_styles: List[str] = []
        self.slide_width = 1280
        self.slide_height = 720

    # ------------------------------------------------------------------ utils
    def _add(self, severity, issue_type, message, ctx=None, category=Category.REPAIR, **kw):
        self.issues.append(Issue(
            severity=severity,
            category=category,
            issue_type=issue_type,
            message=message,
            **(ctx or {}),
            **kw,
        ))

    def check(self, ppt_file: PPTFile) -> List[Issue]:
        self.issues = []
        theme = ppt_file.theme
        self.theme = theme
        colors = getattr(theme, "colors", None) or {}
        self.theme_colors = colors
        self.available_colors = sorted(colors.keys())
        text_styles = getattr(theme, "text_styles", None) or {}
        self.available_styles = sorted(text_styles.keys())
        self.table_styles = getattr(theme, "table_styles", None) or {}
        size = ppt_file.size or [1280, 720]
        self.slide_width = size[0]
        self.slide_height = size[1]

        self._check_theme(theme)

        pages = ppt_file.pages or []
        for page_index, page in enumerate(pages):
            self._check_page(page, page_index)
        return self.issues

    # ------------------------------------------------------------------ theme
    def _check_theme(self, theme) -> None:
        try:
            ThemeResolver(theme)
        except (CircularRefError, ValueError) as exc:
            self._add(
                Severity.ERROR, "CircularRefError", str(exc),
                attribute="Theme.Colors",
                expected="No circular color references",
            )

        colors = getattr(theme, "colors", None) or {}
        available = ", ".join(sorted(colors.keys()))
        for name, value in colors.items():
            ctx = {"element_tag": f"Theme.Colors.{name}"}
            if isinstance(value, str):
                if value.startswith("$"):
                    ref = value[1:]
                    if ref not in colors:
                        self._add(
                            Severity.ERROR, "", "Referenced theme color does not exist",
                            ctx, attribute="value", actual_value=value,
                            expected=f"Color name defined in Theme.Colors (available: {available})",
                        )
                elif not COLOR_RE.match(value):
                    self._add(
                        Severity.ERROR, "", "Invalid color format",
                        ctx, attribute="value", actual_value=value,
                        expected="#RGB, #RRGGBB, #RRGGBBAA, or $refName",
                    )
            else:
                self._add(
                    Severity.ERROR, "", "Invalid color format",
                    ctx, attribute="value", actual_value=value,
                    expected="#RGB, #RRGGBB, #RRGGBBAA, or $refName",
                )

        for name, style in (getattr(theme, "text_styles", None) or {}).items():
            if style is None:
                continue
            if style.color:
                self._check_color_value(
                    style.color, f"TextStyle.{name}.color",
                    {"element_tag": f"Theme.TextStyles.{name}"},
                )

        for name, style in (getattr(theme, "table_styles", None) or {}).items():
            if style is None:
                continue
            tag = {"element_tag": f"Theme.TableStyles.{name}"}
            if style.header_fill is not None:
                self._check_color_value(style.header_fill, f"TableStyle.{name}.headerFill", tag)
            if style.header_color:
                self._check_color_value(style.header_color, f"TableStyle.{name}.headerColor", tag)
            if style.body_color:
                self._check_color_value(style.body_color, f"TableStyle.{name}.bodyColor", tag)
            if style.body_fill is not None:
                for index, value in enumerate(style.body_fill):
                    self._check_color_value(value, f"TableStyle.{name}.bodyFill[{index}]", tag)
            if style.first_column_fill is not None:
                self._check_color_value(style.first_column_fill, f"TableStyle.{name}.firstColumnFill", tag)
            if style.first_column_color:
                self._check_color_value(style.first_column_color, f"TableStyle.{name}.firstColumnColor", tag)
            if style.header_border is not None:
                self._check_border(style.header_border, f"TableStyle.{name}.headerBorder", tag)
            if style.body_border is not None:
                self._check_border(style.body_border, f"TableStyle.{name}.bodyBorder", tag)
            if style.last_row_border is not None:
                self._check_border(style.last_row_border, f"TableStyle.{name}.lastRowBorder", tag)
            if style.border is not None:
                self._check_border(style.border, f"TableStyle.{name}.border", tag)

    # ------------------------------------------------------------------- page
    def _check_page(self, page, page_index: int) -> None:
        page_id = page.page_id
        base_ctx = {
            "source_file": getattr(page, "source_file", None),
            "page_id": page_id,
            "page_index": page_index,
        }

        background = page.background
        if background is not None:
            self._check_fill(background, "Background", base_ctx)

        elements = page.elements or []
        try:
            calculator = BoundsCalculator((self.slide_width, self.slide_height), elements)
            bounds_map = calculator.calculate_all()
        except Exception:
            logger.debug("Failed to calculate bounds for page: %s", page_id)
            bounds_map = {}

        for element in elements:
            self._check_element(element, base_ctx, bounds_map)

        self._check_text_occlusion(page, bounds_map, base_ctx)
        self._check_text_position_drift(page, bounds_map, base_ctx)

    def _check_element(self, element, base_ctx, bounds_map) -> None:
        ctx = dict(base_ctx)
        ctx["element_id"] = getattr(element, "element_id", None)
        ctx["element_tag"] = type(element).__name__

        self._check_bounds(element, ctx)

        opacity = getattr(element, "opacity", None)
        if opacity is not None and (opacity < 0 or opacity > 1):
            self._add(
                Severity.ERROR, "OpacityRangeError", "opacity out of range",
                ctx, attribute="opacity", actual_value=str(opacity), expected="[0, 1]",
            )

        if isinstance(element, Text):
            self._check_text(element, ctx)
        elif isinstance(element, Shape):
            self._check_shape(element, ctx)
        elif isinstance(element, Image):
            self._check_image(element, ctx)
        elif isinstance(element, Icon):
            self._check_icon(element, ctx)
        elif isinstance(element, Table):
            self._check_table(element, ctx)
        elif isinstance(element, Chart):
            self._check_chart(element, ctx)

    # ------------------------------------------------------------ layout pairs
    @staticmethod
    def _rects_overlap(a, b) -> bool:
        ax, ay, aw, ah = a
        bx, by, bw, bh = b
        return ax < bx + bw and bx < ax + aw and ay < by + bh and by < ay + ah

    @staticmethod
    def _is_rect_inside(a, b) -> bool:
        ax, ay, aw, ah = a
        bx, by, bw, bh = b
        return ax >= bx and ay >= by and ax + aw <= bx + bw and ay + ah <= by + bh

    def _check_text_occlusion(self, page, bounds_map, base_ctx) -> None:
        elements = page.elements or []
        for index, elem in enumerate(elements):
            if not isinstance(elem, Text):
                continue
            subject = bounds_map.get(getattr(elem, "element_id", None))
            if subject is None:
                continue
            for other_index in range(index + 1, len(elements)):
                other = elements[other_index]
                other_bounds = bounds_map.get(getattr(other, "element_id", None))
                if other_bounds is None:
                    continue
                opacity = getattr(other, "opacity", None)
                if opacity is not None and opacity <= 0:
                    continue
                if not self._rects_overlap(subject, other_bounds):
                    continue
                other_tag = type(other).__name__
                self._add(
                    Severity.WARNING, "TextOcclusionWarning",
                    "Text is occluded by overlapping element",
                    {"source_file": base_ctx.get("source_file"),
                     "page_id": base_ctx.get("page_id"), "page_index": base_ctx.get("page_index"),
                     "element_id": getattr(elem, "element_id", None), "element_tag": "Text"},
                    category=Category.LAYOUT,
                    attribute="bounds",
                    actual_value=f"occluded by <{other_tag}>#{getattr(other, 'element_id', None)}",
                )
                break

    def _check_text_position_drift(self, page, bounds_map, base_ctx) -> None:
        elements = page.elements or []
        for index, elem in enumerate(elements):
            if not isinstance(elem, Text):
                continue
            subject = bounds_map.get(getattr(elem, "element_id", None))
            if subject is None:
                continue
            for other_index in range(0, index):
                other = elements[other_index]
                other_bounds = bounds_map.get(getattr(other, "element_id", None))
                if other_bounds is None:
                    continue
                if not self._rects_overlap(subject, other_bounds):
                    continue
                if self._is_rect_inside(subject, other_bounds) or self._is_rect_inside(other_bounds, subject):
                    continue
                other_tag = type(other).__name__
                self._add(
                    Severity.WARNING, "TextDriftWarning",
                    f"Text box partially crosses boundary of <{other_tag}>#{getattr(other, 'element_id', None)} below",
                    {"source_file": base_ctx.get("source_file"),
                     "page_id": base_ctx.get("page_id"), "page_index": base_ctx.get("page_index"),
                     "element_id": getattr(elem, "element_id", None), "element_tag": "Text"},
                    category=Category.LAYOUT,
                    attribute="bounds",
                    actual_value=f"crosses boundary of <{other_tag}>#{getattr(other, 'element_id', None)}",
                )

    # ------------------------------------------------------------------ bounds
    def _check_bounds(self, elem, ctx) -> None:
        bounds = getattr(elem, "bounds", None)
        if not bounds or len(bounds) != 4:
            return

        shape_name = getattr(elem, "shape_name", None)
        if shape_name in CONNECTOR_SHAPES:
            return

        try:
            x = float(bounds[0])
            y = float(bounds[1])
            width = float(bounds[2])
            height = float(bounds[3])
        except (TypeError, ValueError) as exc:
            self._add(
                Severity.ERROR, "BoundsExprError",
                f"Bounds expression evaluation failed: {exc}",
                ctx, attribute="bounds",
            )
            return

        if width < 0:
            self._add(Severity.ERROR, "NegativeSizeError", "Element has negative width",
                      ctx, attribute="bounds", actual_value=f"width={width}", expected="width >= 0")
        elif width == 0:
            self._add(Severity.WARNING, "ZeroSizeWarning", "Element has zero width",
                      ctx, attribute="bounds", actual_value=f"width={width}", expected="width > 0")

        if height < 0:
            self._add(Severity.ERROR, "NegativeSizeError", "Element has negative height",
                      ctx, attribute="bounds", actual_value=f"height={height}", expected="height >= 0")
        elif height == 0:
            self._add(Severity.WARNING, "ZeroSizeWarning", "Element has zero height",
                      ctx, attribute="bounds", actual_value=f"height={height}", expected="height > 0")

        if x < 0:
            self._add(Severity.WARNING, "BoundsOutsideWarning",
                      "Element extends outside slide bounds (left)",
                      ctx, attribute="bounds", actual_value=f"x({x}) < 0", expected="x >= 0")
        if y < 0:
            self._add(Severity.WARNING, "BoundsOutsideWarning",
                      "Element extends outside slide bounds (top)",
                      ctx, attribute="bounds", actual_value=f"y({y}) < 0", expected="y >= 0")
        if x + width > self.slide_width:
            self._add(Severity.WARNING, "BoundsOutsideWarning",
                      "Element extends outside slide bounds (right)",
                      ctx, attribute="bounds",
                      actual_value=f"x+width({x + width}) > slideWidth({self.slide_width})",
                      expected=f"x+width <= slideWidth({self.slide_width})")
        if y + height > self.slide_height:
            self._add(Severity.WARNING, "BoundsOutsideWarning",
                      "Element extends outside slide bounds (bottom)",
                      ctx, attribute="bounds",
                      actual_value=f"y+height({y + height}) > slideHeight({self.slide_height})",
                      expected=f"y+height <= slideHeight({self.slide_height})")

    # -------------------------------------------------------------------- text
    def _check_text(self, elem, ctx) -> None:
        content = elem.content
        if content is None:
            return
        self._check_color_value(content.color, "TextContent.color", ctx)
        self._check_style_ref(content.style, "TextContent.style", ctx)
        if content.gradient is not None:
            self._check_fill(content.gradient, "TextContent.gradient", ctx)
        if content.shadow is not None:
            self._check_shadow(content.shadow, "TextContent.shadow", ctx)
        self._check_inline_color_refs(content.text, ctx)

    # ------------------------------------------------------------------- shape
    def _check_shape(self, elem, ctx) -> None:
        shape_name = elem.shape_name
        if shape_name not in SHAPE_MAPPING and shape_name not in CONNECTOR_SHAPES and shape_name != "custom":
            self._add(
                Severity.ERROR, "InvalidShapeError", "Invalid shape name",
                ctx, attribute="shapeName", actual_value=shape_name,
                expected="One of: " + ", ".join(sorted(SHAPE_MAPPING.keys())),
            )
        if elem.fill is not None:
            self._check_fill(elem.fill, "Fill", ctx)
        if elem.border is not None:
            self._check_border(elem.border, "Border", ctx)
        if elem.shadow is not None:
            self._check_shadow(elem.shadow, "Shadow", ctx)

    # ------------------------------------------------------------------- image
    def _check_image(self, elem, ctx) -> None:
        src = elem.src
        if not src:
            self._add(
                Severity.ERROR, "EmptySrcError", "Image src is empty",
                ctx, attribute="src", actual_value=src,
                expected="Non-empty image source path or URL",
            )
        else:
            self._check_src(src, "src", ctx)

        shape_name = elem.shape_name
        if shape_name not in SHAPE_MAPPING and shape_name not in CONNECTOR_SHAPES and shape_name != "custom":
            self._add(
                Severity.ERROR, "InvalidShapeError", "Invalid image shape name",
                ctx, attribute="shapeName", actual_value=shape_name,
                expected="One of: " + ", ".join(sorted(SHAPE_MAPPING.keys())),
            )
        if elem.fill is not None:
            self._check_fill(elem.fill, "Fill", ctx)
        if elem.border is not None:
            self._check_border(elem.border, "Border", ctx)
        if elem.shadow is not None:
            self._check_shadow(elem.shadow, "Shadow", ctx)

    # -------------------------------------------------------------------- icon
    def _check_icon(self, elem, ctx) -> None:
        icon_name = elem.icon_name
        if not icon_name or not ICON_NAME_RE.match(icon_name):
            self._add(
                Severity.WARNING, "InvalidIconWarning", "Icon name format invalid",
                ctx, attribute="iconName", actual_value=icon_name,
                expected="Format: prefix:name (e.g., fas:star)",
            )
        if elem.fill is not None:
            self._check_fill(elem.fill, "Fill", ctx)
        if elem.border is not None:
            self._check_border(elem.border, "Border", ctx)
        if elem.shadow is not None:
            self._check_shadow(elem.shadow, "Shadow", ctx)

    # ------------------------------------------------------------------- table
    def _check_table(self, elem, ctx) -> None:
        style = elem.style
        if style is not None:
            name = style.lstrip("$") if isinstance(style, str) else style
            if name not in self.table_styles:
                names = sorted(self.table_styles.keys())
                expected = "One of: " + (", ".join(names) if names else "(none defined)")
                self._add(
                    Severity.ERROR, "UndefinedRefError",
                    "Referenced table style does not exist",
                    ctx, attribute="style", actual_value=style, expected=expected,
                )

        rows = elem.rows or []

        if rows:
            lengths = [len(row) for row in rows]
            if len(set(lengths)) > 1:
                self._add(
                    Severity.WARNING, "InconsistentRowsWarning",
                    "Inconsistent cell counts across rows",
                    ctx, attribute="rows",
                    actual_value=f"row lengths: {lengths}",
                    expected="All rows have same number of cells",
                )

        for row in rows:
            for cell in row:
                self._check_cell(cell, ctx)

    def _check_cell(self, cell, ctx) -> None:
        content = cell.content
        if content is not None:
            self._check_color_value(content.color, "Cell.TextContent.color", ctx)
            self._check_style_ref(content.style, "Cell.TextContent.style", ctx)
        if cell.fill is not None:
            self._check_fill(cell.fill, "Cell.Fill", ctx)
        if cell.border is not None:
            self._check_border(cell.border, "Cell.Border", ctx)

    # ------------------------------------------------------------------- chart
    def _check_chart(self, elem, ctx) -> None:
        data = elem.data or []
        x_field = getattr(elem, "x", None)
        y_fields = getattr(elem, "y", None)
        if isinstance(y_fields, str):
            y_fields = [y_fields]
        names = elem.names
        series_style = elem.series_style or {}

        if not data:
            self._add(
                Severity.WARNING, "EmptyDataWarning", "Chart has no data records",
                ctx, attribute="data", expected="At least one data record",
            )
        else:
            first = data[0] if isinstance(data[0], dict) else None
            if first is not None:
                if x_field is not None and x_field not in first:
                    self._add(
                        Severity.WARNING, "FieldNotFoundWarning",
                        "x field not found in data records",
                        ctx, attribute="x", actual_value=x_field,
                        expected="One of: " + ", ".join(str(k) for k in first.keys()),
                    )
                if y_fields:
                    for field in y_fields:
                        if field not in first:
                            self._add(
                                Severity.WARNING, "FieldNotFoundWarning",
                                "y field not found in data records",
                                ctx, attribute="y", actual_value=field,
                                expected="One of: " + ", ".join(str(k) for k in first.keys()),
                            )
                    if names is not None and len(names) != len(y_fields):
                        self._add(
                            Severity.WARNING, "CountMismatchWarning",
                            "names count does not match y field count",
                            ctx, attribute="names",
                            actual_value=f"{len(names)} names",
                            expected=f"{len(y_fields)} y fields",
                        )

        if series_style and y_fields:
            invalid = [key for key in series_style if key != "*" and key not in y_fields]
            if invalid:
                self._add(
                    Severity.WARNING, "InvalidKeyWarning",
                    "seriesStyle contains keys that are not y field names",
                    ctx, attribute="seriesStyle", actual_value=str(invalid),
                    expected=f"keys must be '*' or one of {list(y_fields)}",
                )

        for key, config in series_style.items():
            if config is None:
                continue
            if config.fill is not None:
                self._check_fill(config.fill, f"seriesStyle.{key}.fill", ctx)
            if config.line is not None and isinstance(config.line, Border):
                self._check_border(config.line, f"seriesStyle.{key}.line", ctx)
            marker = config.marker
            if marker is not None:
                if marker.fill is not None:
                    self._check_fill(marker.fill, f"seriesStyle.{key}.marker.fill", ctx)
                if marker.border is not None:
                    self._check_border(marker.border, f"seriesStyle.{key}.marker.border", ctx)
                if marker.size is not None and not (1 <= marker.size <= 72):
                    self._add(
                        Severity.WARNING, "ValueRangeWarning",
                        "seriesStyle marker.size out of range",
                        ctx, attribute=f"seriesStyle.{key}.marker.size",
                        actual_value=str(marker.size), expected="[1, 72]",
                    )

        options = elem.options
        if options is not None:
            inner_radius = options.inner_radius
            if inner_radius is not None and not (0 <= inner_radius <= 1):
                self._add(
                    Severity.WARNING, "ValueRangeWarning",
                    "options.innerRadius out of range",
                    ctx, attribute="options.innerRadius",
                    actual_value=str(inner_radius), expected="[0, 1]",
                )

        colors = getattr(elem, "colors", None)
        if colors:
            for index, color in enumerate(colors):
                self._check_color_value(color, f"colors[{index}]", ctx)

        legend = elem.legend
        if legend is not None and legend.color:
            self._check_color_value(legend.color, "legend.color", ctx)

        for axis_name, axis in (("xAxis", elem.x_axis), ("yAxis", elem.y_axis)):
            if axis is None:
                continue
            if axis.label is not None and axis.label.color:
                self._check_color_value(axis.label.color, f"{axis_name}.label.color", ctx)
            if axis.title is not None and axis.title.color:
                self._check_color_value(axis.title.color, f"{axis_name}.title.color", ctx)
            if axis.axis_line is not None and axis.axis_line.color:
                self._check_color_value(axis.axis_line.color, f"{axis_name}.axisLine.color", ctx)
            if axis.grid_line is not None and axis.grid_line.color:
                self._check_color_value(axis.grid_line.color, f"{axis_name}.gridLine.color", ctx)

        if elem.fill is not None:
            self._check_fill(elem.fill, "Fill", ctx)
        if elem.border is not None:
            self._check_border(elem.border, "Border", ctx)
        if getattr(elem, "shadow", None) is not None:
            self._check_shadow(elem.shadow, "Shadow", ctx)

    # -------------------------------------------------------------- primitives
    def _check_fill(self, fill, attr_prefix: str, ctx=None) -> None:
        if isinstance(fill, SolidFill):
            self._check_color_value(fill.color, f"{attr_prefix}.color", ctx)
        elif isinstance(fill, GradientFill):
            stops = fill.stops or []
            if not stops:
                self._add(
                    Severity.ERROR, "EmptyGradientError",
                    "Gradient fill has no color stops",
                    ctx, attribute=f"{attr_prefix}.stops",
                    expected="At least one gradient stop",
                )
            for index, stop in enumerate(stops):
                self._check_color_value(stop.color, f"{attr_prefix}.stops[{index}].color", ctx)
                if not (0 <= stop.position <= 1):
                    self._add(
                        Severity.WARNING, "ValueRangeWarning",
                        "Gradient stop position out of range",
                        ctx, attribute=f"{attr_prefix}.stops[{index}].position",
                        actual_value=str(stop.position), expected="[0, 1]",
                    )
        elif isinstance(fill, ImageFillBase):
            if not fill.src:
                self._add(
                    Severity.ERROR, "EmptySrcError", "Image fill src is empty",
                    ctx, attribute=f"{attr_prefix}.src", actual_value=fill.src,
                    expected="Non-empty image source",
                )
            if not (0 <= fill.opacity <= 1):
                self._add(
                    Severity.WARNING, "ValueRangeWarning",
                    "Image fill opacity out of range",
                    ctx, attribute=f"{attr_prefix}.opacity",
                    actual_value=str(fill.opacity), expected="[0, 1]",
                )
            mask = getattr(fill, "mask", None)
            if mask is not None and not isinstance(mask, str):
                self._check_fill(mask, f"{attr_prefix}.mask", ctx)

    def _check_border(self, border, attr_prefix: str, ctx=None) -> None:
        if border is None:
            return
        color = getattr(border, "color", None)
        if color:
            self._check_color_value(color, f"{attr_prefix}.color", ctx)

    def _check_shadow(self, shadow, attr_prefix: str, ctx=None) -> None:
        if shadow is None:
            return
        color = getattr(shadow, "color", None)
        if color:
            self._check_color_value(color, f"{attr_prefix}.color", ctx)

    def _check_color_value(self, color, attribute: str, ctx=None) -> bool:
        if not color or not isinstance(color, str):
            return True
        if not COLOR_RE.match(color):
            self._add(
                Severity.ERROR, "InvalidColorError", "Invalid color format",
                ctx, attribute=attribute, actual_value=color,
                expected="#RGB, #RRGGBB, #RRGGBBAA, or $refName",
            )
            return False
        if color.startswith("$"):
            name = color[1:]
            if name not in self.theme_colors:
                available = ", ".join(self.available_colors)
                self._add(
                    Severity.ERROR, "UndefinedRefError",
                    "Referenced theme color does not exist",
                    ctx, attribute=attribute, actual_value=color,
                    expected=f"Color name defined in Theme.Colors (available: {available})",
                )
                return False
        return True

    def _check_style_ref(self, style_ref, attribute: str, ctx=None) -> bool:
        if not style_ref or not isinstance(style_ref, str) or not style_ref.startswith("$"):
            return True
        name = style_ref[1:]
        if name not in (self.theme.text_styles or {}):
            available = ", ".join(self.available_styles)
            self._add(
                Severity.ERROR, "UndefinedRefError",
                "Referenced text style does not exist",
                ctx, attribute=attribute, actual_value=style_ref,
                expected=f"Style name defined in Theme.TextStyles (available: {available})",
            )
            return False
        return True

    def _check_inline_color_refs(self, content, ctx=None) -> int:
        if not content or not isinstance(content, str):
            return 0
        count = 0
        for match in INLINE_COLOR_REF_RE.finditer(content):
            ref = match.group(1)
            name = ref[1:]
            if name in self.theme_colors:
                continue
            count += 1
            available = ", ".join(self.available_colors)
            self._add(
                Severity.ERROR, "UndefinedRefError",
                "Inline HTML references non-existent theme color",
                ctx, attribute="TextContent.content (inline color)",
                actual_value=ref,
                expected=f"Color name defined in Theme.Colors (available: {available})",
            )
        return count

    def _is_url(self, src: str) -> bool:
        if not isinstance(src, str):
            return False
        return src.startswith("http://") or src.startswith("https://") or src.startswith("data:")

    def _check_src(self, src, attribute: str, ctx=None) -> bool:
        if self._is_url(src):
            return True
        if os.path.isabs(src):
            if os.path.exists(src):
                return True
            self._add(
                Severity.WARNING, "SrcNotFoundWarning",
                "Image source file not found",
                ctx, attribute=attribute, actual_value=src,
                expected="Absolute path or http(s) URL pointing to an existing file",
            )
            return False
        path = os.path.join(self.base_path, src)
        if os.path.exists(path):
            return True
        self._add(
            Severity.WARNING, "SrcNotFoundWarning",
            "Image source file not found; please use an absolute path or an http(s) URL",
            ctx, attribute=attribute, actual_value=src,
            expected="Absolute path or http(s) URL pointing to an existing file",
        )
        return False
