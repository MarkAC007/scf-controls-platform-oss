# SPDX-License-Identifier: AGPL-3.0-only
"""
Capability Themes API — KSI-aligned posture scoring endpoints.

Groups SCF controls into 11 capability themes and provides aggregated
posture scoring per theme for an organization's scoped controls.

Part of Epic #317: KSI-Aligned Platform Evolution
Issue #303: Capability Themes API endpoints with posture scoring
"""

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, and_, or_, func, case, literal_column, text
from uuid import UUID
from typing import List, Optional
import logging

from database import get_db
from models import ScopedControl
from catalog_models import (
    CapabilityTheme,
    CapabilityThemeMapping,
    SCFCatalogControl,
    SCFCatalogEvidence,
)
from auth import require_org_role, OrgMembership
from schemas import (
    CapabilityThemePosture,
    CapabilityThemeResponse,
    CapabilityThemeListResponse,
    CapabilityThemeControlItem,
    CapabilityThemeControlsResponse,
    CapabilityThemeEvidencePosture,
    CapabilityThemeEvidencePostureResponse,
    CapabilityThemeScorecardItem,
    CapabilityThemeScorecardResponse,
)
from api.features import flag_enabled
from api.ksi_scoring import (
    apply_confirmation_weight,
    band_for_axis,
    compute_ec,
    compute_eq,
    compute_eq_warning,
    compute_ic,
    compute_kps,
)
from services.accepted_evidence import accepted_files_stmt
from services.assurance_policy import get_assurance_policy
from services.evidence_integrity_service import COUNTS_TOWARD_POSTURE_SQL

logger = logging.getLogger(__name__)

router = APIRouter(tags=["capability_themes"])

# Maturity level string to numeric score mapping
MATURITY_SCORES = {"L0": 0, "L1": 1, "L2": 2, "L3": 3, "L4": 4, "L5": 5}


# Module-local extensions of the shared schemas: the theme drill-down renders
# org data, so deprecated catalog rows stay visible and carry lifecycle badge
# fields (catalog upgrade §4.4.4). Kept out of schemas.py — only this
# endpoint returns them.
class CapabilityThemeControlItemWithLifecycle(CapabilityThemeControlItem):
    catalog_status: str = "active"
    retired_in_version: Optional[str] = None
    superseded_by: Optional[str] = None


class CapabilityThemeControlsResponseWithLifecycle(CapabilityThemeControlsResponse):
    controls: List[CapabilityThemeControlItemWithLifecycle]


def _compute_posture_percentage(posture: CapabilityThemePosture, scoped: int) -> float:
    """Compute posture percentage: (monitored + implemented) / (scoped - not_applicable) * 100.

    DEPRECATED (#549 Phase 3): retained for backward compat. Prefer the multi-axis
    fields populated via _compute_axis_bundle below.
    """
    denominator = scoped - posture.not_applicable
    if denominator <= 0:
        return 0.0
    return round((posture.monitored + posture.implemented) / denominator * 100, 1)


# Issue #549, Phase 1 — multi-axis scoring wiring


# ---------------------------------------------------------------------------
# The attestation predicate (#787).
#
# An AI relevance verdict is, at best, a management review control — the control
# type auditors scrutinise hardest, and the one that requires evidence that a
# named human investigated and dispositioned each exception. A score with no
# human disposition behind it does not meet that bar.
#
# When an organisation sets `require_evidence_attestation`, an unattested
# verdict stops contributing to the evidence-quality axis. It is important that
# it *degrades* rather than *disappears*: the evidence still exists, the control
# still has it, and dropping the row would swap one wrong number
# (unearned quality) for another (missing coverage). So an unattested verdict
# reads as `unassessed` and carries no relevance score — which is exactly what
# it is: evidence nobody has yet said anything about.
#
# Each fragment below is the pair of expressions for one tier, in the two
# states. The `attested_only=False` strings are byte-for-byte what shipped
# before this change; `test_attestation_gate.py` pins that with a hash, because
# "this refactor is a no-op for everyone who has not opted in" is a promise that
# has to be checkable rather than asserted.
# ---------------------------------------------------------------------------

#: Per-file tier: the human disposition lives on `evidence_files.review_status`.
_FILE_STATUS_OPEN = "COALESCE(ea.status, 'unassessed') AS assessment_status"
_FILE_STATUS_ATTESTED = (
    "CASE WHEN ef.review_status = 'approved' "
    "THEN COALESCE(ea.status, 'unassessed') ELSE 'unassessed' END AS assessment_status"
)
# The un-gated form carries no explicit alias because the column it selects is
# already called `relevance_score` — and because keeping it means the shipped
# SQL string is byte-identical, not merely equivalent.
_FILE_SCORE_OPEN = "ea.relevance_score"
_FILE_SCORE_ATTESTED = (
    "CASE WHEN ef.review_status = 'approved' THEN ea.relevance_score END"
    " AS relevance_score"
)

#: Has a human confirmed or overridden this AI verdict (#881 WS3)? Read
#: straight off the denormalized column on `evidence_assessments`, so this
#: costs no join — the frozen version rows are not touched here.
#:
#: There is no attested variant, and that is not an omission. Under the
#: attestation gate an unapproved file's status is already degraded to
#: 'unassessed', which drops it out of every bucket this flag qualifies, so a
#: gated copy of the predicate would be unreachable code pretending to be a
#: control. The two mechanisms compose in sequence: the gate decides whether a
#: verdict counts at all, then confirmation decides how much it is worth.
_FILE_CONFIRMED = "(ea.review_decision IS NOT NULL) AS assessment_confirmed"

#: Window tier: has a human confirmed or overridden the window's AI verdict?
#: Read off the denormalized column on `evidence_window_assessments`. This is
#: the verdict-confirmation block, not `review_status` (the acceptance verb
#: the attestation gate reads): the gate decides whether a verdict counts at
#: all, then confirmation decides how much it is worth. Both tiers use the
#: same weight, so "reviewed" means one thing across the whole EQ axis.
_WINDOW_CONFIRMED = "(ewa.review_decision IS NOT NULL) AS window_confirmed"

#: The mixed tier carries whichever confirmation applies to the row that
#: supplied the status: the window's where a window exists, the file's
#: underneath it where one does not.
_MIXED_CONFIRMED = (
    "COALESCE(ws.window_confirmed, ea.review_decision IS NOT NULL) AS assessment_confirmed"
)

#: Composite tier: a composite is a projection of windows, so it is confirmed
#: only when every window it folded in carries a decision. The
#: `jsonb_array_length(...) > 0` guard keeps a composite with no provenance
#: from reading as fully confirmed (NOT EXISTS over an empty set is true).
_COMPOSITE_CONFIRMED = """(
                  jsonb_array_length(cac.included_window_ids) > 0
                  AND NOT EXISTS (
                      SELECT 1
                      FROM jsonb_array_elements_text(cac.included_window_ids) AS w(id)
                      LEFT JOIN evidence_window_assessments ewa3
                             ON ewa3.id = w.id::uuid
                      WHERE ewa3.id IS NULL
                         OR ewa3.review_decision IS NULL
                  )
              ) AS assessment_confirmed"""

#: Window tier: the disposition lives on `evidence_window_assessments`.
#: Note this yields 'unassessed' rather than NULL, so `has_window` stays true
#: and the row remains evidence-level. An unattested window must not silently
#: fall back to the per-file verdict underneath it — that would route around
#: the gate rather than apply it.
_WINDOW_STATUS_OPEN = "ewa.status AS window_status"
_WINDOW_STATUS_ATTESTED = (
    "CASE WHEN ewa.review_status = 'approved' THEN ewa.status "
    "ELSE 'unassessed' END AS window_status"
)
_WINDOW_SCORE_OPEN = "ewa.relevance_score AS window_relevance"
_WINDOW_SCORE_ATTESTED = (
    "CASE WHEN ewa.review_status = 'approved' THEN ewa.relevance_score END"
    " AS window_relevance"
)

