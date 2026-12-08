# SPDX-License-Identifier: AGPL-3.0-only
"""Which generated documents to suggest linking to which evidence items.

A document is suggested for an evidence item when all of these hold:

* the document has a scope key (``domain_id`` is not empty), so
  organisation-wide documents such as the ISMS Manual are never suggested;
* it was not built from more than half of the organisation's scoped controls
  (``selected``); a document that wide counts as organisation-wide too;
* it is not superseded: its scope is one the organisation's document structure
  still produces (``scopes.is_current``, the test the Documents page uses), so a
  document a structure switch replaced is never offered in place of its
  successor;
* its ``input_components.control_ids`` include a control the catalogue maps the
  evidence item to;
* the item is tracked in this organisation (``is_tracked``), and the document
  is not already linked to it.

The catalogue relationship is read from both sides and unioned, as the
Control Library and the engagement drawer read it: the evidence row's
``control_mappings`` and the control row's ``evidence_requests``. Retired
evidence rows are left out. Suggestions are worked out on every read, so a
catalogue update moves them and leaves existing links alone.

Nothing here links anything. A person confirms a suggestion, and the link is
then stored with source ``suggested``.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Dict, Iterable, List, Optional, Set
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from catalog_models import SCFCatalogControl, SCFCatalogEvidence
from models import (
    DocGenSettings, EvidenceDocumentLink, EvidenceTracking, GeneratedDocument, ScopedControl,
)
from services.doc_gen import scopes

#: A document built from more than this share of the scoped controls is
#: treated as organisation-wide and never suggested.
BROAD_SHARE = 0.5

REASON_NO_SCOPE_KEY = "no_scope_key"
REASON_TOO_BROAD = "too_broad"
REASON_SUPERSEDED = "superseded"


@dataclass
class DocumentScope:
    """One document as the matching rule sees it."""

    document: GeneratedDocument
    control_ids: Set[str]
    #: Why the document is never suggested; None when it can be.
    excluded_reason: Optional[str] = None


@dataclass
class EvidenceMatch:
    evidence_id: str
    tracking_id: UUID
    title: Optional[str]
    shared_controls: List[str] = field(default_factory=list)


@dataclass
class DocumentMatch:
    document: GeneratedDocument
    shared_controls: List[str] = field(default_factory=list)


def _control_ids(document: GeneratedDocument) -> Set[str]:
    raw = (document.input_components or {}).get("control_ids") or []
    return {str(c) for c in raw if c}


async def scoped_control_count(db: AsyncSession, org_id: UUID) -> int:
    return (await db.execute(
        select(func.count()).select_from(ScopedControl).where(
            ScopedControl.organization_id == org_id,
            ScopedControl.selected.is_(True),
        )
    )).scalar_one()


async def document_profile(db: AsyncSession, org_id: UUID) -> scopes.Profile:
    """The organisation's document structure, as the Documents page reads it."""
    name = (await db.execute(
        select(DocGenSettings.document_profile).where(DocGenSettings.organization_id == org_id)
    )).scalar_one_or_none()
    return scopes.get_profile(name)


def document_scope(
    document: GeneratedDocument,
    scoped_count: int,
    profile: Optional[scopes.Profile] = None,
) -> DocumentScope:
    """The document's controls, and why it is excluded if it is."""
    controls = _control_ids(document)
    reason: Optional[str] = None
    if not (document.domain_id or "").strip():
        reason = REASON_NO_SCOPE_KEY
    elif profile is not None and not scopes.is_current(
        profile, document.generator_name, document.domain_id or "",
    ):
        reason = REASON_SUPERSEDED
    elif len(controls) > scoped_count * BROAD_SHARE:
        reason = REASON_TOO_BROAD
    return DocumentScope(document=document, control_ids=controls, excluded_reason=reason)


