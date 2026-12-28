# SPDX-License-Identifier: AGPL-3.0-only
"""
Audit Log API endpoints.
Read-only endpoints for querying the immutable audit trail.
"""
import logging
from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, and_, func, or_
from datetime import datetime
from typing import Optional
from uuid import UUID

from database import get_db
from models import (
    AuditLog,
    CapabilityTest,
    Comment,
    EngagementAuditor,
    EngagementAuditorStatus,
    EngagementEvidenceReview,
    EvidenceCollectionTask,
    EvidenceTracking,
    RiskAssessment,
    System,
    User,
    Vendor,
    VendorActionItem,
    VendorAssessment,
)
from schemas import AuditLogResponse, AuditLogListResponse, ChangeCursorResponse
from auth import require_org_role, OrgMembership

logger = logging.getLogger(__name__)

router = APIRouter(tags=["audit_log"])


def _internal_notes_hidden_from(user_id: Optional[UUID]):
    """Audit rows this caller must not see: internal notes on an engagement
    they hold an active auditor grant on.

    An internal note is org-only, and a member with an internal-auditor grant
    is on the auditor's side of that engagement. The note's text is never
    written to the audit log; this also hides the row itself, so the log
    cannot be used to count the notes or see who wrote them and when.
    Returns a subquery of comment ids, or None when there is no caller id.
    """
    if user_id is None:
        return None
    return (
        select(Comment.id)
        .join(EngagementEvidenceReview, EngagementEvidenceReview.id == Comment.commentable_id)
        .join(
            EngagementAuditor,
            EngagementAuditor.engagement_id == EngagementEvidenceReview.engagement_id,
        )
        .where(
            Comment.commentable_type == EngagementEvidenceReview.COMMENTABLE_TYPE,
            Comment.visibility == Comment.VISIBILITY_INTERNAL,
            EngagementAuditor.user_id == user_id,
            EngagementAuditor.status == EngagementAuditorStatus.ACTIVE.value,
        )
    )


# entity_type -> (model, label column, ref column). The ref is whatever the
# webclient's deep link for that object keys on: a risk register row opens by
# risk code, an evidence item by its ERL ID, vendors/systems/tasks by UUID.
_ENTITY_RESOLVERS = {
    "risk_assessment": (RiskAssessment, RiskAssessment.risk_code, RiskAssessment.risk_code),
    "evidence_tracking": (EvidenceTracking, EvidenceTracking.evidence_id, EvidenceTracking.evidence_id),
    "vendor": (Vendor, Vendor.name, Vendor.id),
    # An assessment is shown on its vendor's page, so it reads and opens as the vendor.
    "vendor_assessment": (VendorAssessment, Vendor.name, Vendor.id),
    "system": (System, System.name, System.id),
    "evidence_collection_task": (EvidenceCollectionTask, EvidenceCollectionTask.title, EvidenceCollectionTask.id),
    # A deficiency is a vendor_action_items row with no vendor; its slide-over opens by UUID.
    "deficiency": (VendorActionItem, VendorActionItem.title, VendorActionItem.id),
    "capability_test": (CapabilityTest, CapabilityTest.title, CapabilityTest.id),
}


async def _resolve_entity_refs(
    db: AsyncSession, org_id: UUID, entries
) -> dict[tuple[str, UUID], tuple[Optional[str], str]]:
    """Map (entity_type, entity_id) to (label, ref) for navigable entities.

    One query per entity type present on the page, always filtered to the
    requesting organisation, so a row can never resolve to another tenant's
    object. Deleted objects simply do not resolve.
    """
    ids_by_type: dict[str, set[UUID]] = {}
    for e in entries:
        if e.entity_type in _ENTITY_RESOLVERS:
            ids_by_type.setdefault(e.entity_type, set()).add(e.entity_id)

    resolved: dict[tuple[str, UUID], tuple[Optional[str], str]] = {}
    for entity_type, ids in ids_by_type.items():
        model, label_col, ref_col = _ENTITY_RESOLVERS[entity_type]
        query = select(model.id, label_col, ref_col).where(model.id.in_(ids))
        if model is VendorAssessment:
            # It has no organisation column: the vendor it belongs to has.
            query = query.where(model.vendor_id == Vendor.id, Vendor.organization_id == org_id)
        else:
            query = query.where(model.organization_id == org_id)
        rows = await db.execute(query)
        for obj_id, label, ref in rows.fetchall():
            resolved[(entity_type, obj_id)] = (label, str(ref))
    return resolved


