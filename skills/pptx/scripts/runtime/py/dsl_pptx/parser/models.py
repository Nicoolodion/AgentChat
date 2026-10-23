"""Data models for PPT DSL"""
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Dict, List, Literal, Optional, Tuple, Union

Bounds = List[float]


class PageType(Enum):
    COVER = "cover"
    TABLE_OF_CONTENTS = "table_of_contents"
    CHAPTER = "chapter"
    CONTENT = "content"
    FINAL = "final"
    UNKNOWN = "unknown"


class GradientType(Enum):
    LINEAR = "linear"
    RADIAL = "radial"


class BorderStyle(Enum):
    SOLID = "solid"
    DASH = "dash"
    DOT = "dot"
    NONE = "none"


class FitMode(Enum):
    FILL = "fill"
    CONTAIN = "contain"


class HorizontalAlign(Enum):
    LEFT = "left"
    CENTER = "center"
    RIGHT = "right"
    JUSTIFY = "justify"
    DISTRIBUTED = "distributed"


class VerticalAlign(Enum):
    TOP = "top"
    MIDDLE = "middle"
    BOTTOM = "bottom"


class ArrowType(Enum):
    ARROW = "arrow"
    STEALTH = "stealth"
    DIAMOND = "diamond"
    OVAL = "oval"


class ChartType(Enum):
    BAR = "bar"
    LINE = "line"
    AREA = "area"
    SCATTER = "scatter"
    PIE = "pie"
    RADAR = "radar"
    COMBO = "combo"
    BUBBLE = "bubble"


class MarkerShape(Enum):
    CIRCLE = "circle"
    SQUARE = "square"
    TRIANGLE = "triangle"


@dataclass
class TextStyleConfig:
    """Text style configuration"""
    color: Optional[str] = None
    font_size: Optional[float] = None
    font_family: Optional[str] = None
    font_style: Optional[str] = None
    background_color: Optional[str] = None
    line_height: Optional[float] = None
    line_height_px: Optional[float] = None
    letter_spacing: Optional[float] = None
    margin_top: Optional[float] = None


@dataclass
class TableStyleConfig:
    """Table style configuration for theme-level table styling"""
    header_fill: Optional["Fill"] = None
    header_color: Optional[str] = None
    header_bold: Optional[bool] = None
    header_border: Optional["Border"] = None
    body_fill: Optional["Fill"] = None
    body_color: Optional[str] = None
    body_border: Optional["Border"] = None
    last_row_border: Optional["Border"] = None
    first_column_fill: Optional["Fill"] = None
    first_column_color: Optional[str] = None
    first_column_bold: Optional[bool] = None
    border: Optional["Border"] = None


@dataclass
class Theme:
    """Theme definition"""
    colors: Dict[str, str] = field(default_factory=dict)
    text_styles: Dict[str, TextStyleConfig] = field(default_factory=dict)
    table_styles: Dict[str, TableStyleConfig] = field(default_factory=dict)


@dataclass
class ColorStop:
    """Gradient color stop"""
    position: float = 0.0
    color: str = "#000000"


@dataclass
class ImageFit:
    """Image fit mode"""
    mode: FitMode = FitMode.FILL


@dataclass
class ImageCrop:
    """Image crop settings"""
    left: float = 0.0
    top: float = 0.0
    right: float = 0.0
    bottom: float = 0.0


@dataclass
class SolidFill:
    """Solid color fill"""
    type: Literal["solid"] = "solid"
    color: str = "#000000"


@dataclass
class GradientFill:
    """Gradient fill"""
    type: Literal["gradient"] = "gradient"
    gradient: Optional[GradientType] = GradientType.LINEAR
    gradient_type: Optional[GradientType] = None
    stops: List[ColorStop] = field(default_factory=list)
    angle: float = 0.0


@dataclass
class ImageFillBase:
    """Image fill"""
    type: Literal["image"] = "image"
    src: str = ""
    fit: Optional[ImageFit] = None
    crop: Optional[ImageCrop] = None
    mask: Optional[str] = None
    opacity: float = 1.0