#: The mixed tier — a window verdict where one exists, the per-file verdict
#: underneath it where one does not. Both halves need gating, or an unattested
#: file becomes the answer for evidence that simply has no window yet.
_MIXED_STATUS_OPEN = (
    "COALESCE(ws.window_status, ea.status, 'unassessed') AS assessment_status"
)
_MIXED_STATUS_ATTESTED = (
    "COALESCE(ws.window_status, CASE WHEN ef.review_status = 'approved' "
    "THEN ea.status END, 'unassessed') AS assessment_status"
)
_MIXED_SCORE_OPEN = (
    "COALESCE(ws.window_relevance, ea.relevance_score) AS relevance_score"
)
_MIXED_SCORE_ATTESTED = (
    "COALESCE(ws.window_relevance, CASE WHEN ef.review_status = 'approved' "
    "THEN ea.relevance_score END) AS relevance_score"
)

#: Composite tier: a composite is a projection of windows, so it cannot be more
#: attested than the windows it folded in. Every id in `included_window_ids`
#: must resolve to an approved window.
#:
#: The `jsonb_array_length(...) > 0` guard is not decoration: `NOT EXISTS` over
#: an empty set is vacuously true, so without it a composite with no provenance
#: at all would be the *easiest* row in the system to attest.
_COMPOSITE_ATTESTED_PREDICATE = """
              AND jsonb_array_length(cac.included_window_ids) > 0
              AND NOT EXISTS (
                  SELECT 1
                  FROM jsonb_array_elements_text(cac.included_window_ids) AS w(id)
                  LEFT JOIN evidence_window_assessments ewa2
                         ON ewa2.id = w.id::uuid
                  WHERE ewa2.id IS NULL
                     OR ewa2.review_status <> 'approved'
              )"""


def _build_per_file_sql(attested_only: bool = False) -> "text":
    """Legacy per-file EQ metrics, optionally gated on human attestation."""
    status = _FILE_STATUS_ATTESTED if attested_only else _FILE_STATUS_OPEN
    score = _FILE_SCORE_ATTESTED if attested_only else _FILE_SCORE_OPEN
    confirmed = _FILE_CONFIRMED
    # Verified false positive. The template is a module-level literal and every
    # interpolated fragment is a constant: one of the module-private ones above,
    # selected by a boolean, or COUNTS_TOWARD_POSTURE_SQL from
    # services/evidence_integrity_service.py, which is always the same. No
    # string crosses this function's boundary --
    # `test_metrics_builders_take_no_string_parameters` enforces that -- so
    # there is no path by which caller input reaches the statement. The only
    # value that varies at runtime, :org_id, stays a bind parameter.
    # (The suppression must sit on the line immediately above the call --
    # semgrep does not look further back than one line.)
    # nosemgrep: python.sqlalchemy.security.audit.avoid-sqlalchemy-text.avoid-sqlalchemy-text
    return text(f"""
    WITH evidence_control_map AS (
        SELECT
            ce.evidence_id,
            jsonb_array_elements_text(ce.control_mappings) AS scf_id
        FROM scf_catalog_evidence ce
        WHERE ce.status = 'active'
          AND jsonb_array_length(COALESCE(ce.control_mappings, '[]'::jsonb)) > 0
    ),
    -- Evidence counts toward a theme only through controls the organisation
    -- has in scope: the coverage axis divides by the scoped controls, so a
    -- control outside scope must not add to the numerator.
    evidence_theme_map AS (
        SELECT DISTINCT
            ecm.evidence_id,
            ecm.scf_id,
            ct.theme_code
        FROM evidence_control_map ecm
        JOIN scf_catalog_controls c ON ecm.scf_id = c.scf_id AND c.status = 'active'
        JOIN scoped_controls sc ON sc.scf_id = ecm.scf_id
            AND sc.organization_id = :org_id AND sc.selected = true
        JOIN capability_theme_mappings ctm ON ecm.scf_id = ctm.scf_id
        JOIN capability_themes ct ON ctm.theme_id = ct.id
    ),
    org_evidence AS (
        SELECT
            ef.evidence_id,
            ef.id AS file_id,
            {status},
            {score},
            {confirmed}
        FROM evidence_files ef
        LEFT JOIN evidence_assessments ea ON ea.evidence_file_id = ef.id
        WHERE ef.organization_id = :org_id
          AND ef.is_deleted = false
          AND {COUNTS_TOWARD_POSTURE_SQL}
    )
    SELECT
        etm.theme_code,
        COUNT(DISTINCT etm.scf_id) FILTER (WHERE oe.file_id IS NOT NULL) AS controls_with_evidence,
        COUNT(DISTINCT oe.file_id) AS total_evidence_files,
        COUNT(DISTINCT oe.file_id) FILTER (WHERE oe.assessment_status = 'sufficient') AS sufficient_count,
        COUNT(DISTINCT oe.file_id) FILTER (WHERE oe.assessment_status = 'partial') AS partial_count,
        COUNT(DISTINCT oe.file_id) FILTER (WHERE oe.assessment_status = 'insufficient') AS insufficient_count,
        0 AS insufficient_sample_count,
        COUNT(DISTINCT oe.file_id) FILTER (WHERE oe.assessment_status = 'sufficient' AND oe.assessment_confirmed) AS sufficient_confirmed_count,
        COUNT(DISTINCT oe.file_id) FILTER (WHERE oe.assessment_status = 'partial' AND oe.assessment_confirmed) AS partial_confirmed_count,
        COUNT(DISTINCT oe.file_id) FILTER (WHERE oe.assessment_status = 'insufficient' AND oe.assessment_confirmed) AS insufficient_confirmed_count,
        COUNT(DISTINCT oe.file_id) FILTER (WHERE oe.assessment_status = 'unassessable') AS unassessable_count,
        COUNT(DISTINCT oe.file_id) FILTER (WHERE oe.assessment_status IN ('pending', 'processing')) AS pending_count,
        COUNT(DISTINCT oe.file_id) FILTER (WHERE oe.assessment_status = 'unassessed') AS unassessed_count,
        AVG(oe.relevance_score) FILTER (WHERE oe.relevance_score IS NOT NULL) AS avg_relevance_score
    FROM evidence_theme_map etm
    LEFT JOIN org_evidence oe ON etm.evidence_id = oe.evidence_id
    GROUP BY etm.theme_code
""")


_EVIDENCE_METRICS_SQL = _build_per_file_sql()
_EVIDENCE_METRICS_SQL_ATTESTED = _build_per_file_sql(attested_only=True)


# ---------------------------------------------------------------------------
# Window-aware variant (M1a).
#
# When ENABLE_WINDOW_ASSESSMENT_KSI=true, the EQ axis prefers the evidence-
# level status from evidence_window_assessments over the file-level status
# from evidence_assessments. Falls back to per-file status for evidence IDs
# that have no window assessment yet.
#
# Counts are now evidence-level when a window exists, else file-level — so
# the sufficient/partial/insufficient/insufficient_sample buckets describe
# what the user sees in the new windowed UX.
# ---------------------------------------------------------------------------

