# SPDX-License-Identifier: AGPL-3.0-only
"""
Inline numbered steps, put back on their own lines (#1403).

The procedure prompts ask for "numbered, imperative" steps, and the model
sometimes obliges on a single line::

    **Steps:** 1. Record the asset. 2. Apply a tag. 3. Complete the workflow.

Markdown reads that as one paragraph, so the reader, the PDF, the Word file and
the Markdown export all show a block of text where a procedure needs a list.
The fix belongs to the text, not to the styles: this rewrites such a line as
the label, a blank line, then one ``N. item`` per line, which every renderer
already turns into a proper ordered list.

What it will touch is deliberately narrow, because a false positive rewrites
somebody's prose:

* a line that is a paragraph line at the left margin -- never a heading, a list
  item, a table row, a blockquote, an indented line or anything inside a fenced
  code block;
* that starts with a short label ending in a colon, or a bold label
  (``**Steps:**``, ``Steps:``, ``**Steps** —``), immediately followed by ``1.``;
* and continues with at least ``2.``, every number strictly in sequence from 1,
  each new number following sentence-ending punctuation (``.``, ``;`` or ``)``)
  and a space.

"ISO 27001 2. Scope" is not a run from 1, and "identified in step 4, correct
the entry" has no ``4. `` boundary, so neither fires. Heading lines are never
created or removed, so section parsing and heading pairing see the same
structure before and after.
"""
from __future__ import annotations

import re
from typing import List, Optional

_FENCE = re.compile(r"^\s{0,3}(```|~~~)")
_HEADING = re.compile(r"^#{1,6}(\s|$)")
_LIST_ITEM = re.compile(r"^(?:[-*+]|\d+[.)])\s")

# The label in front of the run: "Steps:", "**Steps:**", "**Steps**:",
# "**Steps** —". Short, and ending in a colon or a bold close, so ordinary prose
# that happens to contain "1." is left alone.
_LABEL = re.compile(
    r"""^(?:
        (?:\*\*|__)[^*_\n]{1,60}?:(?:\*\*|__)                       # **Steps:**
      | (?:\*\*|__)[^*_\n]{1,60}?(?:\*\*|__)\s*[:—–-]?   # **Steps**, **Steps**:, **Steps** —
      | [^*_\n|#>]{1,60}?:                                          # Steps:
    )$""",
    re.X,
)

# Where the run starts: the first "1. " after the label.
_FIRST = re.compile(r"(?:^|\s)1\.\s+(?=\S)")


def _split_steps(line: str) -> Optional[List[str]]:
    """The rewritten lines for ``line``, or None when it is not an inline run."""
    first = _FIRST.search(line)
    if not first:
        return None
    label = line[: first.start()].strip()
    if not label or not _LABEL.match(label):
        return None

    items: List[str] = []
    cursor = first.end()
    number = 2
    while True:
        boundary = re.compile(rf"(?<=[.;)])\s+{number}\.\s+(?=\S)").search(line, cursor)
        if not boundary:
            items.append(line[cursor:].strip())
            break
        items.append(line[cursor: boundary.start()].strip())
        cursor = boundary.end()
        number += 1

    if len(items) < 2 or not all(items):
        return None
    return [label, ""] + [f"{i}. {text}" for i, text in enumerate(items, start=1)]


def normalise_inline_steps(markdown_source: str) -> str:
    """Rewrite one-line numbered step runs as Markdown ordered lists.

    Idempotent: the output's step lines are list items, which are never
    rewritten, so running it twice changes nothing the first run did not.
    """
    if not markdown_source or "1." not in markdown_source:
        return markdown_source

    lines = markdown_source.split("\n")
    out: List[str] = []
    in_fence = False
    for index, line in enumerate(lines):
        if _FENCE.match(line):
            in_fence = not in_fence
            out.append(line)
            continue
        if (
            in_fence
            or not line
            or line[0].isspace()
            or _HEADING.match(line)
            or _LIST_ITEM.match(line)
            or line.startswith(">")
            or "|" in line
        ):
            out.append(line)
            continue

        rewritten = _split_steps(line)
        if rewritten is None:
            out.append(line)
            continue

        out.extend(rewritten)
        # A non-blank line straight after a list item is a lazy continuation of
        # that item in Markdown, so "**Record produced:** ..." on the next line
        # would be swallowed into the last step. Close the list explicitly.
        following = lines[index + 1] if index + 1 < len(lines) else ""
        if following.strip():
            out.append("")

    return "\n".join(out)
