"""Color parsing and conversion utilities"""
from typing import List, Optional, Tuple


def parse_color(color_str: Optional[str]) -> Tuple[int, int, int, Optional[int]]:
    """Parse a color string to (R, G, B, A) tuple.

    Supports:
    - #RGB (3 hex digits)
    - #RRGGBB (6 hex digits)
    - #RRGGBBAA (8 hex digits)

    Args:
        color_str: Color string

    Returns:
        Tuple of (R, G, B, A) where A is None if not specified
    """
    if not color_str or not color_str.startswith("#"):
        return (0, 0, 0, None)
    hex_str = color_str[1:]
    try:
        if len(hex_str) == 3:
            r = int(hex_str[0] * 2, 16)
            g = int(hex_str[1] * 2, 16)
            b = int(hex_str[2] * 2, 16)
            return (r, g, b, None)
        if len(hex_str) == 6:
            return (int(hex_str[0:2], 16), int(hex_str[2:4], 16), int(hex_str[4:6], 16), None)
        if len(hex_str) == 8:
            return (int(hex_str[0:2], 16), int(hex_str[2:4], 16),
                    int(hex_str[4:6], 16), int(hex_str[6:8], 16))
    except ValueError:
        return (0, 0, 0, None)
    return (0, 0, 0, None)


def relative_luminance(rgb: Tuple[int, int, int]) -> float:
    """Calculate WCAG relative luminance from sRGB values (0-255)."""
    def channel(value: float) -> float:
        value = value / 255.0
        if value <= 0.03928:
            return value / 12.92
        return ((value + 0.055) / 1.055) ** 2.4

    r, g, b = rgb[0], rgb[1], rgb[2]
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)


def contrast_ratio(color1: Tuple[int, int, int], color2: Tuple[int, int, int]) -> float:
    """Calculate WCAG contrast ratio between two RGB colors. Returns ratio >= 1.0."""
    l1 = relative_luminance(color1)
    l2 = relative_luminance(color2)
    lighter = max(l1, l2)
    darker = min(l1, l2)
    return (lighter + 0.05) / (darker + 0.05)


def alpha_blend(fg: Tuple[int, int, int], fg_alpha: float, bg: Tuple[int, int, int]) -> Tuple[int, int, int]:
    """Blend foreground color onto background using alpha compositing.

    Args:
        fg: Foreground RGB (0-255)
        fg_alpha: Foreground alpha (0.0-1.0)
        bg: Background RGB (0-255)

    Returns:
        Blended RGB tuple
    """
    r = round(fg[0] * fg_alpha + bg[0] * (1.0 - fg_alpha))
    g = round(fg[1] * fg_alpha + bg[1] * (1.0 - fg_alpha))
    b = round(fg[2] * fg_alpha + bg[2] * (1.0 - fg_alpha))
    return (r, g, b)


def blend_gradient_stops(stops: List[Tuple[float, Tuple[int, int, int]]]) -> Tuple[int, int, int]:
    """Compute weighted average color from gradient stops.

    Args:
        stops: List of (position, (r, g, b)) tuples

    Returns:
        Weighted average RGB tuple
    """
    total_r = 0.0
    total_g = 0.0
    total_b = 0.0
    total_weight = 0.0
    for position, (r, g, b) in stops:
        weight = position
        total_r += r * weight
        total_g += g * weight
        total_b += b * weight
        total_weight += weight
    if total_weight <= 0:
        if stops:
            return stops[-1][1]
        return (0, 0, 0)
    return (round(total_r / total_weight), round(total_g / total_weight), round(total_b / total_weight))