def _build_window_aware_sql(attested_only: bool = False) -> "text":
    """Window-preferring EQ metrics, optionally gated on human attestation."""
    wstatus = _WINDOW_STATUS_ATTESTED if attested_only else _WINDOW_STATUS_OPEN
    wscore = _WINDOW_SCORE_ATTESTED if attested_only else _WINDOW_SCORE_OPEN
    status = _MIXED_STATUS_ATTESTED if attested_only else _MIXED_STATUS_OPEN
    score = _MIXED_SCORE_ATTESTED if attested_only else _MIXED_SCORE_OPEN
    wconfirmed = _WINDOW_CONFIRMED
    confirmed = _MIXED_CONFIRMED
    # Verified false positive. The template is a module-level literal and every
    # interpolated fragment is a constant: one of the module-private ones above,
    # selected by a boolean, or COUNTS_TOWARD_POSTURE_SQL from
    # services/evidence_integrity_service.py, which is always the same. No
    # string crosses this function's boundary --
    # `test_metrics_builders_take_no_string_parameters` enforces that -- so
    # there is no path by which caller input reaches the statement. The only
    # value that varies at runtime, :org_id, stays a bind parameter.
    # (The suppression must sit on the line immediately above the call --
    # semgrep does not look further back than one line.)
    # nosemgrep: python.sqlalchemy.security.audit.avoid-sqlalchemy-text.avoid-sqlalchemy-text
    return text(f"""
    WITH evidence_control_map AS (
        SELECT
            ce.evidence_id,
            jsonb_array_elements_text(ce.control_mappings) AS scf_id
        FROM scf_catalog_evidence ce
        WHERE ce.status = 'active'
          AND jsonb_array_length(COALESCE(ce.control_mappings, '[]'::jsonb)) > 0
    ),
    evidence_theme_map AS (
        SELECT DISTINCT
            ecm.evidence_id,
            ecm.scf_id,
            ct.theme_code
        FROM evidence_control_map ecm
        JOIN scf_catalog_controls c ON ecm.scf_id = c.scf_id AND c.status = 'active'
        JOIN scoped_controls sc ON sc.scf_id = ecm.scf_id
            AND sc.organization_id = :org_id AND sc.selected = true
        JOIN capability_theme_mappings ctm ON ecm.scf_id = ctm.scf_id
        JOIN capability_themes ct ON ctm.theme_id = ct.id
    ),
    window_status AS (
        SELECT DISTINCT ON (ewa.evidence_id)
            ewa.evidence_id,
            {wstatus},
            {wscore},
            {wconfirmed}
        FROM evidence_window_assessments ewa
        WHERE ewa.organization_id = :org_id
          AND ewa.status NOT IN ('pending', 'processing', 'error')
        ORDER BY ewa.evidence_id, ewa.assessed_at DESC NULLS LAST
    ),
    org_evidence AS (
        SELECT
            ef.evidence_id,
            ef.id AS file_id,
            -- Prefer window_status; fall back to per-file assessment
            {status},
            {score},
            {confirmed},
            ws.window_status IS NOT NULL AS has_window
        FROM evidence_files ef
        LEFT JOIN evidence_assessments ea ON ea.evidence_file_id = ef.id
        LEFT JOIN window_status ws ON ws.evidence_id = ef.evidence_id
        WHERE ef.organization_id = :org_id
          AND ef.is_deleted = false
          AND {COUNTS_TOWARD_POSTURE_SQL}
    ),
    -- For evidence IDs with a window assessment, collapse to one row per evidence.
    -- For evidence without a window, keep per-file rows (legacy behavior).
    evidence_level AS (
        SELECT DISTINCT ON (oe.evidence_id)
            oe.evidence_id,
            NULL::uuid AS file_id,
            oe.assessment_status,
            oe.relevance_score,
            oe.assessment_confirmed
        FROM org_evidence oe
        WHERE oe.has_window = true
    ),
    file_level AS (
        SELECT
            oe.evidence_id,
            oe.file_id,
            oe.assessment_status,
            oe.relevance_score,
            oe.assessment_confirmed
        FROM org_evidence oe
        WHERE oe.has_window = false
    ),
    unified AS (
        SELECT evidence_id, file_id, assessment_status, relevance_score, assessment_confirmed FROM evidence_level
        UNION ALL
        SELECT evidence_id, file_id, assessment_status, relevance_score, assessment_confirmed FROM file_level
    )
    SELECT
        etm.theme_code,
        COUNT(DISTINCT etm.scf_id) FILTER (WHERE u.evidence_id IS NOT NULL) AS controls_with_evidence,
        COUNT(*) FILTER (WHERE u.evidence_id IS NOT NULL) AS total_evidence_files,
        COUNT(*) FILTER (WHERE u.assessment_status = 'sufficient') AS sufficient_count,
        COUNT(*) FILTER (WHERE u.assessment_status = 'partial') AS partial_count,
        COUNT(*) FILTER (WHERE u.assessment_status = 'insufficient') AS insufficient_count,
        COUNT(*) FILTER (WHERE u.assessment_status = 'insufficient_sample') AS insufficient_sample_count,
        COUNT(*) FILTER (WHERE u.assessment_status = 'sufficient' AND u.assessment_confirmed) AS sufficient_confirmed_count,
        COUNT(*) FILTER (WHERE u.assessment_status = 'partial' AND u.assessment_confirmed) AS partial_confirmed_count,
        COUNT(*) FILTER (WHERE u.assessment_status = 'insufficient' AND u.assessment_confirmed) AS insufficient_confirmed_count,
        COUNT(*) FILTER (WHERE u.assessment_status = 'unassessable') AS unassessable_count,
        COUNT(*) FILTER (WHERE u.assessment_status IN ('pending', 'processing')) AS pending_count,
        COUNT(*) FILTER (WHERE u.assessment_status = 'unassessed') AS unassessed_count,
        AVG(u.relevance_score) FILTER (WHERE u.relevance_score IS NOT NULL) AS avg_relevance_score
    FROM evidence_theme_map etm
    LEFT JOIN unified u ON etm.evidence_id = u.evidence_id
    GROUP BY etm.theme_code
""")


_EVIDENCE_METRICS_WINDOW_AWARE_SQL = _build_window_aware_sql()
_EVIDENCE_METRICS_WINDOW_AWARE_SQL_ATTESTED = _build_window_aware_sql(attested_only=True)


# ---------------------------------------------------------------------------
# Composite-aware variant (M3 PR 3, #575).
#
# When ENABLE_COMPOSITE_KSI=true, the EQ axis prefers the per-control rollup
# from control_assessment_composites over both window-level and per-file
# statuses. Precedence: composite > window > per-file. If a composite row
# exists but is in a non-terminal state (pending/no_evidence), the row is
# ignored and the next tier (window if ENABLE_WINDOW_ASSESSMENT_KSI=true,
# else per-file) takes over. The two flags are independent.
#
# Implementation note: at the theme level, the composite "row" describes a
# control, not a file. We collapse to one synthetic evidence-row per scf_id
# whose composite is terminal, mapping composite_status → assessment_status
# 1:1 (sufficient/partial/insufficient/insufficient_sample carry across
# verbatim). composite_score (0-100) is mapped onto the avg_relevance_score
# bucket so existing EQ aggregation downstream sees a comparable signal in
# the same response shape (evidence_quality, evidence_quality_band,
# evidence_quality_warning).
# ---------------------------------------------------------------------------

# Composite states that are usable as an authoritative source for the EQ axis.
# 'pending' and 'no_evidence' fall back per ISC-19. 'error' is not a composite
# status (composites coalesce errors into 'partial' per ISC-4) so it is not
# enumerated here.
_COMPOSITE_TERMINAL_STATUSES = (
    "sufficient",
    "partial",
    "insufficient",
    "insufficient_sample",
)


