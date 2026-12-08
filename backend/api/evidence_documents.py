# SPDX-License-Identifier: AGPL-3.0-only
"""Generated documents linked to evidence items.

An evidence item links to any number of the organisation's generated
documents, of any type and in any lifecycle status; a document is linked to
any number of evidence items. The document's status is read live on every
request and never stored on the link.

  GET /organizations/{org_id}/evidence/{evidence_id}/documents   (viewer)
  PUT /organizations/{org_id}/evidence/{evidence_id}/documents   (editor)
      {"document_ids": [...]} replaces the set
  GET /organizations/{org_id}/documents/{document_id}/evidence   (viewer)
  POST /organizations/{org_id}/documents/{document_id}/evidence  (editor)
      {"evidence_ids": [...]} adds links as ``suggested``; never removes one
  GET /organizations/{org_id}/evidence/{evidence_id}/documents/suggestions   (viewer)
  GET /organizations/{org_id}/documents/{document_id}/evidence/suggestions   (viewer)

Suggestions follow the matching rule in ``services.evidence_document_suggestions``;
nothing is linked until a person confirms.

A link needs the evidence item's tracking record: an item with none cannot be
linked (409). The only checks on a document are that it exists and belongs to
the organisation. Every link added or removed is written to ``audit_log``.

Linking writes the document into the evidence item as a Markdown file, which
the assessments read as they read an upload; unlinking soft-deletes that
link's files. See :mod:`services.evidence_document_snapshots`.
"""
from __future__ import annotations

import json
import logging
from datetime import datetime
from typing import List, Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import and_, select
from sqlalchemy.ext.asyncio import AsyncSession

from auth import OrgMembership, require_org_role
from catalog_models import SCFCatalogEvidence
from database import get_db
from models import EvidenceDocumentLink, EvidenceTracking, GeneratedDocument, User
from services.evidence_document_suggestions import (
    suggestions_for_document,
    suggestions_for_evidence,
)
from services.audit_service import (
    create_audit_entry,
    detect_action_source,
    get_client_ip,
    get_request_id,
    get_user_agent,
)
from services.evidence_document_snapshots import (
    AuditContext,
    retire_snapshots,
    schedule_assessments,
    write_snapshot,
)

logger = logging.getLogger(__name__)

router = APIRouter(tags=["evidence-documents"])

#: Upper bound on one Save; the picker lists the organisation's documents.
MAX_LINKED_DOCUMENTS = 200
#: Upper bound on one bulk link from a document; the ERL has under 300 rows.
MAX_LINKED_EVIDENCE = 500


class LinkedDocument(BaseModel):
    document_id: UUID
    title: str
    document_type: str
    lifecycle_status: str
    domain_id: str = ""
    generation_version: int = 0
    updated_at: Optional[datetime] = None
    source: str
    linked_at: Optional[datetime] = None
    linked_by_user_id: Optional[UUID] = None
    linked_by_name: Optional[str] = None


class EvidenceDocumentsResponse(BaseModel):
    evidence_id: str
    #: The evidence item's tracking record; null means nothing can be linked.
    tracking_id: Optional[UUID] = None
    documents: List[LinkedDocument] = []


class SetEvidenceDocumentsRequest(BaseModel):
    document_ids: List[UUID] = Field(default_factory=list, max_length=MAX_LINKED_DOCUMENTS)


class LinkedEvidence(BaseModel):
    evidence_id: str
    tracking_id: UUID
    title: Optional[str] = None
    source: str
    linked_at: Optional[datetime] = None


class DocumentEvidenceResponse(BaseModel):
    document_id: UUID
    evidence: List[LinkedEvidence] = []


class LinkEvidenceRequest(BaseModel):
    evidence_ids: List[str] = Field(default_factory=list, max_length=MAX_LINKED_EVIDENCE)


class SuggestedDocument(BaseModel):
    document_id: UUID
    title: str
    document_type: str
    lifecycle_status: str
    domain_id: str = ""
    generation_version: int = 0
    updated_at: Optional[datetime] = None
    #: The controls this document and the evidence item have in common.
    shared_controls: List[str] = []


class EvidenceDocumentSuggestionsResponse(BaseModel):
    evidence_id: str
    tracking_id: Optional[UUID] = None
    suggestions: List[SuggestedDocument] = []


class SuggestedEvidence(BaseModel):
    evidence_id: str
    tracking_id: UUID
    title: Optional[str] = None
    shared_controls: List[str] = []