@router.get(
    "/organizations/{org_id}/audit-log",
    response_model=AuditLogListResponse
)
async def list_audit_log(
    org_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
    entity_type: Optional[str] = Query(None, description="Filter by entity type"),
    entity_id: Optional[UUID] = Query(None, description="Filter by entity ID"),
    scf_id: Optional[str] = Query(None, description="Filter by SCF control ID"),
    action: Optional[str] = Query(None, description="Filter by action (create/update/delete)"),
    changed_by_user_id: Optional[UUID] = Query(None, description="Filter by user who made change"),
    action_source: Optional[str] = Query(None, description="Filter by action source (ui/api_key/mcp/system)"),
    request_id: Optional[UUID] = Query(None, description="Filter by request correlation ID"),
    date_from: Optional[datetime] = Query(None, description="Filter from this date (inclusive)"),
    date_to: Optional[datetime] = Query(None, description="Filter to this date (inclusive)"),
    actor_id: Optional[UUID] = Query(None, description="Filter by actor user ID"),
    search_text: Optional[str] = Query(None, description="Search entity_type, field_name, old_value, new_value"),
    limit: int = Query(50, ge=1, le=200, description="Max entries to return"),
    offset: int = Query(0, ge=0, description="Offset for pagination"),
):
    """
    Query the audit log for an organization.
    Requires: viewer role or higher.
    Returns chronological change history with optional filters.
    """
    # Build query with filters
    query = select(AuditLog).where(AuditLog.organization_id == org_id)
    count_query = select(func.count(AuditLog.id)).where(AuditLog.organization_id == org_id)

    caller_id = getattr(membership.user, "db_id", None)
    hidden_notes = _internal_notes_hidden_from(UUID(str(caller_id)) if caller_id else None)
    if hidden_notes is not None:
        not_hidden = or_(AuditLog.entity_type != "comment", AuditLog.entity_id.notin_(hidden_notes))
        query = query.where(not_hidden)
        count_query = count_query.where(not_hidden)

    if entity_type:
        query = query.where(AuditLog.entity_type == entity_type)
        count_query = count_query.where(AuditLog.entity_type == entity_type)
    if entity_id:
        query = query.where(AuditLog.entity_id == entity_id)
        count_query = count_query.where(AuditLog.entity_id == entity_id)
    if scf_id:
        query = query.where(AuditLog.scf_id == scf_id)
        count_query = count_query.where(AuditLog.scf_id == scf_id)
    if action:
        query = query.where(AuditLog.action == action)
        count_query = count_query.where(AuditLog.action == action)
    if changed_by_user_id:
        query = query.where(AuditLog.changed_by_user_id == changed_by_user_id)
        count_query = count_query.where(AuditLog.changed_by_user_id == changed_by_user_id)
    if action_source:
        query = query.where(AuditLog.action_source == action_source)
        count_query = count_query.where(AuditLog.action_source == action_source)
    if request_id:
        query = query.where(AuditLog.request_id == request_id)
        count_query = count_query.where(AuditLog.request_id == request_id)
    if date_from:
        query = query.where(AuditLog.changed_at >= date_from)
        count_query = count_query.where(AuditLog.changed_at >= date_from)
    if date_to:
        query = query.where(AuditLog.changed_at <= date_to)
        count_query = count_query.where(AuditLog.changed_at <= date_to)
    if actor_id:
        query = query.where(AuditLog.changed_by_user_id == actor_id)
        count_query = count_query.where(AuditLog.changed_by_user_id == actor_id)
    if search_text:
        search_pat = f"%{search_text}%"
        text_filter = or_(
            AuditLog.entity_type.ilike(search_pat),
            AuditLog.field_name.ilike(search_pat),
            AuditLog.old_value.ilike(search_pat),
            AuditLog.new_value.ilike(search_pat),
        )
        query = query.where(text_filter)
        count_query = count_query.where(text_filter)

    # Get total count
    total_result = await db.execute(count_query)
    total = total_result.scalar() or 0

    # Get entries ordered by most recent first
    query = query.order_by(AuditLog.changed_at.desc()).offset(offset).limit(limit)
    result = await db.execute(query)
    entries = result.scalars().all()

    # Enrich with user emails
    user_ids = {e.changed_by_user_id for e in entries if e.changed_by_user_id is not None}
    user_emails = {}
    if user_ids:
        user_result = await db.execute(
            select(User.id, User.email).where(User.id.in_(user_ids))
        )
        user_emails = {row[0]: row[1] for row in user_result.fetchall()}

    entity_refs = await _resolve_entity_refs(db, org_id, entries)

    response_entries = []
    for entry in entries:
        entry_dict = AuditLogResponse.model_validate(entry)
        entry_dict.changed_by_email = user_emails.get(entry.changed_by_user_id)
        ref = entity_refs.get((entry.entity_type, entry.entity_id))
        if ref is not None:
            entry_dict.entity_label, entry_dict.entity_ref = ref
        response_entries.append(entry_dict)

    return AuditLogListResponse(
        entries=response_entries,
        total=total,
        offset=offset,
        limit=limit,
    )


@router.get(
    "/organizations/{org_id}/changes/cursor",
    response_model=ChangeCursorResponse,
)
async def get_change_cursor(
    org_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """Cheap "has anything changed?" probe for the web client (epic #921).

    Returns the newest ``audit_log.changed_at`` for the organisation and the
    row count. The client polls this while the tab is visible and compares the
    pair with the one it last acknowledged; any difference means data on
    screen may be stale. It deliberately says nothing about *what* changed —
    that is the audit-log endpoint's job — so the response stays two fields
    and one index-only scan (``idx_audit_log_org_changed_at``).

    ``count`` is the tiebreaker for same-timestamp writes and for restores
    that replay history with old timestamps. ``cursor`` is ``None`` for an
    organisation that has never been audited.

    Requires: viewer role or higher.
    """
    result = await db.execute(
        select(func.max(AuditLog.changed_at), func.count(AuditLog.id))
        .where(AuditLog.organization_id == org_id)
    )
    newest, count = result.one()
    return ChangeCursorResponse(cursor=newest, count=count or 0)
