# SPDX-License-Identifier: AGPL-3.0-only
"""Which evidence files a person has accepted.

One rule, read by the capability posture page (its two counts, #1481) and by
the list of claims with nothing behind them (#1497). It never asks what the AI
assessment said, so it holds with AI assessment switched off.
"""
from __future__ import annotations

from uuid import UUID

from sqlalchemy import String, and_, cast, func, or_, select

from models import EvidenceFile, EvidenceWindowAssessment
from services.evidence_integrity_service import counts_toward_posture_expr


def accepted_files_stmt(org_id: UUID):
    """One row per file a person accepted: ``id``, ``evidence_id``, ``by_uploader``.

    Only files that are not deleted and have not failed their integrity check.
    ``by_uploader`` is true when the person who accepted the file uploaded it.

    A person accepts a file on the file itself, or, once its evidence item has
    an assessment window, by accepting the window that lists it. Only the
    item's current window counts: a new window starts unreviewed and an earlier
    approval does not attest to it (``_prior_review_reference``).
    """
    # One row per evidence item, chosen before asking whether it was approved,
    # so an approved window that a later one replaced is not found instead. A
    # run still going, or one that failed, replaces nothing unless a person has
    # ruled on it.
    current_window = (
        select(
            EvidenceWindowAssessment.evidence_id,
            EvidenceWindowAssessment.review_status,
            EvidenceWindowAssessment.reviewed_by_user_id,
            EvidenceWindowAssessment.file_ids,
        )
        .where(
            EvidenceWindowAssessment.organization_id == org_id,
            or_(
                EvidenceWindowAssessment.status.notin_(("pending", "processing", "error")),
                EvidenceWindowAssessment.review_status != "not_reviewed",
            ),
        )
        .distinct(EvidenceWindowAssessment.evidence_id)
        .order_by(
            EvidenceWindowAssessment.evidence_id,
            func.coalesce(
                EvidenceWindowAssessment.assessed_at, EvidenceWindowAssessment.window_end
            ).desc(),
        )
        .subquery("current_window")
    )
    accepted_itself = EvidenceFile.review_status == "approved"
    accepted_in_window = current_window.c.evidence_id.isnot(None)
    # An unrecorded uploader or reviewer compares as NULL, so it never counts
    # as the same person.
    by_uploader = or_(
        and_(
            accepted_itself,
            EvidenceFile.reviewed_by_user_id == EvidenceFile.uploaded_by_user_id,
        ),
        current_window.c.reviewed_by_user_id == EvidenceFile.uploaded_by_user_id,
    )
    return (
        select(EvidenceFile.id, EvidenceFile.evidence_id, by_uploader.label("by_uploader"))
        .select_from(EvidenceFile)
        .outerjoin(
            current_window,
            and_(
                current_window.c.evidence_id == EvidenceFile.evidence_id,
                current_window.c.review_status == "approved",
                current_window.c.file_ids.has_key(cast(EvidenceFile.id, String)),
            ),
        )
        .where(
            EvidenceFile.organization_id == org_id,
            EvidenceFile.is_deleted.is_(False),
            or_(accepted_itself, accepted_in_window),
            counts_toward_posture_expr(EvidenceFile),
        )
    )
