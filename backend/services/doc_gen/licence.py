# SPDX-License-Identifier: AGPL-3.0-only
"""
Licence gating for document generation.

The Secure Controls Framework is published under CC BY-ND 4.0 — attribution
required, **no derivatives**. That "ND" is why this module exists.

**What is generated.** Every generator fills a document from the
organisation's own records -- scope decisions, implementation status, owners,
risks, evidence, systems -- and quotes SCF identifiers and control names
verbatim beside them, with attribution. Nothing is reworded and no language
model is called. That is the position that keeps the free Council licence
intact: verbatim quotation with attribution, no derivative.

**What is not.** AI-written policies, standards and procedures (a language
model writing prose from SCF content) were derivative works. They were removed
to comply with the SCF licence. The registry refuses to load a derivative
generator, and :func:`check_generation_allowed` refuses one regardless of any
setting, so ``derivative_generators_enabled`` (still a column, so no data is
dropped) no longer has any effect and cannot be turned on through the API.

Enforcement is layered, because a boolean in a settings table proves nothing on
its own:

1. **Database** — ``ck_doc_gen_settings_enabled_requires_acknowledgement``
   makes an enabled-but-unacknowledged row physically unstorable.
2. **Service** — :func:`assert_generation_allowed`, called by the Celery task
   before any work begins, so a queued job cannot outlive the permission that
   queued it.
3. **API** — the same check at the request boundary, so the user gets a 403
   rather than a failed job.
4. **UI** — the toggle and the notice.

The UI is the weakest of the four and is treated as courtesy, not control. A
direct ``PUT`` from a script bypasses it entirely; layers 1-3 do not care.
"""
from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from typing import Optional

logger = logging.getLogger(__name__)

#: Bump when the acknowledgement wording changes materially. Stored on the
#: settings row as a record of which wording each organisation accepted.
#:
#: v1 accepted AI-augmented (derivative) generation; v2 describes the remaining
#: verbatim, non-AI generation. Nothing compares the stored version against this
#: one, so an organisation that acknowledged v1 keeps its acknowledgement and is
#: not locked out: v1 accepted responsibility for a superset of what generation
#: now does. New acknowledgements record v2.
LICENCE_TEXT_VERSION = "v2"

#: Platform-wide kill switch, independent of any organisation's settings.
#: Set ``DOC_GEN_DISABLED=1`` to stop all generation everywhere — the lever to
#: pull if the Council's position on derivation changes and every tenant needs
#: turning off at once, without a deploy or a database migration.
_PLATFORM_KILL_SWITCH_ENV = "DOC_GEN_DISABLED"

ACKNOWLEDGEMENT_TEXT = (
    "Generated documents are filled from your organisation's own records. Where "
    "they include Secure Controls Framework content, such as control identifiers "
    "and names, it is quoted verbatim with attribution and is not changed. The "
    "SCF is licensed CC BY-ND 4.0 by the SCF Council. By enabling document "
    "generation, you confirm your organisation has reviewed its SCF licence "
    "position and accepts responsibility for the documents it generates."
)

#: Shown when anything asks for an AI-written (derivative) document.
DERIVATIVE_REMOVED_MESSAGE = (
    "AI-written documents were removed to comply with the SCF licence "
    "(CC BY-ND 4.0). Documents filled from your own records are still available."
)


class LicenceError(PermissionError):
    """Raised when generation is refused on licensing grounds.

    A ``PermissionError`` subclass so the API layer can map it to 403 without
    knowing anything about licensing.
    """


@dataclass(frozen=True)
class GenerationPermission:
    """The outcome of a gate check, with a reason attached to a refusal."""

    allowed: bool
    reason: Optional[str] = None

    def raise_if_denied(self) -> None:
        if not self.allowed:
            raise LicenceError(self.reason or "Document generation is not permitted")


def platform_kill_switch_engaged() -> bool:
    """True when the platform-wide disable flag is set."""
    return os.getenv(_PLATFORM_KILL_SWITCH_ENV, "").strip().lower() in ("1", "true", "yes")


def is_derivative_tier(tier: int) -> bool:
    """Whether a tier produces derivative work.

    Tier 1 renders tables from data. Tiers 2 and 3 were AI-written and have been
    removed; they are still classed as derivative so a stored document from them
    is described correctly.
    """
    return tier >= 2


def check_generation_allowed(settings, *, tier: int, is_derivative: bool) -> GenerationPermission:
    """Decide whether one generation may proceed.

    Args:
        settings: The organisation's ``DocGenSettings`` row, or ``None`` if the
            organisation has never enabled the feature.
        tier: Generation tier of the requested generator.
        is_derivative: The generator's own derivation flag from the registry.

    Returns:
        A :class:`GenerationPermission`. The refusal reason is written to be
        shown to a user, so it says what to do, not just what failed.
    """
    # Regardless of any setting: derivative generation was removed. The
    # registry no longer holds such a generator, so this is a backstop.
    if is_derivative or is_derivative_tier(tier):
        return GenerationPermission(False, DERIVATIVE_REMOVED_MESSAGE)

    if platform_kill_switch_engaged():
        return GenerationPermission(
            False,
            "Document generation is disabled platform-wide by the operator.",
        )

    if settings is None or not settings.enabled:
        return GenerationPermission(
            False,
            "Document generation is not enabled for this organisation. "
            "An administrator can enable it in Settings.",
        )

    # Belt and braces against the check constraint: if a row somehow carries
    # enabled without an acknowledgement, refuse rather than trust it.
    if settings.licence_acknowledged_at is None:
        return GenerationPermission(
            False,
            "Document generation is enabled but the SCF licence acknowledgement "
            "is missing. An administrator must re-confirm it in Settings.",
        )

    return GenerationPermission(True)


def assert_generation_allowed(settings, *, tier: int, is_derivative: bool) -> None:
    """Raise :class:`LicenceError` unless generation may proceed.

    Called at the start of the Celery task as well as at the API boundary. The
    duplication is deliberate: settings can change between a job being queued
    and it running, and a job that outlives its permission must not produce a
    document.
    """
    permission = check_generation_allowed(settings, tier=tier, is_derivative=is_derivative)
    if not permission.allowed:
        logger.warning(
            "doc_gen refused: tier=%s derivative=%s reason=%s",
            tier, is_derivative, permission.reason,
        )
    permission.raise_if_denied()