def _build_composite_aware_sql(
    window_enabled: bool, attested_only: bool = False
) -> "text":
    """Construct the composite-aware metrics SQL.

    Precedence resolved per scf_id:
      1. control_assessment_composites row in a terminal status →
         synthesise one evidence-level entry per scf_id.
      2. else, if ``window_enabled``, use the window-aware fallback (per-
         evidence window status, falling back to per-file).
      3. else, per-file legacy assessment (the path used when both flags are
         off — included only for completeness; this branch is never taken
         from the dispatcher because composite-aware SQL is only selected
         when ENABLE_COMPOSITE_KSI=true).

    Both fallbacks are scoped to evidence rows whose scf_id is NOT covered
    by a composite — this prevents double-counting the same control.
    """
    # The window-aware fallback re-uses the same evidence-level union
    # logic from _EVIDENCE_METRICS_WINDOW_AWARE_SQL; the per-file fallback
    # mirrors the legacy SQL. We keep them as distinct CTE bodies rather
    # than parameterising at runtime — clearer to read, and the planner
    # is happier with stable SQL strings.
    wstatus = _WINDOW_STATUS_ATTESTED if attested_only else _WINDOW_STATUS_OPEN
    wscore = _WINDOW_SCORE_ATTESTED if attested_only else _WINDOW_SCORE_OPEN
    mixed_status = _MIXED_STATUS_ATTESTED if attested_only else _MIXED_STATUS_OPEN
    mixed_score = _MIXED_SCORE_ATTESTED if attested_only else _MIXED_SCORE_OPEN
    file_status = _FILE_STATUS_ATTESTED if attested_only else _FILE_STATUS_OPEN
    file_score = _FILE_SCORE_ATTESTED if attested_only else _FILE_SCORE_OPEN
    composite_gate = _COMPOSITE_ATTESTED_PREDICATE if attested_only else ""
    composite_confirmed = _COMPOSITE_CONFIRMED
    wconfirmed = _WINDOW_CONFIRMED
    mixed_confirmed = _MIXED_CONFIRMED
    file_confirmed = _FILE_CONFIRMED

    if window_enabled:
        fallback_cte = f"""
        window_status AS (
            SELECT DISTINCT ON (ewa.evidence_id)
                ewa.evidence_id,
                {wstatus},
                {wscore},
                {wconfirmed}
            FROM evidence_window_assessments ewa
            WHERE ewa.organization_id = :org_id
              AND ewa.status NOT IN ('pending', 'processing', 'error')
            ORDER BY ewa.evidence_id, ewa.assessed_at DESC NULLS LAST
        ),
        org_evidence AS (
            SELECT
                ef.evidence_id,
                ef.id AS file_id,
                {mixed_status},
                {mixed_score},
                {mixed_confirmed},
                ws.window_status IS NOT NULL AS has_window
            FROM evidence_files ef
            LEFT JOIN evidence_assessments ea ON ea.evidence_file_id = ef.id
            LEFT JOIN window_status ws ON ws.evidence_id = ef.evidence_id
            WHERE ef.organization_id = :org_id
              AND ef.is_deleted = false
              AND {COUNTS_TOWARD_POSTURE_SQL}
        ),
        evidence_level AS (
            SELECT DISTINCT ON (oe.evidence_id)
                oe.evidence_id,
                NULL::uuid AS file_id,
                oe.assessment_status,
                oe.relevance_score,
                oe.assessment_confirmed
            FROM org_evidence oe
            WHERE oe.has_window = true
        ),
        file_level AS (
            SELECT
                oe.evidence_id,
                oe.file_id,
                oe.assessment_status,
                oe.relevance_score,
                oe.assessment_confirmed
            FROM org_evidence oe
            WHERE oe.has_window = false
        ),
        fallback_unified AS (
            SELECT evidence_id, file_id, assessment_status, relevance_score, assessment_confirmed FROM evidence_level
            UNION ALL
            SELECT evidence_id, file_id, assessment_status, relevance_score, assessment_confirmed FROM file_level
        )
        """
    else:
        fallback_cte = f"""
        org_evidence AS (
            SELECT
                ef.evidence_id,
                ef.id AS file_id,
                {file_status},
                {file_score},
                {file_confirmed}
            FROM evidence_files ef
            LEFT JOIN evidence_assessments ea ON ea.evidence_file_id = ef.id
            WHERE ef.organization_id = :org_id
              AND ef.is_deleted = false
              AND {COUNTS_TOWARD_POSTURE_SQL}
        ),
        fallback_unified AS (
            SELECT evidence_id, file_id, assessment_status, relevance_score, assessment_confirmed
            FROM org_evidence
        )
        """

    return text(f"""
        WITH evidence_control_map AS (
            SELECT
                ce.evidence_id,
                jsonb_array_elements_text(ce.control_mappings) AS scf_id
            FROM scf_catalog_evidence ce
            WHERE ce.status = 'active'
              AND jsonb_array_length(COALESCE(ce.control_mappings, '[]'::jsonb)) > 0
        ),
        evidence_theme_map AS (
            SELECT DISTINCT
                ecm.evidence_id,
                ecm.scf_id,
                ct.theme_code
            FROM evidence_control_map ecm
            JOIN scf_catalog_controls c ON ecm.scf_id = c.scf_id AND c.status = 'active'
            JOIN scoped_controls sc ON sc.scf_id = ecm.scf_id
                AND sc.organization_id = :org_id AND sc.selected = true
            JOIN capability_theme_mappings ctm ON ecm.scf_id = ctm.scf_id
            JOIN capability_themes ct ON ctm.theme_id = ct.id
        ),
        -- Composite tier: one row per scf_id with a terminal composite. The
        -- control must still have a file that counts: a composite outlives its
        -- files, and one that failed its integrity check is not evidence.
        composite_status AS (
            SELECT
                cac.scf_id,
                cac.composite_status AS assessment_status,
                cac.composite_score AS relevance_score,
                {composite_confirmed}
            FROM control_assessment_composites cac
            WHERE cac.organization_id = :org_id
              AND cac.composite_status IN (
                  'sufficient', 'partial', 'insufficient', 'insufficient_sample'
              ){composite_gate}
              AND cac.scf_id IN (
                  SELECT ecm.scf_id
                  FROM evidence_control_map ecm
                  JOIN evidence_files ef ON ef.evidence_id = ecm.evidence_id
                  WHERE ef.organization_id = :org_id
                    AND ef.is_deleted = false
                    AND {COUNTS_TOWARD_POSTURE_SQL}
              )
        ),
        -- Per-theme aggregation from composites: count distinct controls per
        -- bucket. Each composite row contributes once per theme it maps to.
        composite_theme AS (
            SELECT
                ct.theme_code,
                cs.scf_id,
                cs.assessment_status,
                cs.relevance_score,
                cs.assessment_confirmed
            FROM composite_status cs
            JOIN scf_catalog_controls c ON c.scf_id = cs.scf_id AND c.status = 'active'
            JOIN scoped_controls sc ON sc.scf_id = cs.scf_id
                AND sc.organization_id = :org_id AND sc.selected = true
            JOIN capability_theme_mappings ctm ON ctm.scf_id = cs.scf_id
            JOIN capability_themes ct ON ct.id = ctm.theme_id
        ),
        {fallback_cte},
        -- Fallback tier: only consider evidence whose scf_ids are NOT yet
        -- covered by a composite (prevents double-counting a control once
        -- via composite and once via per-evidence/per-file).
        fallback_theme AS (
            SELECT
                etm.theme_code,
                etm.scf_id,
                -- From the organisation's side of the LEFT JOIN, so it is
                -- NULL when nothing was uploaded. The catalogue's own
                -- evidence id is never NULL: reading that one counted every
                -- control with a catalogue evidence item as covered.
                fu.evidence_id,
                fu.file_id,
                fu.assessment_status,
                fu.relevance_score,
                fu.assessment_confirmed
            FROM evidence_theme_map etm
            LEFT JOIN fallback_unified fu ON etm.evidence_id = fu.evidence_id
            WHERE NOT EXISTS (
                SELECT 1 FROM composite_status cs WHERE cs.scf_id = etm.scf_id
            )
        )
        SELECT
            theme_code,
            -- controls_with_evidence: distinct scf_ids contributing to this theme
            -- (whether via a composite or via a fallback evidence-row).
            COUNT(DISTINCT scf_id) FILTER (WHERE has_signal) AS controls_with_evidence,
            -- total_evidence_files: a "file-equivalent" count. Composites count
            -- as one synthetic file per control; fallback rows count their
            -- evidence/file rows verbatim. Keeps the EQ formula stable.
            COUNT(*) FILTER (WHERE has_signal) AS total_evidence_files,
            COUNT(*) FILTER (WHERE assessment_status = 'sufficient') AS sufficient_count,
            COUNT(*) FILTER (WHERE assessment_status = 'partial') AS partial_count,
            COUNT(*) FILTER (WHERE assessment_status = 'insufficient') AS insufficient_count,
            COUNT(*) FILTER (WHERE assessment_status = 'insufficient_sample') AS insufficient_sample_count,
            COUNT(*) FILTER (WHERE assessment_status = 'sufficient' AND assessment_confirmed) AS sufficient_confirmed_count,
            COUNT(*) FILTER (WHERE assessment_status = 'partial' AND assessment_confirmed) AS partial_confirmed_count,
            COUNT(*) FILTER (WHERE assessment_status = 'insufficient' AND assessment_confirmed) AS insufficient_confirmed_count,
            COUNT(*) FILTER (WHERE assessment_status = 'unassessable') AS unassessable_count,
            COUNT(*) FILTER (WHERE assessment_status IN ('pending', 'processing')) AS pending_count,
            COUNT(*) FILTER (WHERE assessment_status = 'unassessed') AS unassessed_count,
            AVG(relevance_score) FILTER (WHERE relevance_score IS NOT NULL) AS avg_relevance_score
        FROM (
            SELECT
                theme_code,
                scf_id,
                assessment_status,
                relevance_score,
                assessment_confirmed,
                true AS has_signal
            FROM composite_theme
            UNION ALL
            SELECT
                theme_code,
                scf_id,
                assessment_status,
                relevance_score,
                assessment_confirmed,
                (evidence_id IS NOT NULL) AS has_signal
            FROM fallback_theme
        ) merged
        GROUP BY theme_code
    """)