Fill = Union[SolidFill, GradientFill, ImageFillBase]
SeriesFill = Union[SolidFill, GradientFill]


@dataclass
class Border:
    """Border style"""
    style: BorderStyle = BorderStyle.SOLID
    width: float = 1.0
    color: str = "#000000"


@dataclass
class Shadow:
    """Shadow effect"""
    blur: float = 0.0
    color: str = "#00000033"
    offset: List[float] = field(default_factory=lambda: [0.0, 0.0])


@dataclass
class Alignment:
    """Text alignment"""
    horizontal: HorizontalAlign = HorizontalAlign.LEFT
    vertical: VerticalAlign = VerticalAlign.TOP


@dataclass
class TextContent:
    """Text content with rich text"""
    text: str = ""
    text_direction: Optional[str] = None
    wrap: Optional[bool] = None
    align: Optional[Alignment] = None
    shadow: Optional[Shadow] = None
    style: Optional[str] = None
    color: Optional[str] = None
    gradient: Optional[GradientFill] = None
    font_size: Optional[float] = None
    font_family: Optional[str] = None
    font_style: Optional[str] = None
    background_color: Optional[str] = None
    line_height: Optional[float] = None
    line_height_px: Optional[float] = None
    letter_spacing: Optional[float] = None
    margin_top: Optional[float] = None


@dataclass
class ElementBase:
    """Base class for all elements"""
    element_id: str = ""
    bounds: Optional[List[float]] = None
    rotation: Optional[float] = 0.0
    flip: Optional[List[bool]] = None
    opacity: Optional[float] = None


@dataclass
class Text(ElementBase):
    """Text element"""
    element_type: str = "text"
    content: Optional[TextContent] = None


@dataclass
class Shape(ElementBase):
    """Shape element"""
    element_type: str = "shape"
    shape: str = "rect"
    shape_name: str = "rect"
    adjustments: Optional[List[float]] = None
    path: Optional[str] = None
    arrow: Optional[ArrowType] = None
    fill: Optional[Fill] = None
    border: Optional[Border] = None
    shadow: Optional[Shadow] = None


@dataclass
class Image(ElementBase):
    """Image element"""
    element_type: str = "image"
    src: str = ""
    shape_name: str = "rect"
    adjustments: Optional[List[float]] = None
    fit: Optional[ImageFit] = None
    crop: Optional[ImageCrop] = None
    fill: Optional[Fill] = None
    border: Optional[Border] = None
    shadow: Optional[Shadow] = None


@dataclass
class Icon(ElementBase):
    """Icon element (Font Awesome)"""
    element_type: str = "icon"
    icon: str = "fas:star"
    icon_name: str = "fas:star"
    fill: Optional[Fill] = None
    border: Optional[Border] = None
    shadow: Optional[Shadow] = None


@dataclass
class Cell:
    """Table cell"""
    content: Optional[TextContent] = None
    row_span: int = 1
    col_span: int = 1
    merged: bool = False
    fill: Optional[Fill] = None
    border: Optional[Border] = None


@dataclass
class Table(ElementBase):
    """Table element"""
    element_type: str = "table"
    table: Optional[List[List[Cell]]] = None
    column_widths: Optional[List[float]] = None
    row_heights: Optional[List[float]] = None
    rows: List[List[Cell]] = field(default_factory=list)
    style: Optional[str] = None


@dataclass
class MarkerConfig:
    """Marker/scatter point configuration"""
    shape: Optional[MarkerShape] = None
    size: float = 6.0
    fill: Optional[SeriesFill] = None
    border: Optional[Border] = None


@dataclass
class DataLabelConfig:
    """Data label configuration"""
    show: bool = False
    content: Optional[str] = None
    color: Optional[str] = None
    number_format: Optional[str] = None
    font_size: Optional[float] = None


@dataclass
class SeriesStyleConfig:
    """Per-series style configuration"""
    name: Optional[str] = None
    fill: Optional[SeriesFill] = None
    line: Optional[Border] = None
    marker: Optional[MarkerConfig] = None
    smooth: Optional[bool] = None
    series_type: Optional[str] = None
    axis: Optional[str] = None
    data_labels: Optional[DataLabelConfig] = None


