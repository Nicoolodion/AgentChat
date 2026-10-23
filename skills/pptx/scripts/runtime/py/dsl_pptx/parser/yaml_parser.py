"""YAML Parser for PPT DSL files"""
import logging
import os
from io import StringIO
from typing import List, Optional, Tuple, Union

from ruamel.yaml import YAML

from .models import (
    PPTFile,
    Theme,
    TextStyleConfig,
    TableStyleConfig,
    Page,
    PageType,
    Text,
    Shape,
    Image,
    Icon,
    Table,
    Chart,
    Cell,
    TextContent,
    Alignment,
    HorizontalAlign,
    VerticalAlign,
    Fill,
    SolidFill,
    GradientFill,
    ImageFillBase,
    ColorStop,
    GradientType,
    Border,
    BorderStyle,
    Shadow,
    ImageFit,
    ImageCrop,
    FitMode,
    ArrowType,
    ChartType,
    AxisConfig,
    AxisLabelConfig,
    AxisLineConfig,
    AxisTitleConfig,
    ChartOptions,
    SeriesStyleConfig,
    MarkerConfig,
    MarkerShape,
    ChartTitleConfig,
    LegendConfig,
    DataLabelConfig,
)

logger = logging.getLogger(__name__)

_yaml = YAML(typ="rt")
_yaml.preserve_quotes = True


class ParseError(Exception):
    """Raised when a .pptd project cannot be parsed."""