_EVIDENCE_METRICS_COMPOSITE_AWARE_SQL = _build_composite_aware_sql(window_enabled=False)
_EVIDENCE_METRICS_COMPOSITE_AWARE_WINDOW_SQL = _build_composite_aware_sql(window_enabled=True)
_EVIDENCE_METRICS_COMPOSITE_AWARE_SQL_ATTESTED = _build_composite_aware_sql(
    window_enabled=False, attested_only=True
)
_EVIDENCE_METRICS_COMPOSITE_AWARE_WINDOW_SQL_ATTESTED = _build_composite_aware_sql(
    window_enabled=True, attested_only=True
)


def _window_ksi_enabled() -> bool:
    """Feature flag: prefer windowed assessment in KSI SQL when true."""
    return flag_enabled("ENABLE_WINDOW_ASSESSMENT_KSI")


def _composite_ksi_enabled() -> bool:
    """Feature flag: prefer ControlAssessmentComposite rollup in KSI SQL when true.

    Independent of ENABLE_WINDOW_ASSESSMENT_KSI — composite is the top tier
    when on; window/per-file is the fallback chain. Default ``false`` so
    merging M3 PR 3 produces no user-visible change. See M3 spec ISC-18..19.
    """
    return flag_enabled("ENABLE_COMPOSITE_KSI")


def _select_evidence_metrics_sql(
    composite_enabled: bool, window_enabled: bool, attested_only: bool
) -> "text":
    """Pick the evidence-metrics SQL for a (tier, attestation) combination.

    Split out from _fetch_evidence_metrics_per_theme so the tier-selection
    matrix can be asserted without a database — the eight variants differ
    only in which columns they gate, and a mis-wired pair would otherwise
    only show up as a silently wrong KSI in production.

    Tier selection (M3 spec §5):
      * ENABLE_COMPOSITE_KSI=true → composite-aware SQL (composite > window
        if ENABLE_WINDOW_ASSESSMENT_KSI=true, else composite > per-file).
      * else if ENABLE_WINDOW_ASSESSMENT_KSI=true → window-aware SQL.
      * else → legacy per-file SQL (default; identical to pre-M1a behaviour).

    attested_only comes from the org's assurance policy, not the
    environment: it is a per-customer assurance choice, not a rollout flag.
    """
    if composite_enabled:
        if window_enabled:
            return (
                _EVIDENCE_METRICS_COMPOSITE_AWARE_WINDOW_SQL_ATTESTED
                if attested_only
                else _EVIDENCE_METRICS_COMPOSITE_AWARE_WINDOW_SQL
            )
        return (
            _EVIDENCE_METRICS_COMPOSITE_AWARE_SQL_ATTESTED
            if attested_only
            else _EVIDENCE_METRICS_COMPOSITE_AWARE_SQL
        )
    if window_enabled:
        return (
            _EVIDENCE_METRICS_WINDOW_AWARE_SQL_ATTESTED
            if attested_only
            else _EVIDENCE_METRICS_WINDOW_AWARE_SQL
        )
    return _EVIDENCE_METRICS_SQL_ATTESTED if attested_only else _EVIDENCE_METRICS_SQL


async def _fetch_evidence_metrics_per_theme(db: AsyncSession, org_id: UUID) -> dict:
    """Return {theme_code: row} of evidence aggregates for an org.

    Single source of truth for the evidence-posture SQL; used by both the
    legacy /evidence-posture endpoint and the new multi-axis wiring.

    When the org has opted into require_evidence_attestation, an AI verdict
    on a file no human has approved is read as 'unassessed' rather than
    dropped: the file still counts toward coverage, it just stops lending
    the quality axis a signal nobody signed for.
    """
    policy = await get_assurance_policy(db, org_id)
    sql = _select_evidence_metrics_sql(
        composite_enabled=_composite_ksi_enabled(),
        window_enabled=_window_ksi_enabled(),
        attested_only=policy.require_evidence_attestation,
    )
    result = await db.execute(sql, {"org_id": str(org_id)})
    return {row.theme_code: row for row in result.all()}


def _build_accepted_files_query(org_id: UUID):
    """Per theme: files a person accepted, and those their own uploader accepted.

    Two plain counts for the place the quality band would take (#1481). They
    feed no axis, band or score. The files are the ones that count toward
    coverage: accepted (``services.accepted_evidence``, which leaves out the
    deleted and those that failed on integrity) and mapped to an active control
    the organisation has in scope.
    """
    accepted = accepted_files_stmt(org_id).subquery("accepted_file")
    return (
        select(
            CapabilityTheme.theme_code,
            func.count(func.distinct(accepted.c.id)).label("accepted_files"),
            func.count(func.distinct(accepted.c.id)).filter(accepted.c.by_uploader).label(
                "accepted_by_uploader"
            ),
        )
        .select_from(accepted)
        .join(
            SCFCatalogEvidence,
            and_(
                SCFCatalogEvidence.evidence_id == accepted.c.evidence_id,
                SCFCatalogEvidence.status == "active",
            ),
        )
        .join(
            ScopedControl,
            and_(
                SCFCatalogEvidence.control_mappings.has_key(ScopedControl.scf_id),
                ScopedControl.organization_id == org_id,
                ScopedControl.selected.is_(True),
            ),
        )
        .join(
            SCFCatalogControl,
            and_(
                SCFCatalogControl.scf_id == ScopedControl.scf_id,
                SCFCatalogControl.status == "active",
            ),
        )
        .join(CapabilityThemeMapping, CapabilityThemeMapping.scf_id == ScopedControl.scf_id)
        .join(CapabilityTheme, CapabilityTheme.id == CapabilityThemeMapping.theme_id)
        .group_by(CapabilityTheme.theme_code)
    )


