"""Expression parser and evaluator for relative positioning"""
from dataclasses import dataclass
from typing import Dict, Optional, Tuple, Union


@dataclass
class NumberNode:
    """Number literal node"""
    value: float


@dataclass
class ReferenceNode:
    """Reference node (page, prev, #elementId)"""
    target: str
    anchor: str


@dataclass
class BinaryOpNode:
    """Binary operation node"""
    left: "ExpressionNode"
    op: str
    right: "ExpressionNode"


@dataclass
class UnaryMinusNode:
    """Unary minus node"""
    operand: "ExpressionNode"


ExpressionNode = Union[NumberNode, ReferenceNode, BinaryOpNode, UnaryMinusNode]


class ExpressionParser:
    """
    Parser for relative positioning expressions.
    Supports:
    - Numbers: 100, 50.5
    - References: page.w, prev.bottom, #title.right
    - Arithmetic: +, -, *, /
    - Parentheses: (page.w - 40) / 2
    """

    def __init__(self, text: str):
        self.text = text
        self.pos = 0

    def parse(self) -> ExpressionNode:
        """Parse expression string to AST"""
        node = self._parse_additive()
        self._skip_whitespace()
        if self.pos < len(self.text):
            raise ValueError(f"Unexpected characters at position {self.pos}: {self.text[self.pos:]!r}")
        return node

    def _skip_whitespace(self) -> None:
        while self.pos < len(self.text) and self.text[self.pos].isspace():
            self.pos += 1

    def _parse_additive(self) -> ExpressionNode:
        """Parse addition and subtraction"""
        node = self._parse_multiplicative()
        while True:
            self._skip_whitespace()
            if self.pos < len(self.text) and self.text[self.pos] in "+-":
                op = self.text[self.pos]
                self.pos += 1
                right = self._parse_multiplicative()
                node = BinaryOpNode(node, op, right)
            else:
                break
        return node

    def _parse_multiplicative(self) -> ExpressionNode:
        """Parse multiplication and division"""
        node = self._parse_unary()
        while True:
            self._skip_whitespace()
            if self.pos < len(self.text) and self.text[self.pos] in "*/":
                op = self.text[self.pos]
                self.pos += 1
                right = self._parse_unary()
                node = BinaryOpNode(node, op, right)
            else:
                break
        return node

    def _parse_unary(self) -> ExpressionNode:
        """Parse unary minus"""
        self._skip_whitespace()
        if self.pos < len(self.text) and self.text[self.pos] == "-":
            self.pos += 1
            operand = self._parse_unary()
            return UnaryMinusNode(operand)
        return self._parse_primary()

    def _parse_primary(self) -> ExpressionNode:
        """Parse primary expressions (numbers, references, parentheses)"""
        self._skip_whitespace()
        if self.pos >= len(self.text):
            raise ValueError("Unexpected end of expression")
        char = self.text[self.pos]
        if char == "(":
            self.pos += 1
            node = self._parse_additive()
            self._skip_whitespace()
            if self.pos >= len(self.text) or self.text[self.pos] != ")":
                raise ValueError("Missing closing parenthesis")
            self.pos += 1
            return node
        if char.isdigit() or (char == "." and self.pos + 1 < len(self.text) and self.text[self.pos + 1].isdigit()):
            return self._parse_number()
        return self._parse_reference()

    def _parse_number(self) -> NumberNode:
        """Parse a number literal"""
        start = self.pos
        has_dot = False
        while self.pos < len(self.text):
            char = self.text[self.pos]
            if char.isdigit():
                self.pos += 1
            elif char == "." and not has_dot:
                has_dot = True
                self.pos += 1
            else:
                break
        return NumberNode(float(self.text[start:self.pos]))

    def _parse_reference(self) -> ReferenceNode:
        """Parse a reference (page.w, prev.bottom, #title.right)"""
        start = self.pos
        if self.pos < len(self.text) and self.text[self.pos] == "#":
            self.pos += 1
            while self.pos < len(self.text) and (self.text[self.pos].isalnum() or self.text[self.pos] in "-_"):
                self.pos += 1
            target = "#" + self.text[start + 1:self.pos]
        else:
            while self.pos < len(self.text) and (self.text[self.pos].isalnum() or self.text[self.pos] in "-_"):
                self.pos += 1
            target = self.text[start:self.pos]
            if target not in ("page", "prev"):
                raise ValueError(f"Unknown reference target: {target}")
        if self.pos >= len(self.text) or self.text[self.pos] != ".":
            raise ValueError(f"Expected '.' after reference target '{target}'")
        self.pos += 1
        anchor_start = self.pos
        while self.pos < len(self.text) and self.text[self.pos].isalpha():
            self.pos += 1
        anchor = self.text[anchor_start:self.pos]
        return ReferenceNode(target, anchor)


class ExpressionEvaluator:
    """Evaluates parsed expressions with element bounds context."""

    def __init__(self, page_size: Tuple[float, float],
                 element_bounds: Optional[Dict[str, Tuple[float, float, float, float]]] = None,
                 prev_bounds: Optional[Tuple[float, float, float, float]] = None):
        self.page_size = page_size
        self.element_bounds = element_bounds if element_bounds is not None else {}
        self.prev_bounds = prev_bounds

    def evaluate(self, node: ExpressionNode) -> float:
        """Evaluate expression AST to a float value"""
        if isinstance(node, NumberNode):
            return node.value
        if isinstance(node, ReferenceNode):
            return self._resolve_reference(node)
        if isinstance(node, UnaryMinusNode):
            return -self.evaluate(node.operand)
        if isinstance(node, BinaryOpNode):
            left = self.evaluate(node.left)
            right = self.evaluate(node.right)
            return self._apply_op(node.op, left, right)
        raise ValueError(f"Unknown node type: {type(node).__name__}")

    def _resolve_reference(self, ref: ReferenceNode) -> float:
        """Resolve a reference to a concrete value"""
        then = None
        if ref.target == "page":
            bounds = (0.0, 0.0, float(self.page_size[0]), float(self.page_size[1]))
        elif ref.target == "prev":
            if self.prev_bounds is None:
                raise ValueError("Reference to 'prev' but no previous element exists")
            bounds = self.prev_bounds
        else:
            element_id = ref.target[1:]
            if element_id not in self.element_bounds:
                raise ValueError(f"Reference to unknown element: {element_id}")
            bounds = self.element_bounds[element_id]
        return self._get_anchor_value(bounds, ref.anchor)

    def _get_anchor_value(self, bounds: Tuple[float, float, float, float], anchor: str) -> float:
        """Get anchor value from bounds"""
        x, y, w, h = bounds
        if anchor in ("x", "left"):
            return x
        if anchor in ("y", "top"):
            return y
        if anchor in ("w", "width"):
            return w
        if anchor in ("h", "height"):
            return h
        if anchor == "right":
            return x + w
        if anchor == "bottom":
            return y + h
        if anchor == "cx":
            return x + w / 2
        if anchor == "cy":
            return y + h / 2
        raise ValueError(f"Unknown anchor: {anchor}")

    def _apply_op(self, op: str, left: float, right: float) -> float:
        """Apply binary operator"""
        if op == "+":
            return left + right
        if op == "-":
            return left - right
        if op == "*":
            return left * right
        if op == "/":
            if right == 0:
                raise ValueError("Division by zero")
            return left / right
        raise ValueError(f"Unknown operator: {op}")

    def register_element(self, element_id: str, bounds: Tuple[float, float, float, float]) -> None:
        """Register an element's computed bounds for future references"""
        self.element_bounds[element_id] = bounds