async def evidence_controls(
    db: AsyncSession, evidence_ids: Optional[Iterable[str]] = None,
) -> Dict[str, Set[str]]:
    """evidence_id -> the controls the catalogue maps it to, both sides unioned.

    Retired (``deprecated``) evidence rows are left out. ``evidence_ids``
    narrows the result; None returns every active row.
    """
    wanted = set(evidence_ids) if evidence_ids is not None else None
    result: Dict[str, Set[str]] = {}
    rows = (await db.execute(
        select(SCFCatalogEvidence.evidence_id, SCFCatalogEvidence.control_mappings)
        .where(SCFCatalogEvidence.status != "deprecated")
    )).all()
    for evidence_id, mappings in rows:
        if wanted is not None and evidence_id not in wanted:
            continue
        result[evidence_id] = {str(c) for c in (mappings or []) if c}
    controls = (await db.execute(
        select(SCFCatalogControl.scf_id, SCFCatalogControl.evidence_requests)
    )).all()
    for scf_id, requested in controls:
        for evidence_id in requested or []:
            if evidence_id in result:
                result[evidence_id].add(scf_id)
    return result


async def suggestions_for_document(
    db: AsyncSession, org_id: UUID, document: GeneratedDocument,
) -> tuple[DocumentScope, List[EvidenceMatch]]:
    """Tracked evidence items the document matches and is not yet linked to."""
    scope = document_scope(
        document, await scoped_control_count(db, org_id), await document_profile(db, org_id),
    )
    if scope.excluded_reason is not None or not scope.control_ids:
        return scope, []

    tracked = (await db.execute(
        select(EvidenceTracking.id, EvidenceTracking.evidence_id).where(
            EvidenceTracking.organization_id == org_id,
            EvidenceTracking.is_tracked.is_(True),
        )
    )).all()
    if not tracked:
        return scope, []
    linked = set((await db.execute(
        select(EvidenceDocumentLink.evidence_tracking_id).where(
            EvidenceDocumentLink.organization_id == org_id,
            EvidenceDocumentLink.document_id == document.id,
        )
    )).scalars().all())

    mapping = await evidence_controls(db, [evidence_id for _, evidence_id in tracked])
    titles = dict((await db.execute(
        select(SCFCatalogEvidence.evidence_id, SCFCatalogEvidence.artifact_title).where(
            SCFCatalogEvidence.evidence_id.in_([evidence_id for _, evidence_id in tracked])
        )
    )).all())

    matches: List[EvidenceMatch] = []
    for tracking_id, evidence_id in tracked:
        if tracking_id in linked:
            continue
        shared = mapping.get(evidence_id, set()) & scope.control_ids
        if shared:
            matches.append(EvidenceMatch(
                evidence_id=evidence_id,
                tracking_id=tracking_id,
                title=titles.get(evidence_id),
                shared_controls=sorted(shared),
            ))
    matches.sort(key=lambda m: m.evidence_id)
    return scope, matches


async def suggestions_for_evidence(
    db: AsyncSession, org_id: UUID, tracking: EvidenceTracking,
) -> List[DocumentMatch]:
    """Documents that match one tracked evidence item and are not linked to it."""
    if not tracking.is_tracked:
        return []
    mapped = (await evidence_controls(db, [tracking.evidence_id])).get(tracking.evidence_id, set())
    if not mapped:
        return []
    linked = set((await db.execute(
        select(EvidenceDocumentLink.document_id).where(
            EvidenceDocumentLink.organization_id == org_id,
            EvidenceDocumentLink.evidence_tracking_id == tracking.id,
        )
    )).scalars().all())
    scoped_count = await scoped_control_count(db, org_id)
    profile = await document_profile(db, org_id)
    documents = (await db.execute(
        select(GeneratedDocument).where(
            GeneratedDocument.organization_id == org_id,
            GeneratedDocument.domain_id != "",
        )
    )).scalars().all()

    matches: List[DocumentMatch] = []
    for document in documents:
        if document.id in linked:
            continue
        scope = document_scope(document, scoped_count, profile)
        if scope.excluded_reason is not None:
            continue
        shared = scope.control_ids & mapped
        if shared:
            matches.append(DocumentMatch(document=document, shared_controls=sorted(shared)))
    matches.sort(key=lambda m: (m.document.document_type, m.document.title))
    return matches
