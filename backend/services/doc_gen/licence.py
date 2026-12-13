# SPDX-License-Identifier: AGPL-3.0-only
"""
The on/off switch for document generation.

**What is generated.** Every generator fills a document from the
organisation's own records -- scope decisions, implementation status, owners,
risks, evidence, systems -- and quotes SCF identifiers and control names
verbatim beside them, with attribution inside the document. Nothing is
reworded and no language model is called.

**What is not.** AI-written policies, standards and procedures were removed.
The registry refuses to load a derivative generator, and
:func:`check_generation_allowed` refuses one regardless of any setting, so
``derivative_generators_enabled`` (still a column, so no data is dropped) has
no effect and cannot be turned on through the API. Documents that were already
AI-written stay readable but cannot be regenerated.

Generation is **on by default**. Two switches can stop it:

1. **Organisation** -- an administrator can switch generation off in Settings
   (``DocGenSettings.enabled``). An organisation with no settings row is on.
2. **Platform** -- the operator's kill switch, ``DOC_GEN_DISABLED``, stops it
   everywhere without a deploy or a migration.

The check runs at the API boundary (so the user gets a 403 rather than a failed
job) and again at the start of the Celery task, so a queued job cannot outlive
a switch turned off after it was queued.

No acknowledgement is needed to switch generation on. The
``licence_acknowledged_*`` columns on ``DocGenSettings`` are kept only as a
record of acknowledgements given under the earlier design.
"""
from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from typing import Optional

logger = logging.getLogger(__name__)

#: Platform-wide kill switch, independent of any organisation's settings.
#: Set ``DOC_GEN_DISABLED=1`` to stop all generation everywhere, without a
#: deploy or a database migration.
_PLATFORM_KILL_SWITCH_ENV = "DOC_GEN_DISABLED"

#: Shown when anything asks for an AI-written (derivative) document.
DERIVATIVE_REMOVED_MESSAGE = (
    "AI-written documents were removed to comply with the SCF licence "
    "(CC BY-ND 4.0). Documents filled from your own records are still available."
)


class LicenceError(PermissionError):
    """Raised when generation is refused: switched off for the organisation or
    the platform, or a removed AI-written generator was asked for.

    The name is historical. A ``PermissionError`` subclass so the API layer can
    map it to 403 without importing this module.
    """


@dataclass(frozen=True)
class GenerationPermission:
    """The outcome of a switch check, with a reason attached to a refusal."""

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
            organisation has never changed a setting. ``None`` means on: generation
            is on by default.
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

    if settings is not None and not settings.enabled:
        return GenerationPermission(
            False,
            "Document generation is switched off for this organisation. "
            "An administrator can switch it on in Settings.",
        )

    return GenerationPermission(True)


def assert_generation_allowed(settings, *, tier: int, is_derivative: bool) -> None:
    """Raise :class:`LicenceError` unless generation may proceed.

    Called at the start of the Celery task as well as at the API boundary. The
    duplication is deliberate: settings can change between a job being queued
    and it running, and a job queued before generation was switched off must
    not produce a document.
    """
    permission = check_generation_allowed(settings, tier=tier, is_derivative=is_derivative)
    if not permission.allowed:
        logger.warning(
            "doc_gen refused: tier=%s derivative=%s reason=%s",
            tier, is_derivative, permission.reason,
        )
    permission.raise_if_denied()