class DocumentEvidenceSuggestionsResponse(BaseModel):
    document_id: UUID
    #: ``no_scope_key``, ``superseded`` or ``too_broad`` when the document is
    #: never suggested.
    excluded_reason: Optional[str] = None
    control_count: int = 0
    suggestions: List[SuggestedEvidence] = []


def _audit_value(document_id: UUID, title: str, evidence_id: str, source: str) -> str:
    # One readable line for the audit page; the ids are in it for tracing.
    return json.dumps(f"{title} on {evidence_id} ({source}; document {document_id})")


def _audit_context(request: Request) -> dict:
    return dict(
        ip_address=get_client_ip(request),
        user_agent=get_user_agent(request),
        action_source=detect_action_source(request),
        request_id=get_request_id(request),
    )


async def _org_document(db: AsyncSession, org_id: UUID, document_id: UUID) -> GeneratedDocument:
    doc = (await db.execute(
        select(GeneratedDocument).where(
            GeneratedDocument.id == document_id,
            GeneratedDocument.organization_id == org_id,
        )
    )).scalar_one_or_none()
    if doc is None:
        raise HTTPException(status_code=404, detail="Document not found")
    return doc


def _member_user_id(membership: OrgMembership) -> Optional[UUID]:
    """The acting user's id, or None for a platform key with no user row."""
    db_id = getattr(getattr(membership, "user", None), "db_id", None)
    return UUID(db_id) if db_id else None


async def _tracking(db: AsyncSession, org_id: UUID, evidence_id: str) -> Optional[EvidenceTracking]:
    return (await db.execute(
        select(EvidenceTracking).where(
            EvidenceTracking.organization_id == org_id,
            EvidenceTracking.evidence_id == evidence_id,
        )
    )).scalar_one_or_none()


async def _linked_documents(
    db: AsyncSession, org_id: UUID, evidence_id: str,
) -> EvidenceDocumentsResponse:
    tracking = await _tracking(db, org_id, evidence_id)
    if tracking is None:
        return EvidenceDocumentsResponse(evidence_id=evidence_id)
    rows = (await db.execute(
        select(EvidenceDocumentLink, GeneratedDocument, User.display_name, User.email)
        .join(GeneratedDocument, GeneratedDocument.id == EvidenceDocumentLink.document_id)
        .outerjoin(User, User.id == EvidenceDocumentLink.created_by_user_id)
        .where(
            EvidenceDocumentLink.organization_id == org_id,
            EvidenceDocumentLink.evidence_tracking_id == tracking.id,
            GeneratedDocument.organization_id == org_id,
        )
        .order_by(GeneratedDocument.title)
    )).all()
    return EvidenceDocumentsResponse(
        evidence_id=evidence_id,
        tracking_id=tracking.id,
        documents=[
            LinkedDocument(
                document_id=doc.id,
                title=doc.title,
                document_type=doc.document_type,
                lifecycle_status=doc.lifecycle_status,
                domain_id=doc.domain_id or "",
                generation_version=doc.generation_version or 0,
                updated_at=doc.updated_at,
                source=link.source,
                linked_at=link.created_at,
                linked_by_user_id=link.created_by_user_id,
                linked_by_name=name or email,
            )
            for link, doc, name, email in rows
        ],
    )