def _compute_axis_bundle(
    posture: CapabilityThemePosture,
    scoped: int,
    maturity_score: Optional[float],
    evidence_row,
) -> dict:
    """Compute IC, M-band, EC, EQ (+warning), and KPS for one theme.

    Returns a dict with the nine axis-related fields ready to splat into
    CapabilityThemeResponse / CapabilityThemeScorecardItem.
    """
    ic = compute_ic(
        monitored=posture.monitored,
        implemented=posture.implemented,
        ready_for_review=posture.ready_for_review,
        in_progress=posture.in_progress,
        scoped=scoped,
        not_applicable=posture.not_applicable,
    )

    if evidence_row is not None:
        controls_with_evidence = evidence_row.controls_with_evidence or 0
        total_files = evidence_row.total_evidence_files or 0
        sufficient = evidence_row.sufficient_count or 0
        partial = evidence_row.partial_count or 0
        insufficient = evidence_row.insufficient_count or 0
        # M1a: insufficient_sample is new — emitted only by window-aware SQL.
        insufficient_sample = getattr(evidence_row, "insufficient_sample_count", 0) or 0
        unassessed = evidence_row.unassessed_count or 0
        unassessable = getattr(evidence_row, "unassessable_count", 0) or 0
        # #881 WS3 — how much of each bucket a human has stood behind. None,
        # not zero, when the SQL variant does not model confirmation: see
        # apply_confirmation_weight for why the difference is load-bearing.
        sufficient_confirmed = getattr(evidence_row, "sufficient_confirmed_count", None)
        partial_confirmed = getattr(evidence_row, "partial_confirmed_count", None)
        insufficient_confirmed = getattr(evidence_row, "insufficient_confirmed_count", None)
        avg_relevance = (
            float(evidence_row.avg_relevance_score)
            if evidence_row.avg_relevance_score is not None
            else None
        )
    else:
        controls_with_evidence = total_files = sufficient = partial = insufficient = 0
        insufficient_sample = unassessed = unassessable = 0
        sufficient_confirmed = partial_confirmed = insufficient_confirmed = None
        avg_relevance = None

    ec = compute_ec(controls_with_evidence, scoped, posture.not_applicable)
    # The denominator is the unweighted population — how much evidence went
    # through the assessor — while the numerator buckets are discounted by how
    # much of that a person has confirmed. Weighting both would cancel out.
    eq = compute_eq(
        apply_confirmation_weight(sufficient, sufficient_confirmed),
        apply_confirmation_weight(partial, partial_confirmed),
        apply_confirmation_weight(insufficient, insufficient_confirmed),
        avg_relevance,
        insufficient_sample,
        unassessable=unassessable,
        total_assessed=sufficient + partial + insufficient + insufficient_sample,
    )
    eq_warning = compute_eq_warning(unassessed, total_files, unassessable_count=unassessable)
    # No overall score, and so no overall band, while any axis is empty: a
    # composite of the axes that happen to have data reads as a verdict on all
    # four (#1481).
    if None in (ic, maturity_score, ec, eq):
        kps = None
    else:
        kps = compute_kps(ic, maturity_score / 5.0, ec, eq)

    return {
        "implementation_coverage": ic,
        "implementation_band": band_for_axis("IC", ic),
        "maturity_band": band_for_axis("M", maturity_score),
        "evidence_coverage": ec,
        "evidence_coverage_band": band_for_axis("EC", ec),
        "evidence_quality": eq,
        "evidence_quality_band": band_for_axis("EQ", eq),
        "evidence_quality_warning": eq_warning,
        "composite_score": kps,
        "composite_band": band_for_axis("KPS", kps),
    }


@router.get(
    "/organizations/{org_id}/capability-themes",
    response_model=CapabilityThemeListResponse,
)
async def list_capability_themes(
    org_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """
    List all capability themes with aggregated posture scores for the organization.

    Returns all 11 KSI-aligned themes with per-theme control counts,
    implementation status breakdown, posture percentage, and maturity score.
    """
    # Step 1: Get all themes
    themes_result = await db.execute(
        select(CapabilityTheme).order_by(CapabilityTheme.display_order)
    )
    themes = themes_result.scalars().all()

    if not themes:
        return CapabilityThemeListResponse(themes=[])

    # Step 2: For each theme, count total mapped controls and aggregate scoped control posture
    # Build a single query that joins themes -> mappings -> scoped_controls
    theme_stats_query = (
        select(
            CapabilityTheme.id,
            CapabilityTheme.theme_code,
            # Total controls mapped to this theme (regardless of org scoping)
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).label("total_controls"),
            # Scoped controls (selected=True for this org)
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                ScopedControl.selected == True
            ).label("scoped_controls"),
            # Status breakdowns (only for scoped controls)
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "monitored")
            ).label("monitored"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "implemented")
            ).label("implemented"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "ready_for_review")
            ).label("ready_for_review"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "in_progress")
            ).label("in_progress"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "not_started")
            ).label("not_started"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "at_risk")
            ).label("at_risk"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "not_applicable")
            ).label("not_applicable"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "deferred")
            ).label("deferred"),
            # Maturity: average numeric score for controls with maturity_level set
            func.avg(
                case(
                    (ScopedControl.maturity_level == "L0", 0),
                    (ScopedControl.maturity_level == "L1", 1),
                    (ScopedControl.maturity_level == "L2", 2),
                    (ScopedControl.maturity_level == "L3", 3),
                    (ScopedControl.maturity_level == "L4", 4),
                    (ScopedControl.maturity_level == "L5", 5),
                    else_=None,
                )
            ).filter(
                and_(ScopedControl.selected == True, ScopedControl.maturity_level.isnot(None))
            ).label("maturity_score"),
        )
        .select_from(CapabilityTheme)
        .join(CapabilityThemeMapping, CapabilityTheme.id == CapabilityThemeMapping.theme_id)
        # Aggregates count active catalog controls only — deprecated controls
        # drop out of theme totals and posture denominators.
        .join(
            SCFCatalogControl,
            and_(
                CapabilityThemeMapping.scf_id == SCFCatalogControl.scf_id,
                SCFCatalogControl.status == 'active',
            ),
        )
        .outerjoin(
            ScopedControl,
            and_(
                CapabilityThemeMapping.scf_id == ScopedControl.scf_id,
                ScopedControl.organization_id == org_id,
            ),
        )
        .group_by(CapabilityTheme.id, CapabilityTheme.theme_code)
        .order_by(CapabilityTheme.display_order)
    )

    stats_result = await db.execute(theme_stats_query)
    stats_rows = {row.theme_code: row for row in stats_result.all()}

    # Issue #549, Phase 1: fetch evidence metrics so EC/EQ axes can be populated.
    evidence_rows = await _fetch_evidence_metrics_per_theme(db, org_id)

    # Step 3: Build response
    theme_responses = []
    for theme in themes:
        row = stats_rows.get(theme.theme_code)
        if row:
            posture = CapabilityThemePosture(
                monitored=row.monitored or 0,
                implemented=row.implemented or 0,
                ready_for_review=row.ready_for_review or 0,
                in_progress=row.in_progress or 0,
                not_started=row.not_started or 0,
                at_risk=row.at_risk or 0,
                not_applicable=row.not_applicable or 0,
                deferred=row.deferred or 0,
            )
            scoped = row.scoped_controls or 0
            maturity = round(float(row.maturity_score), 1) if row.maturity_score is not None else None
        else:
            posture = CapabilityThemePosture()
            scoped = 0
            maturity = None

        axes = _compute_axis_bundle(posture, scoped, maturity, evidence_rows.get(theme.theme_code))

        theme_responses.append(CapabilityThemeResponse(
            theme_code=theme.theme_code,
            name=theme.name,
            description=theme.description,
            ksi_reference=theme.ksi_reference,
            icon=theme.icon,
            display_order=theme.display_order,
            total_controls=row.total_controls if row else 0,
            scoped_controls=scoped,
            posture=posture,
            posture_percentage=_compute_posture_percentage(posture, scoped),
            maturity_score=maturity,
            **axes,
        ))

    return CapabilityThemeListResponse(themes=theme_responses)


