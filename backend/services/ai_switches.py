# SPDX-License-Identifier: AGPL-3.0-only
"""Deployment switches for the features that send SCF content to a model.

Both default OFF. Having ``ANTHROPIC_API_KEY`` set is not enough to run them:
an operator must turn each one on explicitly, on BOTH the backend and the
celery-worker services.

``AI_EVIDENCE_ASSESSMENT_ENABLED``
    Master switch for AI evidence assessment: the per-file assessor
    (``tasks_assessment``), the windowed assessor (``tasks_window_assessment``),
    the ingest trigger, the nightly refresh, the assessment API routes and
    the re-assessment a review or a document snapshot schedules. Off until the
    SCF Council gives its view on assessing evidence against SCF content with
    a model. The per-path switches (``WINDOW_ASSESSMENT_ON_INGEST``,
    ``WINDOW_ASSESSMENT_NIGHTLY_ENABLED``) still apply underneath it.

``ARTIFACT_TYPE_LAZY_EXTRACTION``
    Whether SCF control text may be sent to a model to extract the artifact
    types a control expects (``services.artifact_type_extraction_service``),
    lazily from the window assessor or from the CLI.

Values are read at call time, so a restarted container picks up a change
without a code change. Truthy values: ``1``, ``true``, ``yes``, ``on``.
"""
from __future__ import annotations

import os

AI_EVIDENCE_ASSESSMENT_ENV = "AI_EVIDENCE_ASSESSMENT_ENABLED"
ARTIFACT_TYPE_EXTRACTION_ENV = "ARTIFACT_TYPE_LAZY_EXTRACTION"

_TRUTHY = ("1", "true", "yes", "on")

#: Shown to a user who asks for an assessment while the switch is off.
AI_EVIDENCE_ASSESSMENT_DISABLED_DETAIL = (
    "AI evidence assessment is switched off on this platform. "
    "Evidence can still be uploaded and reviewed by people."
)


def _switch(name: str) -> bool:
    return (os.getenv(name) or "false").strip().lower() in _TRUTHY


def ai_evidence_assessment_enabled() -> bool:
    """True only when the operator has turned AI evidence assessment on."""
    return _switch(AI_EVIDENCE_ASSESSMENT_ENV)


def artifact_type_extraction_enabled() -> bool:
    """True only when the operator has turned artifact-type extraction on."""
    return _switch(ARTIFACT_TYPE_EXTRACTION_ENV)
