"""HTML rich text parser for DSL TextContent"""
import logging
import re
from dataclasses import dataclass, field
from html.parser import HTMLParser
from typing import List, Optional

logger = logging.getLogger(__name__)

LATEX_INLINE = re.compile(r"\\\((.*?)\\\)", re.DOTALL)


@dataclass
class TextStyle:
    """Style properties for a text run"""
    bold: bool = False
    italic: bool = False
    underline: bool = False
    strikethrough: bool = False
    superscript: bool = False
    subscript: bool = False
    color: Optional[str] = None
    font_size: Optional[float] = None
    font_family: Optional[str] = None
    background_color: Optional[str] = None
    href: Optional[str] = None


@dataclass
class TextRun:
    """A run of text with consistent styling"""
    text: str
    style: TextStyle = field(default_factory=TextStyle)
    is_latex: bool = False
    latex_type: Optional[str] = None


@dataclass
class ListItem:
    """A list item"""
    text: str
    style: TextStyle = field(default_factory=TextStyle)
    list_type: str = "ul"
    list_level: int = 0


@dataclass
class Paragraph:
    """A paragraph containing text runs"""
    runs: List[TextRun] = field(default_factory=list)
    is_list_item: bool = False
    list_type: Optional[str] = None
    list_level: int = 0
    align: Optional[str] = None
    line_height: Optional[float] = None
    line_height_px: Optional[float] = None
    letter_spacing: Optional[float] = None
    margin_top: Optional[float] = None


