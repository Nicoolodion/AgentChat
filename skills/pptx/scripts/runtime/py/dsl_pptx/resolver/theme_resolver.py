"""Theme reference resolver"""
from typing import Dict, Optional, Set

from ..parser.models import TextStyleConfig, Theme


class ThemeResolver:
    """Resolves theme references ($colorName, $styleName)"""

    def __init__(self, theme: Theme):
        self.theme = theme
        self._color_cache: Dict[str, str] = {}
        self._validate_no_cycles()

    def _validate_no_cycles(self) -> None:
        """Check for circular references in color definitions"""
        colors = self.theme.colors or {}
        for name in list(colors.keys()):
            self._check_color_cycle(name, set())

    def _check_color_cycle(self, name: str, visited: Set[str]) -> None:
        """Recursively check for color reference cycles"""
        if name in visited:
            raise ValueError(f"Circular color reference detected: {name}")
        visited.add(name)
        value = (self.theme.colors or {}).get(name)
        if isinstance(value, str) and value.startswith("$"):
            ref = value[1:]
            if ref in (self.theme.colors or {}):
                self._check_color_cycle(ref, visited)

    def resolve_color(self, value: Optional[str]) -> str:
        """
        Resolve a color value, handling theme references.

        Args:
            value: Color value or theme reference (e.g., '#ff0000' or '$primary')
        Returns:
            Resolved hex color value
        """
        return self._resolve_color_impl(value, set())

    def _resolve_color_impl(self, value: Optional[str], seen: Set[str]) -> str:
        """Internal implementation of color resolution"""
        if not isinstance(value, str) or not value:
            return "#000000"
        if not value.startswith("$"):
            return value
        name = value[1:]
        if name in seen:
            return "#000000"
        resolved = (self.theme.colors or {}).get(name)
        if resolved is None:
            return "#000000"
        seen.add(name)
        return self._resolve_color_impl(resolved, seen)

    def resolve_text_style(self, style_ref: Optional[str]) -> Optional[TextStyleConfig]:
        """
        Resolve a text style reference.

        Args:
            style_ref: Style reference (e.g., '$title')
        Returns:
            TextStyleConfig or None if not found
        """
        if not isinstance(style_ref, str) or not style_ref.startswith("$"):
            return None
        name = style_ref[1:]
        return (self.theme.text_styles or {}).get(name)

    def get_effective_text_style(
        self,
        style_ref: Optional[str] = None,
        inline_color: Optional[str] = None,
        inline_font_size: Optional[float] = None,
        inline_font_family: Optional[str] = None,
        inline_line_height: Optional[float] = None,
        inline_line_height_px: Optional[float] = None,
        inline_letter_spacing: Optional[float] = None,
        inline_margin_top: Optional[float] = None,
    ) -> TextStyleConfig:
        """
        Get effective text style by merging theme style with inline overrides.
        Priority: inline > theme style > defaults
        Note: line_height_px (fixed) takes priority over line_height (multiple)
        """
        base = self.resolve_text_style(style_ref)
        result = TextStyleConfig(
            color="#000000",
            font_family="MiSans",
            font_style="normal",
        )
        if base is not None:
            result.color = self.resolve_color(base.color) if base.color else result.color
            result.font_size = base.font_size
            result.font_family = base.font_family or result.font_family
            result.font_style = base.font_style or result.font_style
            result.background_color = base.background_color
            result.line_height = base.line_height
            result.line_height_px = base.line_height_px
            result.letter_spacing = base.letter_spacing
            result.margin_top = base.margin_top
        if inline_color is not None:
            result.color = self.resolve_color(inline_color)
        if inline_font_size is not None:
            result.font_size = inline_font_size
        if inline_font_family is not None:
            result.font_family = inline_font_family
        if inline_line_height is not None:
            result.line_height = inline_line_height
        if inline_line_height_px is not None:
            result.line_height_px = inline_line_height_px
        if inline_letter_spacing is not None:
            result.letter_spacing = inline_letter_spacing
        if inline_margin_top is not None:
            result.margin_top = inline_margin_top
        return result