class DSLParser:
    """Parser for PPT DSL YAML files"""

    def __init__(self, file_path=None):
        self.file_path = file_path
        self._base_dir = None
        self._page_ctx = None
        self._ctx = None

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------
    def parse(self, file_path):
        if os.path.splitext(file_path)[1] == ".page":
            raise ParseError(
                f"Cannot parse .page file directly: {file_path}\n"
                "Please pass the main entry .pptd file instead."
            )
        self.file_path = file_path
        self._base_dir = os.path.dirname(os.path.abspath(file_path))
        with open(file_path, encoding="utf-8") as f:
            content = f.read()
        data = _yaml.load(StringIO(content))
        if data is None:
            data = {}
        return self._parse_root(data)

    def parse_page_string(self, content, page_id=None, page_idx=None):
        """Parse a single page from YAML string content (for checker internal use)."""
        data = _yaml.load(StringIO(content))
        if not isinstance(data, dict):
            data = {}
        if page_id is None:
            page_id = data.get("pageId")
        self._page_ctx = {"source_file": None, "page_id": page_id}
        self._ctx = None
        return self._parse_page_content(data, page_id=page_id)

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------
    def _warn(self, message):
        ctx = self._ctx
        if not ctx:
            logger.warning(message)
            return
        page_ctx = self._page_ctx or {}
        src = page_ctx.get("source_file")
        loc = ""
        if src:
            loc = str(src)
            line = ctx.get("line")
            if line is not None:
                loc += f":{line}"
            loc += " "
        loc += f"<{ctx.get('type')}>#{ctx.get('id')}"
        logger.warning(f"{loc}{message}")

    def _parse_root(self, data):
        """Parse a multi-file PPTD project from the main entry .pptd file."""
        if not isinstance(data, dict):
            data = {}
        ppt_file = PPTFile()
        if "title" in data:
            ppt_file.title = data.get("title")
        size = data.get("size")
        if isinstance(size, (list, tuple)) and len(size) == 2:
            try:
                ppt_file.size = [int(size[0]), int(size[1])]
            except (TypeError, ValueError):
                ppt_file.size = list(size)
        theme_data = data.get("theme")
        if theme_data:
            ppt_file.theme = self._parse_theme(theme_data)

        pages_data = data.get("pages")
        if isinstance(pages_data, list):
            for index, item in enumerate(pages_data):
                if not isinstance(item, str):
                    logger.warning(
                        f"pages[{index}] must be a string (path to .page file), "
                        f"got {type(item).__name__}"
                    )
                    continue
                page = self._load_page_file(item)
                if page is not None:
                    page.source_file = item
                    ppt_file.pages.append(page)
        return ppt_file

    def _load_page_file(self, page_ref):
        """Load and parse a .page file referenced from the main entry."""
        base_dir = self._base_dir or ""
        page_file = page_ref if os.path.isabs(page_ref) else os.path.join(base_dir, page_ref)
        if not os.path.exists(page_file):
            logger.warning(f"{page_ref} Page file not found (pages='{page_ref}')")
            return None
        try:
            with open(page_file, encoding="utf-8") as f:
                content = f.read()
        except OSError:
            return None
        page_id = os.path.splitext(os.path.basename(page_ref))[0]
        self._page_ctx = {"source_file": page_ref, "page_id": page_id}
        self._ctx = None
        try:
            data = _yaml.load(StringIO(content))
        except Exception:
            return None
        if not isinstance(data, dict):
            return None
        return self._parse_page_content(data, page_id=page_id)

    def _parse_page_content(self, data, page_id=None):
        """Parse page content from a dict. pageId is provided externally (from filename)."""
        page_type = self._parse_page_type(data.get("pageType", "unknown"))
        background = None
        if data.get("background") is not None:
            background = self._parse_fill(data.get("background"))
        notes = data.get("notes")
        elements = []
        for item in data.get("elements") or []:
            line = None
            try:
                lc = getattr(item, "lc", None)
                if lc is not None and getattr(lc, "line", None) is not None:
                    line = lc.line + 1
            except Exception as e:  # noqa: BLE001
                logger.debug("Failed to get element line number: %s", e)
            self._ctx = {
                "line": line,
                "type": item.get("elementType") if hasattr(item, "get") else None,
                "id": item.get("elementId") if hasattr(item, "get") else None,
            }
            try:
                element = self._parse_element(item)
            except ParseError:
                raise
            except Exception as e:  # noqa: BLE001
                element_id = item.get("elementId") if hasattr(item, "get") else None
                element_type = item.get("elementType") if hasattr(item, "get") else None
                raise ParseError(
                    f"Failed to parse element: L{line} page={page_id}, "
                    f"elementId={element_id}, type={element_type}: {e}"
                )
            if element is None:
                continue
            element.line = line
            elements.append(element)

        if page_id is None:
            page_id = data.get("pageId") or ""
        return Page(
            page_id=page_id,
            page_type=page_type,
            background=background,
            notes=notes,
            elements=elements,
        )

    def _parse_theme(self, data):
        """Parse Theme section"""
        theme = Theme()
        colors = data.get("colors") or {}
        if isinstance(colors, dict):
            for key, value in colors.items():
                theme.colors[key] = value

        text_styles = data.get("textStyles") or {}
        if isinstance(text_styles, dict):
            for name, style_data in text_styles.items():
                if not isinstance(style_data, dict):
                    continue
                theme.text_styles[name] = TextStyleConfig(
                    color=style_data.get("color"),
                    font_size=self._to_float(style_data.get("fontSize")),
                    font_family=style_data.get("fontFamily"),
                    font_style=style_data.get("fontStyle"),
                    background_color=style_data.get("backgroundColor"),
                    line_height=self._to_float(style_data.get("lineHeight")),
                    line_height_px=self._to_float(style_data.get("lineHeightPx")),
                    letter_spacing=self._to_float(style_data.get("letterSpacing")),
                    margin_top=self._to_float(style_data.get("marginTop")),
                )

        table_styles = data.get("tableStyles") or {}
        if isinstance(table_styles, dict):
            for name, ts_data in table_styles.items():
                if not isinstance(ts_data, dict):
                    continue
                theme.table_styles[name] = TableStyleConfig(
                    header_fill=ts_data.get("headerFill"),
                    header_color=ts_data.get("headerColor"),
                    header_bold=ts_data.get("headerBold", True),
                    header_border=self._parse_border(ts_data.get("headerBorder"))
                    if ts_data.get("headerBorder") is not None
                    else None,
                    body_fill=ts_data.get("bodyFill"),
                    body_color=ts_data.get("bodyColor"),
                    body_border=self._parse_border(ts_data.get("bodyBorder"))
                    if ts_data.get("bodyBorder") is not None
                    else None,
                    last_row_border=self._parse_border(ts_data.get("lastRowBorder"))
                    if ts_data.get("lastRowBorder") is not None
                    else None,
                    first_column_fill=ts_data.get("firstColumnFill"),
                    first_column_color=ts_data.get("firstColumnColor"),
                    first_column_bold=ts_data.get("firstColumnBold", False),
                    border=self._parse_border(ts_data.get("border"))
                    if ts_data.get("border") is not None
                    else None,
                )
        return theme

    def _parse_element(self, elem_wrapper):
        """Parse element based on its elementType field"""
        element_type = elem_wrapper.get("elementType")
        opacity = elem_wrapper.get("opacity")
        if opacity is not None:
            opacity_value = float(opacity)
            if opacity_value < 0 or opacity_value > 1:
                self._warn(f" opacity={opacity_value} out of range [0, 1]")

        if element_type == "text":
            return self._parse_text(elem_wrapper)
        if element_type == "shape":
            return self._parse_shape(elem_wrapper)
        if element_type == "image":
            return self._parse_image(elem_wrapper)
        if element_type == "icon":
            return self._parse_icon(elem_wrapper)
        if element_type == "table":
            return self._parse_table(elem_wrapper)
        if element_type == "chart":
            return self._parse_chart(elem_wrapper)
        return None

    def _parse_text(self, data):
        """Parse Text element"""
        content = self._parse_text_content(data.get("content") or {})
        wrap = data.get("wrap")
        if wrap is not None:
            content.wrap = wrap
        return Text(
            element_id=data.get("elementId"),
            bounds=self._parse_bounds(data.get("bounds")),
            rotation=float(data.get("rotation", 0.0)),
            opacity=self._to_float(data.get("opacity")),
            flip=self._parse_flip(data.get("flip")),
            content=content,
        )

    def _parse_text_content(self, data):
        """Parse TextContent from a dict"""
        if not isinstance(data, dict):
            data = {}
        content = TextContent(
            style=data.get("style"),
            font_size=self._to_float(data.get("fontSize")),
            color=data.get("color"),
            font_family=data.get("fontFamily"),
            font_style=data.get("fontStyle"),
            background_color=data.get("backgroundColor"),
            line_height=self._to_float(data.get("lineHeight")),
            line_height_px=self._to_float(data.get("lineHeightPx")),
            letter_spacing=self._to_float(data.get("letterSpacing")),
            margin_top=self._to_float(data.get("marginTop")),
            text_direction=data.get("textDirection", "horizontal"),
            text=self._parse_text_value(data.get("text")),
            align=self._parse_alignment(data.get("align")),
        )
        content.wrap = data.get("wrap")
        gradient = data.get("gradient")
        if gradient:
            content.gradient = self._parse_gradient(gradient)
        shadow = data.get("shadow")
        if shadow:
            content.shadow = self._parse_shadow(shadow)
        return content

    def _parse_text_value(self, value):
        if value is None:
            return ""
        return str(value).strip()

    def _parse_gradient(self, data):
        if not isinstance(data, dict):
            return None
        try:
            gradient_type = GradientType(data.get("gradientType", "linear"))
        except (ValueError, TypeError):
            gradient_type = GradientType.LINEAR
        stops = []
        for stop in data.get("stops") or []:
            if not isinstance(stop, dict):
                continue
            position = self._to_float(stop.get("position", 0)) or 0.0
            if position < 0 or position > 1:
                self._warn(f" ColorStop position={position} out of range [0, 1]")
            stops.append(ColorStop(position=position, color=stop.get("color", "#000000")))
        return GradientFill(
            type="gradient",
            gradient=gradient_type,
            gradient_type=gradient_type,
            stops=stops,
            angle=self._to_float(data.get("angle", 0.0)) or 0.0,
        )

    def _parse_shape(self, data):
        """Parse Shape element"""
        shape_name = data.get("shapeName", "rect")
        shape = Shape(
            element_id=data.get("elementId"),
            bounds=self._parse_bounds(data.get("bounds")),
            rotation=float(data.get("rotation", 0.0)),
            opacity=self._to_float(data.get("opacity")),
            flip=self._parse_flip(data.get("flip")),
            shape=shape_name,
            shape_name=shape_name,
            adjustments=self._parse_adjustments(data.get("adjustments")),
            path=data.get("path"),
            arrow=self._parse_arrow_type(data.get("arrow")),
        )
        self._parse_element_styles(data, shape)
        return shape

    def _parse_image(self, data):
        """Parse Image element"""
        shape_name = data.get("shapeName", "rect")
        image = Image(
            element_id=data.get("elementId"),
            bounds=self._parse_bounds(data.get("bounds")),
            rotation=float(data.get("rotation", 0.0)),
            opacity=self._to_float(data.get("opacity")),
            flip=self._parse_flip(data.get("flip")),
            src=data.get("src", ""),
            shape_name=shape_name,
            adjustments=self._parse_adjustments(data.get("adjustments")),
            fit=self._parse_image_fit(data.get("fit")),
            crop=self._parse_image_crop(data.get("crop")),
        )
        self._parse_element_styles(data, image)
        return image

    def _parse_image_fit(self, data):
        if not isinstance(data, dict):
            return None
        mode = data.get("mode", "cover")
        fit = ImageFit()
        try:
            fit.mode = FitMode(mode)
        except (ValueError, TypeError):
            fit.mode = mode
        return fit

    def _parse_image_crop(self, data):
        if not isinstance(data, dict):
            return None
        return ImageCrop(
            left=self._to_float(data.get("left", 0.0)) or 0.0,
            top=self._to_float(data.get("top", 0.0)) or 0.0,
            right=self._to_float(data.get("right", 0.0)) or 0.0,
            bottom=self._to_float(data.get("bottom", 0.0)) or 0.0,
        )

    def _parse_icon(self, data):
        """Parse Icon element"""
        icon_name = data.get("iconName", "fas:star")
        icon = Icon(
            element_id=data.get("elementId"),
            bounds=self._parse_bounds(data.get("bounds")),
            rotation=float(data.get("rotation", 0.0)),
            opacity=self._to_float(data.get("opacity")),
            flip=self._parse_flip(data.get("flip")),
            icon=icon_name,
            icon_name=icon_name,
        )
        self._parse_element_styles(data, icon)
        return icon

    def _parse_table(self, data):
        """Parse Table element"""
        table = Table(
            element_id=data.get("elementId"),
            bounds=self._parse_bounds(data.get("bounds")),
            rotation=float(data.get("rotation", 0.0)),
            opacity=self._to_float(data.get("opacity")),
            flip=self._parse_flip(data.get("flip")),
            column_widths=data.get("columnWidths"),
            row_heights=data.get("rowHeights"),
            style=self._parse_table_style(data.get("style"))
            if data.get("style") is not None
            else None,
        )

        rows_data = data.get("rows") or []
        occupied = set()
        parsed_cells = []
        for row_idx, row in enumerate(rows_data):
            if not isinstance(row, list):
                continue
            col_cursor = 0
            for cell_data in row:
                while (row_idx, col_cursor) in occupied:
                    col_cursor += 1
                cell = self._parse_cell(cell_data)
                parsed_cells.append((row_idx, col_cursor, cell))
                row_span = cell.row_span or 1
                col_span = cell.col_span or 1
                for r in range(row_idx, row_idx + row_span):
                    for c in range(col_cursor, col_cursor + col_span):
                        occupied.add((r, c))
                col_cursor += col_span

        num_rows = max((r + (cell.row_span or 1) for (r, _c, cell) in parsed_cells), default=0)
        num_cols = max((c + (cell.col_span or 1) for (_r, c, cell) in parsed_cells), default=0)
        if num_rows and num_cols:
            grid = [[Cell(merged=True) for _ in range(num_cols)] for _ in range(num_rows)]
            for (r, c, cell) in parsed_cells:
                grid[r][c] = cell
            table.rows = grid
            table.table = grid

        if table.column_widths:
            try:
                logger.debug(" columnWidths sum=%.4f, expected ~1.0", sum(table.column_widths))
            except TypeError:
                pass
        if table.row_heights:
            try:
                logger.debug(" rowHeights sum=%.4f, expected ~1.0", sum(table.row_heights))
            except TypeError:
                pass
        return table

    def _parse_cell(self, data):
        """Parse a table Cell"""
        if not isinstance(data, dict):
            data = {}
        content = None
        if data.get("content") is not None:
            content = self._parse_text_content(data.get("content") or {})
        cell = Cell(
            content=content,
            row_span=int(data.get("rowSpan", 1) or 1),
            col_span=int(data.get("colSpan", 1) or 1),
            merged=False,
        )
        if cell.content is not None and cell.content.align is None:
            cell.content.align = Alignment(
                horizontal=HorizontalAlign.CENTER,
                vertical=VerticalAlign.MIDDLE,
            )
        if data.get("border") is not None:
            cell.border = self._parse_border(data.get("border"))
        if data.get("fill") is not None:
            cell.fill = self._parse_fill(data.get("fill"))
        return cell

    def _parse_chart(self, data):
        """Parse Chart element"""
        chart_type_raw = data.get("type", "bar")
        try:
            chart_type = ChartType(chart_type_raw)
        except (ValueError, TypeError):
            chart_type = ChartType.BAR

        chart = Chart(
            element_id=data.get("elementId"),
            bounds=self._parse_bounds(data.get("bounds")),
            rotation=float(data.get("rotation", 0.0)),
            opacity=self._to_float(data.get("opacity")),
            flip=self._parse_flip(data.get("flip")),
            chart_type=chart_type,
            data=list(data.get("data") or []),
            names=data.get("names"),
        )
        chart.x = data.get("x")
        chart.y = data.get("y")
        chart.colors = data.get("colors")
        chart.size = data.get("size")

        options_data = data.get("options")
        if isinstance(options_data, dict):
            chart.options = ChartOptions(
                direction=options_data.get("direction"),
                bar_width=self._to_float(options_data.get("barWidth")),
                inner_radius=self._to_float(options_data.get("innerRadius")),
                start_angle=self._to_float(options_data.get("startAngle")),
                stacked=self._parse_stacked(options_data.get("stacked")),
                null_handling=options_data.get("nullHandling"),
                font_family=options_data.get("fontFamily"),
            )

        series_style_data = data.get("seriesStyle")
        if isinstance(series_style_data, dict):
            chart.series_style = {
                name: self._parse_series_style_config(cfg)
                for name, cfg in series_style_data.items()
            }

        if data.get("xAxis") is not None:
            chart.x_axis = self._parse_axis_config(data.get("xAxis"))
        if data.get("yAxis") is not None:
            chart.y_axis = self._parse_axis_config(data.get("yAxis"))
        if data.get("title") is not None:
            chart.title = self._parse_chart_title(data.get("title"))
        if data.get("legend") is not None:
            chart.legend = self._parse_legend_config(data.get("legend"))
        if data.get("dataLabels") is not None:
            chart.data_labels = self._parse_data_label_config(data.get("dataLabels"))
        if data.get("secondaryAxis") is not None:
            chart.secondary_axis = self._parse_axis_config(data.get("secondaryAxis"))
        self._parse_element_styles(data, chart)
        return chart

    def _parse_stacked(self, value):
        if value is None:
            return None
        if value == "100%":
            return True
        return bool(value)

    def _parse_axis_config(self, data):
        """Parse AxisConfig from dict"""
        if not isinstance(data, dict):
            return None
        axis = AxisConfig(show=data.get("show", True))

        label_data = data.get("label")
        if label_data is False:
            axis.label = AxisLabelConfig(show=False)
        elif isinstance(label_data, dict):
            axis.label = AxisLabelConfig(
                show=label_data.get("show", True),
                color=label_data.get("color"),
                font_size=self._to_float(label_data.get("fontSize")),
            )

        axis_line_data = data.get("axisLine")
        if axis_line_data is False:
            axis.axis_line = AxisLineConfig(show=False)
        elif axis_line_data is not None:
            axis.axis_line = self._parse_axis_line_config(axis_line_data)

        grid_line_data = data.get("gridLine")
        if grid_line_data is False:
            axis.grid_line = AxisLineConfig(show=False)
        elif grid_line_data is not None:
            axis.grid_line = self._parse_axis_line_config(grid_line_data)

        axis.min_val = self._to_float(data.get("min"))
        axis.max_val = self._to_float(data.get("max"))
        axis.number_format = data.get("numberFormat")

        title_data = data.get("title")
        if isinstance(title_data, str):
            axis.title = AxisTitleConfig(text=title_data)
        elif isinstance(title_data, dict):
            axis.title = AxisTitleConfig(
                text=title_data.get("text"),
                color=title_data.get("color"),
                font_size=self._to_float(title_data.get("fontSize")),
            )
        return axis

    def _parse_axis_line_config(self, data):
        """Parse AxisLineConfig from dict"""
        if not isinstance(data, dict):
            return None
        line = AxisLineConfig(show=data.get("show", True))
        style_raw = data.get("style")
        if style_raw is not None:
            try:
                line.style = BorderStyle(style_raw)
            except (ValueError, TypeError):
                pass
        line.color = data.get("color")
        line.width = self._to_float(data.get("width"))
        if "arrow" in data:
            line.arrow = bool(data.get("arrow"))
        return line

    def _parse_series_style_config(self, data):
        """Parse SeriesStyleConfig from dict"""
        if not isinstance(data, dict):
            return None
        cfg = SeriesStyleConfig(
            name=data.get("name"),
            smooth=data.get("smooth"),
            series_type=data.get("type"),
            axis=data.get("axis"),
        )
        if data.get("fill") is not None:
            cfg.fill = self._parse_fill(data.get("fill"))
        line = data.get("line")
        width = data.get("width")
        if line is not None or width is not None:
            if isinstance(line, dict):
                cfg.line = self._parse_border(line)
            else:
                try:
                    style = BorderStyle(line) if line is not None else BorderStyle.SOLID
                except (ValueError, TypeError):
                    style = BorderStyle.SOLID
                cfg.line = Border(
                    style=style,
                    width=float(width) if width is not None else 1.0,
                )
        marker = data.get("marker")
        if isinstance(marker, dict):
            cfg.marker = self._parse_marker_config(marker)
        if data.get("dataLabels") is not None:
            cfg.data_labels = self._parse_data_label_config(data.get("dataLabels"))
        return cfg

    def _parse_marker_config(self, data):
        """Parse MarkerConfig from dict"""
        if not isinstance(data, dict):
            return None
        marker = MarkerConfig()
        shape_raw = data.get("shape")
        if shape_raw is not None:
            try:
                marker.shape = MarkerShape(shape_raw)
            except (ValueError, TypeError):
                pass
        if data.get("size") is not None:
            marker.size = self._to_float(data.get("size")) or marker.size
        if data.get("fill") is not None:
            marker.fill = self._parse_fill(data.get("fill"))
        if data.get("border") is not None:
            marker.border = self._parse_border(data.get("border"))
        return marker

    def _parse_chart_title(self, data):
        """Parse chart title: string shorthand or object"""
        if isinstance(data, str):
            return ChartTitleConfig(text=data)
        if isinstance(data, dict):
            return ChartTitleConfig(
                text=data.get("text"),
                color=data.get("color"),
                font_size=self._to_float(data.get("fontSize")),
            )
        return None

    def _parse_legend_config(self, data):
        """Parse legend: bool shorthand or object"""
        if isinstance(data, bool):
            return LegendConfig(show=data)
        if isinstance(data, dict):
            return LegendConfig(
                show=data.get("show", True),
                position=data.get("position"),
                color=data.get("color"),
                font_size=self._to_float(data.get("fontSize")),
            )
        return None

    def _parse_data_label_config(self, data):
        """Parse DataLabelConfig from dict"""
        if not isinstance(data, dict):
            return None
        return DataLabelConfig(
            show=data.get("show", False),
            content=data.get("content"),
            color=data.get("color"),
            number_format=data.get("numberFormat"),
            font_size=self._to_float(data.get("fontSize")),
        )

    def _parse_element_styles(self, data, element):
        """Parse common style attributes (fill/border/shadow) from data into element."""
        if data.get("fill") is not None:
            element.fill = self._parse_fill(data.get("fill"))
        if data.get("border") is not None:
            element.border = self._parse_border(data.get("border"))
        if data.get("shadow") is not None:
            element.shadow = self._parse_shadow(data.get("shadow"))
        return element

    def _parse_fill(self, data) -> Optional[Fill]:
        """Parse Fill from dict"""
        if isinstance(data, str):
            return SolidFill(type="solid", color=data)
        if not isinstance(data, dict):
            return None

        fill_type = data.get("type", "solid")
        if fill_type == "solid":
            return SolidFill(type="solid", color=data.get("color", "#000000"))
        if fill_type == "gradient":
            return self._parse_gradient(data)
        if fill_type == "image":
            opacity = self._to_float(data.get("opacity", 1.0))
            if opacity is None:
                opacity = 1.0
            if opacity < 0 or opacity > 1:
                self._warn(f" Image fill opacity={opacity} out of range [0, 1]")
            fill = ImageFillBase(
                type="image",
                src=data.get("src", ""),
                opacity=opacity,
            )
            fill.fit = self._parse_image_fit(data.get("fit"))
            fill.crop = self._parse_image_crop(data.get("crop"))
            mask = data.get("mask")
            if mask is not None:
                if isinstance(mask, str):
                    fill.mask = mask
                else:
                    fill.mask = self._parse_fill(mask)
            return fill
        self._warn(f" Unknown fill type: {fill_type}, defaulting to solid black")
        return SolidFill(type="solid", color="#000000")

    def _parse_border(self, data) -> Optional[Border]:
        """Parse Border from dict"""
        if isinstance(data, (list, tuple)):
            for entry in data:
                if entry is not None:
                    return self._parse_border(entry)
            return None
        if not isinstance(data, dict):
            return None
        style_raw = data.get("style", "solid")
        try:
            style = BorderStyle(style_raw)
        except (ValueError, TypeError):
            self._warn(f" Unknown border style: {style_raw}, using 'solid'")
            style = BorderStyle.SOLID
        return Border(
            style=style,
            width=float(data.get("width", 1.0)),
            color=data.get("color", "#000000"),
        )

    def _parse_shadow(self, data) -> Optional[Shadow]:
        """Parse Shadow from dict"""
        if not isinstance(data, dict):
            return None
        offset = data.get("offset", [0.0, 0.0])
        if not isinstance(offset, (list, tuple)):
            offset = [0.0, 0.0]
        blur = self._to_float(data.get("blur", 0.0))
        return Shadow(
            blur=blur if blur is not None else 0.0,
            color=data.get("color", "#00000033"),
            offset=[self._to_float(o) or 0.0 for o in offset],
        )

    def _parse_bounds(self, data) -> Optional[List[float]]:
        """Parse bounds from list like [100, 200, 300, 400]"""
        if data is None:
            return None
        if not isinstance(data, (list, tuple)) or len(data) != 4:
            self._warn(f" Invalid bounds: {data}, expected [x, y, w, h]")
            return None
        return [self._to_float(v) for v in data]

    def _parse_alignment(self, data) -> Optional[Alignment]:
        """Parse alignment from list like [center, middle]"""
        if not isinstance(data, (list, tuple)) or len(data) < 2:
            return None
        horizontal_raw = data[0]
        vertical_raw = data[1]
        try:
            horizontal = HorizontalAlign(horizontal_raw)
        except (ValueError, TypeError):
            self._warn(f" Invalid horizontal alignment: {horizontal_raw!r}, using 'left'")
            horizontal = HorizontalAlign.LEFT
        try:
            vertical = VerticalAlign(vertical_raw)
        except (ValueError, TypeError):
            self._warn(f" Invalid vertical alignment: {vertical_raw!r}, using 'top'")
            vertical = VerticalAlign.TOP
        return Alignment(horizontal=horizontal, vertical=vertical)

    def _parse_adjustments(self, data) -> Optional[List[float]]:
        """Parse adjustments from native list"""
        if data is None:
            return None
        try:
            return [float(v) for v in data]
        except (ValueError, TypeError) as e:
            raise ValueError(f"Invalid adjustments value: {data}: {e}")

    def _parse_table_style(self, data):
        """Parse table style: string reference or inline TableStyleConfig dict"""
        if isinstance(data, str):
            return data
        if isinstance(data, dict):
            return TableStyleConfig(
                header_fill=data.get("headerFill"),
                header_color=data.get("headerColor"),
                header_bold=data.get("headerBold", True),
                header_border=self._parse_border(data.get("headerBorder"))
                if data.get("headerBorder") is not None
                else None,
                body_fill=data.get("bodyFill"),
                body_color=data.get("bodyColor"),
                body_border=self._parse_border(data.get("bodyBorder"))
                if data.get("bodyBorder") is not None
                else None,
                last_row_border=self._parse_border(data.get("lastRowBorder"))
                if data.get("lastRowBorder") is not None
                else None,
                first_column_fill=data.get("firstColumnFill"),
                first_column_color=data.get("firstColumnColor"),
                first_column_bold=data.get("firstColumnBold", False),
                border=self._parse_border(data.get("border"))
                if data.get("border") is not None
                else None,
            )
        return data

    def _parse_flip(self, data) -> Optional[List[bool]]:
        """Parse flip from [bool, bool] list"""
        if isinstance(data, (list, tuple)) and len(data) == 2:
            return [bool(data[0]), bool(data[1])]
        return None

    def _parse_page_type(self, data) -> PageType:
        """Parse page type string"""
        mapping = {
            "cover": PageType.COVER,
            "table_of_contents": PageType.TABLE_OF_CONTENTS,
            "chapter": PageType.CHAPTER,
            "content": PageType.CONTENT,
            "final": PageType.FINAL,
        }
        return mapping.get(data, PageType.UNKNOWN)

    def _parse_arrow_type(self, data) -> Optional[ArrowType]:
        """Parse arrow type string"""
        if data is None:
            return None
        if isinstance(data, (list, tuple)):
            data = next((item for item in data if item not in (None, "none")), None)
            if data is None:
                return None
        mapping = {
            "arrow": ArrowType.ARROW,
            "stealth": ArrowType.STEALTH,
            "diamond": ArrowType.DIAMOND,
            "oval": ArrowType.OVAL,
        }
        return mapping.get(data)

    def _to_float(self, value) -> Optional[float]:
        """Convert a value to float, returning None if not possible"""
        if value is None:
            return None
        try:
            return float(value)
        except (ValueError, TypeError):
            self._warn(f" Cannot convert to number: {value!r}")
            return None
