# SPDX-License-Identifier: AGPL-3.0-only
"""Windowed evidence assessment service.

Assesses an evidence object over a time window derived from
EvidenceTracking.frequency (via STALENESS_THRESHOLDS) as a portfolio of files.
This is a richer signal than per-file assessment because the LLM sees all
files together and can reason about coverage gaps across expected artifact
types rather than judging a single file in isolation.

Entry points:
    assess_window(session, org_id, evidence_id, ...) -> EvidenceWindowAssessment

Synchronous (psycopg2) so it can run in Celery workers. Intentionally parallel
in structure to tasks_assessment.assess_evidence_task, but keyed on
evidence_id + window rather than file id.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import time
import uuid
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from decimal import Decimal
from typing import Optional
from uuid import UUID

from sqlalchemy import and_, or_, select, text
from sqlalchemy.orm import Session

from catalog_models import SCFCatalogControl, SCFCatalogEvidence
from models import EvidenceFile, EvidenceTracking, EvidenceWindowAssessment
from services.assessment_prompts import (
    assemble_control_context_sync,
    NO_CONTROLS_IN_SCOPE_REASON,
    build_window_assessment_prompt,
    build_window_synthesis_prompt,
    hash_prompt,
    WINDOW_PROMPT_VERSION,
    WINDOW_SCHEMA_VERSION,
)
from services.evidence_integrity_service import counts_toward_posture_expr
from services.assessment_verdict import (
    AssessmentParseError,
    ParsedWindowAssessment,
    derive_assessment_status,
    parse_window_assessment_v2,
    status_coercion_finding,
)
from services.text_extraction_service import (
    download_evidence_bytes,
    extract_text_from_bytes,
)
from services.assessment_budget import MIN_TEXT_BUDGET, group_to_fit, run_in_parallel, split_text, text_budget
from services.validation_service import STALENESS_THRESHOLDS
from services.frequency_vocabulary import UI_OPTIONS, normalize as normalize_frequency
from services.anthropic_response import extract_text
from services.artifact_type_extraction_service import (
    artifact_type_extraction_enabled,
    extract_for_control,
)
from services.model_registry import cost_cents as model_cost_cents, resolve as resolve_model

from services.llm_client import build_anthropic_client
from services.secrets import get_secret

logger = logging.getLogger(__name__)

# Sized for Opus 5's default adaptive thinking, whose tokens are spent INSIDE
# max_tokens — 2048 fit the non-thinking Sonnet answer and truncated the moment
# the model thought first (2026-09-03 incident; see tasks_assessment.py).
MAX_OUTPUT_TOKENS = 32000

# Model id and price both come from services/model_registry (#782). This module
# used to pin "claude-sonnet-4-20250514" here and carry its own copy of the
# Sonnet rate card two lines below — the pin was retired, the API answered 404,
# and every window assessment failed soft with status=error. The rate card
# beside a pin is the other half of that defect: it makes a repoint silently
# corrupt every cost figure. Neither belongs at a call site.
MODEL_ROLE = "evidence_assessment"

# Every file in a window is read in full. Identical payloads are collapsed
# first (see _plan_prompt_content); the representatives' text is then packed
# into batches of at most this many characters, a file longer than a batch
# being split into parts at paragraph breaks. One batch is one model call
# exactly as before; several are each assessed and the answers combined (see
# _assess_in_batches). Nothing is left out to fit.
#
# WINDOW_ASSESSMENT_TEXT_BUDGET overrides the window's batch size; unset, it
# is the evidence-wide EVIDENCE_ASSESSMENT_TEXT_BUDGET (services.assessment_budget).
def window_text_budget() -> int:
    raw = (os.getenv("WINDOW_ASSESSMENT_TEXT_BUDGET") or "").strip()
    if raw:
        try:
            return max(MIN_TEXT_BUDGET, int(raw.replace("_", "").replace(",", "")))
        except ValueError:
            logger.warning("WINDOW_ASSESSMENT_TEXT_BUDGET=%r is not a number; ignored", raw)
    return text_budget()

# Self-hosted installs ship the catalog with `required_artifact_types` empty:
# the shipped catalog data carries no artifact-type extraction, and the
# one-off CLI (backend/scripts/extract_artifact_types.py) is not part of the
# install path. Rather than seeding every control up front (an LLM call per
# control against a catalog most tenants never touch), the window assessor
# extracts lazily: the first window assessment that needs a control's artifact
# types runs the extraction once and caches the result on the control row
# (`required_artifact_types` + `required_artifact_types_extracted_at`).
# Controls that were attempted and produced an empty list are stamped too, so
# they are never re-tried by the assessor; the CLI's --force remains the way
# to re-extract. Extraction is fail-open: any failure logs and the assessment
# proceeds without an artifact-type coverage section, exactly as before.
# Off by default: extraction sends SCF control text to a model, so it runs
# only with ARTIFACT_TYPE_LAZY_EXTRACTION=true (services/ai_switches.py).
# With it off, assessments see whatever the CLI populated, which is nothing
# unless an operator ran the CLI with the switch on.
_TRUTHY = ("1", "true", "yes", "on")


def _lazy_artifact_type_extraction_enabled() -> bool:
    return artifact_type_extraction_enabled()


def _artifact_types_for_control(session: Session, ctrl: SCFCatalogControl) -> list:
    """Return a control's required_artifact_types, extracting lazily if unset.

    Only controls that have never been attempted (empty list AND no
    `required_artifact_types_extracted_at` stamp) trigger an extraction.
    Failures never propagate: the caller gets an empty list and the
    assessment continues.
    """
    existing = ctrl.required_artifact_types or []
    if existing:
        return existing
    if ctrl.required_artifact_types_extracted_at is not None:
        return []
    if not _lazy_artifact_type_extraction_enabled():
        return []
    try:
        result = extract_for_control(session, ctrl.scf_id)
    except Exception as exc:  # noqa: BLE001 — fail-open by design
        logger.warning(
            "Lazy artifact-type extraction failed for %s: %s", ctrl.scf_id, exc,
        )
        return []
    if result.error:
        logger.warning(
            "Lazy artifact-type extraction for %s returned no result: %s",
            ctrl.scf_id, result.error,
        )
        return []
    logger.info(
        "Lazily extracted %d artifact type(s) for %s on first window assessment",
        len(result.artifact_types or []), ctrl.scf_id,
    )
    return result.artifact_types or []

# Fallback window when tracking.frequency is missing/unknown. Conservative
# (monthly) — also captured in findings as a warning for the user.
FALLBACK_FREQUENCY = "monthly"

# Expected collection cadence (files per window) keyed off frequency. Used to
# decide whether a window has an "insufficient_sample" number of files. Very
# forgiving — real-world collection can miss runs.
_EXPECTED_FILES_IN_WINDOW = {
    "real_time": 1,
    "daily": 3,       # window is 2 days; expect at least 2-3 runs
    "weekly": 1,
    "monthly": 1,
    "quarterly": 1,
    "annual": 1,
    "on_demand": 1,
}


class WindowAssessmentError(Exception):
    """Raised when the window cannot be built (e.g. missing frequency)."""


@dataclass
class _FileInWindow:
    id: UUID
    filename: str
    s3_key: str
    content_type: str
    uploaded_at: datetime
    source_label: str
    extracted_text: str
    sha256_hash: Optional[str]
    # M2 (#572): declarations from webhook payload / header. Used by
    # collectors.registry.resolve_artifact_types as the top-of-chain input.
    collector_id: Optional[str] = None
    declared_artifact_types: Optional[list[str]] = None
    # Window parity (WS2/WS3): preparer assertions, why the file is in the
    # window, and how its content was used in the prompt.
    effective_period_start: Optional[date] = None
    effective_period_end: Optional[date] = None
    membership_rule: str = "uploaded_at"
    storage_config_id: Optional[str] = None
    content_hash: Optional[str] = None
    truncated: bool = False
    represented_by: Optional[UUID] = None
    omitted_reason: Optional[str] = None


def _resolve_frequency(tracking: Optional[EvidenceTracking]) -> tuple[str, bool]:
    """Return (frequency, is_fallback) using the shared frequency vocabulary.

    If tracking is missing/blank/unknown, fall back to FALLBACK_FREQUENCY and
    mark is_fallback=True so the caller can surface a warning finding.
    """
    if tracking is None or not tracking.frequency:
        return FALLBACK_FREQUENCY, True
    key = normalize_frequency(tracking.frequency)
    if key is not None:
        return key, False
    return FALLBACK_FREQUENCY, True


def _infer_source_label(
    filename: str,
    webhook_source_by_file: Optional[dict] = None,
    file_id: Optional[UUID] = None,
) -> str:
    """Best-effort source label — prefer the webhook payload, fall back to filename."""
    if webhook_source_by_file and file_id and file_id in webhook_source_by_file:
        entry = webhook_source_by_file[file_id]
        # Backward-compat: some callers used to pass {id: str}; new shape is {id: {"source": str, ...}}.
        if isinstance(entry, dict):
            src = entry.get("source")
        else:
            src = entry
        if src:
            return str(src)
    # Filenames like "webhook_AzureBackup_<uuid>.json" carry the source in the middle
    base = filename or ""
    if base.startswith("webhook_"):
        rest = base[len("webhook_"):]
        parts = rest.split("_", 1)
        if parts and parts[0]:
            return parts[0]
    return "unknown"


def _fetch_webhook_sources_for_files(session: Session, file_ids: list[UUID]) -> dict:
    """Look up webhook payload metadata for a batch of files.

    Returns {evidence_file_id: {"source", "collector_id", "artifact_types"}} —
    all three are optional. Files that weren't ingested via webhook are
    omitted. Kept backward-compatible: callers that only care about source
    can still use `out[id]["source"]`.
    """
    if not file_ids:
        return {}
    rows = session.execute(
        text(
            """
            SELECT evidence_file_id, payload_json
              FROM webhook_deliveries
             WHERE evidence_file_id = ANY(:file_ids)
            """
        ),
        {"file_ids": list(file_ids)},
    ).all()

    out: dict = {}
    for file_id, payload in rows:
        if not payload:
            continue
        if isinstance(payload, str):
            try:
                payload = json.loads(payload)
            except json.JSONDecodeError:
                continue
        if not isinstance(payload, dict):
            continue
        entry: dict = {}
        src = payload.get("source")
        if isinstance(src, str) and src.strip():
            entry["source"] = src.strip()
        cid = payload.get("collector_id")
        if isinstance(cid, str) and cid.strip():
            entry["collector_id"] = cid.strip()
        raw_atype = payload.get("artifact_type")
        if isinstance(raw_atype, str) and raw_atype.strip():
            entry["artifact_types"] = [raw_atype.strip()]
        elif isinstance(raw_atype, list):
            entry["artifact_types"] = [t.strip() for t in raw_atype if isinstance(t, str) and t.strip()]
        if entry:
            out[file_id] = entry
    return out


def _build_expected_artifact_types(
    session: Session,
    evidence_id: str,
    control_ids: Optional[list[str]] = None,
) -> list[dict]:
    """Union required_artifact_types across the controls assessed for the evidence.

    ``control_ids`` are the controls the assessment runs against (the
    organisation's assessed in-scope controls). When omitted, the catalogue's
    global mapping for the evidence is used, which only scope-free callers
    should rely on.

    Controls whose artifact types were never extracted are extracted lazily
    here and cached on the control row (see _artifact_types_for_control).
    Deduplicates by `type`. If a type appears in multiple controls, the
    most-demanding metadata wins (mandatory=True sticks, highest weight sticks).
    """
    if control_ids is None:
        catalog = session.execute(
            select(SCFCatalogEvidence).where(SCFCatalogEvidence.evidence_id == evidence_id)
        ).scalar_one_or_none()
        if catalog is None:
            return []
        control_ids = catalog.control_mappings or []
    if not control_ids:
        return []

    ctrls = session.execute(
        select(SCFCatalogControl).where(SCFCatalogControl.scf_id.in_(control_ids))
    ).scalars().all()

    weight_rank = {"low": 0, "medium": 1, "high": 2}
    merged: dict[str, dict] = {}
    for ctrl in ctrls:
        for entry in _artifact_types_for_control(session, ctrl):
            if not isinstance(entry, dict):
                continue
            atype = entry.get("type")
            if not atype:
                continue
            existing = merged.get(atype)
            if not existing:
                merged[atype] = dict(entry)
                continue
            # Merge: mandatory OR, weight MAX, description keep first non-empty
            if entry.get("mandatory"):
                existing["mandatory"] = True
            if weight_rank.get(entry.get("weight", "medium"), 1) > weight_rank.get(existing.get("weight", "medium"), 1):
                existing["weight"] = entry["weight"]
            if not existing.get("description") and entry.get("description"):
                existing["description"] = entry["description"]

    # Stable ordering: mandatory first, then weight desc, then alpha
    def _sort_key(e):
        return (
            0 if e.get("mandatory") else 1,
            -weight_rank.get(e.get("weight", "medium"), 1),
            e.get("type", ""),
        )
    return sorted(merged.values(), key=_sort_key)


def _guess_artifact_type_for_source(source_label: str, expected_types: list[dict]) -> Optional[str]:
    """Heuristic mapping from a source label to one of the expected artifact types.

    M1a stub: pick the first expected type whose key appears as a substring in
    the source label (case-insensitive). Returns None if no match. A proper
    collector registry replaces this in M2.
    """
    if not source_label or not expected_types:
        return None
    lower_src = source_label.lower()
    for entry in expected_types:
        t = str(entry.get("type", "")).lower()
        if not t:
            continue
        tokens = [tok for tok in t.split("_") if tok]
        if any(tok in lower_src for tok in tokens):
            return entry["type"]
    return None


def _compute_coverage(
    files: list[_FileInWindow], expected_types: list[dict]
) -> tuple[dict, dict]:
    """Return (source_coverage, artifact_type_coverage) dictionaries.

    Resolution order per file (M2, #572):
      1. Declared types on the file (payload/header) — always honoured.
      2. Registry lookup via ENABLE_COLLECTOR_REGISTRY flag.
      3. Heuristic fallback (_guess_artifact_type_for_source) — preserves M1a behaviour.
    """
    from collectors.registry import resolve_artifact_types

    source_coverage: dict = {}
    for f in files:
        source_coverage[f.source_label] = source_coverage.get(f.source_label, 0) + 1

    # Initialise all expected types to "missing"
    artifact_type_coverage: dict = {
        e["type"]: {"present": False, "file_count": 0}
        for e in expected_types
        if e.get("type")
    }
    for f in files:
        resolved, _via = resolve_artifact_types(
            collector_id=f.collector_id,
            source_label=f.source_label,
            declared=f.declared_artifact_types,
        )
        if not resolved:
            guessed = _guess_artifact_type_for_source(f.source_label, expected_types)
            resolved = [guessed] if guessed else []
            # M2 PR 1.1 (#572 §6a): complete the four-arm resolution log.
            # registry.resolve_artifact_types covers {payload, registry, empty};
            # this covers the heuristic fallback arm.
            logger.info(
                "collector.resolve collector_id=%r source_label=%r resolved_via=heuristic types=%s",
                f.collector_id, f.source_label, resolved,
            )
        for atype in resolved:
            if atype in artifact_type_coverage:
                artifact_type_coverage[atype]["present"] = True
                artifact_type_coverage[atype]["file_count"] += 1

    return source_coverage, artifact_type_coverage


def _prior_review_reference(
    session: Session,
    organization_id: UUID,
    evidence_id: str,
) -> Optional[dict]:
    """Describe the most recent human review of *earlier* windows, as a finding.

    Supersedes the M4 PR 3 "sticky review carryover" (Decision D3), which
    copied ``review_status``, ``reviewed_by_user_id``, ``reviewed_at`` and
    ``review_notes`` from the last approved/rejected row onto a brand-new
    window assessment. That fabricated an attestation: a reviewer's approval
    of last quarter's evidence appeared, under their name, against this
    quarter's fresh and unexamined AI verdict. A missing attestation is
    visibly missing; a fabricated one is indistinguishable from a real one,
    including to the person named in it.

    D3's stated rationale — that without the carryover "every nightly cycle
    silently clobbers the human review back to not_reviewed" — does not hold
    at the call site. The carryover only ever ran in the branch that creates
    a *new* window row; re-assessing an existing window takes the other
    branch, which never touches the review block. So the carryover protected
    nothing and fabricated in every case it fired.

    What replaces it is a pointer, not an inheritance. The new row keeps its
    ``not_reviewed`` default and a NULL reviewer, so every consumer — the
    review queue, the KSI maths, the UI badge — correctly reads it as
    unattested. The prior disposition is surfaced as an informational
    finding on the row instead, where a reviewer picking the item up can see
    it without any part of the system mistaking it for a signature.

    Returns the finding dict, or ``None`` when this evidence has no prior
    approved/rejected review. Mutates nothing.
    """
    prior_reviewed = session.execute(
        select(EvidenceWindowAssessment)
        .where(
            EvidenceWindowAssessment.organization_id == organization_id,
            EvidenceWindowAssessment.evidence_id == evidence_id,
            EvidenceWindowAssessment.review_status.in_(["approved", "rejected"]),
        )
        .order_by(EvidenceWindowAssessment.created_at.desc())
        .limit(1)
    ).scalar_one_or_none()
    if prior_reviewed is None:
        return None

    reviewed_on = (
        prior_reviewed.reviewed_at.strftime("%Y-%m-%d")
        if prior_reviewed.reviewed_at
        else "an unrecorded date"
    )
    prior_window = "an earlier window"
    if prior_reviewed.window_start and prior_reviewed.window_end:
        prior_window = (
            f"the window {prior_reviewed.window_start.strftime('%Y-%m-%d')} to "
            f"{prior_reviewed.window_end.strftime('%Y-%m-%d')}"
        )
    return {
        "category": "review",
        "level": "info",
        "message": (
            f"A human reviewer marked this evidence '{prior_reviewed.review_status}' "
            f"on {reviewed_on}, for {prior_window}. That decision does not attest "
            f"to this window — this assessment is unreviewed."
        ),
        "suggestion": "Review this window on its own merits before relying on it.",
    }


def _compose_findings(
    pre_findings: list[dict],
    prior_review_note: Optional[dict],
    llm_findings: list[dict],
) -> list[dict]:
    """Order a window's findings: coverage first, then provenance, then AI.

    Extracted so the prior-review pointer's presence in the persisted
    findings is unit-testable — inlining the concatenation would leave the
    only guard on it a source-level assertion.
    """
    composed = list(pre_findings)
    if prior_review_note is not None:
        composed.append(prior_review_note)
    composed.extend(llm_findings)
    return composed


def _compute_window_hash(
    evidence_id: str,
    window_start: datetime,
    window_end: datetime,
    files: list[_FileInWindow],
    control_context_hash: Optional[str] = None,
) -> str:
    """SHA-256 fingerprint of the window's file set for cache invalidation.

    ``control_context_hash`` covers the controls the window is assessed
    against, which follow the organisation's scope; with it in the hash, a
    scope change misses the cache and the window is assessed afresh.

    Salted with WINDOW_PROMPT_VERSION (not the per-file PROMPT_VERSION) so a
    window prompt change re-assesses windows without disturbing per-file
    caches, and vice versa. The membership rule rides along with each file:
    the same file selected for a different reason is rendered differently.
    """
    parts = [evidence_id, window_start.isoformat(), window_end.isoformat(), WINDOW_PROMPT_VERSION]
    if control_context_hash:
        parts.append(f"ctx:{control_context_hash}")
    for f in sorted(files, key=lambda x: str(x.id)):
        parts.append(f"{f.sha256_hash or f.id}:{f.membership_rule}")
    return hashlib.sha256("|".join(parts).encode()).hexdigest()


# ---------------------------------------------------------------------------
# Membership (WS2): asserted effective period first, upload date as fallback
# ---------------------------------------------------------------------------

MEMBERSHIP_ASSERTED_PERIOD = "asserted_period"
MEMBERSHIP_UPLOADED_AT = "uploaded_at"


def _membership_rule(
    *,
    uploaded_at: Optional[datetime],
    effective_period_start: Optional[date],
    effective_period_end: Optional[date],
    window_start: datetime,
    window_end: datetime,
) -> Optional[str]:
    """Which rule puts a file in this window, or None when it is not a member.

    A preparer who asserted an effective period has said what time the
    document speaks for, and that assertion governs: the file is in the
    window when the asserted period overlaps it, wherever the upload landed.
    An open-ended assertion (only a start, or only an end) extends to
    infinity on the unspecified side. Only an unasserted file falls back to
    when it was uploaded.
    """
    if effective_period_start is not None or effective_period_end is not None:
        ws, we = window_start.date(), window_end.date()
        starts_before_window_ends = effective_period_start is None or effective_period_start <= we
        ends_after_window_starts = effective_period_end is None or effective_period_end >= ws
        if starts_before_window_ends and ends_after_window_starts:
            return MEMBERSHIP_ASSERTED_PERIOD
        return None
    if uploaded_at is not None and window_start <= uploaded_at <= window_end:
        return MEMBERSHIP_UPLOADED_AT
    return None


def _select_files_for_window(
    session: Session,
    organization_id: UUID,
    evidence_id: str,
    window_start: datetime,
    window_end: datetime,
) -> list[tuple[EvidenceFile, str]]:
    """Files in the window with the rule that selected each, newest first.

    A file that failed its integrity check is not a member: it covers no
    artifact type and is not put to the assessor (#1483).
    """
    candidates = session.execute(
        select(EvidenceFile).where(
            EvidenceFile.organization_id == organization_id,
            EvidenceFile.evidence_id == evidence_id,
            EvidenceFile.is_deleted.is_(False),
            counts_toward_posture_expr(EvidenceFile),
            or_(
                and_(
                    EvidenceFile.uploaded_at >= window_start,
                    EvidenceFile.uploaded_at <= window_end,
                ),
                EvidenceFile.effective_period_start.isnot(None),
                EvidenceFile.effective_period_end.isnot(None),
            ),
        ).order_by(EvidenceFile.uploaded_at.desc())
    ).scalars().all()

    selected: list[tuple[EvidenceFile, str]] = []
    for f in candidates:
        rule = _membership_rule(
            uploaded_at=f.uploaded_at,
            effective_period_start=f.effective_period_start,
            effective_period_end=f.effective_period_end,
            window_start=window_start,
            window_end=window_end,
        )
        if rule is not None:
            selected.append((f, rule))
    return selected


# ---------------------------------------------------------------------------
# Text budget (WS3): dedupe identical payloads, cap the window's characters
# ---------------------------------------------------------------------------

def _plan_prompt_content(files: list[_FileInWindow]) -> None:
    """Decide which files' text goes to the model. Mutates the entries.

    1. Files with identical content (same sha256) collapse to one
       representative — the newest — and the rest point at it via
       ``represented_by``. A daily collector that ships the same payload 22
       times is one document, not 22.
    2. Representatives are then admitted newest-first until the window's
       text budget is spent; the remainder are marked ``omitted_reason``
       and still count for coverage and sample size.

    Files must arrive newest-first. Nothing is downloaded here; the caller
    extracts text only for entries left with neither marker set.
    """
    seen_hash: dict[str, _FileInWindow] = {}
    for f in files:
        key = f.content_hash or f.sha256_hash
        if not key:
            continue
        if key in seen_hash:
            f.represented_by = seen_hash[key].id
        else:
            seen_hash[key] = f


PICTURE_NOT_SHOWN_NOTE = (
    "\n[This file is a picture or a scan. Its content is not shown in "
    "this portfolio view; it is read in the file's own assessment.]"
)


def _window_text(extracted) -> str:
    """The text of one file as the window prompt carries it.

    The window view is text only. A picture or a scanned PDF extracts to one
    line describing it, so that line is followed by a note saying the picture
    itself is not on the table: otherwise the description reads as the whole
    of what the file shows.
    """
    text = extracted.text or ""
    if text and getattr(extracted, "visual_only", False):
        text += PICTURE_NOT_SHOWN_NOTE
    return text


def _plan_batches(files: list[_FileInWindow], budget: int) -> list[list[tuple[_FileInWindow, int, int]]]:
    """Pack the shown files' text into batches of at most ``budget`` characters.

    Each entry is ``(file, start, end)``: a span of that file's text. A file
    that fits in the room left joins the current batch whole; a longer one
    starts a fresh batch and is split into parts at paragraph breaks
    (``split_text``), every part assessed. Files keep their newest-first
    order, and every character of every file is in exactly one batch.
    """
    batches: list[list[tuple[_FileInWindow, int, int]]] = []
    current: list[tuple[_FileInWindow, int, int]] = []
    used = 0
    for f in files:
        size = len(f.extracted_text or "")
        if size <= budget - used or (not current and size <= budget):
            current.append((f, 0, size))
            used += size
            continue
        if size <= budget:
            batches.append(current)
            current, used = [(f, 0, size)], size
            continue
        if current:
            batches.append(current)
            current, used = [], 0
        spans = split_text(f.extracted_text, budget)
        for start, end in spans[:-1]:
            batches.append([(f, start, end)])
        start, end = spans[-1]
        current, used = [(f, start, end)], end - start
    if current or not batches:
        batches.append(current)
    return batches


def _text_budget_finding(files: list[_FileInWindow]) -> Optional[dict]:
    """Disclose, as a coverage finding, what the model was not shown."""
    duplicates = [f for f in files if f.represented_by is not None]
    omitted = [f for f in files if f.omitted_reason is not None]
    if not duplicates and not omitted:
        return None
    parts: list[str] = []
    if duplicates:
        parts.append(
            f"{len(duplicates)} file(s) had content identical to another file in the "
            f"window and were sent to the model once, under the representative file's id: "
            f"{', '.join(str(f.id) for f in duplicates)}."
        )
    if omitted:
        parts.append(
            f"{len(omitted)} file(s) were counted for coverage but their content was not "
            f"sent to the model because the window exceeded the text budget of "
            f"{window_text_budget():,} characters: {', '.join(str(f.id) for f in omitted)}."
        )
    return {
        "category": "coverage",
        "level": "info",
        "message": " ".join(parts),
        "suggestion": (
            "Objective answers cite the representative file for duplicated content. "
            "If the omitted files could change an answer, review them directly."
        ),
        "duplicate_file_ids": [str(f.id) for f in duplicates],
        "omitted_file_ids": [str(f.id) for f in omitted],
    }


def _membership_was_partial(membership) -> bool:
    """True when a stored window verdict saw only part of its files' text."""
    for entry in (membership or {}).values():
        if isinstance(entry, dict) and (entry.get("truncated") or entry.get("omitted_reason")):
            return True
    return False


def _membership_snapshot(files: list[_FileInWindow]) -> dict:
    """Per-file record of why each file is in the window and how it was used."""
    out: dict = {}
    for f in files:
        out[str(f.id)] = {
            "rule": f.membership_rule,
            "uploaded_at": f.uploaded_at.isoformat() if f.uploaded_at else None,
            "effective_period_start": (
                f.effective_period_start.isoformat() if f.effective_period_start else None
            ),
            "effective_period_end": (
                f.effective_period_end.isoformat() if f.effective_period_end else None
            ),
            "in_prompt": f.represented_by is None and f.omitted_reason is None,
            "represented_by": str(f.represented_by) if f.represented_by else None,
            "omitted_reason": f.omitted_reason,
            "truncated": f.truncated,
        }
    return out


def _collection_context(tracking: Optional[EvidenceTracking]) -> Optional[dict]:
    if tracking is None:
        return None
    return {
        "method_of_collection": tracking.method_of_collection,
        "collecting_system": tracking.collecting_system,
    }


# ---------------------------------------------------------------------------
# Append-only history (parity with tasks_assessment._write_terminal_verdict)
# ---------------------------------------------------------------------------

#: The version row is copied FROM the parent row inside the database, so the
#: two cannot drift: whatever the parent says at the moment of the write is
#: what the history says forever. version_number is computed in SQL from the
#: parent's own counter, under the row lock the preceding flush took, so two
#: workers finishing the same window serialise on it — and if they race past
#: it anyway the unique constraint on (window_assessment_id, version_number)
#: refuses the second rather than admitting a duplicate.
_INSERT_WINDOW_VERSION_SQL = text("""
    INSERT INTO evidence_window_assessment_versions (
        id, window_assessment_id, organization_id, evidence_id,
        version_number, schema_version,
        window_start, window_end, frequency_used, file_ids, file_membership,
        status, relevance_score, summary, findings, ao_findings,
        gap_count, cannot_assess_count, file_effective_dates, unassessable_reason,
        model_id, prompt_hash, prompt_version, control_context_hash,
        framework_version, window_hash, input_token_count, output_token_count,
        cost_cents, processing_time_ms,
        assessment_source, requested_by_user_id, assessed_at
    )
    SELECT
        :version_id, ewa.id, ewa.organization_id, ewa.evidence_id,
        COALESCE(ewa.version_number, 0) + 1, COALESCE(ewa.schema_version, 2),
        ewa.window_start, ewa.window_end, ewa.frequency_used,
        COALESCE(ewa.file_ids, '[]'::jsonb), COALESCE(ewa.file_membership, '{}'::jsonb),
        ewa.status, ewa.relevance_score, ewa.summary,
        COALESCE(ewa.findings, '[]'::jsonb), COALESCE(ewa.ao_findings, '[]'::jsonb),
        COALESCE(ewa.gap_count, 0), COALESCE(ewa.cannot_assess_count, 0),
        COALESCE(ewa.file_effective_dates, '[]'::jsonb), ewa.unassessable_reason,
        ewa.model_id, ewa.prompt_hash, ewa.prompt_version, ewa.control_context_hash,
        ewa.framework_version, ewa.window_hash, ewa.input_token_count, ewa.output_token_count,
        ewa.cost_cents, ewa.processing_time_ms,
        ewa.assessment_source, ewa.requested_by_user_id, ewa.assessed_at
    FROM evidence_window_assessments ewa
    WHERE ewa.id = :assessment_id
    RETURNING version_number
""")

_POINT_CURRENT_VERSION_SQL = text("""
    UPDATE evidence_window_assessments SET
        current_version_id = :version_id,
        version_number = :version_number,
        -- A new verdict has not been reviewed. Carrying the previous decision
        -- forward would show a reviewer's name against findings they never saw.
        review_decision = NULL,
        review_reason = NULL,
        verdict_reviewed_by_user_id = NULL,
        verdict_reviewed_at = NULL
    WHERE id = :assessment_id
""")

_VERSION_POINTER_FIELDS = (
    "current_version_id", "version_number",
    "review_decision", "review_reason",
    "verdict_reviewed_by_user_id", "verdict_reviewed_at",
)


def _write_window_terminal_verdict(session: Session, assessment: EvidenceWindowAssessment) -> Optional[int]:
    """Persist the verdict on the parent row, freeze it as a new version, repoint the parent.

    One transaction, committed once. Called at every terminal outcome —
    success, no-files, error — so the history is complete rather than a
    record of the happy path. Returns the new version number.
    """
    session.flush()
    version_id = uuid.uuid4()
    row = session.execute(
        _INSERT_WINDOW_VERSION_SQL,
        {"version_id": version_id, "assessment_id": assessment.id},
    ).first()
    if row is None:
        # The parent vanished between the flush and the insert (deleted
        # mid-flight). Nothing to record a history against; keep the
        # commit so the parent write, if any, is not lost.
        logger.warning(
            "No evidence_window_assessments row id=%s — verdict not versioned", assessment.id,
        )
        session.commit()
        return None
    version_number = int(row[0])
    session.execute(
        _POINT_CURRENT_VERSION_SQL,
        {"version_id": version_id, "version_number": version_number, "assessment_id": assessment.id},
    )
    session.commit()
    # The pointer and the review reset were written in SQL, not through the
    # ORM; make sure the object reloads them instead of serving stale values.
    session.expire(assessment, list(_VERSION_POINTER_FIELDS))
    return version_number


def _call_llm(system_prompt: str, user_prompt: str) -> Optional[dict]:
    """Call Claude for windowed assessment. Mirrors per-file pattern."""
    try:
        import anthropic
    except ImportError:
        logger.warning("anthropic package not installed — cannot run window assessment")
        return None

    if not get_secret("ANTHROPIC_API_KEY"):
        logger.warning("ANTHROPIC_API_KEY not set — cannot run window assessment")
        return None

    try:
        client = build_anthropic_client()
        with client.messages.stream(
            model=resolve_model(MODEL_ROLE),
            max_tokens=MAX_OUTPUT_TOKENS,
            system=[{
                "type": "text",
                "text": system_prompt,
                "cache_control": {"type": "ephemeral"},
            }],
            messages=[{"role": "user", "content": user_prompt}],
        ) as stream:
            message = stream.get_final_message()
        return {
            "content": extract_text(message),
            "model": message.model,
            "input_tokens": message.usage.input_tokens,
            "output_tokens": message.usage.output_tokens,
            # Needed to tell a complete answer from one cut off at the token
            # ceiling; the parser refuses the latter rather than reading the
            # fragment as a verdict.
            "stop_reason": getattr(message, "stop_reason", None),
        }
    except Exception as exc:
        logger.error("Claude API call failed during window assessment: %s", exc, exc_info=True)
        return None


@dataclass
class _WindowOutcome:
    """What one or more model calls for a window came to."""
    parsed: Optional[ParsedWindowAssessment] = None
    error: Optional[str] = None
    model: Optional[str] = None
    input_tokens: int = 0
    output_tokens: int = 0
    calls: int = 0
    prompt_hash: Optional[str] = None
    hashes: list = field(default_factory=list)

    def add(self, llm: dict) -> None:
        self.calls += 1
        self.model = llm.get("model") or self.model
        self.input_tokens += llm.get("input_tokens", 0) or 0
        self.output_tokens += llm.get("output_tokens", 0) or 0

    def absorb(self, other: "_WindowOutcome") -> None:
        """Add another outcome's calls, tokens and prompt hashes to this one."""
        self.calls += other.calls
        self.model = other.model or self.model
        self.input_tokens += other.input_tokens
        self.output_tokens += other.output_tokens
        self.hashes.extend(other.hashes)


def _assess_once(system_prompt, user_prompt, ao_ids, file_ids, outcome: Optional[_WindowOutcome] = None) -> _WindowOutcome:
    """One window call and its parse; failures come back as ``error``."""
    outcome = outcome or _WindowOutcome()
    outcome.hashes.append(hash_prompt(system_prompt, user_prompt))
    llm = _call_llm(system_prompt, user_prompt)
    if llm is None:
        outcome.error = "LLM call failed — AI window assessment unavailable"
        return outcome
    outcome.add(llm)
    try:
        outcome.parsed = parse_window_assessment_v2(
            llm.get("content") or "", llm.get("stop_reason"), ao_ids, file_ids,
        )
    except AssessmentParseError as exc:
        # An answer that cannot be read is recorded as exactly that. The row
        # says error and why; it does not carry a status the model never gave.
        outcome.error = f"AI response could not be used: {exc.reason}"
    return outcome


def _window_answer_dict(parsed: ParsedWindowAssessment) -> dict:
    return {
        "summary": parsed.summary,
        "relevance_score": parsed.relevance_score,
        "findings": parsed.findings,
        "ao_findings": parsed.ao_findings,
        "file_effective_dates": parsed.file_effective_dates,
    }


def _batches_finding(files: list[_FileInWindow], batches: list) -> dict:
    split = sorted({str(f.id) for batch in batches for f, start, end in batch
                    if end - start < len(f.extracted_text or "")})
    message = (
        f"The {len(files)} file(s) shown in this window hold "
        f"{sum(len(f.extracted_text or '') for f in files):,} characters, more than one "
        f"assessment call carries, so they were assessed in full in {len(batches)} batches "
        "and the answers combined."
    )
    if split:
        message += f" Split across batches: {', '.join(split)}."
    return {"category": "completeness", "level": "info", "message": message}


def _assess_in_batches(
    batches, file_entry, prompt_args: dict, shown_files: list[_FileInWindow],
    ao_ids: list, organization_id, evidence_id: str,
) -> _WindowOutcome:
    """Assess a window too long for one call: each batch, then one combined answer.

    Each batch is a window prompt over its files (or parts of files), told
    it is one of several. The combining call reads every batch's answer and
    returns one in the window schema, citing any shown file. When the answers
    do not fit one combining call they are combined in groups first.
    """
    outcome = _WindowOutcome()
    total = len(batches)
    logger.info(
        "Window assessment in %d batches org=%s evidence=%s files=%d",
        total, organization_id, evidence_id, len(shown_files),
    )
    sizes = {f.id: len(f.extracted_text or "") for f in shown_files}
    where: dict = {}
    prompts = []
    for k, batch in enumerate(batches, start=1):
        entries = []
        for f, start, end in batch:
            where.setdefault(f.id, []).append(k)
            part = None
            if end - start < sizes[f.id]:
                part = f"characters {start + 1:,} to {end:,} of {sizes[f.id]:,}"
            entries.append(file_entry(f, start, end, part))
        label = f"batch {k} of {total} ({len(entries)} file part(s))"
        system_prompt, user_prompt = build_window_assessment_prompt(
            files=entries, batch_label=label,
            window_file_count=len(prompt_args.get("omitted_files") or []) + len(shown_files),
            **prompt_args,
        )
        prompts.append((system_prompt, user_prompt, [e["file_id"] for e in entries]))

    # Batches are assessed several at a time, each into its own outcome, and
    # folded together in batch order so totals and the prompt hash are stable.
    results = run_in_parallel(lambda p: _assess_once(p[0], p[1], ao_ids, p[2]), prompts)
    answers = []  # (first batch, last batch, answer dict)
    for k, result in enumerate(results, start=1):
        outcome.absorb(result)
        if result.error is not None:
            outcome.error = f"{result.error} (batch {k} of {total})"
            return outcome
        answers.append((k, k, _window_answer_dict(result.parsed)))

    def batches_text(fid) -> str:
        ks = where.get(fid, [])
        return "batch " + ", ".join(str(k) for k in ks) if len(ks) == 1 else "batches " + ", ".join(str(k) for k in ks)

    file_list = [
        {
            "file_id": str(f.id),
            "filename": f.filename,
            "source": f.source_label,
            "uploaded_at": f.uploaded_at.isoformat() if f.uploaded_at else "",
            "batches": batches_text(f.id),
        }
        for f in shown_files
    ]
    shown_ids = [str(f.id) for f in shown_files]
    budget = window_text_budget()
    while True:
        groups = group_to_fit([len(json.dumps(a, default=str)) for _, _, a in answers], budget)
        if len(groups) == 1 or len(groups) == len(answers):
            groups = [list(range(len(answers)))]
        combined = []
        for group in groups:
            first, last = answers[group[0]][0], answers[group[-1]][1]
            parts = [
                (f"Batch {answers[i][0]}" if answers[i][0] == answers[i][1]
                 else f"Batches {answers[i][0]} to {answers[i][1]}", answers[i][2])
                for i in group
            ]
            system_prompt, user_prompt = build_window_synthesis_prompt(
                prompt_args["control_context"], prompt_args["window_start"],
                prompt_args["window_end"], prompt_args["frequency_used"], file_list,
                prompt_args["expected_artifact_types"], prompt_args["artifact_type_coverage"],
                prompt_args["assessment_date"], parts,
            )
            _assess_once(system_prompt, user_prompt, ao_ids, shown_ids, outcome)
            if outcome.error is not None:
                outcome.error = f"{outcome.error} (combining step)"
                return outcome
            combined.append((first, last, outcome.parsed))
        if len(combined) == 1:
            outcome.parsed = combined[0][2]
            break
        answers = [(first, last, _window_answer_dict(p)) for first, last, p in combined]
    outcome.prompt_hash = hashlib.sha256("".join(outcome.hashes).encode()).hexdigest()
    return outcome


def _derive_window_status(
    parsed: ParsedWindowAssessment,
    sample_insufficient: bool,
) -> tuple[str, Optional[str], Optional[dict]]:
    """(status, unassessable_reason, coercion_finding) for a parsed verdict.

    insufficient_sample, decided before the model was asked, still wins.
    Otherwise the status is derived from the per-objective designations. Only
    when the mapped controls publish no objectives at all does the model's
    advisory status stand, and if that is off-contract too the window is
    recorded partial with a finding saying why.
    """
    if sample_insufficient:
        return "insufficient_sample", None, None
    derived, reason = derive_assessment_status(parsed.designations)
    if derived is not None:
        return derived, reason, status_coercion_finding(parsed.model_status, derived)
    if parsed.model_status is not None:
        return parsed.model_status, None, None
    return "partial", None, {
        "category": "quality",
        "level": "info",
        "message": (
            "The mapped controls publish no assessment objectives and the model "
            "returned no usable overall status, so the window is recorded as "
            "'partial' pending human review."
        ),
    }


def assess_window(
    session: Session,
    *,
    organization_id: UUID,
    evidence_id: str,
    assessment_source: str = "on_demand",
    requested_by_user_id: Optional[UUID] = None,
) -> EvidenceWindowAssessment:
    """Assess an evidence object over its current frequency-derived window.

    Sync — intended to be called from Celery workers and CLI paths.

    Raises WindowAssessmentError on hard failures (e.g. no evidence tracking).
    Soft failures (LLM unavailable, parse errors) are recorded on the
    assessment row with status="error" and the record is returned. No path
    manufactures a verdict the model did not return.
    """
    start_time = time.monotonic()

    tracking = session.execute(
        select(EvidenceTracking).where(
            EvidenceTracking.organization_id == organization_id,
            EvidenceTracking.evidence_id == evidence_id,
        )
    ).scalar_one_or_none()

    frequency_used, frequency_is_fallback = _resolve_frequency(tracking)
    window_days = STALENESS_THRESHOLDS[frequency_used]
    window_end = datetime.utcnow()
    window_start = window_end - timedelta(days=window_days)

    # Membership: asserted effective period first, upload date as fallback.
    member_rows = _select_files_for_window(
        session, organization_id, evidence_id, window_start, window_end,
    )

    # The controls this window is assessed against: the organisation's
    # in-scope controls that ask for this evidence, less deferred and not
    # applicable ones. Everything control-shaped below comes from this one
    # list, never from the catalogue's global mapping.
    control_context = assemble_control_context_sync(
        session, evidence_id, organization_id=organization_id,
    )

    # Expected artifact types (union across the assessed controls)
    expected_types = (
        _build_expected_artifact_types(
            session, evidence_id,
            control_ids=[c["scf_id"] for c in control_context.controls],
        )
        if control_context is not None else []
    )

    # Look up webhook-payload sources in one batch
    webhook_sources = _fetch_webhook_sources_for_files(
        session, [f.id for f, _rule in member_rows]
    )

    files_in_window: list[_FileInWindow] = []
    for f, rule in member_rows:
        source_label = _infer_source_label(
            filename=f.filename,
            webhook_source_by_file=webhook_sources,
            file_id=f.id,
        )
        webhook_entry = webhook_sources.get(f.id) if isinstance(webhook_sources, dict) else None
        collector_id: Optional[str] = None
        declared_artifact_types: Optional[list[str]] = None
        if isinstance(webhook_entry, dict):
            cid = webhook_entry.get("collector_id")
            if isinstance(cid, str) and cid:
                collector_id = cid
            atypes = webhook_entry.get("artifact_types")
            if isinstance(atypes, list) and atypes:
                declared_artifact_types = list(atypes)

        files_in_window.append(_FileInWindow(
            id=f.id,
            filename=f.filename,
            s3_key=f.s3_key,
            content_type=f.content_type,
            uploaded_at=f.uploaded_at,
            source_label=source_label,
            extracted_text="",
            sha256_hash=f.sha256_hash,
            collector_id=collector_id,
            declared_artifact_types=declared_artifact_types,
            effective_period_start=f.effective_period_start,
            effective_period_end=f.effective_period_end,
            membership_rule=rule,
            storage_config_id=str(f.storage_config_id) if f.storage_config_id else None,
            # Prefer the digest the platform measured over the uploader's claim
            # when both exist; either identifies identical payloads.
            content_hash=getattr(f, "computed_sha256", None) or f.sha256_hash,
        ))

    # Collapse identical payloads before touching storage, then extract the
    # whole text of every representative. Nothing is cut or left out here;
    # a window longer than one call is assessed in batches below.
    _plan_prompt_content(files_in_window)
    for f in files_in_window:
        if f.represented_by is not None:
            continue
        raw = download_evidence_bytes(
            f.s3_key,
            org_id=str(organization_id),
            storage_config_id=f.storage_config_id,
        )
        extracted_text = ""
        if raw:
            # Text only: this view never sends pictures, so none are prepared.
            extracted = extract_text_from_bytes(
                data=raw, content_type=f.content_type, filename=f.filename,
                max_length=None, with_images=False,
            )
            extracted_text = _window_text(extracted)
            f.truncated = bool(getattr(extracted, "truncated", False))
        f.extracted_text = extracted_text

    # Coverage counts every member file, shown or not.
    source_coverage, artifact_type_coverage = _compute_coverage(files_in_window, expected_types)

    # Compute window hash for cache lookup
    window_hash = _compute_window_hash(
        evidence_id, window_start, window_end, files_in_window,
        control_context_hash=control_context.context_hash if control_context is not None else None,
    )

    # Upsert skeleton record (status=processing)
    assessment = session.execute(
        select(EvidenceWindowAssessment).where(
            EvidenceWindowAssessment.organization_id == organization_id,
            EvidenceWindowAssessment.evidence_id == evidence_id,
            EvidenceWindowAssessment.window_start == window_start,
            EvidenceWindowAssessment.window_end == window_end,
        )
    ).scalar_one_or_none()

    # Cache hit? Same window_hash + terminal previous run → return it.
    if (
        assessment
        and assessment.window_hash == window_hash
        and assessment.status in ("sufficient", "partial", "insufficient", "insufficient_sample", "unassessable")
        # A verdict on a window that was cut or left files out answered for
        # part of it; windows are now read in full, so it is assessed again.
        and not _membership_was_partial(assessment.file_membership)
    ):
        logger.info(
            "Window assessment cache hit for org=%s evidence=%s hash=%s",
            organization_id, evidence_id, window_hash[:12],
        )
        return assessment

    file_membership = _membership_snapshot(files_in_window)
    prior_review_note: Optional[dict] = None
    if assessment is None:
        assessment = EvidenceWindowAssessment(
            organization_id=organization_id,
            evidence_id=evidence_id,
            window_start=window_start,
            window_end=window_end,
            frequency_used=frequency_used,
            file_ids=[str(f.id) for f in files_in_window],
            file_membership=file_membership,
            source_coverage=source_coverage,
            artifact_type_coverage=artifact_type_coverage,
            expected_artifact_types=expected_types,
            status="processing",
            assessment_source=assessment_source,
            requested_by_user_id=requested_by_user_id,
            window_hash=window_hash,
            schema_version=WINDOW_SCHEMA_VERSION,
        )

        # A new window starts unreviewed. The prior human disposition is
        # surfaced as a finding below, never copied onto this row's review
        # block — see _prior_review_reference.
        prior_review_note = _prior_review_reference(
            session, organization_id, evidence_id,
        )

        session.add(assessment)
    else:
        assessment.frequency_used = frequency_used
        assessment.file_ids = [str(f.id) for f in files_in_window]
        assessment.file_membership = file_membership
        assessment.source_coverage = source_coverage
        assessment.artifact_type_coverage = artifact_type_coverage
        assessment.expected_artifact_types = expected_types
        assessment.status = "processing"
        assessment.assessment_source = assessment_source
        assessment.requested_by_user_id = requested_by_user_id
        assessment.window_hash = window_hash
        assessment.schema_version = WINDOW_SCHEMA_VERSION
        # A re-run replaces the verdict; nothing from the previous answer may
        # linger beside the new one.
        assessment.ao_findings = []
        assessment.gap_count = 0
        assessment.cannot_assess_count = 0
        assessment.unassessable_reason = None
        assessment.file_effective_dates = []
        # The verdict those columns held is gone, so a decision recorded
        # against it must not sit on the row beside a blank. The terminal
        # write resets it again; this keeps the in-flight row honest.
        assessment.review_decision = None
        assessment.review_reason = None
        assessment.verdict_reviewed_by_user_id = None
        assessment.verdict_reviewed_at = None
    session.commit()

    # Build pre-findings: fallback frequency + insufficient sample + budget
    pre_findings: list[dict] = []

    if frequency_is_fallback:
        pre_findings.append({
            "category": "coverage",
            "level": "info",
            "message": (
                f"Evidence frequency was missing or unrecognised — fell back to "
                f"'{FALLBACK_FREQUENCY}'. Set a valid frequency via update_evidence "
                f"to tune the window correctly."
            ),
            "suggestion": f"Set frequency to one of: {', '.join(o['value'] for o in UI_OPTIONS)}",
        })

    expected_files = _EXPECTED_FILES_IN_WINDOW.get(frequency_used, 1)
    sample_insufficient = len(files_in_window) < expected_files
    if sample_insufficient:
        pre_findings.append({
            "category": "coverage",
            "level": "insufficient",
            "message": (
                f"Expected at least {expected_files} file(s) within the last "
                f"{window_days} day(s) for '{frequency_used}' frequency, "
                f"found {len(files_in_window)}."
            ),
            "suggestion": "Verify the collector is running on schedule and shipping to this evidence ID.",
        })

    budget_note = _text_budget_finding(files_in_window)
    if budget_note is not None:
        pre_findings.append(budget_note)

    # Control context was assembled above, before the artifact types
    if control_context is None:
        _finalise_error(
            session, assessment, start_time,
            "No catalog entry found for evidence ID — cannot assess without control context",
        )
        return assessment

    # No in-scope control asks for this evidence: there is nothing to assess
    # it against, and assessing it against the catalogue's mapping instead
    # is exactly what scope exists to prevent. Recorded, not modelled.
    if getattr(control_context, "scope_applied", False) and not control_context.controls:
        assessment.status = "unassessable"
        assessment.unassessable_reason = NO_CONTROLS_IN_SCOPE_REASON
        assessment.relevance_score = None
        assessment.findings = _compose_findings(
            [{
                "category": "coverage",
                "level": "info",
                "message": NO_CONTROLS_IN_SCOPE_REASON,
                "suggestion": (
                    "Bring a control that asks for this evidence into scope, or stop "
                    "tracking the evidence if nothing in scope needs it."
                ),
            }],
            prior_review_note,
            [],
        )
        assessment.summary = "Not assessed: no in-scope control asks for this evidence."
        assessment.prompt_hash = None
        assessment.prompt_version = WINDOW_PROMPT_VERSION
        assessment.control_context_hash = control_context.context_hash
        assessment.framework_version = control_context.framework_version
        assessment.model_id = None
        assessment.input_token_count = 0
        assessment.output_token_count = 0
        assessment.cost_cents = Decimal("0.0000")
        assessment.processing_time_ms = int((time.monotonic() - start_time) * 1000)
        assessment.assessed_at = datetime.utcnow()
        _write_window_terminal_verdict(session, assessment)
        return assessment

    shown_files = [
        f for f in files_in_window
        if f.represented_by is None and f.omitted_reason is None
    ]
    represented: dict[UUID, list[str]] = {}
    for f in files_in_window:
        if f.represented_by is not None:
            represented.setdefault(f.represented_by, []).append(str(f.id))

    assessment_date = datetime.utcnow().strftime("%Y-%m-%d")

    def file_entry(f: _FileInWindow, start: int = 0, end: Optional[int] = None, part: Optional[str] = None) -> dict:
        text_value = f.extracted_text or ""
        return {
            "file_id": str(f.id),
            "filename": f.filename,
            "content_type": f.content_type,
            "source": f.source_label,
            "uploaded_at": f.uploaded_at.isoformat() if f.uploaded_at else "",
            "text": text_value[start:end] if end is not None else text_value,
            "truncated": f.truncated,
            "effective_period_start": (
                f.effective_period_start.isoformat() if f.effective_period_start else None
            ),
            "effective_period_end": (
                f.effective_period_end.isoformat() if f.effective_period_end else None
            ),
            "membership_rule": f.membership_rule,
            "represents": represented.get(f.id, []),
            "part": part,
        }

    prompt_args = dict(
        control_context=control_context,
        window_start=window_start.isoformat(),
        window_end=window_end.isoformat(),
        frequency_used=frequency_used,
        expected_artifact_types=expected_types,
        source_coverage=source_coverage,
        artifact_type_coverage=artifact_type_coverage,
        assessment_date=assessment_date,
        collection=_collection_context(tracking),
        omitted_files=[
            {
                "file_id": str(f.id),
                "filename": f.filename,
                "source": f.source_label,
                "uploaded_at": f.uploaded_at.isoformat() if f.uploaded_at else "",
            }
            for f in files_in_window
            if f.omitted_reason is not None
        ],
    )
    batches = _plan_batches(shown_files, window_text_budget())
    if len(batches) > 1:
        pre_findings.append(_batches_finding(shown_files, batches))
    # The single-batch prompt is the window prompt exactly as it always was.
    system_prompt, user_prompt = build_window_assessment_prompt(
        files=[file_entry(f) for f in shown_files], **prompt_args,
    )
    prompt_hash_value = hash_prompt(system_prompt, user_prompt)

    # If no files in window, skip the LLM call — the coverage finding is
    # enough, and LLM cannot reason about an empty set.
    if not files_in_window:
        assessment.status = "insufficient_sample"
        assessment.relevance_score = Decimal("0.00")
        assessment.findings = _compose_findings(
            pre_findings or [{
                "category": "coverage",
                "level": "insufficient",
                "message": "No evidence files present within the window.",
                "suggestion": "Configure or verify the evidence collector for this evidence ID.",
            }],
            prior_review_note,
            [],
        )
        assessment.summary = "No files in window — nothing to assess."
        assessment.prompt_hash = prompt_hash_value
        assessment.prompt_version = WINDOW_PROMPT_VERSION
        assessment.control_context_hash = control_context.context_hash
        assessment.framework_version = control_context.framework_version
        assessment.model_id = None
        assessment.input_token_count = 0
        assessment.output_token_count = 0
        assessment.cost_cents = Decimal("0.0000")
        assessment.processing_time_ms = int((time.monotonic() - start_time) * 1000)
        assessment.assessed_at = datetime.utcnow()
        _write_window_terminal_verdict(session, assessment)
        return assessment

    prompted_ao_ids = [obj["ao_id"] for obj in control_context.objectives]
    shown_ids = [str(f.id) for f in shown_files]
    if len(batches) > 1:
        outcome = _assess_in_batches(
            batches, file_entry, prompt_args, shown_files, prompted_ao_ids,
            organization_id, evidence_id,
        )
    else:
        outcome = _assess_once(system_prompt, user_prompt, prompted_ao_ids, shown_ids)
    if len(batches) > 1:
        prompt_hash_value = outcome.prompt_hash or prompt_hash_value
    if outcome.error is not None:
        _finalise_error(
            session, assessment, start_time, outcome.error,
            prompt_hash=prompt_hash_value,
            control_context_hash=control_context.context_hash,
            framework_version=control_context.framework_version,
            model_id=outcome.model,
            input_tokens=outcome.input_tokens if outcome.calls else None,
            output_tokens=outcome.output_tokens if outcome.calls else None,
        )
        return assessment
    parsed = outcome.parsed
    llm = {
        "model": outcome.model,
        "input_tokens": outcome.input_tokens,
        "output_tokens": outcome.output_tokens,
    }

    status, unassessable_reason, coercion_note = _derive_window_status(parsed, sample_insufficient)

    llm_findings = list(parsed.findings)
    if coercion_note is not None:
        llm_findings.append(coercion_note)
    findings = _compose_findings(pre_findings, prior_review_note, llm_findings)

    input_tokens = llm.get("input_tokens", 0)
    output_tokens = llm.get("output_tokens", 0)
    # Price the model that ANSWERED, not the one we asked for — they differ when
    # an undated alias resolves to a dated snapshot, and they differ completely
    # when an operator has set EVIDENCE_AI_MODEL. `None` when the registry has
    # no price for it: a NULL cost reads as "unknown", a computed one reads as
    # fact.
    model_id = llm.get("model") or resolve_model(MODEL_ROLE)
    cost = model_cost_cents(model_id, input_tokens, output_tokens)

    designations = parsed.designations
    assessment.status = status
    assessment.unassessable_reason = unassessable_reason
    assessment.relevance_score = (
        Decimal(str(parsed.relevance_score)) if parsed.relevance_score is not None else None
    )
    assessment.findings = findings
    assessment.ao_findings = parsed.ao_findings
    assessment.gap_count = designations.count("gap_identified")
    assessment.cannot_assess_count = designations.count("cannot_assess")
    assessment.file_effective_dates = parsed.file_effective_dates
    assessment.summary = parsed.summary
    assessment.schema_version = WINDOW_SCHEMA_VERSION
    assessment.model_id = model_id
    assessment.prompt_hash = prompt_hash_value
    assessment.prompt_version = WINDOW_PROMPT_VERSION
    assessment.control_context_hash = control_context.context_hash
    assessment.framework_version = control_context.framework_version
    assessment.input_token_count = input_tokens
    assessment.output_token_count = output_tokens
    assessment.cost_cents = Decimal(str(cost)) if cost is not None else None
    assessment.processing_time_ms = int((time.monotonic() - start_time) * 1000)
    assessment.assessed_at = datetime.utcnow()
    _write_window_terminal_verdict(session, assessment)

    logger.info(
        "Window assessment complete org=%s evidence=%s status=%s score=%s files=%d shown=%d "
        "objectives=%d model=%s cost=%s",
        organization_id, evidence_id, assessment.status, assessment.relevance_score,
        len(files_in_window), len(shown_files), len(prompted_ao_ids), model_id,
        f"{cost:.4f}c" if cost is not None else "unknown (model not priced)",
    )
    return assessment


def _finalise_error(
    session: Session,
    assessment: EvidenceWindowAssessment,
    start_time: float,
    message: str,
    *,
    prompt_hash: Optional[str] = None,
    control_context_hash: Optional[str] = None,
    framework_version: Optional[str] = None,
    model_id: Optional[str] = None,
    input_tokens: Optional[int] = None,
    output_tokens: Optional[int] = None,
) -> None:
    assessment.status = "error"
    assessment.findings = [{
        "category": "error",
        "level": "info",
        "message": message,
    }]
    assessment.ao_findings = []
    assessment.gap_count = 0
    assessment.cannot_assess_count = 0
    assessment.unassessable_reason = None
    assessment.file_effective_dates = []
    assessment.summary = message
    assessment.schema_version = WINDOW_SCHEMA_VERSION
    assessment.processing_time_ms = int((time.monotonic() - start_time) * 1000)
    assessment.assessed_at = datetime.utcnow()
    if prompt_hash:
        assessment.prompt_hash = prompt_hash
        # The version travels with the hash: recording one without the other
        # leaves a verdict whose provenance is half-known.
        assessment.prompt_version = WINDOW_PROMPT_VERSION
    if control_context_hash:
        assessment.control_context_hash = control_context_hash
    if framework_version:
        assessment.framework_version = framework_version
    if model_id:
        # The call happened and was paid for even though its answer was
        # unusable; the row says which model answered.
        assessment.model_id = model_id
        assessment.input_token_count = input_tokens
        assessment.output_token_count = output_tokens
    # An error is a terminal outcome and goes into the history like any
    # other: a re-run that succeeds must not erase the record that this one
    # did not.
    _write_window_terminal_verdict(session, assessment)