def _derive_evidence_confidence(
    sufficient: int,
    partial: int,
    total_files: int,
    controls_with_evidence: int,
    scoped_controls: int,
) -> str:
    """Derive evidence confidence level from assessment metrics."""
    if total_files == 0:
        return "none"

    assessed = sufficient + partial
    assessed_total = sufficient + partial + total_files - assessed  # all non-pending assessed files

    # Avoid division by zero
    if assessed_total == 0:
        return "weak"

    sufficient_ratio = sufficient / assessed_total if assessed_total > 0 else 0
    positive_ratio = assessed / assessed_total if assessed_total > 0 else 0
    coverage_ratio = controls_with_evidence / scoped_controls if scoped_controls > 0 else 0

    if sufficient_ratio >= 0.7 and coverage_ratio > 0.5:
        return "strong"
    if positive_ratio >= 0.4:
        return "moderate"
    return "weak"


@router.get(
    "/organizations/{org_id}/capability-themes/evidence-posture",
    response_model=CapabilityThemeEvidencePostureResponse,
    summary="Get evidence assessment posture per capability theme",
    description="""
    Returns evidence assessment metrics aggregated by KSI capability theme.

    For each theme, shows how many controls have evidence, assessment status
    distribution (sufficient/partial/insufficient/pending/unassessed), and
    a derived evidence confidence level (strong/moderate/weak/none, or
    not_assessed when there are files but none has a verdict). Also gives two
    plain counts: files accepted by a person, and those accepted by their own
    uploader.

    Uses the evidence -> control_mappings -> theme linkage chain.
    Fetched independently from the main posture endpoint for parallel loading.
    """,
)
async def get_evidence_posture(
    org_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """
    Get evidence assessment posture per capability theme.
    Requires: viewer role or higher.
    """
    # Evidence aggregates per theme — shared helper (also used by /scorecard, #549).
    evidence_by_theme = await _fetch_evidence_metrics_per_theme(db, org_id)

    accepted_result = await db.execute(_build_accepted_files_query(org_id))
    accepted_by_theme = {r.theme_code: r for r in accepted_result.all()}

    # Get scoped control counts per theme for confidence derivation
    scoped_query = (
        select(
            CapabilityTheme.theme_code,
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                ScopedControl.selected == True
            ).label("scoped_controls"),
        )
        .select_from(CapabilityTheme)
        .join(CapabilityThemeMapping, CapabilityTheme.id == CapabilityThemeMapping.theme_id)
        # Aggregates count active catalog controls only — deprecated controls
        # drop out of theme totals and posture denominators.
        .join(
            SCFCatalogControl,
            and_(
                CapabilityThemeMapping.scf_id == SCFCatalogControl.scf_id,
                SCFCatalogControl.status == 'active',
            ),
        )
        .outerjoin(
            ScopedControl,
            and_(
                CapabilityThemeMapping.scf_id == ScopedControl.scf_id,
                ScopedControl.organization_id == org_id,
            ),
        )
        .group_by(CapabilityTheme.theme_code)
    )
    scoped_result = await db.execute(scoped_query)
    scoped_by_theme = {r.theme_code: r.scoped_controls or 0 for r in scoped_result.all()}

    # Build all themes (include themes with no evidence as "none")
    all_themes_result = await db.execute(
        select(CapabilityTheme.theme_code).order_by(CapabilityTheme.display_order)
    )
    all_theme_codes = [r[0] for r in all_themes_result.all()]

    themes = []
    for theme_code in all_theme_codes:
        row = evidence_by_theme.get(theme_code)
        scoped = scoped_by_theme.get(theme_code, 0)

        if row:
            controls_with_evidence = row.controls_with_evidence or 0
            total_files = row.total_evidence_files or 0
            sufficient = row.sufficient_count or 0
            partial = row.partial_count or 0
            insufficient = row.insufficient_count or 0
            insufficient_sample = getattr(row, "insufficient_sample_count", 0) or 0
            pending = row.pending_count or 0
            unassessed = row.unassessed_count or 0
            avg_score = round(float(row.avg_relevance_score), 1) if row.avg_relevance_score is not None else None
        else:
            controls_with_evidence = 0
            total_files = 0
            sufficient = 0
            partial = 0
            insufficient = 0
            insufficient_sample = 0
            pending = 0
            unassessed = 0
            avg_score = None

        confidence = _derive_evidence_confidence(
            sufficient=sufficient,
            partial=partial,
            total_files=total_files,
            controls_with_evidence=controls_with_evidence,
            scoped_controls=scoped,
        )
        # Files with no verdict between them are not weak evidence, only
        # evidence nobody has assessed.
        if total_files > 0 and not (sufficient or partial or insufficient or insufficient_sample):
            confidence = "not_assessed"

        accepted = accepted_by_theme.get(theme_code)

        themes.append(CapabilityThemeEvidencePosture(
            theme_code=theme_code,
            controls_with_evidence=controls_with_evidence,
            total_evidence_files=total_files,
            sufficient_count=sufficient,
            partial_count=partial,
            insufficient_count=insufficient,
            insufficient_sample_count=insufficient_sample,
            pending_count=pending,
            unassessed_count=unassessed,
            average_relevance_score=avg_score,
            evidence_confidence=confidence,
            accepted_files=accepted.accepted_files if accepted else 0,
            accepted_by_uploader=accepted.accepted_by_uploader if accepted else 0,
        ))

    return CapabilityThemeEvidencePostureResponse(themes=themes)


@router.get(
    "/organizations/{org_id}/capability-themes/scorecard",
    response_model=CapabilityThemeScorecardResponse,
    summary="Multi-axis KSI scorecard for all themes (issue #549, Phase 1)",
    description=(
        "Returns the four scoring axes (Implementation Coverage, Maturity, Evidence "
        "Coverage, Evidence Quality) plus the composite KSI Posture Score for every "
        "theme in a single call. Replaces the dual-call pattern of fetching themes "
        "and evidence-posture separately."
    ),
)
async def get_capability_themes_scorecard(
    org_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """Multi-axis scorecard across all capability themes — issue #549, Phase 1."""
    themes_result = await db.execute(
        select(CapabilityTheme).order_by(CapabilityTheme.display_order)
    )
    themes = themes_result.scalars().all()
    if not themes:
        return CapabilityThemeScorecardResponse(themes=[])

    theme_stats_query = (
        select(
            CapabilityTheme.theme_code,
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                ScopedControl.selected == True
            ).label("scoped_controls"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "monitored")
            ).label("monitored"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "implemented")
            ).label("implemented"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "ready_for_review")
            ).label("ready_for_review"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "in_progress")
            ).label("in_progress"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "not_applicable")
            ).label("not_applicable"),
            func.avg(
                case(
                    (ScopedControl.maturity_level == "L0", 0),
                    (ScopedControl.maturity_level == "L1", 1),
                    (ScopedControl.maturity_level == "L2", 2),
                    (ScopedControl.maturity_level == "L3", 3),
                    (ScopedControl.maturity_level == "L4", 4),
                    (ScopedControl.maturity_level == "L5", 5),
                    else_=None,
                )
            ).filter(
                and_(ScopedControl.selected == True, ScopedControl.maturity_level.isnot(None))
            ).label("maturity_score"),
        )
        .select_from(CapabilityTheme)
        .join(CapabilityThemeMapping, CapabilityTheme.id == CapabilityThemeMapping.theme_id)
        # Aggregates count active catalog controls only — deprecated controls
        # drop out of theme totals and posture denominators.
        .join(
            SCFCatalogControl,
            and_(
                CapabilityThemeMapping.scf_id == SCFCatalogControl.scf_id,
                SCFCatalogControl.status == 'active',
            ),
        )
        .outerjoin(
            ScopedControl,
            and_(
                CapabilityThemeMapping.scf_id == ScopedControl.scf_id,
                ScopedControl.organization_id == org_id,
            ),
        )
        .group_by(CapabilityTheme.theme_code)
    )
    stats_rows = {row.theme_code: row for row in (await db.execute(theme_stats_query)).all()}
    evidence_rows = await _fetch_evidence_metrics_per_theme(db, org_id)

    items = []
    for theme in themes:
        row = stats_rows.get(theme.theme_code)
        if row:
            posture = CapabilityThemePosture(
                monitored=row.monitored or 0,
                implemented=row.implemented or 0,
                ready_for_review=row.ready_for_review or 0,
                in_progress=row.in_progress or 0,
                not_applicable=row.not_applicable or 0,
            )
            scoped = row.scoped_controls or 0
            maturity = round(float(row.maturity_score), 1) if row.maturity_score is not None else None
        else:
            posture = CapabilityThemePosture()
            scoped = 0
            maturity = None

        axes = _compute_axis_bundle(posture, scoped, maturity, evidence_rows.get(theme.theme_code))
        items.append(CapabilityThemeScorecardItem(
            theme_code=theme.theme_code,
            name=theme.name,
            icon=theme.icon,
            display_order=theme.display_order,
            scoped_controls=scoped,
            maturity_score=maturity,
            **axes,
        ))

    return CapabilityThemeScorecardResponse(themes=items)


