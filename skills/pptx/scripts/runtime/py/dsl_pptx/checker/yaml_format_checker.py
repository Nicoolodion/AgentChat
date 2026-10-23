"""YAML format checker - validates raw YAML before DSL parsing."""
from typing import List, Optional, Set

from ruamel.yaml import YAML
from ruamel.yaml.error import YAMLError

from .models import Issue, Severity, Category


class YAMLFormatChecker:
    """Checks raw YAML format issues before model parsing."""

    VALID_ELEMENT_TYPES: Set[str] = {"table", "text", "icon", "shape", "chart", "image"}
    VALID_PAGE_TYPES: Set[str] = {
        "unknown", "table_of_contents", "cover", "content", "chapter", "final",
    }
    VALID_FILL_TYPES: Set[str] = {"solid", "image", "gradient"}
    VALID_BORDER_STYLES: Set[str] = {"dash", "dot", "none", "solid"}
    VALID_FIT_MODES: Set[str] = {"contain", "fill", "cover"}
    VALID_CHART_TYPES: Set[str] = {
        "pie", "bar", "radar", "area", "scatter", "bubble", "line", "combo",
    }

    VALID_ROOT_KEYS: Set[str] = {"theme", "pages", "size", "title"}
    VALID_THEME_KEYS: Set[str] = {"colors", "textStyles", "tableStyles"}
    VALID_TEXT_STYLE_KEYS: Set[str] = {
        "fontStyle", "fontFamily", "backgroundColor", "color", "letterSpacing",
        "fontSize", "lineHeight", "marginTop", "lineHeightPx",
    }
    VALID_TABLE_STYLE_KEYS: Set[str] = {
        "bodyColor", "firstColumnFill", "headerColor", "fontFamily",
        "firstColumnColor", "headerBorder", "bodyFill", "headerBold",
        "headerFill", "fontSize", "bodyBorder", "lastRowBorder", "border",
        "fill", "firstColumnBold",
    }
    VALID_PAGE_KEYS: Set[str] = {"notes", "background", "pageType", "pageId", "elements"}

    VALID_ELEMENT_BASE_KEYS: Set[str] = {
        "elementType", "elementId", "bounds", "opacity", "rotation", "flip",
    }
    ELEMENT_TYPE_KEYS = {
        "text": {"shadow", "content", "gradient"},
        "shape": {"shadow", "shapeName", "arrow", "adjustments", "border", "path", "fill"},
        "image": {"shadow", "shapeName", "fit", "src", "crop", "adjustments", "border"},
        "icon": {"border", "shadow", "iconName", "fill"},
        "table": {"rows", "rowHeights", "shadow", "columnWidths", "style"},
        "chart": {
            "colors", "options", "secondaryAxis", "data", "xAxis", "names",
            "legend", "type", "yAxis", "dataLabels", "seriesStyle", "border",
            "fill", "size", "title", "x", "y",
        },
    }

    VALID_TEXT_CONTENT_KEYS: Set[str] = {
        "shadow", "fontFamily", "wrap", "text", "color", "letterSpacing",
        "fontSize", "lineHeight", "marginTop", "align", "textDirection",
        "lineHeightPx", "style", "gradient",
    }
    VALID_SOLID_FILL_KEYS: Set[str] = {"type", "color"}
    VALID_GRADIENT_FILL_KEYS: Set[str] = {"type", "gradientType", "stops", "angle"}
    VALID_IMAGE_FILL_KEYS: Set[str] = {"type", "src", "fit", "crop", "mask", "opacity"}
    VALID_COLOR_STOP_KEYS: Set[str] = {"position", "color"}
    VALID_BORDER_KEYS: Set[str] = {"style", "width", "color"}
    VALID_SHADOW_KEYS: Set[str] = {"blur", "color", "offset"}
    VALID_IMAGE_FIT_KEYS: Set[str] = {"mode"}
    VALID_IMAGE_CROP_KEYS: Set[str] = {"left", "top", "right", "bottom"}
    VALID_CELL_KEYS: Set[str] = {"merged", "rowSpan", "colSpan", "border", "fill", "content"}

    VALID_CHART_OPTIONS_KEYS: Set[str] = {
        "fontFamily", "innerRadius", "startAngle", "direction", "stacked",
        "nullHandling", "barWidth",
    }
    VALID_AXIS_CONFIG_KEYS: Set[str] = {
        "gridLine", "axisLine", "min", "show", "label", "numberFormat", "title", "max",
    }
    VALID_AXIS_LABEL_KEYS: Set[str] = {"fontSize", "color"}
    VALID_AXIS_LINE_KEYS: Set[str] = {"arrow", "style", "width", "color"}
    VALID_AXIS_TITLE_KEYS: Set[str] = {"fontSize", "text", "color"}
    VALID_SERIES_STYLE_KEYS: Set[str] = {
        "border", "name", "marker", "width", "type", "smooth", "dataLabels",
        "axis", "fill", "line",
    }
    VALID_MARKER_KEYS: Set[str] = {"border", "shape", "size", "fill"}
    VALID_DATA_LABEL_KEYS: Set[str] = {"color", "show", "fontSize", "content", "numberFormat"}
    VALID_LEGEND_KEYS: Set[str] = {"show", "fontSize", "position", "color"}
    VALID_CHART_TITLE_KEYS: Set[str] = {"text", "color", "fontSize"}

    def check(self, text: str) -> List[Issue]:
        """Legacy check method - delegates to check_root for backward compat."""
        return self.check_root(text)

    def _issue(self, ctx, issue_type, message, severity=Severity.ERROR,
               attribute=None, actual_value=None, expected=None, line=None):
        return Issue(
            severity=severity,
            category=Category.FORMAT,
            issue_type=issue_type,
            message=message,
            source_file=ctx.get("source_file"),
            page_id=ctx.get("page_id"),
            page_index=ctx.get("page_index"),
            element_id=ctx.get("element_id"),
            element_tag=ctx.get("element_tag"),
            attribute=attribute,
            actual_value=actual_value,
            expected=expected,
            line=line,
        )

    def _check_unknown_keys(self, data, valid_keys, context_label, ctx=None):
        """Report unknown keys in a dict."""
        ctx = ctx or {}
        issues = []
        for key in data:
            if key not in valid_keys:
                issues.append(self._issue(
                    ctx,
                    "UnknownKeyWarning",
                    f"Unknown key '{key}' in {context_label}",
                    severity=Severity.WARNING,
                    attribute=str(key),
                    line=self._get_line(data, key),
                ))
        return issues

    def _get_line(self, data, key=None) -> Optional[int]:
        """Return the 1-indexed source line for a CommentedMap/CommentedSeq.

        Without ``key`` returns the node's start line, otherwise the line of
        the given (0-indexed for sequences) key.
        """
        lc = getattr(data, "lc", None)
        if lc is None:
            return None
        if key is not None:
            entry = getattr(lc, "data", None)
            item = entry.get(key) if isinstance(entry, dict) else None
            if not item:
                return None
            return item[0] + 1
        line = getattr(lc, "line", None)
        return line + 1 if line is not None else None

    # ------------------------------------------------------------------
    # Root / theme
    # ------------------------------------------------------------------
    def check_root(self, content: str) -> List[Issue]:
        """Check main entry .pptd YAML for format issues.

        In multi-file format, pages is a list of strings (file paths).
        """
        yaml = YAML(typ="rt")
        try:
            data = yaml.load(content)
        except YAMLError as err:
            return [Issue(
                severity=Severity.ERROR,
                category=Category.FORMAT,
                issue_type="YamlSyntaxError",
                message=f"YAML syntax error: {err}",
                attribute="yaml",
                actual_value=str(err),
                expected="Well-formed YAML",
            )]

        if not isinstance(data, dict):
            return [Issue(
                severity=Severity.ERROR,
                category=Category.FORMAT,
                issue_type="InvalidStructureError",
                message=f"Root must be a mapping, got {type(data).__name__}",
                attribute="root",
                actual_value=type(data).__name__,
                expected="mapping (dict)",
            )]

        issues: List[Issue] = []
        ctx = {}
        issues.extend(self._check_unknown_keys(data, self.VALID_ROOT_KEYS, "root", ctx))

        if "pages" not in data:
            issues.append(self._issue(
                ctx, "MissingFieldError", "Missing 'pages' key in root",
                attribute="pages", expected="Root must contain 'pages'",
            ))
        else:
            pages = data["pages"]
            if not isinstance(pages, list):
                issues.append(self._issue(
                    ctx, "InvalidStructureError",
                    f"'pages' must be a list, got {type(pages).__name__}",
                    attribute="pages", actual_value=type(pages).__name__, expected="list",
                ))
            elif len(pages) == 0:
                issues.append(self._issue(
                    ctx, "EmptyPagesWarning",
                    "Empty presentation: 'pages' contains no items",
                    severity=Severity.WARNING,
                    attribute="pages", expected="At least one page file reference",
                ))
            else:
                for idx, item in enumerate(pages):
                    if not isinstance(item, str):
                        issues.append(self._issue(
                            ctx, "InvalidValueError",
                            f"pages[{idx}] must be a string (path to .page file), "
                            f"got {type(item).__name__}",
                            attribute="pages", actual_value=type(item).__name__,
                            expected="string (file path)",
                            line=self._get_line(pages, idx),
                        ))

        theme = data.get("theme")
        if isinstance(theme, dict):
            issues.extend(self._check_unknown_keys(theme, self.VALID_THEME_KEYS, "theme", ctx))

            text_styles = theme.get("textStyles")
            if isinstance(text_styles, dict):
                for name, style in text_styles.items():
                    if isinstance(style, dict):
                        tctx = {"element_tag": f"Theme.TextStyles.{name}"}
                        issues.extend(self._check_unknown_keys(
                            style, self.VALID_TEXT_STYLE_KEYS,
                            f"theme.textStyles.{name}", tctx,
                        ))

            table_styles = theme.get("tableStyles")
            if table_styles is not None and not isinstance(table_styles, dict):
                issues.append(self._issue(
                    ctx, "InvalidStructureError",
                    f"'theme.tableStyles' must be a mapping, got {type(table_styles).__name__}",
                    attribute="theme.tableStyles",
                    actual_value=type(table_styles).__name__, expected="mapping (dict)",
                ))
            elif isinstance(table_styles, dict):
                for name, style in table_styles.items():
                    tag = f"Theme.TableStyles.{name}"
                    tctx = {"element_tag": tag}
                    attribute_prefix = f"theme.tableStyles.{name}"
                    if not isinstance(style, dict):
                        issues.append(self._issue(
                            tctx, "InvalidStructureError",
                            f"tableStyles.{name} must be a mapping",
                            attribute=attribute_prefix,
                            actual_value=type(style).__name__, expected="mapping (dict)",
                        ))
                        continue
                    issues.extend(self._check_unknown_keys(
                        style, self.VALID_TABLE_STYLE_KEYS, attribute_prefix, tctx,
                    ))
                    issues.extend(self._check_style_metrics(style, attribute_prefix, tctx))

        return issues

    def _check_style_metrics(self, style, attribute_prefix, ctx):
        issues = []
        if "fontSize" in style:
            try:
                value = float(style["fontSize"])
            except (ValueError, TypeError):
                issues.append(self._issue(
                    ctx, "InvalidValueError", "fontSize must be a number",
                    attribute=f"{attribute_prefix}.fontSize",
                    actual_value=str(style["fontSize"]), expected="number",
                ))
            else:
                if value <= 0:
                    issues.append(self._issue(
                        ctx, "InvalidValueError", "fontSize must be positive",
                        attribute=f"{attribute_prefix}.fontSize",
                        actual_value=str(style["fontSize"]), expected="Positive number",
                    ))
        if "fontFamily" in style and not isinstance(style["fontFamily"], str):
            issues.append(self._issue(
                ctx, "InvalidValueError", "fontFamily must be a string",
                attribute=f"{attribute_prefix}.fontFamily",
                actual_value=type(style["fontFamily"]).__name__, expected="string",
            ))
        return issues

    # ------------------------------------------------------------------
    # Page
    # ------------------------------------------------------------------
    def check_page(self, content: str, page_idx: int, page_id: str,
                   source_file: str) -> List[Issue]:
        """Check a single .page file YAML for format issues."""
        yaml = YAML(typ="rt")
        try:
            data = yaml.load(content)
        except YAMLError as err:
            return [Issue(
                severity=Severity.ERROR,
                category=Category.FORMAT,
                issue_type="YamlSyntaxError",
                message=f"YAML syntax error: {err}",
                source_file=source_file,
                attribute="yaml",
                actual_value=str(err),
                expected="Well-formed YAML",
            )]

        page_ctx = {
            "source_file": source_file,
            "page_id": page_id,
            "page_index": page_idx,
        }

        if not isinstance(data, dict):
            return [self._issue(
                page_ctx, "InvalidStructureError",
                f"Page file must be a mapping, got {type(data).__name__}",
                attribute="root", actual_value=type(data).__name__, expected="mapping (dict)",
            )]

        issues: List[Issue] = []

        if "pageId" in data:
            issues.append(self._issue(
                page_ctx, "DeprecatedFieldWarning",
                "Page file should not contain 'pageId' (derived from filename)",
                severity=Severity.WARNING, attribute="pageId",
            ))

        issues.extend(self._check_unknown_keys(data, self.VALID_PAGE_KEYS, "page", page_ctx))

        if "pageType" in data and data["pageType"] not in self.VALID_PAGE_TYPES:
            issues.append(self._issue(
                page_ctx, "InvalidValueError", "Invalid pageType",
                attribute="pageType", actual_value=str(data["pageType"]),
                expected=", ".join(sorted(self.VALID_PAGE_TYPES)),
            ))

        background = data.get("background")
        if isinstance(background, dict):
            issues.extend(self._check_fill(background, {**page_ctx, "line": None}))

        elements = data.get("elements")
        if elements is not None and not isinstance(elements, list):
            issues.append(self._issue(
                page_ctx, "InvalidStructureError",
                f"'elements' must be a list, got {type(elements).__name__}",
                attribute="elements", actual_value=type(elements).__name__, expected="list",
            ))
        elif isinstance(elements, list):
            issues.extend(self._check_elements(elements, page_ctx))

        return issues

    def _check_elements(self, elements, page_ctx):
        """Check all elements within an elements list."""
        issues: List[Issue] = []
        seen_ids = set()

        for idx, element in enumerate(elements):
            line = self._get_line(elements, idx)

            if not isinstance(element, dict):
                issues.append(self._issue(
                    page_ctx, "InvalidStructureError",
                    f"Element must be a mapping, got {type(element).__name__}",
                    attribute="element", actual_value=type(element).__name__,
                    expected="mapping with elementType field", line=line,
                ))
                continue

            etype = element.get("elementType")
            if etype is None:
                issues.append(self._issue(
                    page_ctx, "MissingFieldError", "Element missing elementType field",
                    attribute="elementType",
                    expected=", ".join(sorted(self.VALID_ELEMENT_TYPES)), line=line,
                ))
                continue
            if etype not in self.VALID_ELEMENT_TYPES:
                issues.append(self._issue(
                    page_ctx, "InvalidValueError", "Unknown element type",
                    attribute="elementType", actual_value=str(etype),
                    expected=", ".join(sorted(self.VALID_ELEMENT_TYPES)), line=line,
                ))
                continue

            element_tag = str(etype).capitalize()
            element_id = element.get("elementId") or ""
            ctx = {**page_ctx, "element_id": element_id, "element_tag": element_tag}

            if not element_id:
                issues.append(self._issue(
                    ctx, "MissingFieldWarning", "Element missing elementId",
                    severity=Severity.WARNING, attribute="elementId",
                    expected="Non-empty elementId", line=line,
                ))

            valid_keys = self.VALID_ELEMENT_BASE_KEYS | self.ELEMENT_TYPE_KEYS[etype]
            issues.extend(self._check_unknown_keys(
                element, valid_keys, f"{etype} element", ctx,
            ))

            bounds = element.get("bounds")
            if not bounds:
                issues.append(self._issue(
                    ctx, "MissingFieldWarning", "Element missing bounds",
                    severity=Severity.WARNING, attribute="bounds",
                    expected="[x, y, width, height]", line=line,
                ))

            if etype == "image":
                if not element.get("src"):
                    issues.append(self._issue(
                        ctx, "MissingFieldError",
                        "Image element missing required field 'src'",
                        attribute="src", line=line,
                    ))
            elif etype == "icon":
                if not element.get("iconName"):
                    issues.append(self._issue(
                        ctx, "MissingFieldError",
                        "Icon element missing required field 'iconName'",
                        attribute="iconName", line=line,
                    ))
            elif etype == "chart":
                if not element.get("type"):
                    issues.append(self._issue(
                        ctx, "MissingFieldError",
                        "Chart element missing required field 'type'",
                        attribute="type", line=line,
                    ))
                if not element.get("data"):
                    issues.append(self._issue(
                        ctx, "MissingFieldError",
                        "Chart element missing required field 'data'",
                        attribute="data", line=line,
                    ))
            elif etype == "shape":
                if not element.get("shapeName"):
                    issues.append(self._issue(
                        ctx, "MissingFieldError",
                        "Shape element missing required field 'shapeName'",
                        attribute="shapeName", line=line,
                    ))
            elif etype == "text":
                if not element.get("content"):
                    issues.append(self._issue(
                        ctx, "MissingFieldError",
                        "Text element missing required field 'content'",
                        attribute="content", line=line,
                    ))
            elif etype == "table":
                if not element.get("data") and not element.get("rows"):
                    issues.append(self._issue(
                        ctx, "MissingFieldError",
                        "Table element missing required field 'data' or 'rows'",
                        attribute="data", line=line,
                    ))

            if element_id:
                if element_id in seen_ids:
                    issues.append(self._issue(
                        ctx, "DuplicateIdError", "Duplicate elementId within page",
                        attribute="elementId", actual_value=element_id,
                        expected="Unique elementId within page", line=line,
                    ))
                seen_ids.add(element_id)

            if bounds is not None and (not isinstance(bounds, list) or len(bounds) != 4):
                issues.append(self._issue(
                    ctx, "InvalidValueError", "bounds must be a list of exactly 4 values",
                    attribute="bounds", actual_value=str(bounds),
                    expected="[x, y, width, height]", line=line,
                ))

            nested_ctx = {**ctx, "line": line}

            fill = element.get("fill")
            if isinstance(fill, dict):
                issues.extend(self._check_fill(fill, nested_ctx))

            border = element.get("border")
            if isinstance(border, dict):
                issues.extend(self._check_border(border, nested_ctx))

            if etype == "chart":
                type_val = element.get("type")
                if type_val is not None and type_val not in self.VALID_CHART_TYPES:
                    issues.append(self._issue(
                        ctx, "InvalidValueError", "Invalid chart type",
                        attribute="type", actual_value=str(type_val),
                        expected=", ".join(sorted(self.VALID_CHART_TYPES)), line=line,
                    ))
                options = element.get("options")
                if (isinstance(options, dict) and "fontFamily" in options
                        and not isinstance(options["fontFamily"], str)):
                    issues.append(self._issue(
                        ctx, "InvalidValueError", "options.fontFamily must be a string",
                        attribute="options.fontFamily",
                        actual_value=type(options["fontFamily"]).__name__,
                        expected="string", line=line,
                    ))
                elem_data = element.get("data")
                if elem_data is not None:
                    if not isinstance(elem_data, list):
                        issues.append(self._issue(
                            ctx, "InvalidValueError", "Chart data must be a list",
                            attribute="data", actual_value=type(elem_data).__name__,
                            expected="list of objects (dicts)", line=line,
                        ))
                    else:
                        for item in elem_data:
                            if not isinstance(item, dict):
                                issues.append(self._issue(
                                    ctx, "InvalidValueError",
                                    "Chart data items must be objects (dicts)",
                                    attribute="data", actual_value=type(item).__name__,
                                    expected="dict (object)", line=line,
                                ))

            shadow = element.get("shadow")
            if isinstance(shadow, dict):
                issues.extend(self._check_unknown_keys(
                    shadow, self.VALID_SHADOW_KEYS, "shadow", ctx,
                ))

            if etype == "text":
                content = element.get("content")
                if isinstance(content, dict):
                    issues.extend(self._check_unknown_keys(
                        content, self.VALID_TEXT_CONTENT_KEYS, "text content", ctx,
                    ))
                    content_gradient = content.get("gradient")
                    if isinstance(content_gradient, dict):
                        issues.extend(self._check_fill(content_gradient, nested_ctx))
                    content_shadow = content.get("shadow")
                    if isinstance(content_shadow, dict):
                        issues.extend(self._check_unknown_keys(
                            content_shadow, self.VALID_SHADOW_KEYS, "text shadow", ctx,
                        ))
            elif etype == "image":
                fit = element.get("fit")
                if isinstance(fit, dict):
                    issues.extend(self._check_fit(fit, nested_ctx))
                crop = element.get("crop")
                if isinstance(crop, dict):
                    issues.extend(self._check_unknown_keys(
                        crop, self.VALID_IMAGE_CROP_KEYS, "crop", ctx,
                    ))
            elif etype == "table":
                elem_data = element.get("rows")
                if elem_data is None:
                    elem_data = element.get("data")
                if isinstance(elem_data, list):
                    for row in elem_data:
                        if isinstance(row, list):
                            for cell in row:
                                if isinstance(cell, dict):
                                    issues.extend(self._check_unknown_keys(
                                        cell, self.VALID_CELL_KEYS, "table cell", ctx,
                                    ))
                style = element.get("style")
                if isinstance(style, dict):
                    issues.extend(self._check_unknown_keys(
                        style, self.VALID_TABLE_STYLE_KEYS, "table style", ctx,
                    ))
            elif etype == "chart":
                options = element.get("options")
                if isinstance(options, dict):
                    issues.extend(self._check_unknown_keys(
                        options, self.VALID_CHART_OPTIONS_KEYS, "chart options", ctx,
                    ))
                for axis_name in ("xAxis", "yAxis", "secondaryAxis"):
                    axis = element.get(axis_name)
                    if not isinstance(axis, dict):
                        continue
                    issues.extend(self._check_unknown_keys(
                        axis, self.VALID_AXIS_CONFIG_KEYS, axis_name, ctx,
                    ))
                    label = axis.get("label")
                    if isinstance(label, dict):
                        issues.extend(self._check_unknown_keys(
                            label, self.VALID_AXIS_LABEL_KEYS, f"{axis_name}.label", ctx,
                        ))
                    axis_line = axis.get("axisLine")
                    if isinstance(axis_line, dict):
                        issues.extend(self._check_unknown_keys(
                            axis_line, self.VALID_AXIS_LINE_KEYS,
                            f"{axis_name}.axisLine", ctx,
                        ))
                    grid_line = axis.get("gridLine")
                    if isinstance(grid_line, dict):
                        issues.extend(self._check_unknown_keys(
                            grid_line, self.VALID_AXIS_LINE_KEYS,
                            f"{axis_name}.gridLine", ctx,
                        ))
                    axis_title = axis.get("title")
                    if isinstance(axis_title, dict):
                        issues.extend(self._check_unknown_keys(
                            axis_title, self.VALID_AXIS_TITLE_KEYS,
                            f"{axis_name}.title", ctx,
                        ))
                series = element.get("seriesStyle")
                if isinstance(series, dict):
                    for series_key, series_value in series.items():
                        if not isinstance(series_value, dict):
                            continue
                        issues.extend(self._check_unknown_keys(
                            series_value, self.VALID_SERIES_STYLE_KEYS,
                            f"seriesStyle.{series_key}", ctx,
                        ))
                        marker = series_value.get("marker")
                        if isinstance(marker, dict):
                            issues.extend(self._check_unknown_keys(
                                marker, self.VALID_MARKER_KEYS,
                                f"seriesStyle.{series_key}.marker", ctx,
                            ))
                        series_labels = series_value.get("dataLabels")
                        if isinstance(series_labels, dict):
                            issues.extend(self._check_unknown_keys(
                                series_labels, self.VALID_DATA_LABEL_KEYS,
                                f"seriesStyle.{series_key}.dataLabels", ctx,
                            ))
                legend = element.get("legend")
                if isinstance(legend, dict):
                    issues.extend(self._check_unknown_keys(
                        legend, self.VALID_LEGEND_KEYS, "legend", ctx,
                    ))
                data_labels = element.get("dataLabels")
                if isinstance(data_labels, dict):
                    issues.extend(self._check_unknown_keys(
                        data_labels, self.VALID_DATA_LABEL_KEYS, "dataLabels", ctx,
                    ))
                title = element.get("title")
                if isinstance(title, dict):
                    issues.extend(self._check_unknown_keys(
                        title, self.VALID_CHART_TITLE_KEYS, "chart title", ctx,
                    ))

        return issues

    # ------------------------------------------------------------------
    # Nested style structures
    # ------------------------------------------------------------------
    def _check_fill(self, fill, ctx):
        """Check fill dict for valid type and unknown keys."""
        issues: List[Issue] = []
        fill_type = fill.get("type")
        if fill_type not in self.VALID_FILL_TYPES:
            issues.append(self._issue(
                ctx, "InvalidValueError", "Invalid fill type",
                attribute="fill.type", actual_value=str(fill_type),
                expected=", ".join(sorted(self.VALID_FILL_TYPES)),
                line=ctx.get("line"),
            ))
            return issues

        if fill_type == "solid":
            issues.extend(self._check_unknown_keys(
                fill, self.VALID_SOLID_FILL_KEYS, "solid fill", ctx,
            ))
        elif fill_type == "gradient":
            issues.extend(self._check_unknown_keys(
                fill, self.VALID_GRADIENT_FILL_KEYS, "gradient fill", ctx,
            ))
            stops = fill.get("stops")
            if isinstance(stops, list):
                for stop in stops:
                    if isinstance(stop, dict):
                        issues.extend(self._check_unknown_keys(
                            stop, self.VALID_COLOR_STOP_KEYS, "gradient stop", ctx,
                        ))
        elif fill_type == "image":
            issues.extend(self._check_unknown_keys(
                fill, self.VALID_IMAGE_FILL_KEYS, "image fill", ctx,
            ))
        return issues

    def _check_border(self, border, ctx):
        """Check border for valid style. Supports both dict and list (table borders)."""
        if not isinstance(border, dict):
            return []
        issues = self._check_unknown_keys(border, self.VALID_BORDER_KEYS, "border", ctx)
        style = border.get("style")
        if style is not None and style not in self.VALID_BORDER_STYLES:
            issues.append(self._issue(
                ctx, "InvalidValueError", "Invalid border style",
                attribute="border.style", actual_value=str(style),
                expected=", ".join(sorted(self.VALID_BORDER_STYLES)),
                line=ctx.get("line"),
            ))
        return issues

    def _check_fit(self, fit, ctx):
        issues = self._check_unknown_keys(fit, self.VALID_IMAGE_FIT_KEYS, "fit", ctx)
        mode = fit.get("mode")
        if mode is not None and mode not in self.VALID_FIT_MODES:
            issues.append(self._issue(
                ctx, "InvalidValueError", "Invalid fit mode",
                attribute="fit.mode", actual_value=str(mode),
                expected=", ".join(sorted(self.VALID_FIT_MODES)),
                line=ctx.get("line"),
            ))
        return issues
