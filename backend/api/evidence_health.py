# SPDX-License-Identifier: AGPL-3.0-only
"""
Evidence Health Dashboard API (Issue #220).

Provides aggregated evidence freshness data across an organisation,
using traffic-light indicators (green/amber/red) based on staleness thresholds.

Endpoints:
  GET /organizations/{org_id}/evidence-health
  GET /organizations/{org_id}/evidence-health/upcoming
  GET /organizations/{org_id}/evidence/frequency-health   — M4 PR 2 (#574)
"""
import hashlib
import logging
from datetime import datetime, time, timedelta
from typing import Dict, List, Optional
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response, Query
from sqlalchemy import Date, Integer, case, select, func as sa_func, and_
from sqlalchemy.ext.asyncio import AsyncSession

from auth import require_org_role, OrgMembership
from database import get_db
from models import EvidenceTracking, EvidenceFile, EvidenceValidationResult, EvidenceHealthConfig, EvidenceAssessment
from catalog_models import SCFCatalogEvidence
from schemas import (
    EvidenceHealthResponse,
    EvidenceHealthItem,
    EvidenceHealthSummaryStats,
    FrequencyHealthItem,
    FrequencyHealthResponse,
)
from rate_limiting import rate_limit_read
from schemas_catalog_upgrade import CatalogLifecycleBadge
from services.validation_service import STALENESS_THRESHOLDS  # noqa: F401  (re-export kept for callers)
from services.evidence_integrity_service import counts_toward_posture_expr
from services.frequency_vocabulary import DEFAULT_STALENESS_DAYS, staleness_days
from services import frequency_health_service

logger = logging.getLogger(__name__)

router = APIRouter(tags=["evidence-health"])


class EvidenceHealthItemBadged(EvidenceHealthItem, CatalogLifecycleBadge):
    """Health item + catalog lifecycle badge (plan §4.4 consumer 5).

    Tracked rows referencing a deprecated ERL entry still render (org data
    always resolves) but are excluded from the summary denominators — a
    retired evidence request is not a gap.
    """


class EvidenceHealthResponseBadged(EvidenceHealthResponse):
    items: List[EvidenceHealthItemBadged]

# Default staleness thresholds (days) when no per-org config exists
#: Only used when NO frequency is configured at all. A configured-but-
#: unrecognised frequency must not silently land here (#783).
DEFAULT_WARNING_DAYS = DEFAULT_STALENESS_DAYS

# `DEFAULT_CRITICAL_DAYS = 60` used to live here and was read by nothing —
# removed rather than left as a constant that looks like configuration. The
# amber/red split is derived (1.5x the warning threshold, see
# `_calculate_status`), so a second independent number could only ever
# disagree with it. `EvidenceHealthConfig.staleness_critical_days` is the same
# dead number in the database; see the tombstone on that model.



def latest_coverage_expr():
    """The newest date any of an evidence record's files *claims to cover*.

    ``COALESCE(effective_period_end, uploaded_at::date)`` — the preparer's
    asserted period end where there is one, and the upload date standing in for
    it where there is not.

    This lives in one function because two endpoints need it and they used to
    disagree: the dashboard's traffic light and the upcoming-deadlines list
    anchored on different dates, so a record could be amber on one screen and
    not due for weeks on the other (#57). Two copies of a rule is how that
    happened; one copy is the fix.

    A file that failed its integrity check covers nothing (#1483). It is left
    out here rather than in the WHERE, so its upload is still reported.
    """
    return sa_func.max(
        case(
            (
                counts_toward_posture_expr(EvidenceFile),
                sa_func.coalesce(
                    EvidenceFile.effective_period_end,
                    sa_func.cast(EvidenceFile.uploaded_at, Date),
                ),
            )
        )
    )


def any_asserted_expr():
    """Whether *any* of the files carried an asserted period.

    Drives the `staleness_basis` disclosure: a reader needs to know whether the
    coverage date is a claim someone made or the upload date wearing its hat.
    """
    return sa_func.max(
        sa_func.cast(
            and_(
                EvidenceFile.effective_period_end.isnot(None),
                counts_toward_posture_expr(EvidenceFile),
            ),
            Integer,
        )
    )