@router.get(
    "/organizations/{org_id}/evidence/{evidence_id}/documents",
    response_model=EvidenceDocumentsResponse,
)
async def list_evidence_documents(
    org_id: UUID,
    evidence_id: str,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """The documents linked to one evidence item, each with its status now."""
    return await _linked_documents(db, org_id, evidence_id)


@router.put(
    "/organizations/{org_id}/evidence/{evidence_id}/documents",
    response_model=EvidenceDocumentsResponse,
)
async def set_evidence_documents(
    org_id: UUID,
    evidence_id: str,
    body: SetEvidenceDocumentsRequest,
    request: Request,
    membership: OrgMembership = Depends(require_org_role("editor")),
    db: AsyncSession = Depends(get_db),
):
    """Replace the set of documents linked to one evidence item.

    Any document type in any lifecycle status may be linked. Links not in
    ``document_ids`` are removed; new ones are recorded as ``manual``.
    """
    tracking = await _tracking(db, org_id, evidence_id)
    if tracking is None:
        raise HTTPException(
            status_code=409,
            detail="Track this evidence item before linking documents to it",
        )
    wanted = list(dict.fromkeys(body.document_ids))
    if wanted:
        found = (await db.execute(
            select(GeneratedDocument).where(
                GeneratedDocument.organization_id == org_id,
                GeneratedDocument.id.in_(wanted),
            )
        )).scalars().all()
        documents = {doc.id: doc for doc in found}
        titles = {doc.id: doc.title for doc in found}
        missing = [str(d) for d in wanted if d not in titles]
        if missing:
            raise HTTPException(
                status_code=404,
                detail=f"No such document in this organisation: {', '.join(missing)}",
            )
    else:
        documents, titles = {}, {}

    existing = (await db.execute(
        select(EvidenceDocumentLink, GeneratedDocument.title)
        .join(GeneratedDocument, GeneratedDocument.id == EvidenceDocumentLink.document_id)
        .where(
            EvidenceDocumentLink.organization_id == org_id,
            EvidenceDocumentLink.evidence_tracking_id == tracking.id,
        )
    )).all()
    current = {link.document_id: (link, title) for link, title in existing}

    user_id = _member_user_id(membership)
    audit = _audit_context(request)
    actor = AuditContext(user_id=user_id, **audit)
    snapshotted: List[str] = []

    def _value(document_id: UUID, title: str, source: str) -> str:
        return _audit_value(document_id, title, evidence_id, source)

    for document_id, (link, title) in current.items():
        if document_id in titles:
            continue
        await db.delete(link)
        await create_audit_entry(
            db, org_id, "evidence_document_link", link.id, "delete", user_id,
            field_name="linked_document",
            old_value=_value(document_id, title, link.source),
            **audit,
        )
        await retire_snapshots(
            db, org_id=org_id, evidence_id=evidence_id, document_id=document_id, actor=actor,
        )

    for document_id in wanted:
        if document_id in current:
            continue
        link = EvidenceDocumentLink(
            organization_id=org_id,
            evidence_tracking_id=tracking.id,
            document_id=document_id,
            source="manual",
            created_by_user_id=user_id,
        )
        db.add(link)
        await db.flush()
        await create_audit_entry(
            db, org_id, "evidence_document_link", link.id, "create", user_id,
            field_name="linked_document",
            new_value=_value(document_id, titles[document_id], "manual"),
            **audit,
        )
        try:
            # A savepoint: an evidence store that refuses the write must not
            # refuse the link. The next change to the document writes it.
            async with db.begin_nested():
                if await write_snapshot(
                    db, tracking=tracking, document=documents[document_id], actor=actor,
                ):
                    snapshotted.append(evidence_id)
        except Exception as exc:  # noqa: BLE001 — see comment above
            logger.warning(
                "Linked-document snapshot not written on link: document=%s evidence=%s org=%s: %s",
                document_id, evidence_id, org_id, exc,
            )

    await db.commit()
    if snapshotted:
        await schedule_assessments(org_id, snapshotted)
    return await _linked_documents(db, org_id, evidence_id)


@router.get(
    "/organizations/{org_id}/documents/{document_id}/evidence",
    response_model=DocumentEvidenceResponse,
)
async def list_document_evidence(
    org_id: UUID,
    document_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """The evidence items one document is linked to."""
    await _org_document(db, org_id, document_id)
    return await _document_evidence(db, org_id, document_id)


async def _document_evidence(db: AsyncSession, org_id: UUID, document_id: UUID) -> DocumentEvidenceResponse:
    rows = (await db.execute(
        select(EvidenceDocumentLink, EvidenceTracking.evidence_id, SCFCatalogEvidence.artifact_title)
        .join(
            EvidenceTracking,
            and_(
                EvidenceTracking.id == EvidenceDocumentLink.evidence_tracking_id,
                EvidenceTracking.organization_id == org_id,
            ),
        )
        .outerjoin(SCFCatalogEvidence, SCFCatalogEvidence.evidence_id == EvidenceTracking.evidence_id)
        .where(
            EvidenceDocumentLink.organization_id == org_id,
            EvidenceDocumentLink.document_id == document_id,
        )
        .order_by(EvidenceTracking.evidence_id)
    )).all()
    return DocumentEvidenceResponse(
        document_id=document_id,
        evidence=[
            LinkedEvidence(
                evidence_id=evidence_id,
                tracking_id=link.evidence_tracking_id,
                title=title,
                source=link.source,
                linked_at=link.created_at,
            )
            for link, evidence_id, title in rows
        ],
    )


@router.post(
    "/organizations/{org_id}/documents/{document_id}/evidence",
    response_model=DocumentEvidenceResponse,
)
async def link_document_evidence(
    org_id: UUID,
    document_id: UUID,
    body: LinkEvidenceRequest,
    request: Request,
    membership: OrgMembership = Depends(require_org_role("editor")),
    db: AsyncSession = Depends(get_db),
):
    """Link one document to several evidence items, as confirmed suggestions.

    Adds only: an item already linked is left as it is, and no link is ever
    removed here. New links are recorded with source ``suggested``. Every
    item must have a tracking record (409 names the ones that do not).
    """
    doc = await _org_document(db, org_id, document_id)
    wanted = list(dict.fromkeys(e.strip() for e in body.evidence_ids if e and e.strip()))
    if wanted:
        trackings = {
            t.evidence_id: t for t in (await db.execute(
                select(EvidenceTracking).where(
                    EvidenceTracking.organization_id == org_id,
                    EvidenceTracking.evidence_id.in_(wanted),
                )
            )).scalars().all()
        }
        missing = [e for e in wanted if e not in trackings]
        if missing:
            raise HTTPException(
                status_code=409,
                detail=f"Track these evidence items before linking documents to them: {', '.join(missing)}",
            )
        already = set((await db.execute(
            select(EvidenceDocumentLink.evidence_tracking_id).where(
                EvidenceDocumentLink.organization_id == org_id,
                EvidenceDocumentLink.document_id == document_id,
            )
        )).scalars().all())
        user_id = _member_user_id(membership)
        audit = _audit_context(request)
        actor = AuditContext(user_id=user_id, **audit)
        snapshotted: List[str] = []
        for evidence_id in wanted:
            tracking = trackings[evidence_id]
            if tracking.id in already:
                continue
            link = EvidenceDocumentLink(
                organization_id=org_id,
                evidence_tracking_id=tracking.id,
                document_id=document_id,
                source="suggested",
                created_by_user_id=user_id,
            )
            db.add(link)
            await db.flush()
            await create_audit_entry(
                db, org_id, "evidence_document_link", link.id, "create", user_id,
                field_name="linked_document",
                new_value=_audit_value(document_id, doc.title, evidence_id, "suggested"),
                **audit,
            )
            try:
                # Same savepoint as the evidence-side link: a refused store
                # write must not refuse the link.
                async with db.begin_nested():
                    if await write_snapshot(db, tracking=tracking, document=doc, actor=actor):
                        snapshotted.append(evidence_id)
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "Linked-document snapshot not written on link: document=%s evidence=%s org=%s: %s",
                    document_id, evidence_id, org_id, exc,
                )
        await db.commit()
        if snapshotted:
            await schedule_assessments(org_id, snapshotted)
    return await _document_evidence(db, org_id, document_id)


@router.get(
    "/organizations/{org_id}/evidence/{evidence_id}/documents/suggestions",
    response_model=EvidenceDocumentSuggestionsResponse,
)
async def list_evidence_document_suggestions(
    org_id: UUID,
    evidence_id: str,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """Documents the matching rule suggests for this item, not yet linked."""
    tracking = await _tracking(db, org_id, evidence_id)
    if tracking is None:
        return EvidenceDocumentSuggestionsResponse(evidence_id=evidence_id)
    matches = await suggestions_for_evidence(db, org_id, tracking)
    return EvidenceDocumentSuggestionsResponse(
        evidence_id=evidence_id,
        tracking_id=tracking.id,
        suggestions=[
            SuggestedDocument(
                document_id=m.document.id,
                title=m.document.title,
                document_type=m.document.document_type,
                lifecycle_status=m.document.lifecycle_status,
                domain_id=m.document.domain_id or "",
                generation_version=m.document.generation_version or 0,
                updated_at=m.document.updated_at,
                shared_controls=m.shared_controls,
            )
            for m in matches
        ],
    )


@router.get(
    "/organizations/{org_id}/documents/{document_id}/evidence/suggestions",
    response_model=DocumentEvidenceSuggestionsResponse,
)
async def list_document_evidence_suggestions(
    org_id: UUID,
    document_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """Tracked evidence items this document matches and is not yet linked to."""
    doc = await _org_document(db, org_id, document_id)
    scope, matches = await suggestions_for_document(db, org_id, doc)
    return DocumentEvidenceSuggestionsResponse(
        document_id=document_id,
        excluded_reason=scope.excluded_reason,
        control_count=len(scope.control_ids),
        suggestions=[
            SuggestedEvidence(
                evidence_id=m.evidence_id,
                tracking_id=m.tracking_id,
                title=m.title,
                shared_controls=m.shared_controls,
            )
            for m in matches
        ],
    )
