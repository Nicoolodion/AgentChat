"""Bounds calculator for resolving element positions"""
import logging
from typing import Dict, List, Optional, Tuple

from ..parser.models import Bounds, Element
from .expression_eval import ExpressionEvaluator, ExpressionParser

logger = logging.getLogger(__name__)


class BoundsCalculator:
    """
    Calculates resolved bounds for all elements in order.
    Handles:
    - Numeric bounds (pass through)
    - Expression bounds (evaluate with context)
    """

    def __init__(self, page_size: Tuple[float, float], elements: List[Element]):
        self.page_size = page_size
        self.elements = elements

    def calculate_all(self) -> Dict[str, Tuple[float, float, float, float]]:
        """
        Calculate resolved bounds for all elements.
        Elements are processed in order, allowing later elements
        to reference earlier ones via 'prev' or '#elementId'.
        Returns:
            Dict mapping element_id to resolved (x, y, w, h) bounds
        """
        results: Dict[str, Tuple[float, float, float, float]] = {}
        evaluator = ExpressionEvaluator(self.page_size)
        seen_ids: Dict[str, int] = {}
        for index, element in enumerate(self.elements):
            element_id = getattr(element, "element_id", None)
            if not element_id:
                element_id = f"__auto_{index}"
                logger.warning(
                    "Element index %s (%s) missing elementId, auto-assigning '%s'. "
                    "All elements should have a unique elementId to ensure correct bounds calculation.",
                    index, type(element).__name__, element_id,
                )
                element.element_id = element_id
            if element_id in seen_ids:
                new_id = f"__dup_{index}"
                logger.warning(
                    "Duplicate elementId '%s' at index %s (first seen at index %s), "
                    "remapping to '%s'. Duplicate IDs cause bounds to overwrite each other.",
                    element_id, index, seen_ids[element_id], new_id,
                )
                element_id = new_id
                element.element_id = new_id
            seen_ids[element_id] = index
            resolved = self._calculate_bounds(element.bounds, evaluator, element_id)
            results[element_id] = resolved
            evaluator.register_element(element_id, resolved)
        return results

    def _calculate_bounds(self, bounds: Optional[Bounds], evaluator: ExpressionEvaluator,
                          element_id: Optional[str] = None) -> Tuple[float, float, float, float]:
        """
        Calculate resolved bounds from raw bounds values.
        Each component can be:
        - A number (used directly)
        - A string expression (parsed and evaluated)
        """
        if not bounds or len(bounds) != 4:
            return (0.0, 0.0, 0.0, 0.0)
        resolved = []
        for component in bounds:
            if isinstance(component, str):
                try:
                    parser = ExpressionParser(component)
                    node = parser.parse()
                    resolved.append(float(evaluator.evaluate(node)))
                except Exception as e:
                    logger.warning(
                        "Element '%s': failed to evaluate bounds expression (%s='%s'): %s",
                        element_id, component, component, e,
                    )
                    resolved.append(0.0)
            else:
                try:
                    resolved.append(float(component))
                except (TypeError, ValueError):
                    resolved.append(0.0)
        return (resolved[0], resolved[1], resolved[2], resolved[3])