def staleness_threshold(
    config: Optional[EvidenceHealthConfig], frequency: Optional[str]
) -> Optional[int]:
    """The days an item's evidence stays current; None for an unrecognised frequency.

    TOMBSTONE — the per-item override outranks the frequency vocabulary,
    and has no UI or API to set it (#789 audit lane). It is reachable only
    by writing a row into `evidence_health_config` directly, which is how
    support would apply a one-off exception, and is left in place for
    exactly that. What it must NOT become is a self-serve setting that
    quietly beats the cadence an organisation configured — if that is ever
    wanted, it needs a UI that says out loud which number is winning.
    """
    if config:
        return config.staleness_warning_days
    if frequency:
        return staleness_days(frequency)
    return DEFAULT_WARNING_DAYS


def _calculate_status(
    days_since: Optional[int],
    threshold_days: Optional[int],
) -> str:
    """Determine traffic-light status based on staleness.

    Green: within threshold
    Amber: within 1.5x threshold
    Red: beyond 1.5x threshold or no data
    Unknown: no threshold configured
    """
    if days_since is None or threshold_days is None:
        return "unknown"
    if days_since <= threshold_days:
        return "green"
    if days_since <= int(threshold_days * 1.5):
        return "amber"
    return "red"


@router.get(
    "/organizations/{org_id}/evidence-health",
    response_model=EvidenceHealthResponseBadged,
    summary="Get evidence health dashboard data",
    description="""
    Returns aggregated evidence freshness data for the organisation.

    Each tracked evidence item includes:
    - Last upload timestamp and days since
    - Traffic-light status (green/amber/red) based on staleness thresholds
    - File count and latest validation status
    - Summary statistics (% green/amber/red)

    **Staleness thresholds** default to the collection frequency but can be
    overridden per evidence item via the evidence_health_config table.
    """,
)
@rate_limit_read
async def get_evidence_health(
    request: Request,
    response: Response,
    org_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """Get evidence health overview for an organisation."""
    now = datetime.utcnow()

    # 1. Get all tracked evidence for this org
    tracking_result = await db.execute(
        select(EvidenceTracking).where(
            and_(
                EvidenceTracking.organization_id == org_id,
                EvidenceTracking.is_tracked == True,
            )
        )
    )
    tracked_items = tracking_result.scalars().all()

    if not tracked_items:
        return EvidenceHealthResponseBadged(
            summary=EvidenceHealthSummaryStats(
                total_tracked=0, green_count=0, amber_count=0, red_count=0, unknown_count=0,
            ),
            items=[],
        )

    # 2. Get per-org health config overrides
    config_result = await db.execute(
        select(EvidenceHealthConfig).where(
            EvidenceHealthConfig.organization_id == org_id,
        )
    )
    config_map: Dict[str, EvidenceHealthConfig] = {
        c.evidence_id: c for c in config_result.scalars().all()
    }

    # 3. Get latest evidence file per evidence_id
    #
    # Two dates come back, and they answer different questions. `latest_upload`
    # is when the newest file arrived — still shown, because a reader wants it.
    # `latest_coverage` is the newest date any file *claims to cover*: the
    # preparer-asserted effective period end where one exists (#786), and the
    # upload date only where nothing was asserted.
    #
    # The traffic light is computed from `latest_coverage`. Uploading a report
    # about last quarter does not make this quarter's control fresh, and the
    # dashboard said otherwise for as long as it anchored on arrival.
    latest_files_subq = (
        select(
            EvidenceFile.evidence_id,
            sa_func.max(EvidenceFile.uploaded_at).label("latest_upload"),
            latest_coverage_expr().label("latest_coverage"),
            any_asserted_expr().label("any_asserted"),
            sa_func.count(EvidenceFile.id).label("file_count"),
        )
        .where(
            and_(
                EvidenceFile.organization_id == org_id,
                EvidenceFile.is_deleted == False,
            )
        )
        .group_by(EvidenceFile.evidence_id)
        .subquery()
    )
    files_result = await db.execute(select(latest_files_subq))
    file_data = {row.evidence_id: row for row in files_result.all()}

    # 3b. Get latest AI assessment per evidence_id (most recent assessed_at, excluding errors)
    assessment_subq = (
        select(
            EvidenceAssessment.evidence_id,
            EvidenceAssessment.status.label("assessment_status"),
            EvidenceAssessment.relevance_score.label("assessment_score"),
            sa_func.row_number().over(
                partition_by=EvidenceAssessment.evidence_id,
                order_by=EvidenceAssessment.assessed_at.desc().nullslast(),
            ).label("rn"),
        )
        .join(EvidenceFile, EvidenceFile.id == EvidenceAssessment.evidence_file_id)
        .where(
            and_(
                EvidenceAssessment.organization_id == org_id,
                EvidenceAssessment.status.notin_(["pending", "processing", "error"]),
                # A deleted file's verdict must not stand in for the evidence.
                EvidenceFile.is_deleted == False,  # noqa: E712
            )
        )
        .subquery()
    )
    latest_assessments = (
        select(
            assessment_subq.c.evidence_id,
            assessment_subq.c.assessment_status,
            assessment_subq.c.assessment_score,
        )
        .where(assessment_subq.c.rn == 1)
        .subquery()
    )
    assessment_result = await db.execute(select(latest_assessments))
    assessment_data = {row.evidence_id: row for row in assessment_result.all()}

    # 3c. Bulk fetch control_mappings + lifecycle columns from the SCF Evidence
    # catalog for every tracked evidence_id (mappings are needed by consumers
    # that filter by control scope, e.g. capability-theme evidence cards;
    # lifecycle columns drive the deprecation badge).
    catalog_result = await db.execute(
        select(
            SCFCatalogEvidence.evidence_id,
            SCFCatalogEvidence.control_mappings,
            SCFCatalogEvidence.status,
            SCFCatalogEvidence.retired_in_version,
            SCFCatalogEvidence.superseded_by,
        ).where(
            SCFCatalogEvidence.evidence_id.in_([t.evidence_id for t in tracked_items])
        )
    )
    catalog_rows = catalog_result.all()
    control_mappings_by_eid: Dict[str, List[str]] = {
        row.evidence_id: list(row.control_mappings or []) for row in catalog_rows
    }
    catalog_meta_by_eid = {row.evidence_id: row for row in catalog_rows}

    # 4. Build health items
    items = []
    counts = {"green": 0, "amber": 0, "red": 0, "unknown": 0}

    for tracking in tracked_items:
        eid = tracking.evidence_id
        file_info = file_data.get(eid)

        threshold_days = staleness_threshold(config_map.get(eid), tracking.frequency)

        # Calculate days since last upload, and — separately — days since the
        # evidence stops claiming to cover anything. The status follows the
        # second; the first is reported because a reader still wants to know
        # when the file turned up.
        days_since = None
        days_since_coverage = None
        last_upload = None
        coverage_through = None
        staleness_basis = "upload_date"
        file_count = 0
        if file_info:
            last_upload = file_info.latest_upload
            file_count = file_info.file_count
            if last_upload:
                days_since = (now - last_upload).days
            coverage_through = file_info.latest_coverage
            if file_info.any_asserted:
                staleness_basis = "asserted_period"
            if coverage_through:
                days_since_coverage = (now.date() - coverage_through).days

        status = _calculate_status(days_since_coverage, threshold_days)

        catalog_meta = catalog_meta_by_eid.get(eid)
        catalog_status = catalog_meta.status if catalog_meta is not None else None
        is_deprecated = catalog_status == "deprecated"
        # Deprecated ERL entries render (org data resolves, badged) but do not
        # count toward the traffic-light denominators — a retired evidence
        # request is not a gap (plan §4.4 consumer 5).
        if not is_deprecated:
            counts[status] = counts.get(status, 0) + 1

        assessment_info = assessment_data.get(eid)
        items.append(EvidenceHealthItemBadged(
            evidence_id=eid,
            collecting_system=tracking.collecting_system,
            frequency=tracking.frequency,
            last_file_uploaded_at=last_upload,
            days_since_upload=days_since,
            coverage_through=coverage_through,
            days_since_coverage=days_since_coverage,
            staleness_basis=staleness_basis,
            staleness_threshold_days=threshold_days,
            status=status,
            file_count=file_count,
            latest_assessment_status=assessment_info.assessment_status if assessment_info else None,
            latest_assessment_score=float(assessment_info.assessment_score) if assessment_info and assessment_info.assessment_score is not None else None,
            control_mappings=control_mappings_by_eid.get(eid, []),
            catalog_status=catalog_status,
            retired_in_version=catalog_meta.retired_in_version if catalog_meta is not None else None,
            superseded_by=catalog_meta.superseded_by if catalog_meta is not None else None,
        ))

    total = sum(counts.values())
    summary = EvidenceHealthSummaryStats(
        total_tracked=total,
        green_count=counts["green"],
        amber_count=counts["amber"],
        red_count=counts["red"],
        unknown_count=counts["unknown"],
        green_pct=round(counts["green"] / total * 100, 1) if total else 0,
        amber_pct=round(counts["amber"] / total * 100, 1) if total else 0,
        red_pct=round(counts["red"] / total * 100, 1) if total else 0,
    )

    return EvidenceHealthResponseBadged(summary=summary, items=items)


@router.get(
    "/organizations/{org_id}/evidence-health/upcoming",
    summary="Get upcoming evidence collection deadlines",
    description="Returns evidence items where the next collection is due within N days based on frequency and last upload.",
)
@rate_limit_read
async def get_upcoming_evidence(
    request: Request,
    response: Response,
    org_id: UUID,
    days: int = Query(default=14, ge=1, le=90),
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """Get evidence items with upcoming collection deadlines."""
    now = datetime.utcnow()

    tracking_result = await db.execute(
        select(EvidenceTracking).where(
            and_(
                EvidenceTracking.organization_id == org_id,
                EvidenceTracking.is_tracked == True,
            )
        )
    )
    tracked_items = tracking_result.scalars().all()

    # Get latest upload dates
    latest_files_subq = (
        select(
            EvidenceFile.evidence_id,
            sa_func.max(EvidenceFile.uploaded_at).label("latest_upload"),
            # Same reasoning as the dashboard query above: a deadline counted
            # from when a file arrived rather than from what it covers is late
            # by the whole reporting gap, every cycle (#786).
            latest_coverage_expr().label("latest_coverage"),
            sa_func.count(EvidenceFile.id).label("file_count"),
        )
        .where(
            and_(
                EvidenceFile.organization_id == org_id,
                EvidenceFile.is_deleted == False,
            )
        )
        .group_by(EvidenceFile.evidence_id)
        .subquery()
    )
    files_result = await db.execute(select(latest_files_subq))
    file_data = {row.evidence_id: row for row in files_result.all()}

    # Deprecated ERL entries never surface as upcoming deadlines: a retired
    # evidence request is not a gap (plan §4.4 consumer 5).
    deprecated_eids: set = set()
    if tracked_items:
        deprecated_result = await db.execute(
            select(SCFCatalogEvidence.evidence_id).where(
                and_(
                    SCFCatalogEvidence.evidence_id.in_(
                        [t.evidence_id for t in tracked_items]
                    ),
                    SCFCatalogEvidence.status == "deprecated",
                )
            )
        )
        deprecated_eids = {row.evidence_id for row in deprecated_result.all()}

    upcoming: List[dict] = []
    for tracking in tracked_items:
        eid = tracking.evidence_id
        if eid in deprecated_eids:
            continue
        file_info = file_data.get(eid)
        # `or DEFAULT` was the bug in #783: an unrecognised frequency resolved
        # to a plausible-looking 30 days instead of surfacing as unknown.
        threshold_days = staleness_days(tracking.frequency)
        if threshold_days is None:
            threshold_days = DEFAULT_WARNING_DAYS

        last_upload = file_info.latest_upload if file_info else None
        coverage_through = file_info.latest_coverage if file_info else None
        if coverage_through:
            # The cadence runs from the end of the period the evidence covers,
            # not from the moment the paperwork landed.
            #
            # Counted in whole days between two *dates*. Subtracting a datetime
            # from a midnight-anchored one truncates toward zero, so anything
            # computed after midnight came out a day short — a due date that
            # reads as one day nearer than it is, all afternoon, every day.
            due_date = coverage_through + timedelta(days=threshold_days)
            next_due = datetime.combine(due_date, time.min)
            days_until_due = (due_date - now.date()).days
            in_window = days_until_due <= days
        else:
            # Never collected, or nothing collected that passed its integrity
            # check. There is no due date, so there is no number of
            # days until it — `None`, not a sentinel (#788). This used to be
            # -999, which the dashboard rendered verbatim as "Overdue (999d)":
            # the API invented a number, and the UI faithfully displayed it.
            # `None` cannot be formatted by accident; it forces the caller to
            # say what it means, which is "Never collected".
            next_due = None
            days_until_due = None
            in_window = True  # nothing collected ever is always worth showing

        if in_window:
            upcoming.append({
                "evidence_id": eid,
                "evidence_name": getattr(tracking, "evidence_name", None),
                "frequency": tracking.frequency,
                "collecting_system": tracking.collecting_system,
                "last_uploaded_at": last_upload.isoformat() if last_upload else None,
                "next_due": next_due.isoformat() if next_due else None,
                "days_until_due": days_until_due,
                "is_overdue": days_until_due is None or days_until_due < 0,
                "file_count": file_info.file_count if file_info else 0,
            })

    # Never-collected first, then soonest-due. `None` used to sort naturally
    # because it was -999; now it has to be said out loud. It sorts first
    # because nothing collected at all is more urgent than anything overdue by
    # a finite number of days — not because the sentinel happened to be small.
    upcoming.sort(
        key=lambda x: (x["days_until_due"] is not None, x["days_until_due"] or 0)
    )
    return {"items": upcoming, "total": len(upcoming)}


# ---------------------------------------------------------------------------
# Frequency Health (M4 PR 2, #574 — ISC-17..22)
# ---------------------------------------------------------------------------

def _truncate_to_5min(dt: datetime) -> datetime:
    """Round ``dt`` down to a 5-minute bucket for ETag stability (ISC-20)."""
    return dt.replace(minute=(dt.minute // 5) * 5, second=0, microsecond=0)


def _frequency_health_etag(report) -> str:
    """ETag = sha256(computed_at_5min || misaligned_count || sha256(item_evidence_ids_sorted)).

    Per ISC-20 — 5-min compute granularity matches typical dashboard refresh
    rate. Browser revalidation hits 304 most of the time; the panel only
    flips when an evidence_id transitions or a new file arrives.
    """
    sorted_ids = sorted(i.evidence_id for i in report.items)
    inner = hashlib.sha256("|".join(sorted_ids).encode("utf-8")).hexdigest()
    base = (
        f"{_truncate_to_5min(report.computed_at).isoformat()}|"
        f"{report.misaligned_count}|{inner}"
    )
    digest = hashlib.sha256(base.encode("utf-8")).hexdigest()
    return f'W/"{digest}"'


def _etag_match(if_none_match: Optional[str], etag: str) -> bool:
    """Honour weak-ETag matching per RFC 7232 §3.2."""
    if not if_none_match:
        return False

    def _strip(token: str) -> str:
        token = token.strip()
        if token.startswith("W/"):
            token = token[2:]
        return token.strip().strip('"')

    candidates = {_strip(t) for t in if_none_match.split(",")}
    return _strip(etag) in candidates or "*" in candidates


@router.get(
    "/organizations/{org_id}/evidence/frequency-health",
    response_model=FrequencyHealthResponse,
    summary="Frequency-vs-cadence health report",
    description="""
    Detect mismatches between declared `EvidenceTracking.frequency` and the
    observed cadence inferred from `EvidenceFile.uploaded_at` histograms
    over the last 90 days.

    Response `items` only contains misaligned rows (ISC-19); low-confidence
    non-misaligned entries are summed in `low_confidence_count` for
    awareness. ETag is set on every 200 response and honoured for
    `If-None-Match` (304). 5-minute compute granularity (ISC-20).
    """,
)
async def get_frequency_health(
    request: Request,
    response: Response,
    org_id: UUID,
    if_none_match: Optional[str] = Header(default=None, alias="If-None-Match"),
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """Frequency Health endpoint (ISC-17, ISC-22 viewer auth)."""
    report = await frequency_health_service.compute_for_org(db, org_id)

    etag = _frequency_health_etag(report)
    if _etag_match(if_none_match, etag):
        # 304 — no body, must carry ETag.
        return Response(status_code=304, headers={"ETag": etag})

    # Items: only misaligned rows (ISC-19).
    items: List[FrequencyHealthItem] = [
        FrequencyHealthItem(
            evidence_id=obs.evidence_id,
            declared_frequency=obs.declared_frequency,
            suggested_frequency=obs.suggested_frequency,
            observed_cadence_days=obs.observed_cadence_days,
            confidence=obs.confidence,
            file_count=obs.file_count,
            misaligned=obs.misaligned,
            reason=obs.reason,
        )
        for obs in report.items
        if obs.misaligned
    ]

    response.headers["ETag"] = etag
    return FrequencyHealthResponse(
        organization_id=org_id,
        computed_at=report.computed_at,
        evaluation_window_days=frequency_health_service.EVALUATION_WINDOW_DAYS,
        total_evidence_ids_evaluated=report.total_evidence_ids_evaluated,
        misaligned_count=report.misaligned_count,
        low_confidence_count=report.low_confidence_count,
        items=items,
    )