class RichTextParser(HTMLParser):
    """
    Parser for DSL rich text content.
    Supports:
    - <p> paragraphs
    - <span> with inline styles
    - <strong>, <em>, <u>, <s> formatting
    - <ul>, <ol>, <li> lists
    - LaTeX formulas: \\(...\\) - standalone in a <p> is block-level
    """

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.paragraphs: List[Paragraph] = []
        self.current_paragraph: Optional[Paragraph] = None
        self.style_stack: List[TextStyle] = [TextStyle()]
        self.list_stack: List[str] = []

    def parse_content(self, content: str) -> List[Paragraph]:
        """
        Parse rich text content and return list of paragraphs.
        Args:
            content: HTML/rich text content string
        Returns:
            List of Paragraph objects
        """
        self.paragraphs = []
        self.current_paragraph = None
        self.style_stack = [TextStyle()]
        self.list_stack = []

        if not content:
            return []
        if not self._has_html_tags(content):
            self.paragraphs.append(Paragraph(
                runs=[TextRun(text=content.strip(), style=TextStyle())]
            ))
            return self.paragraphs

        self.feed(content)
        self._flush_paragraph()
        return self.paragraphs

    def _has_html_tags(self, content: str) -> bool:
        """Check if content contains HTML tags"""
        return bool(re.search(r"<[a-zA-Z][^>]*>", content))

    def handle_starttag(self, tag: str, attrs) -> None:
        """Handle opening HTML tag"""
        attrs = dict(attrs)
        if tag == "p":
            self._flush_paragraph()
            paragraph = Paragraph()
            self._parse_paragraph_style(attrs.get("style"), paragraph)
            self.current_paragraph = paragraph
        elif tag == "span":
            self.style_stack.append(self._parse_inline_style(attrs.get("style"), self._current_style_copy()))
        elif tag == "strong":
            style = self._current_style_copy()
            style.bold = True
            self.style_stack.append(style)
        elif tag == "em":
            style = self._current_style_copy()
            style.italic = True
            self.style_stack.append(style)
        elif tag == "u":
            style = self._current_style_copy()
            style.underline = True
            self.style_stack.append(style)
        elif tag in ("s", "del"):
            style = self._current_style_copy()
            style.strikethrough = True
            self.style_stack.append(style)
        elif tag == "sup":
            style = self._current_style_copy()
            style.superscript = True
            self.style_stack.append(style)
        elif tag == "sub":
            style = self._current_style_copy()
            style.subscript = True
            self.style_stack.append(style)
        elif tag == "a":
            style = self._current_style_copy()
            style.href = attrs.get("href")
            self.style_stack.append(style)
        elif tag in ("ul", "ol"):
            self.list_stack.append(tag)
        elif tag == "li":
            self._flush_paragraph()
            paragraph = Paragraph()
            paragraph.is_list_item = True
            paragraph.list_type = self.list_stack[-1] if self.list_stack else "ul"
            paragraph.list_level = len(self.list_stack)
            self.current_paragraph = paragraph
        elif tag == "br":
            if self.current_paragraph is None:
                self.current_paragraph = Paragraph()
            self.current_paragraph.runs.append(TextRun(text="\n", style=self._current_style_copy()))

    def handle_endtag(self, tag: str) -> None:
        """Handle closing HTML tag"""
        if tag in ("span", "strong", "em", "u", "s", "del", "sup", "sub", "a"):
            if len(self.style_stack) > 1:
                self.style_stack.pop()
        elif tag == "p":
            self._flush_paragraph()
        elif tag == "li":
            self._flush_paragraph()
        elif tag in ("ul", "ol"):
            if self.list_stack:
                self.list_stack.pop()

    def handle_data(self, data: str) -> None:
        """Handle text data"""
        if self.current_paragraph is None:
            if not data.strip():
                return
            self.current_paragraph = Paragraph()
        self._add_text_with_latex(self.current_paragraph, data, self._current_style_copy())

    def _add_text_with_latex(self, paragraph: Paragraph, text: str, style: TextStyle) -> None:
        """Add text to paragraph, handling LaTeX formulas."""
        matches = list(LATEX_INLINE.finditer(text))
        if not matches:
            paragraph.runs.append(TextRun(text=text, style=style))
            return
        only_formula = matches[0].start() == 0 and matches[0].end() == len(text)
        last_end = 0
        for match in matches:
            if match.start() > last_end:
                paragraph.runs.append(TextRun(text=text[last_end:match.start()], style=style))
            paragraph.runs.append(TextRun(
                text=match.group(1),
                style=style,
                is_latex=True,
                latex_type="block" if (only_formula and len(matches) == 1) else "inline",
            ))
            last_end = match.end()
        if last_end < len(text):
            paragraph.runs.append(TextRun(text=text[last_end:], style=style))

    def _current_style_copy(self) -> TextStyle:
        """Get a copy of the current style"""
        current = self.style_stack[-1]
        return TextStyle(**vars(current))

    def _parse_inline_style(self, css: Optional[str], base_style: TextStyle) -> TextStyle:
        """Parse inline style attribute"""
        if not css:
            return base_style
        style = TextStyle(**vars(base_style))
        for prop in css.split(";"):
            if ":" not in prop:
                continue
            key, value = prop.split(":", 1)
            key = key.strip().lower()
            value = value.strip()
            if key == "color":
                style.color = value
            elif key == "font-size":
                style.font_size = self._parse_font_size(value)
            elif key == "font-family":
                cleaned = value
                if cleaned.startswith('"') and cleaned.endswith('"'):
                    cleaned = cleaned[1:-1]
                elif cleaned.startswith("'") and cleaned.endswith("'"):
                    cleaned = cleaned[1:-1]
                style.font_family = cleaned
            elif key == "font-style":
                style.italic = value == "italic"
            elif key == "font-weight":
                style.bold = value in ("bold", "700", "800", "900")
            elif key == "background-color":
                style.background_color = value
            elif key == "text-decoration":
                if "line-through" in value:
                    style.strikethrough = True
                if "underline" in value:
                    style.underline = True
        return style

    def _parse_css_style(self, css: str) -> dict:
        """Parse CSS style string"""
        result = {}
        for prop in css.split(";"):
            if ":" not in prop:
                continue
            key, value = prop.split(":", 1)
            result[key.strip().lower()] = value.strip()
        return result

    def _parse_font_size(self, value: str) -> Optional[float]:
        """Parse font size value (e.g., '16px')"""
        match = re.match(r"([\d.]+)\s*px", value, re.IGNORECASE)
        if match:
            return float(match.group(1))
        match = re.match(r"([\d.]+)\s*pt", value, re.IGNORECASE)
        if match:
            return float(match.group(1)) * 96.0 / 72.0
        try:
            return float(value)
        except ValueError:
            return None

    def _parse_paragraph_style(self, css: Optional[str], paragraph: Paragraph) -> None:
        """Parse CSS style string on a <p> tag for per-paragraph overrides"""
        if not css:
            return
        styles = self._parse_css_style(css)
        if "text-align" in styles:
            align = styles["text-align"]
            if align in ("left", "center", "right", "justify", "distributed"):
                paragraph.align = align
        if "line-height" in styles:
            try:
                paragraph.line_height_px = float(styles["line-height"].replace("px", ""))
            except ValueError:
                logger.debug("Failed to parse line-height value: %s", styles["line-height"])
        if "letter-spacing" in styles:
            try:
                paragraph.letter_spacing = float(styles["letter-spacing"].replace("px", ""))
            except ValueError:
                pass
        if "margin-top" in styles:
            try:
                paragraph.margin_top = float(styles["margin-top"].replace("px", ""))
            except ValueError:
                pass

    def _flush_paragraph(self) -> None:
        if self.current_paragraph is not None:
            self.paragraphs.append(self.current_paragraph)
            self.current_paragraph = None