@dataclass
class ChartOptions:
    """Chart-level options (not per-series overridable)"""
    direction: Optional[str] = None
    bar_width: Optional[float] = None
    inner_radius: Optional[float] = None
    start_angle: Optional[float] = None
    stacked: Optional[bool] = None
    null_handling: Optional[str] = None
    font_family: Optional[str] = None


@dataclass
class AxisLabelConfig:
    """Axis label configuration"""
    show: bool = True
    color: Optional[str] = None
    font_size: Optional[float] = None


@dataclass
class AxisLineConfig:
    """Axis line / grid line configuration"""
    show: bool = True
    color: Optional[str] = None
    width: Optional[float] = None
    style: Optional[BorderStyle] = None
    arrow: Optional[bool] = None


@dataclass
class AxisTitleConfig:
    """Axis title configuration"""
    text: Optional[str] = None
    color: Optional[str] = None
    font_size: Optional[float] = None


@dataclass
class AxisConfig:
    """Axis configuration"""
    show: bool = True
    label: Optional[AxisLabelConfig] = None
    axis_line: Optional[AxisLineConfig] = None
    grid_line: Optional[AxisLineConfig] = None
    min_val: Optional[float] = None
    max_val: Optional[float] = None
    number_format: Optional[str] = None
    title: Optional[AxisTitleConfig] = None


@dataclass
class ChartTitleConfig:
    """Chart title configuration"""
    text: Optional[str] = None
    color: Optional[str] = None
    font_size: Optional[float] = None


@dataclass
class LegendConfig:
    """Chart legend configuration"""
    show: bool = True
    position: Optional[str] = None
    color: Optional[str] = None
    font_size: Optional[float] = None


@dataclass
class Chart(ElementBase):
    """Chart element"""
    element_type: str = "chart"
    chart_type: ChartType = ChartType.BAR
    data: List[Dict[str, Any]] = field(default_factory=list)
    names: Optional[List[str]] = None
    options: Optional[ChartOptions] = None
    series_style: Optional[Dict[str, SeriesStyleConfig]] = None
    x_axis: Optional[AxisConfig] = None
    y_axis: Optional[AxisConfig] = None
    legend: Optional[LegendConfig] = None
    data_labels: Optional[DataLabelConfig] = None
    secondary_axis: Optional[bool] = None
    fill: Optional[Fill] = None
    border: Optional[Border] = None
    shadow: Optional[Shadow] = None


Element = Union[Text, Shape, Image, Icon, Table, Chart]


@dataclass
class Page:
    """Page definition"""
    page_id: str = ""
    page_type: PageType = PageType.CONTENT
    background: Optional[Fill] = None
    notes: Optional[str] = None
    elements: List[Element] = field(default_factory=list)


@dataclass
class PPTFile:
    """Root PPT file structure"""
    theme: Theme = field(default_factory=Theme)
    size: List[int] = field(default_factory=lambda: [1280, 720])
    title: Optional[str] = None
    pages: List[Page] = field(default_factory=list)


def parse_font_family(font_family: Optional[str]) -> Tuple[str, str]:
    """Parse a fontFamily value into (latin_font, ea_font).

    Examples:
        "MiSans"        -> ("MiSans", "MiSans")
        "Arial, MiSans" -> ("Arial", "MiSans")
    """
    if not font_family:
        return ("MiSans", "MiSans")
    parts = [p.strip().strip("\"'") for p in font_family.split(",")]
    latin = parts[0] if parts and parts[0] else "MiSans"
    ea = parts[1] if len(parts) > 1 and parts[1] else latin
    return (latin, ea)


def format_font_family(latin_font: str, ea_font: str) -> str:
    """Format a (latin, ea) font pair back into a fontFamily string."""
    if not latin_font:
        return f'"{ea_font}"'
    if not ea_font or latin_font == ea_font:
        return f'"{latin_font}"'
    return f'"{latin_font}, {ea_font}"'
