# SPDX-License-Identifier: AGPL-3.0-only
"""
Document version labels.

Moved here unchanged from the removed ``tier2`` module, which was the only
place they lived; every caller that labels a stored document (the API, the
exports, sign-off, the Document Register, evidence snapshots) needs them, and
none of those callers needs a model.
"""
from __future__ import annotations

from typing import Optional


def compute_doc_version(generation_version: Optional[int]) -> str:
    """``1.0`` on first generation, then ``1.1``, ``1.2``...

    Deliberately not semantic versioning. The number answers "how many times
    has the generator rewritten this?", which is the question the Change
    History table asks.
    """
    gen = generation_version or 0
    return "1.0" if gen == 0 else f"1.{gen}"


def display_doc_version(stored_version: Optional[int]) -> str:
    """The version label for stored generation ``N`` (``1`` → ``1.0``, ``4`` → ``1.3``).

    The generator is handed the document's generation number *before* the save
    increments it, so stored generation ``N`` carries ``compute_doc_version(N - 1)``
    in its own Document Control table. Every label outside the document body
    goes through here so the app, the exports and the Document Register say the
    same thing the document says. ``webclient/src/components/documents/docVersion.ts``
    is the frontend twin; change both together.
    """
    if not stored_version or stored_version < 1:
        return ""
    return compute_doc_version(stored_version - 1)