@router.get(
    "/organizations/{org_id}/capability-themes/{theme_code}",
    response_model=CapabilityThemeResponse,
)
async def get_capability_theme(
    org_id: UUID,
    theme_code: str,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """
    Get a single capability theme with posture scoring.
    """
    # Verify theme exists
    theme_result = await db.execute(
        select(CapabilityTheme).where(CapabilityTheme.theme_code == theme_code.upper())
    )
    theme = theme_result.scalar_one_or_none()
    if not theme:
        raise HTTPException(status_code=404, detail=f"Capability theme '{theme_code}' not found")

    # Aggregate stats for this theme
    stats_query = (
        select(
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).label("total_controls"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                ScopedControl.selected == True
            ).label("scoped_controls"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "monitored")
            ).label("monitored"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "implemented")
            ).label("implemented"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "ready_for_review")
            ).label("ready_for_review"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "in_progress")
            ).label("in_progress"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "not_started")
            ).label("not_started"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "at_risk")
            ).label("at_risk"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "not_applicable")
            ).label("not_applicable"),
            func.count(func.distinct(CapabilityThemeMapping.scf_id)).filter(
                and_(ScopedControl.selected == True, ScopedControl.implementation_status == "deferred")
            ).label("deferred"),
            func.avg(
                case(
                    (ScopedControl.maturity_level == "L0", 0),
                    (ScopedControl.maturity_level == "L1", 1),
                    (ScopedControl.maturity_level == "L2", 2),
                    (ScopedControl.maturity_level == "L3", 3),
                    (ScopedControl.maturity_level == "L4", 4),
                    (ScopedControl.maturity_level == "L5", 5),
                    else_=None,
                )
            ).filter(
                and_(ScopedControl.selected == True, ScopedControl.maturity_level.isnot(None))
            ).label("maturity_score"),
        )
        .select_from(CapabilityThemeMapping)
        # Aggregates count active catalog controls only (see list endpoint).
        .join(
            SCFCatalogControl,
            and_(
                CapabilityThemeMapping.scf_id == SCFCatalogControl.scf_id,
                SCFCatalogControl.status == 'active',
            ),
        )
        .outerjoin(
            ScopedControl,
            and_(
                CapabilityThemeMapping.scf_id == ScopedControl.scf_id,
                ScopedControl.organization_id == org_id,
            ),
        )
        .where(CapabilityThemeMapping.theme_id == theme.id)
    )

    row = (await db.execute(stats_query)).one()

    posture = CapabilityThemePosture(
        monitored=row.monitored or 0,
        implemented=row.implemented or 0,
        ready_for_review=row.ready_for_review or 0,
        in_progress=row.in_progress or 0,
        not_started=row.not_started or 0,
        at_risk=row.at_risk or 0,
        not_applicable=row.not_applicable or 0,
        deferred=row.deferred or 0,
    )
    scoped = row.scoped_controls or 0
    maturity = round(float(row.maturity_score), 1) if row.maturity_score is not None else None

    # Issue #549, Phase 1: per-theme evidence metrics for EC/EQ.
    evidence_rows = await _fetch_evidence_metrics_per_theme(db, org_id)
    axes = _compute_axis_bundle(posture, scoped, maturity, evidence_rows.get(theme.theme_code))

    return CapabilityThemeResponse(
        theme_code=theme.theme_code,
        name=theme.name,
        description=theme.description,
        ksi_reference=theme.ksi_reference,
        icon=theme.icon,
        display_order=theme.display_order,
        total_controls=row.total_controls or 0,
        scoped_controls=scoped,
        posture=posture,
        posture_percentage=_compute_posture_percentage(posture, scoped),
        maturity_score=maturity,
        **axes,
    )


@router.get(
    "/organizations/{org_id}/capability-themes/{theme_code}/controls",
    response_model=CapabilityThemeControlsResponseWithLifecycle,
)
async def list_capability_theme_controls(
    org_id: UUID,
    theme_code: str,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
    limit: int = Query(50, ge=1, le=200, description="Max results per page"),
    offset: int = Query(0, ge=0, description="Pagination offset"),
    scope_status: str = Query("in_scope", description="Filter: in_scope (default), out_of_scope, all"),
):
    """
    List controls mapped to a capability theme with their scoping status.
    Supports pagination and scope filtering.
    """
    # Verify theme exists
    theme_result = await db.execute(
        select(CapabilityTheme).where(CapabilityTheme.theme_code == theme_code.upper())
    )
    theme = theme_result.scalar_one_or_none()
    if not theme:
        raise HTTPException(status_code=404, detail=f"Capability theme '{theme_code}' not found")

    # Build query: mappings -> catalog controls LEFT JOIN scoped controls
    base_query = (
        select(
            CapabilityThemeMapping.scf_id,
            CapabilityThemeMapping.relevance,
            SCFCatalogControl.control_name,
            SCFCatalogControl.scf_domain,
            SCFCatalogControl.status,
            SCFCatalogControl.retired_in_version,
            SCFCatalogControl.superseded_by,
            ScopedControl.selected,
            ScopedControl.implementation_status,
            ScopedControl.maturity_level,
        )
        .select_from(CapabilityThemeMapping)
        .join(SCFCatalogControl, CapabilityThemeMapping.scf_id == SCFCatalogControl.scf_id)
        .outerjoin(
            ScopedControl,
            and_(
                CapabilityThemeMapping.scf_id == ScopedControl.scf_id,
                ScopedControl.organization_id == org_id,
            ),
        )
        .where(CapabilityThemeMapping.theme_id == theme.id)
        # Drill-down renders org data: deprecated catalog rows stay visible
        # (badged) where the org has a scoped row, and drop out otherwise.
        .where(
            or_(
                SCFCatalogControl.status == 'active',
                ScopedControl.id.isnot(None),
            )
        )
    )

    # Apply scope filter
    if scope_status == "in_scope":
        base_query = base_query.where(ScopedControl.selected == True)
    elif scope_status == "out_of_scope":
        base_query = base_query.where(
            (ScopedControl.selected == False) | (ScopedControl.selected.is_(None))
        )

    # Get total count
    count_subquery = base_query.subquery()
    total = await db.scalar(select(func.count()).select_from(count_subquery))

    # Apply pagination
    paginated_query = base_query.order_by(CapabilityThemeMapping.scf_id).offset(offset).limit(limit)
    result = await db.execute(paginated_query)
    rows = result.all()

    controls = [
        CapabilityThemeControlItemWithLifecycle(
            scf_id=row.scf_id,
            control_name=row.control_name,
            scf_domain=row.scf_domain,
            selected=row.selected or False,
            implementation_status=row.implementation_status,
            maturity_level=row.maturity_level,
            relevance=row.relevance,
            catalog_status=row.status,
            retired_in_version=row.retired_in_version,
            superseded_by=row.superseded_by,
        )
        for row in rows
    ]

    return CapabilityThemeControlsResponseWithLifecycle(
        theme_code=theme.theme_code,
        theme_name=theme.name,
        controls=controls,
        total=total or 0,
        offset=offset,
        limit=limit,
    )
