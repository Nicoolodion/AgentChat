"""Unit conversion utilities for PPTX"""

EMU_PER_INCH = 914400
EMU_PER_PT = 12700
EMU_PER_PX = 9525
OOXML_ANGLE_UNIT = 60000
OOXML_PERCENT = 100000
DPI = 96


def emu_to_pt(emu: float) -> float:
    """Convert EMU to points."""
    return emu / EMU_PER_PT


def pt_to_emu(pt: float) -> int:
    """Convert points to EMU."""
    return int(round(pt * EMU_PER_PT))


def ooxml_angle_to_deg(angle: float) -> float:
    """Convert OOXML angle (60000ths of a degree) to degrees."""
    return angle / OOXML_ANGLE_UNIT


def ooxml_percent_to_float(percent: float) -> float:
    """Convert OOXML percentage (100000 = 100%) to float (0.0-1.0)."""
    return percent / OOXML_PERCENT


def px_to_emu(px: float) -> int:
    """Convert pixels to EMU (English Metric Units)."""
    return int(round(px * EMU_PER_PX))


def emu_to_px(emu: float) -> float:
    """Convert EMU to pixels."""
    return emu / EMU_PER_PX


def px_to_pt(px: float) -> float:
    """Convert pixels to points (for font sizes)."""
    return max(1.0, px * 72.0 / DPI)


def pt_to_px(pt: float) -> float:
    """Convert points to pixels."""
    return pt * DPI / 72.0
