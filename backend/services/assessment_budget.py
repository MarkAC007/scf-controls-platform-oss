"""How much evidence one model call carries, and how a larger file is split.

The platform assesses every file in full. When a file holds more than one
model call should carry, it is split into extracts at natural breaks
(paragraphs, then lines), every extract is assessed, and the answers are
combined into one verdict. Nothing is left out to save a call.

The budget is in characters of evidence text per model call, set by
``EVIDENCE_ASSESSMENT_TEXT_BUDGET``. The default, 400,000 characters, is
about 100,000 tokens of prose (dense tables run nearer 160,000), which
leaves room in the model's context for the control context, up to
``PICTURES_PER_CALL`` pictures and the answer.
It used to be a fixed 50,000-character cut at extraction, which dropped the
rest of the document.
"""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass, field
from typing import Any, List, Optional, Sequence

logger = logging.getLogger(__name__)

TEXT_BUDGET_ENV = "EVIDENCE_ASSESSMENT_TEXT_BUDGET"
DEFAULT_TEXT_BUDGET = 400_000
#: Below this an extract is too small to judge a policy section by, and a
#: mistyped setting (a token count, a missing zero) would turn one file into
#: hundreds of calls.
MIN_TEXT_BUDGET = 10_000

#: Pictures sent with one model call. Each costs up to about 5,000 input
#: tokens at the size they are sent; a file with more goes on over further
#: extracts.
PICTURES_PER_CALL = 10

#: A break is looked for in the last fifth of an extract, so an extract is
#: never cut much shorter than the budget to land on one.
_BREAK_WINDOW = 0.2


def text_budget() -> int:
    """Characters of evidence text one model call carries."""
    raw = os.getenv(TEXT_BUDGET_ENV, "").strip()
    if not raw:
        return DEFAULT_TEXT_BUDGET
    try:
        value = int(raw.replace("_", "").replace(",", ""))
    except ValueError:
        logger.warning(
            "%s=%r is not a whole number of characters; using %s",
            TEXT_BUDGET_ENV, raw, DEFAULT_TEXT_BUDGET,
        )
        return DEFAULT_TEXT_BUDGET
    if value < MIN_TEXT_BUDGET:
        logger.warning(
            "%s=%s is below the %s minimum; using %s",
            TEXT_BUDGET_ENV, value, MIN_TEXT_BUDGET, MIN_TEXT_BUDGET,
        )
        return MIN_TEXT_BUDGET
    return value


def split_text(text: str, budget: int) -> List[tuple[int, int]]:
    """Cut ``text`` into consecutive ``(start, end)`` spans of at most ``budget``.

    The spans cover the text exactly once, in order, with nothing skipped and
    nothing repeated. Each cut falls on the last paragraph break in the final
    fifth of the span, else the last line break, else the last space, else at
    the budget itself.
    """
    budget = max(1, budget)
    total = len(text)
    if total <= budget:
        return [(0, total)]
    spans: List[tuple[int, int]] = []
    start = 0
    while start < total:
        hard_end = min(start + budget, total)
        if hard_end == total:
            spans.append((start, total))
            break
        floor = start + int(budget * (1 - _BREAK_WINDOW))
        end = hard_end
        for sep in ("\n\n", "\n", " "):
            at = text.rfind(sep, floor, hard_end)
            if at > start:
                end = at + len(sep)
                break
        spans.append((start, end))
        start = end
    return spans


@dataclass
class Extract:
    """One model call's share of a file: a span of its text and its pictures."""
    index: int
    total: int
    text: str
    char_start: int
    char_end: int
    char_total: int
    images: List[Any] = field(default_factory=list)
    #: 1-based numbers of the first and last picture carried; 0 when none.
    picture_start: int = 0
    picture_end: int = 0
    picture_total: int = 0

    def describe(self) -> str:
        """Plain words for what this extract covers, e.g. for the prompt."""
        parts = []
        if self.char_end > self.char_start:
            parts.append(
                f"characters {self.char_start + 1:,} to {self.char_end:,} "
                f"of {self.char_total:,} in the document's text"
            )
        if self.picture_end:
            if self.picture_start == self.picture_end:
                parts.append(f"picture {self.picture_start} of {self.picture_total}")
            else:
                parts.append(
                    f"pictures {self.picture_start} to {self.picture_end} "
                    f"of {self.picture_total}"
                )
        return f"extract {self.index} of {self.total} ({'; '.join(parts) or 'no content'})"


def plan_extracts(
    text: str,
    images: Optional[Sequence[Any]] = None,
    budget: Optional[int] = None,
    pictures_per_call: int = PICTURES_PER_CALL,
) -> List[Extract]:
    """Split a file's text and pictures into extracts that each fit one call.

    One extract when everything fits, which is the common case and is sent
    exactly as before. Otherwise extract ``k`` carries text span ``k`` and
    picture group ``k``; whichever runs out first leaves the later extracts
    to the other.
    """
    budget = text_budget() if budget is None else budget
    images = list(images or [])
    text = text or ""
    spans = split_text(text, budget) if text else []
    per_call = max(1, pictures_per_call)
    groups = [images[i:i + per_call] for i in range(0, len(images), per_call)]
    count = max(1, len(spans), len(groups))
    extracts: List[Extract] = []
    for k in range(count):
        start, end = spans[k] if k < len(spans) else (len(text), len(text))
        group = groups[k] if k < len(groups) else []
        first = k * per_call + 1 if group else 0
        extracts.append(Extract(
            index=k + 1,
            total=count,
            text=text[start:end],
            char_start=start,
            char_end=end,
            char_total=len(text),
            images=group,
            picture_start=first,
            picture_end=first + len(group) - 1 if group else 0,
            picture_total=len(images),
        ))
    return extracts


#: Model calls for one file's extracts (or one window's batches) made at once.
#: Each takes about a minute; four at a time keeps a long document inside the
#: task's time limit without a burst the API's rate limits would refuse.
PARALLEL_CALLS = 4


def run_in_parallel(fn, items: Sequence[Any], workers: int = PARALLEL_CALLS) -> List[Any]:
    """``[fn(item) for item in items]``, up to ``workers`` at a time, in order.

    The first exception raised by any call is raised here, as the loop
    would have raised it.
    """
    items = list(items)
    if len(items) <= 1 or workers <= 1:
        return [fn(item) for item in items]
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=min(workers, len(items))) as pool:
        return list(pool.map(fn, items))


def group_to_fit(sizes: Sequence[int], budget: int) -> List[List[int]]:
    """Group consecutive item indexes so each group's total size fits ``budget``.

    An item larger than the budget on its own gets a group to itself. Used to
    combine many partial answers when they do not fit one call together.
    """
    groups: List[List[int]] = []
    current: List[int] = []
    used = 0
    for i, size in enumerate(sizes):
        if current and used + size > budget:
            groups.append(current)
            current, used = [], 0
        current.append(i)
        used += size
    if current:
        groups.append(current)
    return groups
