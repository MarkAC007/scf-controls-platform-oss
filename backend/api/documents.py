# SPDX-License-Identifier: AGPL-3.0-only
"""Document generation API.

**Tenancy.** Every query filters on ``membership.organization_id`` — the value
the auth dependency resolved from the user's membership — and never on the
``org_id`` path parameter directly. The two are equal whenever the dependency
passed, which is exactly why using the wrong one is a defect that is invisible
in testing: it only diverges the day the dependency changes. Documents are
looked up by ``(id, organization_id)`` together, so a valid document id from
another tenant is a 404, not a leak.

**Authorisation.** Reads need viewer. Editing a section needs editor.
Approving, publishing, enabling the feature, and acknowledging the SCF licence
need admin. That split is the point of the lifecycle: the person who writes the
policy must not be the person who signs it off alone.
"""
import base64
import json
import logging
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import delete as sa_delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from auth import OrgMembership, require_org_role
from celery_app import celery_app
from database import get_db
from models import (
    CustomRiskControlMapping,
    DocGenSettings,
    DocumentApprovalRequest,
    DocumentPublication,
    DocumentSection,
    DocumentTransition,
    DocumentVersion,
    EvidenceDocumentLink,
    GeneratedDocument,
    Organization,
)
from services.audit_service import (
    create_audit_entry,
    detect_action_source,
    get_client_ip,
    get_user_agent,
)
from services.evidence_document_snapshots import (
    AuditContext,
    refresh_linked_snapshots,
    schedule_assessments,
)
from services.doc_gen import lifecycle, scopes, signoff
from services.doc_gen.licence import (
    ACKNOWLEDGEMENT_TEXT,
    LICENCE_TEXT_VERSION,
    platform_kill_switch_engaged,
)
from services.doc_gen.registry import GeneratorNotFound, all_generators, get_generator
from services.doc_gen.renderer import export_markdown, render_pdf, safe_filename
from services.doc_gen.section_parser import section_body_from_markdown
from services.doc_gen.staleness import NOT_STALE, Staleness, assess_documents
from services.doc_gen.tier2 import display_doc_version

logger = logging.getLogger(__name__)

router = APIRouter(tags=["documents"])


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------


class GeneratorInfo(BaseModel):
    name: str
    display_name: str
    tier: int
    document_type: str
    is_derivative: bool
    domain_scoped: bool
    description: str


class DomainOption(BaseModel):
    """A domain the organisation can actually generate a domain-scoped document for.

    The list is derived from the same name-to-identifier mapping the generator
    itself uses (``services.doc_gen.context`` groups controls by the catalog
    domain's ``identifier``, looked up from the control's ``scf_domain`` name).
    Deriving it any other way -- from the SCF ID prefix, say -- would let the
    picker offer a domain the generator then finds empty.
    """

    identifier: str
    name: str
    control_count: int


class ScopeOption(BaseModel):
    """One document a profiled generator can produce: a domain, bundle or topic."""

    key: str
    kind: str
    title: str
    domains: List[str]
    control_count: int
    #: A grouped procedure's member topic keys; empty for anything else.
    topics: List[str] = []


class GeneratorScopes(BaseModel):
    #: domain | bundle | topic | none (see bundles.yaml)
    mode: str
    scopes: List[ScopeOption]


class ScopesResponse(BaseModel):
    profile: str
    fold_standards: bool
    generators: Dict[str, GeneratorScopes]


class MapDomain(BaseModel):
    identifier: str
    name: str
    control_count: int


class MapControl(BaseModel):
    scf_id: str
    name: str
    domain: str


class MapScope(BaseModel):
    key: str
    kind: str
    title: str
    domains: List[str]
    #: The in-scope controls this document covers, exactly. Topic procedures
    #: take named control families, so a domain prefix is not enough to say.
    controls: List[str]


class MapGenerator(BaseModel):
    display_name: str
    mode: str
    scopes: List[MapScope]


class DocumentMapResponse(BaseModel):
    """Which document each in-scope control lands in, under the current profile."""

    profile: str
    profile_display_name: str
    fold_standards: bool
    domains: List[MapDomain]
    controls: List[MapControl]
    generators: Dict[str, MapGenerator]


class ProfileInfo(BaseModel):
    name: str
    display_name: str
    description: str
    recommended_for: str
    generators: Dict[str, str]
    fold_standards: bool
    bundles: List[Dict[str, Any]]
    #: The procedures the profile produces in topic mode; empty otherwise.
    topics: List[Dict[str, Any]] = []


class PreviewScope(BaseModel):
    key: str
    title: str


class PreviewProcedure(BaseModel):
    key: str
    title: str
    #: Set when the organisation has a stored document under this key.
    document_id: Optional[str] = None
    lifecycle_status: Optional[str] = None
    #: Superseded entries: the target structure's procedures that take over.
    replaced_by: List[PreviewScope] = []
    #: Created entries: stored procedures whose text the first draft starts from.
    seeded_from: List[PreviewScope] = []
    #: Kept entries: superseded today, current again under the target.
    restored: bool = False


class PreviewProcedures(BaseModel):
    superseded: List[PreviewProcedure] = []
    created: List[PreviewProcedure] = []
    kept: List[PreviewProcedure] = []


class PreviewCount(BaseModel):
    #: Current documents the switch would supersede, and how many of those
    #: are approved or published.
    superseded: int = 0
    signed_off: int = 0


class ProfilePreviewResponse(BaseModel):
    current: PreviewScope
    target: PreviewScope
    procedures: PreviewProcedures
    counts: Dict[str, PreviewCount]
    superseded_total: int = 0
    signed_off_total: int = 0


class GenerationRequestItem(BaseModel):
    generator: str
    #: The scope key: a domain ("IAC"), bundle ("B-ACCESS") or topic
    #: ("T-INCIDENT"), as listed by GET .../documents/scopes.
    domain_id: Optional[str] = None


class GenerateRequest(BaseModel):
    requests: List[GenerationRequestItem] = Field(..., min_length=1, max_length=40)
    force: bool = False


class GenerateResponse(BaseModel):
    task_id: str
    queued: int


class DocumentSummary(BaseModel):
    id: str
    generator_name: str
    document_type: str
    domain_id: str
    title: str
    lifecycle_status: str
    tier: int
    is_derivative: bool
    generation_version: int
    catalog_version: Optional[str] = None
    #: Operative sections only. A ``pending_retirement`` section is a ghost the
    #: generator no longer produces, kept for a human to dispose of; counting it
    #: made a Statement of Applicability claim 71 sections when 33 of them were
    #: awaiting deletion, which is not a count of anything the document says.
    section_count: int = 0
    conflict_count: int = 0
    edited_count: int = 0
    pending_retirement_count: int = 0
    #: The organisation's inputs have moved since this document was generated.
    #: Advisory only -- nothing auto-regenerates. See
    #: :mod:`services.doc_gen.staleness` for what is compared and what is not.
    is_stale: bool = False
    stale_reason: Optional[str] = None
    #: domain | bundle | topic, or "" for an organisation-level document.
    scope_kind: str = ""
    scope_domains: List[str] = []
    #: Produced under a document profile the organisation no longer uses.
    #: Kept, readable and exportable, but not its current document.
    superseded: bool = False
    #: For a superseded document: the display name of the structure that
    #: superseded it, and the current documents that now cover its controls.
    superseded_under: Optional[str] = None
    superseded_by: List[Dict[str, str]] = []
    updated_at: Optional[str] = None
    #: Whether the delete route would accept this document, and when it would
    #: not, the reason in words fit to show. Deleting is offered for a draft
    #: that was never approved, and for a draft left behind by a change of
    #: document structure. See :func:`_delete_blocks`.
    can_delete: bool = False
    delete_blocked_reason: Optional[str] = None


class SectionOut(BaseModel):
    section_id: str
    heading_text: str
    heading_level: int
    ordinal: int
    status: str
    human_edited: bool
    control_ids: List[str] = []
    edited_at: Optional[str] = None


class DocumentDetail(DocumentSummary):
    merged_content: str
    sections: List[SectionOut] = []
    available_transitions: List[Dict[str, str]] = []
    #: Sign-off (#1405): what the current user may do next, the open approval
    #: request, the admins who could be asked, and the record as it stands.
    available_actions: Dict[str, Any] = {}
    approval_request: Optional[Dict[str, Any]] = None
    approver_candidates: List[Dict[str, Any]] = []
    signoff: Optional[Dict[str, Any]] = None
    #: Live publication (#1404): the published copy that stays live while a
    #: new draft is worked on. ``next_version_label`` is what the draft will be
    #: published as; ``changed_since_publication`` counts sections edited
    #: after the live copy was published.
    live_publication: Optional[Dict[str, Any]] = None
    next_version_label: Optional[str] = None
    changed_since_publication: Optional[int] = None
    #: sha256 of the stored text an approver would sign now -- the fingerprint
    #: the sign dialog shows, and the one approving records.
    content_sha256: Optional[str] = None
    #: True when ``merged_content`` is the live publication rather than the
    #: working copy -- a viewer looking at a document with a draft open.
    showing_publication: bool = False


class SectionEditRequest(BaseModel):
    content: str


class SectionResolveRequest(BaseModel):
    """One human decision about one section's merge state.

    ``keep_mine`` / ``take_generated`` answer a conflict; ``retire`` / ``keep``
    answer a pending retirement. The pairing is enforced in the route rather
    than in the schema so a misapplied choice returns 409 (this section is not
    in that state) rather than 422 (that is not a word) -- the two mean very
    different things to a client that has just raced another editor.
    """

    choice: str = Field(..., pattern="^(keep_mine|take_generated|retire|keep)$")


class SectionResolveResponse(BaseModel):
    ok: bool
    section_id: str
    status: str
    removed: bool
    conflict_count: int
    pending_retirement_count: int
    lifecycle_status: str


class GeneratedSectionOut(BaseModel):
    """What the generator wrote for one section, in one version snapshot."""

    section_id: str
    version: int
    heading_text: Optional[str] = None
    content: Optional[str] = None
    available: bool
    current_content: str


class TransitionRequest(BaseModel):
    """The original lifecycle door, kept for existing callers (the MCP server).

    It enforces the sign-off rules too: moving to ``in_review`` opens an
    approval request (``approver_user_ids`` optional, default every admin who
    did not prepare the document), and moving to ``approved`` needs
    ``attestation`` and ``signature_name``.
    """
    to_status: str
    reason: Optional[str] = None
    approver_user_ids: Optional[List[UUID]] = None
    attestation: Optional[bool] = None
    signature_name: Optional[str] = None


class ApprovalRequestIn(BaseModel):
    approver_user_ids: List[UUID]
    note: Optional[str] = Field(None, max_length=4000)


class RequestChangesIn(BaseModel):
    reason: str = Field(..., max_length=4000)


class ApproveIn(BaseModel):
    attestation: bool
    signature_name: str = Field(..., max_length=255)


class SettingsOut(BaseModel):
    enabled: bool
    derivative_generators_enabled: bool
    licence_acknowledged: bool
    licence_acknowledged_at: Optional[str] = None
    licence_acknowledged_by_email: Optional[str] = None
    licence_text_version: Optional[str] = None
    daily_generation_limit: int
    platform_disabled: bool
    acknowledgement_text: str
    document_profile: str = "granular"
    profiles: List[ProfileInfo] = []
    allow_self_approval: bool = False


class SettingsUpdate(BaseModel):
    enabled: Optional[bool] = None
    derivative_generators_enabled: Optional[bool] = None
    acknowledge_licence: bool = False
    document_profile: Optional[str] = None
    allow_self_approval: Optional[bool] = None


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _actor_id(membership: OrgMembership) -> Optional[UUID]:
    db_id = membership.user.db_id
    return UUID(db_id) if db_id else None


def _actor(membership: OrgMembership) -> "signoff.Actor":
    return signoff.Actor(
        user_id=_actor_id(membership), email=membership.user.email, role=membership.role
    )


async def _viewer_publication(
    db: AsyncSession, membership: OrgMembership, document: GeneratedDocument
) -> Optional[DocumentPublication]:
    """The live publication a viewer is served instead of the working copy.

    A viewer reads the organisation's policy, not somebody's draft of the next
    one: while a published document is being reworked, viewers keep getting
    the published text (#1404). Editors and admins see both.
    """
    if membership.role != "viewer" or document.lifecycle_status == lifecycle.STATUS_PUBLISHED:
        return None
    return await signoff.live_publication(db, document)


async def _snapshot_allowed(db: AsyncSession, document: GeneratedDocument) -> bool:
    """Linked evidence keeps the published copy while a draft is worked on.

    With a live publication, only publishing writes a new snapshot; edits and
    review steps on the draft do not. A document never published keeps the old
    behaviour (every change snapshots).
    """
    if document.lifecycle_status == lifecycle.STATUS_PUBLISHED:
        return True
    return await signoff.live_publication(db, document) is None


async def _load_document(
    db: AsyncSession, document_id: UUID, organization_id: UUID, *, with_sections: bool = True
) -> GeneratedDocument:
    """Fetch one document scoped to the caller's organisation.

    The organisation predicate is part of the lookup, not a check afterwards.
    A document that exists but belongs to another tenant is indistinguishable
    from one that does not exist, which is what it should be.
    """
    stmt = select(GeneratedDocument).where(
        GeneratedDocument.id == document_id,
        GeneratedDocument.organization_id == organization_id,
    )
    if with_sections:
        stmt = stmt.options(selectinload(GeneratedDocument.sections))
    document = (await db.execute(stmt)).scalar_one_or_none()
    if document is None:
        raise HTTPException(status_code=404, detail="Document not found")
    return document


async def _section_stats(db: AsyncSession, document_ids: List[UUID]) -> Dict[UUID, Dict[str, int]]:
    """Per-document section tallies, in one query rather than N.

    ``total`` counts *operative* sections. Retiring sections are counted
    separately and excluded here on purpose: they are content the generator has
    stopped producing, held only until someone disposes of them, so reporting
    them as part of "how big is this document" overstates it by however many
    ghosts a scope change left behind.
    """
    if not document_ids:
        return {}
    retiring = DocumentSection.status == "pending_retirement"
    rows = (await db.execute(
        select(
            DocumentSection.document_id,
            func.count().filter(~retiring).label("total"),
            func.count().filter(DocumentSection.status == "conflict").label("conflicts"),
            func.count().filter(DocumentSection.human_edited.is_(True)).label("edited"),
            func.count().filter(retiring).label("pending_retirement"),
        )
        .where(DocumentSection.document_id.in_(document_ids))
        .group_by(DocumentSection.document_id)
    )).all()
    return {
        r.document_id: {
            "total": r.total,
            "conflicts": r.conflicts,
            "edited": r.edited,
            "pending_retirement": r.pending_retirement,
        }
        for r in rows
    }


def _scope_kind(document: GeneratedDocument) -> str:
    if not document.domain_id:
        return ""
    found = scopes.scope_for_stored_key(document.domain_id)
    return found.kind if found else scopes.KIND_DOMAIN


def _summary(
    document: GeneratedDocument,
    stats: Dict[str, int],
    staleness: Optional[Staleness] = None,
    profile: Optional["scopes.Profile"] = None,
    delete_block: Optional[str] = "",
) -> DocumentSummary:
    staleness = staleness or NOT_STALE
    kind = _scope_kind(document)
    superseded = bool(
        profile is not None
        and not scopes.is_current(profile, document.generator_name, document.domain_id or "")
    )
    successors = (
        scopes.covering(profile, document.generator_name, document.domain_id or "")
        if superseded else []
    )
    return DocumentSummary(
        id=str(document.id),
        generator_name=document.generator_name,
        document_type=document.document_type,
        domain_id=document.domain_id or "",
        title=document.title,
        lifecycle_status=document.lifecycle_status,
        tier=document.tier,
        is_derivative=document.is_derivative,
        generation_version=document.generation_version,
        catalog_version=document.catalog_version,
        section_count=stats.get("total", 0),
        conflict_count=stats.get("conflicts", 0),
        edited_count=stats.get("edited", 0),
        pending_retirement_count=stats.get("pending_retirement", 0),
        is_stale=staleness.is_stale,
        stale_reason=staleness.reason,
        scope_kind=kind,
        scope_domains=list(
            getattr(document, "scope_domains", None)
            or ([document.domain_id] if kind == "domain" else [])
        ),
        superseded=superseded,
        superseded_under=profile.display_name if superseded else None,
        superseded_by=[
            {"key": s.key, "title": s.document_title or s.title} for s in successors
        ],
        updated_at=document.updated_at.isoformat() if document.updated_at else None,
        # ``""`` means the caller did not work it out: say nothing either way.
        can_delete=delete_block is None,
        delete_blocked_reason=delete_block or None,
    )


def _plural(count: int, noun: str) -> str:
    return f"{count} {noun}" if count == 1 else f"{count} {noun}s"


async def _delete_blocks(
    db: AsyncSession,
    organization_id: UUID,
    documents: List[GeneratedDocument],
    profile: "scopes.Profile",
) -> Dict[UUID, Optional[str]]:
    """Why each document cannot be deleted, or ``None`` when it can.

    Deleting is for clearing out what was never relied on: a draft nobody
    approved, or a draft left behind when the organisation changed its
    document structure. A document somebody signed, or that something else
    points at, is a record and stays:

    * in review, approved or published: refused;
    * a published copy is live (a published document being reworked): refused;
    * approved or published at some point: refused, unless superseded;
    * linked as evidence, or named on a risk's control link: refused, so the
      link is removed deliberately rather than dropped by a cascade.

    Four set-based reads serve the whole list. The same function decides for
    the list (what the menu offers) and for the delete route (what is done),
    so the two cannot disagree.
    """
    ids = [d.id for d in documents]
    if not ids:
        return {}

    signed_before = set((await db.execute(
        select(DocumentTransition.document_id).where(
            DocumentTransition.document_id.in_(ids),
            DocumentTransition.to_status.in_(
                [lifecycle.STATUS_APPROVED, lifecycle.STATUS_PUBLISHED]
            ),
        ).distinct()
    )).scalars().all())
    published_before: set = set()
    live: set = set()
    for doc_id, superseded_at in (await db.execute(
        select(DocumentPublication.document_id, DocumentPublication.superseded_at).where(
            DocumentPublication.document_id.in_(ids)
        )
    )).all():
        published_before.add(doc_id)
        if superseded_at is None:
            live.add(doc_id)
    evidence_links = dict((await db.execute(
        select(EvidenceDocumentLink.document_id, func.count()).where(
            EvidenceDocumentLink.organization_id == organization_id,
            EvidenceDocumentLink.document_id.in_(ids),
        ).group_by(EvidenceDocumentLink.document_id)
    )).all())
    risk_links = dict((await db.execute(
        select(CustomRiskControlMapping.document_id, func.count()).where(
            CustomRiskControlMapping.organization_id == organization_id,
            CustomRiskControlMapping.document_id.in_(ids),
        ).group_by(CustomRiskControlMapping.document_id)
    )).all())

    out: Dict[UUID, Optional[str]] = {}
    for d in documents:
        superseded = not scopes.is_current(profile, d.generator_name, d.domain_id or "")
        reason: Optional[str] = None
        if d.lifecycle_status == lifecycle.STATUS_IN_REVIEW:
            reason = (
                "Delete is not offered while a document is in review. "
                "Withdraw the request first."
            )
        elif d.lifecycle_status == lifecycle.STATUS_APPROVED:
            reason = "An approved document is kept as a record and cannot be deleted."
        elif d.lifecycle_status == lifecycle.STATUS_PUBLISHED:
            reason = "A published document is kept as a record and cannot be deleted."
        elif d.id in live:
            reason = (
                "A published copy of this document is live, so it is kept as a record "
                "and cannot be deleted."
            )
        elif not superseded and (d.id in signed_before or d.id in published_before):
            reason = (
                "This document has been approved or published before, so it is kept "
                "as a record and cannot be deleted."
            )
        elif evidence_links.get(d.id):
            reason = (
                "This document is linked as evidence to "
                f"{_plural(evidence_links[d.id], 'evidence item')}. Remove the link first."
            )
        elif risk_links.get(d.id):
            reason = (
                "This document is named on "
                f"{_plural(risk_links[d.id], 'risk control link')}. Remove it there first."
            )
        out[d.id] = reason
    return out


def _profile_of(settings: Optional[DocGenSettings]) -> "scopes.Profile":
    return scopes.get_profile(settings.document_profile if settings else None)


def _profile_infos() -> List[ProfileInfo]:
    out = []
    for name in scopes.profile_names():
        p = scopes.get_profile(name)
        out.append(ProfileInfo(
            name=p.name, display_name=p.display_name, description=p.description,
            recommended_for=p.recommended_for, generators=dict(p.generators),
            fold_standards=p.fold_standards,
            bundles=[{"key": b.key, "title": b.title, "domains": list(b.domains)}
                     for b in p.bundles],
            topics=[{"key": t.key, "title": t.title, "topics": [m.key for m in t.members]}
                    for t in p.topics],
        ))
    return out


async def _get_settings(db: AsyncSession, organization_id: UUID) -> Optional[DocGenSettings]:
    return (await db.execute(
        select(DocGenSettings).where(DocGenSettings.organization_id == organization_id)
    )).scalar_one_or_none()


# ---------------------------------------------------------------------------
# Generators + settings
# ---------------------------------------------------------------------------


@router.get("/organizations/{org_id}/documents/generators", response_model=List[GeneratorInfo])
async def list_generators(
    org_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
):
    """List available generators and their derivation classification."""
    return [
        GeneratorInfo(
            name=g.name, display_name=g.display_name, tier=g.tier,
            document_type=g.document_type, is_derivative=g.is_derivative,
            domain_scoped=g.domain_scoped, description=g.description,
        )
        for g in all_generators()
    ]


@router.get(
    "/organizations/{org_id}/documents/domains",
    response_model=List[DomainOption],
)
async def list_generatable_domains(
    org_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """Domains that have at least one in-scope control.

    The generate panel needs this to offer domain-scoped generators. Without it
    the picker has nothing to show and Tier 2 generation cannot be started from
    the UI at all.
    """
    from catalog_models import SCFCatalogControl, SCFCatalogDomain
    from models import ScopedControl

    result = await db.execute(
        select(
            SCFCatalogDomain.identifier,
            SCFCatalogDomain.name,
            func.count(ScopedControl.id),
        )
        .select_from(ScopedControl)
        .join(SCFCatalogControl, SCFCatalogControl.scf_id == ScopedControl.scf_id)
        .join(SCFCatalogDomain, SCFCatalogDomain.name == SCFCatalogControl.scf_domain)
        .where(ScopedControl.organization_id == membership.organization_id)
        .where(ScopedControl.selected.is_(True))
        .group_by(SCFCatalogDomain.identifier, SCFCatalogDomain.name, SCFCatalogDomain.order)
        .order_by(SCFCatalogDomain.order)
    )
    return [
        DomainOption(identifier=identifier, name=name, control_count=count)
        for identifier, name, count in result.all()
    ]


async def _scoped_controls(db: AsyncSession, organization_id):
    """The organisation's selected controls with their domains, in catalog order.

    Returns ``(rows, domains, pairs)``: rows of ``(scf_id, domain identifier,
    domain name, control name)``, the distinct ``(identifier, name)`` domains
    in order, and the ``(scf_id, identifier)`` pairs ``scopes`` works on.
    """
    from catalog_models import SCFCatalogControl, SCFCatalogDomain
    from models import ScopedControl

    rows = (await db.execute(
        select(ScopedControl.scf_id, SCFCatalogDomain.identifier, SCFCatalogDomain.name,
               SCFCatalogControl.control_name)
        .select_from(ScopedControl)
        .join(SCFCatalogControl, SCFCatalogControl.scf_id == ScopedControl.scf_id)
        .join(SCFCatalogDomain, SCFCatalogDomain.name == SCFCatalogControl.scf_domain)
        .where(ScopedControl.organization_id == organization_id)
        .where(ScopedControl.selected.is_(True))
        .order_by(SCFCatalogDomain.order, ScopedControl.scf_id)
    )).all()
    domains: List[tuple] = []
    for _, ident, name, _ in rows:
        if (ident, name) not in domains:
            domains.append((ident, name))
    pairs = [(scf_id, ident) for scf_id, ident, _, _ in rows]
    return rows, domains, pairs


def build_profile_preview(
    current: "scopes.Profile",
    target: "scopes.Profile",
    documents: List[Any],
    domains: List[tuple],
    pairs: List[tuple],
) -> ProfilePreviewResponse:
    """What switching from ``current`` to ``target`` does to stored documents.

    Pure: ``documents`` need only ``id``, ``generator_name``, ``domain_id``,
    ``title`` and ``lifecycle_status``. Nothing is written; the switch itself
    stays a settings write and supersession stays a read-time flag.
    """
    def in_scope(profile, name):
        return [
            s for s in scopes.scopes_for(profile, name, domains, pairs)
            if any(s.includes(scf_id, ident) for scf_id, ident in pairs)
        ]

    def label(scope) -> PreviewScope:
        return PreviewScope(key=scope.key, title=scope.document_title or scope.title)

    counts: Dict[str, PreviewCount] = {}
    for name in scopes.PROFILED_GENERATORS:
        count = PreviewCount()
        for d in documents:
            if d.generator_name != name:
                continue
            key = d.domain_id or ""
            if scopes.is_current(current, name, key) and not scopes.is_current(target, name, key):
                count.superseded += 1
                if d.lifecycle_status in (lifecycle.STATUS_APPROVED, lifecycle.STATUS_PUBLISHED):
                    count.signed_off += 1
        counts[name] = count

    name = "procedure"
    target_scopes = in_scope(target, name)
    target_keys = {s.key for s in target_scopes}
    stored = {
        (d.domain_id or "").upper(): d for d in documents if d.generator_name == name
    }
    out = PreviewProcedures()
    for key, d in stored.items():
        now = scopes.is_current(current, name, key)
        then = scopes.is_current(target, name, key)
        entry = PreviewProcedure(
            key=key, title=d.title, document_id=str(d.id),
            lifecycle_status=d.lifecycle_status,
        )
        if then:
            entry.restored = not now
            out.kept.append(entry)
        elif now:
            entry.replaced_by = [
                label(s) for s in scopes.covering(target, name, key)
                if s.key in target_keys
            ]
            out.superseded.append(entry)
    for scope in target_scopes:
        if scope.key in stored:
            continue
        out.created.append(PreviewProcedure(
            key=scope.key, title=scope.document_title or scope.title,
            seeded_from=[
                PreviewScope(key=m.key, title=stored[m.key].title)
                for m in scopes.descendants(scope) if m.key in stored
            ],
        ))
    order = [s.key for s in target_scopes]
    out.kept.sort(key=lambda e: order.index(e.key) if e.key in order else len(order))
    out.superseded.sort(key=lambda e: e.title)
    return ProfilePreviewResponse(
        current=PreviewScope(key=current.name, title=current.display_name),
        target=PreviewScope(key=target.name, title=target.display_name),
        procedures=out,
        counts=counts,
        superseded_total=sum(c.superseded for c in counts.values()),
        signed_off_total=sum(c.signed_off for c in counts.values()),
    )


@router.get(
    "/organizations/{org_id}/documents/profile-preview",
    response_model=ProfilePreviewResponse,
)
async def preview_profile_switch(
    org_id: UUID,
    profile: str = Query(..., description="The document structure to preview switching to"),
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """What a switch to ``profile`` would supersede, create and keep.

    Read-only. The settings card shows this before the switch is confirmed.
    """
    if profile not in scopes.profile_names():
        raise HTTPException(status_code=422, detail=f"Unknown document profile: {profile}")
    _, domains, pairs = await _scoped_controls(db, membership.organization_id)
    documents = (await db.execute(
        select(GeneratedDocument).where(
            GeneratedDocument.organization_id == membership.organization_id,
            GeneratedDocument.generator_name.in_(scopes.PROFILED_GENERATORS),
        )
    )).scalars().all()
    current = _profile_of(await _get_settings(db, membership.organization_id))
    return build_profile_preview(
        current, scopes.get_profile(profile), list(documents), domains, pairs,
    )


@router.get("/organizations/{org_id}/documents/scopes", response_model=ScopesResponse)
async def list_scopes(
    org_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """What each profiled generator can produce under the organisation's profile.

    Only scopes with at least one in-scope control are listed, each with its
    control count, so the generate panel never offers an empty document.
    """
    rows, domains, pairs = await _scoped_controls(db, membership.organization_id)

    profile = _profile_of(await _get_settings(db, membership.organization_id))
    generators: Dict[str, GeneratorScopes] = {}
    for name in scopes.PROFILED_GENERATORS:
        options = []
        for scope in scopes.scopes_for(profile, name, domains, pairs):
            count = sum(1 for scf_id, ident in pairs if scope.includes(scf_id, ident))
            if count:
                options.append(ScopeOption(
                    key=scope.key, kind=scope.kind,
                    title=scope.document_title or scope.title,
                    domains=list(scope.domains), control_count=count,
                    topics=[m.key for m in scope.members],
                ))
        generators[name] = GeneratorScopes(
            mode=profile.mode_for(name) or scopes.MODE_NONE, scopes=options,
        )
    return ScopesResponse(
        profile=profile.name, fold_standards=profile.fold_standards,
        generators=generators,
    )


@router.get("/organizations/{org_id}/documents/map", response_model=DocumentMapResponse)
async def document_map(
    org_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """Every in-scope control and the policy, standard and procedure it lands in.

    Answers "which document is this control in?" under the organisation's
    document profile. Read-only; the same computation as ``/documents/scopes``
    with the membership spelled out per control.
    """
    rows, domains, pairs = await _scoped_controls(db, membership.organization_id)
    profile = _profile_of(await _get_settings(db, membership.organization_id))

    generators: Dict[str, MapGenerator] = {}
    for name in scopes.PROFILED_GENERATORS:
        options = []
        for scope in scopes.scopes_for(profile, name, domains, pairs):
            members = [scf_id for scf_id, ident in pairs if scope.includes(scf_id, ident)]
            if members:
                # The domains this document actually draws on: a bundle names
                # every domain it could hold, most of which may be out of scope.
                drawn = {ident for scf_id, ident in pairs if scope.includes(scf_id, ident)}
                options.append(MapScope(
                    key=scope.key, kind=scope.kind,
                    title=scope.document_title or scope.title,
                    domains=[i for i, _ in domains if i in drawn], controls=members,
                ))
        try:
            display_name = get_generator(name).display_name
        except GeneratorNotFound:
            display_name = name.title()
        generators[name] = MapGenerator(
            display_name=display_name,
            mode=profile.mode_for(name) or scopes.MODE_NONE, scopes=options,
        )

    counts: Dict[str, int] = {}
    for _, ident in pairs:
        counts[ident] = counts.get(ident, 0) + 1
    return DocumentMapResponse(
        profile=profile.name, profile_display_name=profile.display_name,
        fold_standards=profile.fold_standards,
        domains=[MapDomain(identifier=i, name=n, control_count=counts.get(i, 0)) for i, n in domains],
        controls=[MapControl(scf_id=c, name=cn, domain=i) for c, i, _, cn in rows],
        generators=generators,
    )


@router.get("/organizations/{org_id}/documents/settings", response_model=SettingsOut)
async def get_settings(
    org_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    settings = await _get_settings(db, membership.organization_id)
    return SettingsOut(
        enabled=bool(settings and settings.enabled),
        derivative_generators_enabled=bool(settings and settings.derivative_generators_enabled),
        licence_acknowledged=bool(settings and settings.licence_acknowledged_at),
        licence_acknowledged_at=(
            settings.licence_acknowledged_at.isoformat()
            if settings and settings.licence_acknowledged_at else None
        ),
        licence_acknowledged_by_email=settings.licence_acknowledged_by_email if settings else None,
        licence_text_version=settings.licence_text_version if settings else None,
        daily_generation_limit=settings.daily_generation_limit if settings else 25,
        platform_disabled=platform_kill_switch_engaged(),
        acknowledgement_text=ACKNOWLEDGEMENT_TEXT,
        document_profile=_profile_of(settings).name,
        profiles=_profile_infos(),
        allow_self_approval=bool(settings and settings.allow_self_approval),
    )


@router.put("/organizations/{org_id}/documents/settings", response_model=SettingsOut)
async def update_settings(
    org_id: UUID,
    payload: SettingsUpdate,
    request: Request,
    membership: OrgMembership = Depends(require_org_role("admin")),
    db: AsyncSession = Depends(get_db),
):
    """Enable or disable document generation for the organisation.

    Enabling requires the SCF licence acknowledgement in the same call or
    already on record — the database check constraint refuses the row
    otherwise, so this is a clearer error rather than a different rule.

    Disabling never clears the acknowledgement or deletes documents. Turning
    the feature off does not un-derive work that has already been produced, and
    the record of who accepted that is the part most worth keeping.
    """
    settings = await _get_settings(db, membership.organization_id)
    if settings is None:
        settings = DocGenSettings(organization_id=membership.organization_id)
        db.add(settings)
        await db.flush()

    # Snapshot before mutating. Which switch moved is the question this audit row
    # has to answer on its own — an auditor reading it a year from now should not
    # have to find the previous row and diff two JSON blobs to learn whether this
    # was the call that turned the derivative generators on.
    before = json.dumps({
        "enabled": settings.enabled,
        "derivative_generators_enabled": settings.derivative_generators_enabled,
        "licence_acknowledged": settings.licence_acknowledged_at is not None,
        "document_profile": settings.document_profile,
        "allow_self_approval": settings.allow_self_approval,
    })

    now = datetime.now(timezone.utc).replace(tzinfo=None)

    if payload.acknowledge_licence and settings.licence_acknowledged_at is None:
        settings.licence_acknowledged_at = now
        settings.licence_acknowledged_by_user_id = _actor_id(membership)
        settings.licence_acknowledged_by_email = membership.user.email
        settings.licence_text_version = LICENCE_TEXT_VERSION
        settings.acknowledged_ip = request.client.host if request.client else None

    if payload.enabled is not None:
        if payload.enabled and settings.licence_acknowledged_at is None:
            raise HTTPException(
                status_code=400,
                detail=(
                    "The SCF licence acknowledgement is required before document "
                    "generation can be enabled."
                ),
            )
        if payload.enabled and not settings.enabled:
            settings.enabled_at = now
            settings.enabled_by_user_id = _actor_id(membership)
        if not payload.enabled and settings.enabled:
            settings.disabled_at = now
        settings.enabled = payload.enabled

    if payload.derivative_generators_enabled is not None:
        if payload.derivative_generators_enabled and not settings.enabled:
            raise HTTPException(
                status_code=400,
                detail=(
                    "Enable document generation before enabling AI-augmented "
                    "generators."
                ),
            )
        settings.derivative_generators_enabled = payload.derivative_generators_enabled

    if payload.document_profile is not None:
        if payload.document_profile not in scopes.profile_names():
            raise HTTPException(
                status_code=400,
                detail=(
                    f"Unknown document profile '{payload.document_profile}'. "
                    f"Available: {', '.join(scopes.profile_names())}"
                ),
            )
        # Switching profile deletes nothing. Documents produced under the old
        # profile are reported as superseded and stay readable and exportable;
        # purging them would destroy an organisation's approved ISMS.
        settings.document_profile = payload.document_profile

    if payload.allow_self_approval is not None:
        # #1405. Recorded in the audit row below like every other switch here.
        settings.allow_self_approval = payload.allow_self_approval

    await create_audit_entry(
        db,
        organization_id=membership.organization_id,
        entity_type="doc_gen_settings",
        entity_id=settings.id,
        action="update",
        changed_by_user_id=_actor_id(membership),
        field_name="settings",
        old_value=before,
        new_value=json.dumps({
            "enabled": settings.enabled,
            "derivative_generators_enabled": settings.derivative_generators_enabled,
            "licence_acknowledged": settings.licence_acknowledged_at is not None,
            "licence_text_version": settings.licence_text_version,
            "document_profile": settings.document_profile,
            "allow_self_approval": settings.allow_self_approval,
        }),
        action_source=detect_action_source(request),
    )
    await db.commit()
    await db.refresh(settings)

    return await get_settings(org_id, membership, db)


# ---------------------------------------------------------------------------
# Generation
# ---------------------------------------------------------------------------


@router.post("/organizations/{org_id}/documents/generate", response_model=GenerateResponse)
async def generate(
    org_id: UUID,
    payload: GenerateRequest,
    membership: OrgMembership = Depends(require_org_role("editor")),
    db: AsyncSession = Depends(get_db),
):
    """Queue a generation run.

    The licence gate is re-checked inside the task as well. Settings can change
    between enqueue and execution, and a job must not outlive the permission
    that created it — this check exists so the user gets a 403 now rather than
    a failed job later.
    """
    from services.doc_gen.licence import check_generation_allowed

    settings = await _get_settings(db, membership.organization_id)
    profile = _profile_of(settings)

    for item in payload.requests:
        try:
            spec = get_generator(item.generator)
        except GeneratorNotFound as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if spec.domain_scoped and not item.domain_id:
            raise HTTPException(
                status_code=400,
                detail=f"Generator '{spec.name}' requires a domain, bundle or topic.",
            )
        if profile.mode_for(spec.name) == scopes.MODE_NONE:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"The {profile.display_name} profile does not produce a separate "
                    f"{spec.name}; its requirements are part of each policy."
                ),
            )
        permission = check_generation_allowed(
            settings, tier=spec.tier, is_derivative=spec.is_derivative
        )
        if not permission.allowed:
            raise HTTPException(status_code=403, detail=permission.reason)

    task = celery_app.send_task(
        "doc_gen.generate",
        kwargs={
            "organization_id": str(membership.organization_id),
            "requests": [
                {"generator": i.generator, "domain_id": i.domain_id}
                for i in payload.requests
            ],
            "user_id": str(_actor_id(membership)) if _actor_id(membership) else None,
            "user_email": membership.user.email,
            "force": payload.force,
        },
    )
    return GenerateResponse(task_id=task.id, queued=len(payload.requests))


@router.get("/organizations/{org_id}/documents/generation-status")
async def generation_status(
    org_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
):
    """Poll the Redis status key for the organisation's current run."""
    from tasks_doc_gen import get_status

    return get_status(str(membership.organization_id)) or {"status": "idle"}


# ---------------------------------------------------------------------------
# Documents
# ---------------------------------------------------------------------------


@router.get("/organizations/{org_id}/documents", response_model=List[DocumentSummary])
async def list_documents(
    org_id: UUID,
    status: Optional[str] = Query(None, description="Filter by lifecycle status"),
    document_type: Optional[str] = Query(None),
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    stmt = select(GeneratedDocument).where(
        GeneratedDocument.organization_id == membership.organization_id
    )
    if status:
        stmt = stmt.where(GeneratedDocument.lifecycle_status == status)
    if document_type:
        stmt = stmt.where(GeneratedDocument.document_type == document_type)
    documents = (await db.execute(
        stmt.order_by(GeneratedDocument.document_type, GeneratedDocument.title)
    )).scalars().all()

    stats = await _section_stats(db, [d.id for d in documents])
    # One read of the organisation's current inputs serves the whole page --
    # see :mod:`services.doc_gen.staleness` for why that is affordable here and
    # why building a generation context per document would not be.
    stale = await assess_documents(db, membership.organization_id, documents)
    profile = _profile_of(await _get_settings(db, membership.organization_id))
    blocks = await _delete_blocks(db, membership.organization_id, documents, profile)
    return [
        _summary(d, stats.get(d.id, {}), stale.get(d.id), profile, blocks.get(d.id))
        for d in documents
    ]


@router.delete("/organizations/{org_id}/documents/{document_id}")
async def delete_document(
    org_id: UUID,
    document_id: UUID,
    request: Request,
    membership: OrgMembership = Depends(require_org_role("admin")),
    db: AsyncSession = Depends(get_db),
):
    """Delete a document that was never relied on.

    Admin only, and only where :func:`_delete_blocks` allows it; a refusal is
    a 409 carrying the reason. The versions, sections and lifecycle log go
    with the document (database cascade); the audit row written here is what
    remains, and it names what was deleted. A current document comes back as
    "not generated" in the library and can be generated again.
    """
    document = await _load_document(
        db, document_id, membership.organization_id, with_sections=False
    )
    profile = _profile_of(await _get_settings(db, membership.organization_id))
    reason = (
        await _delete_blocks(db, membership.organization_id, [document], profile)
    ).get(document.id)
    if reason:
        raise HTTPException(status_code=409, detail=reason)

    # A run in progress may be writing this very document.
    from tasks_doc_gen import get_status

    run = get_status(str(membership.organization_id)) or {}
    if run.get("status") in ("queued", "running"):
        raise HTTPException(
            status_code=409,
            detail="A generation run is in progress. Delete the document when it has finished.",
        )

    await create_audit_entry(
        db,
        organization_id=membership.organization_id,
        entity_type="generated_document",
        entity_id=document.id,
        action="delete",
        changed_by_user_id=_actor_id(membership),
        field_name="document",
        old_value=json.dumps({
            "title": document.title,
            "generator": document.generator_name,
            "scope": document.domain_id or "",
            "lifecycle_status": document.lifecycle_status,
            "generation_version": document.generation_version,
            "superseded": not scopes.is_current(
                profile, document.generator_name, document.domain_id or ""
            ),
        }),
        ip_address=get_client_ip(request),
        user_agent=get_user_agent(request),
        action_source=detect_action_source(request),
    )
    await db.execute(
        sa_delete(GeneratedDocument).where(
            GeneratedDocument.id == document.id,
            GeneratedDocument.organization_id == membership.organization_id,
        )
    )
    await db.commit()
    return {"ok": True, "deleted": str(document_id)}


@router.get("/organizations/{org_id}/documents/{document_id}", response_model=DocumentDetail)
async def get_document(
    org_id: UUID,
    document_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    document = await _load_document(db, document_id, membership.organization_id)
    stats = (await _section_stats(db, [document.id])).get(document.id, {})
    stale = (await assess_documents(db, membership.organization_id, [document])).get(
        document.id
    )
    profile = _profile_of(await _get_settings(db, membership.organization_id))
    viewer_pub = await _viewer_publication(db, membership, document)
    detail = DocumentDetail(
        **_summary(document, stats, stale, profile).model_dump(),
        merged_content=_operative_markdown(document, viewer_pub),
        showing_publication=viewer_pub is not None,
        sections=[
            SectionOut(
                section_id=s.section_id, heading_text=s.heading_text,
                heading_level=s.heading_level, ordinal=s.ordinal, status=s.status,
                human_edited=s.human_edited, control_ids=s.control_ids or [],
                edited_at=s.edited_at.isoformat() if s.edited_at else None,
            )
            for s in sorted(document.sections, key=lambda s: s.ordinal)
        ],
        # available_transitions() already returns UI-shaped dicts (to_status /
        # label / required_role). Re-wrapping them treated each dict as a
        # status string, so every document with a legal next state raised
        # "unhashable type: 'dict'" on the label lookup.
        available_transitions=lifecycle.available_transitions(
            document.lifecycle_status, membership.role
        ),
        **(await _signoff_fields(db, membership, document)),
    )
    return detail


async def _signoff_fields(
    db: AsyncSession, membership: OrgMembership, document: GeneratedDocument
) -> Dict[str, Any]:
    """The #1404/#1405 additions to the document detail, in one place."""
    actor = _actor(membership)
    actions = await signoff.available_actions(db, document, actor)
    req = await signoff.open_request(db, document)
    live = await signoff.live_publication(db, document)

    candidates: List[Dict[str, Any]] = []
    if actions["can_request_approval"]:
        allow_self = bool(actions["allow_self_approval"])
        preps = await signoff.preparers(db, document, requester_id=actor.user_id)
        for user in await signoff.org_admins(db, document.organization_id):
            is_you = actor.user_id is not None and user.id == actor.user_id
            prepared = user.id in preps
            candidates.append({
                "user_id": str(user.id),
                "email": user.email,
                "name": user.display_name or user.email,
                "is_you": is_you,
                "is_preparer": prepared,
                "eligible": allow_self or not prepared,
            })

    changed: Optional[int] = None
    if live is not None and document.lifecycle_status != lifecycle.STATUS_PUBLISHED:
        changed = sum(
            1 for s in document.sections
            if s.human_edited and s.edited_at is not None and s.edited_at > live.published_at
        )

    return {
        "available_actions": actions,
        "approval_request": await signoff.describe_request(db, req),
        "approver_candidates": candidates,
        "signoff": await signoff.describe_signoff(db, document),
        "live_publication": await signoff.describe_publication(db, live),
        "next_version_label": await signoff.next_publication_label(db, document),
        "changed_since_publication": changed,
        "content_sha256": signoff.content_sha256(document.merged_content),
    }


@router.put("/organizations/{org_id}/documents/{document_id}/sections/{section_id:path}")
async def edit_section(
    org_id: UUID,
    document_id: UUID,
    section_id: str,
    payload: SectionEditRequest,
    request: Request,
    membership: OrgMembership = Depends(require_org_role("editor")),
    db: AsyncSession = Depends(get_db),
):
    """Save a human edit to one section.

    The edit is written to the human layer and the merged document is rebuilt
    around it. The generated layer is untouched — that is what allows the next
    regeneration to tell an edit from a divergence rather than simply losing it.

    **Editing does not decide a pending retirement.** Every other prior status
    becomes ``human_preserved``: saving your own text over a conflict *is* a
    "keep mine", and there is nothing left to review. ``pending_retirement`` is
    different — it is not a merge outcome awaiting confirmation, it is an open
    question about whether this clause should exist at all, and rewriting the
    clause before answering that question is a normal thing to do. Overwriting
    the status here silently answered it: a typo fix on an *unrelated* section
    took one policy from fifteen pending retirements to fourteen, because the
    rebuild rewrote the row it touched and the retirement went with it. The
    only way out of ``pending_retirement`` is the resolve endpoint, where the
    human says ``retire`` or ``keep`` deliberately.
    """
    from services.doc_gen.fingerprint import sha256

    document = await _load_document(db, document_id, membership.organization_id)
    section = next((s for s in document.sections if s.section_id == section_id), None)
    if section is None:
        raise HTTPException(status_code=404, detail="Section not found")
    await _refuse_edit_under_review(db, document)

    # Before anything is written: the body as sent, so line numbers match the
    # editor's (and the MCP caller's) own numbering.
    _refuse_structural_body(payload.content)

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    new_content = payload.content.rstrip()

    section.edited_content = new_content
    section.human_edited = True
    section.content_hash = sha256(new_content.strip())
    if section.status != "pending_retirement":
        section.status = "human_preserved"
    section.edited_by_user_id = _actor_id(membership)
    section.edited_at = now

    # Rebuild the operative document from the stored layers so what the reader
    # sees and what the sections table records can never disagree.
    document.merged_content = _rebuild_merged(
        document, generated=await generated_layer_markdown(db, document)
    )
    document.updated_at = now

    next_status = lifecycle.transition_on_edit(document.lifecycle_status)
    if next_status:
        db.add(DocumentTransition(
            document_id=document.id,
            from_status=document.lifecycle_status,
            to_status=next_status,
            actor_user_id=_actor_id(membership),
            actor_email=membership.user.email,
            trigger="edit",
            reason=(
                "Document edited after publication: new draft; the published copy stays live"
                if document.lifecycle_status == lifecycle.STATUS_PUBLISHED
                else "Document edited after approval: approval void"
            ),
        ))
        document.lifecycle_status = next_status

    await create_audit_entry(
        db,
        organization_id=membership.organization_id,
        entity_type="generated_document",
        entity_id=document.id,
        action="update",
        changed_by_user_id=_actor_id(membership),
        field_name=f"section:{section_id}",
        # ``field_name`` is a bounded column and is clamped for long section
        # ids; the exact identity is carried here, where the column is Text.
        new_value=json.dumps({"section_id": section_id, "status": section.status}),
        action_source=detect_action_source(request),
    )
    # A linked document is evidence: write this version into every
    # evidence item it is linked to (services/evidence_document_snapshots) --
    # unless a published copy is live, which the evidence keeps (#1404).
    snapshotted = (
        await _snapshot_linked(db, membership, document, request)
        if await _snapshot_allowed(db, document) else []
    )
    await db.commit()
    await schedule_assessments(membership.organization_id, snapshotted)
    return {"ok": True, "lifecycle_status": document.lifecycle_status}


async def _refuse_edit_under_review(db: AsyncSession, document: GeneratedDocument) -> None:
    """An open approval request locks the text the approvers were asked to sign."""
    if (
        document.lifecycle_status == lifecycle.STATUS_IN_REVIEW
        and await signoff.open_request(db, document) is not None
    ):
        raise HTTPException(status_code=409, detail="Withdraw the approval request to edit.")



async def _snapshot_linked(
    db: AsyncSession,
    membership: OrgMembership,
    document: GeneratedDocument,
    request: Request,
) -> List[str]:
    """Snapshot ``document`` into its linked evidence; never raises.

    The pending change reaches the database through the session's autoflush
    on the writer's first query.
    """
    return await refresh_linked_snapshots(
        db,
        org_id=membership.organization_id,
        document_id=document.id,
        actor=AuditContext(
            user_id=_actor_id(membership),
            ip_address=get_client_ip(request),
            user_agent=get_user_agent(request),
            action_source=detect_action_source(request),
        ),
    )

def _operative_markdown(
    document: GeneratedDocument,
    publication: Optional[DocumentPublication] = None,
    signoff_record: Optional[Dict[str, Any]] = None,
) -> str:
    """The document's text as a reader should see it, right now.

    The generator writes the Document Control table once, at generation, and it
    has no way of knowing what happens to the document afterwards -- so a policy
    that has since been reviewed, approved and published still introduced itself
    as a draft. The platform record and the document's own front matter
    disagreed, and the front matter is the half an auditor reads.

    Applying the live status here rather than writing it into
    ``merged_content`` on transition is deliberate (see
    :func:`services.doc_gen.lifecycle.apply_lifecycle_status`): storing it would
    move the Document Control section's hashes, which is how a section starts
    reporting ``updated`` on every regeneration forever, and would have to
    reconcile against a human edit of that same section. Nothing is stored, so
    nothing can drift.

    Every path that hands document text to a person goes through here -- detail,
    preview, and all four exports -- so they cannot disagree with each other
    either.

    With ``publication`` it is that published copy instead (#1404), its Document
    Control status reading Published, and ``signoff_record`` appends the
    Prepared / Approved / Published table the PDF and Word exports carry.
    """
    if publication is not None:
        text = lifecycle.apply_lifecycle_status(
            publication.merged_content, lifecycle.STATUS_PUBLISHED
        )
        return _with_signoff_block(text, signoff_record) if signoff_record else text
    return lifecycle.apply_lifecycle_status(
        document.merged_content, document.lifecycle_status
    )


#: The machine-readable ``code`` of a 422 refusing a section body. The editor
#: keys its inline error (and the "Turn heading into bold" fix) off these.
SECTION_BODY_HEADING = "section_body_heading"
SECTION_BODY_UNCLOSED_FENCE = "section_body_unclosed_fence"


def _quoted(text: str, limit: int = 120) -> str:
    text = text.strip()
    return text if len(text) <= limit else text[: limit - 1] + "…"


def section_body_refusal(content: str, *, stored: bool = False) -> Optional[Dict[str, Any]]:
    """Why ``content`` cannot be a section body, as a 422 detail, or ``None``.

    A section body is a body: the heading comes from the outline. A heading
    line inside it becomes a section of its own on the next parse, which no
    row owns, and the document's sections and numbering drift out of step
    (#1406). An unclosed code fence does the same to every heading after it.
    Both are refused rather than repaired: silently rewriting a person's text
    is not a save.

    ``stored`` words the advice for text that is already saved (``keep_mine``
    re-affirms an existing edit; it has nothing new to correct).
    """
    from services.doc_gen.section_parser import (
        heading_lines_in_body,
        unclosed_fence_in_body,
    )

    fix_by_editing = " Edit the section to change it, then save." if stored else ""
    headings = heading_lines_in_body(content)
    if headings:
        first = headings[0]
        return {
            "code": SECTION_BODY_HEADING,
            "line": first.line,
            "text": first.text,
            "message": (
                f'Line {first.line} is a heading ("{_quoted(first.text)}"). '
                "The section heading comes from the outline; use bold text "
                "for sub-labels." + fix_by_editing
            ),
        }
    fence = unclosed_fence_in_body(content)
    if fence is not None:
        return {
            "code": SECTION_BODY_UNCLOSED_FENCE,
            "line": fence.line,
            "text": fence.text,
            "message": (
                f"Line {fence.line} opens a code block that is never closed "
                f'("{_quoted(fence.text)}"). Close it with a matching fence '
                "line, or the rest of the document would be read as code."
                + fix_by_editing
            ),
        }
    return None


def _refuse_structural_body(content: str, *, stored: bool = False) -> None:
    refusal = section_body_refusal(content, stored=stored)
    if refusal is not None:
        raise HTTPException(status_code=422, detail=refusal)


async def generated_layer_markdown(
    db: AsyncSession, document: GeneratedDocument
) -> Optional[str]:
    """The generated layer the operative document was merged from.

    That is the ``DocumentVersion`` numbered ``document.generation_version``:
    the pipeline writes that snapshot and ``merged_content`` in the same
    transaction. ``None`` when there is no such snapshot or it cannot be read,
    and the caller then falls back to rebuilding around the operative
    document, as before -- a save must not fail because history is missing.
    """
    try:
        snapshot = (await db.execute(
            select(DocumentVersion).where(
                DocumentVersion.document_id == document.id,
                DocumentVersion.version == document.generation_version,
            )
        )).scalar_one_or_none()
        return await _version_markdown(snapshot) if snapshot is not None else None
    except HTTPException:
        # An unreadable blob is a 503 for a reader asking for the generated
        # text; for a save it only means the legacy rebuild applies.
        return None


def _rebuild_merged(
    document: GeneratedDocument,
    overrides: Optional[Dict[str, str]] = None,
    generated: Optional[str] = None,
) -> str:
    """Reassemble the operative document from its stored layers.

    With ``generated`` -- the generated layer, from
    :func:`generated_layer_markdown` -- the document is rebuilt from that
    snapshot plus the human layer
    (:func:`~services.doc_gen.three_layer.rebuild_operative_document`). The
    previous ``merged_content`` supplies nothing structural, so one bad edit
    cannot lodge in the skeleton, and saving the same body twice gives the same
    bytes (#1406).

    Without it (no snapshot, or one that shares no section with the rows) the
    legacy rebuild below runs: the current merged content supplies the
    skeleton -- headings, ordering, preamble -- and every section carrying an
    edit contributes its body. Bodies only: a human editing a section must not
    be able to renumber the document out from under the next regeneration,
    because section identity is derived from headings.

    ``overrides`` substitutes a body for a section that carries no human edit.
    Exactly one caller needs it: ``take_generated`` clears the human layer and
    then has to put the generated text into the operative document in the same
    breath. Without it that section would keep whatever the merge had left
    there — the rejected human text — while its row claimed the generated
    content had been accepted.
    """
    from services.doc_gen.section_parser import (
        flatten_sections,
        pair_sections_to_headings,
        parse_markdown_sections,
    )
    from services.doc_gen.three_layer import (
        build_merged_document,
        rebuild_operative_document,
    )

    if generated:
        generated_ids = {
            s.section_id
            for s in flatten_sections(parse_markdown_sections(generated))
        }
        if any(s.section_id in generated_ids for s in document.sections):
            return rebuild_operative_document(
                generated, document.merged_content, document.sections, overrides
            )
        logger.warning(
            "doc_gen: generated version %s of document %s shares no section "
            "with its rows; rebuilding around the operative document",
            document.generation_version,
            document.id,
        )

    human_edits = {
        s.section_id: s.edited_content
        for s in document.sections
        if s.human_edited and s.edited_content is not None
    }
    if overrides:
        human_edits.update(overrides)

    # ``build_merged_document`` keys the edits it applies off the ids it
    # re-derives from the markdown it is given, which is correct where it is
    # called from -- the generation pipeline hands it a *fresh* generation,
    # whose ids are by definition the ones the parser derives. Here the
    # markdown is the operative document, and one class of section reads back
    # under a different id there: a retiree, re-rendered at the end at its
    # original depth. Passing stored ids straight through would silently drop
    # that section's edit from the rebuilt document -- the save would report
    # success and the text would be unchanged.
    #
    # So translate the keys into the ids this markdown parses to, and leave the
    # merge engine alone; its own callers depend on its current behaviour.
    parsed = flatten_sections(parse_markdown_sections(document.merged_content))
    pairing = pair_sections_to_headings(
        document.merged_content, document.sections, parsed=parsed
    )
    translated = {}
    for section_id, content in human_edits.items():
        index = pairing.heading_index.get(section_id)
        if index is None:
            # No heading in the operative document belongs to this row, so
            # there is nowhere to put its body. Passing the stored id through
            # would be worse than skipping: if some *other* row's heading
            # happens to parse to the same id, the merge engine would write
            # this section's text into that one.
            logger.warning(
                "doc_gen: section %s of document %s has no heading in the "
                "operative document; its edit was not applied",
                section_id,
                document.id,
            )
            continue
        translated[parsed[index].section_id] = content

    return build_merged_document(document.merged_content, translated)


def _section_position(document: GeneratedDocument, section: DocumentSection) -> int:
    """Where this section's heading sits among the operative document's headings.

    Sections are addressed by position rather than by id whenever the *document
    text* has to be edited, for the reason the merge engine documents at
    length: a retiring section is re-rendered at the end of the document at its
    original depth, so re-parsing renames it after whichever heading now
    precedes it. Its stored id is real; the id a fresh parse derives for it is
    not.

    Neither ``ordinal`` nor a re-derived id can answer this on its own.
    ``ordinal`` is the render position, but only while the row sequence and the
    heading sequence agree exactly, and a human edit containing a markdown
    heading line is enough to break that for every row after it. A re-derived
    id is right for every section *except* a retiree, which is the one case
    that matters here. :func:`pair_sections_to_headings` resolves both by
    matching rows to headings by identity, consuming each heading once.

    ``-1`` means "cannot be located", and callers must leave the markdown
    alone rather than edit a guessed span.
    """
    from services.doc_gen.section_parser import pair_sections_to_headings

    pairing = pair_sections_to_headings(document.merged_content, document.sections)
    return pairing.heading_index.get(section.section_id, -1)


async def _version_markdown(version: DocumentVersion) -> Optional[str]:
    """The whole-document markdown a version snapshot holds.

    ``DocumentVersion.content`` is nullable: content over roughly 64KB is
    written to ``storage_service`` and the row keeps ``blob_key`` instead. A
    reader that only looks at ``content`` therefore works perfectly until the
    first genuinely large policy, then silently reports every one of its
    sections as "not in this version" — which is the same answer a retired
    section gives, so the failure would masquerade as normal behaviour rather
    than announce itself.

    The blob read is synchronous and goes over the network, so it runs off the
    event loop.
    """
    if version.content is not None:
        return version.content
    if not version.blob_key:
        return None

    import asyncio

    from services import storage_service

    def _read() -> Optional[str]:
        chunks = storage_service.download_blob_stream(version.blob_key)
        if chunks is None:
            return None
        return b"".join(chunks).decode("utf-8")

    try:
        return await asyncio.to_thread(_read)
    except Exception as exc:
        # A configured-but-unreachable blob store is an infrastructure fault,
        # not an absent section. Say so rather than rendering an empty pane.
        logger.exception("doc_gen: could not read version blob %s", version.blob_key)
        raise HTTPException(
            status_code=503,
            detail="The stored generated content for this version could not be read.",
        ) from exc


def _operative_body(document: GeneratedDocument, section: DocumentSection) -> str:
    """This section's body as it stands in the operative document, markers out.

    Returned alongside the generated alternative so the client can diff the two
    without re-slicing the merged markdown itself — and, more to the point,
    without having to reimplement the positional identity rule that
    :func:`_section_position` exists to encapsulate.
    """
    from services.doc_gen.section_parser import (
        flatten_sections,
        parse_markdown_sections,
    )
    from services.doc_gen.three_layer import strip_markers

    parsed = flatten_sections(parse_markdown_sections(document.merged_content))
    position = _section_position(document, section)
    if 0 <= position < len(parsed):
        return strip_markers(parsed[position].content)
    return strip_markers(section.edited_content or "")


@router.get(
    "/organizations/{org_id}/documents/{document_id}/sections/{section_id:path}/generated",
    response_model=GeneratedSectionOut,
)
async def get_generated_section(
    org_id: UUID,
    document_id: UUID,
    section_id: str,
    version: Optional[int] = Query(
        None, description="Version number; omitted means the latest."
    ),
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """What the generator wrote for one section, sliced out of a version snapshot.

    ``document_versions`` stores the pure generated layer as one markdown blob
    per run. Until now the only thing the UI could show from it was a row in a
    list — number, model, date — so "your edit was kept, the generated
    alternative is in version history" was true and useless: there was no way
    to look at the alternative before choosing between them. Resolving a
    conflict was a decision made blind.

    ``available: false`` (with ``content: null``) is a real answer, not an
    error. A ``pending_retirement`` section is *defined* by its absence from
    the newest generation, so asking for its generated text and being told
    there is none is exactly the information the reader needs — and the reason
    this returns a flag rather than a 404 on the section body.
    """
    document = await _load_document(db, document_id, membership.organization_id)
    section = next((s for s in document.sections if s.section_id == section_id), None)
    if section is None:
        raise HTTPException(status_code=404, detail="Section not found")

    stmt = select(DocumentVersion).where(DocumentVersion.document_id == document.id)
    if version is not None:
        stmt = stmt.where(DocumentVersion.version == version)
    snapshot = (await db.execute(
        stmt.order_by(DocumentVersion.version.desc()).limit(1)
    )).scalar_one_or_none()
    if snapshot is None:
        raise HTTPException(
            status_code=404,
            detail=(
                f"Version {version} not found for this document."
                if version is not None
                else "This document has no generated versions."
            ),
        )

    markdown = await _version_markdown(snapshot)
    generated = (
        section_body_from_markdown(markdown, section_id) if markdown else None
    )

    return GeneratedSectionOut(
        section_id=section_id,
        version=snapshot.version,
        heading_text=generated.heading_text if generated else None,
        content=generated.content if generated else None,
        available=generated is not None,
        current_content=_operative_body(document, section),
    )


@router.post(
    "/organizations/{org_id}/documents/{document_id}/sections/{section_id:path}/resolve",
    response_model=SectionResolveResponse,
)
async def resolve_document_section(
    org_id: UUID,
    document_id: UUID,
    section_id: str,
    payload: SectionResolveRequest,
    request: Request,
    membership: OrgMembership = Depends(require_org_role("editor")),
    db: AsyncSession = Depends(get_db),
):
    """Settle one section's merge state.

    The three-layer engine has always known how to resolve a section
    (``three_layer.resolve_section``) and has been unit-tested doing it since
    the feature shipped. Nothing called it. A conflict raised by a
    regeneration therefore stayed a conflict for ever, and a section the
    generator wanted to retire could only be disposed of by editing the
    markdown by hand — which the editor's own save path then re-marked. This
    endpoint is the door.

    Four choices, paired to the two states that can be open:

    ``keep_mine`` / ``take_generated``
        Only on a ``conflict``. Both are delegated to
        :func:`~services.doc_gen.three_layer.resolve_section`, whose semantics
        are not changed here. ``take_generated`` additionally clears the human
        layer and writes the generated body into the operative document, so
        the row and the text cannot disagree about which side won.

    ``retire``
        Only on a ``pending_retirement``. **This is the one destructive action
        in the feature**: the section is excised from ``merged_content`` and
        its row is deleted. It is still recoverable — every
        ``document_versions`` snapshot that contained the section is immutable
        and untouched, so the text can be read back out of history — but it
        will not come back on its own, and the next regeneration will not
        recreate it.

    ``keep``
        Only on a ``pending_retirement``. Cancels the retirement: the section
        goes back to ``human_preserved`` if it carries an edit and
        ``unchanged`` otherwise, and the PENDING RETIREMENT comment is stripped
        from that section alone. The next regeneration will propose the
        retirement again if the controls are still out of scope — keeping a
        section is a decision about this generation, not a permanent pin.

    A choice applied to the wrong state returns **409**, not 404 or 422: the
    section exists and the word is valid, but two editors looking at the same
    review queue will race, and "someone already resolved this" has to be
    distinguishable from "there is no such section".
    """
    from services.doc_gen.section_parser import excise_section_block
    from services.doc_gen.three_layer import (
        STATUS_CONFLICT,
        STATUS_HUMAN_PRESERVED,
        STATUS_PENDING_RETIREMENT,
        STATUS_UNCHANGED,
        resolve_section,
        strip_markers_in_section,
    )

    document = await _load_document(db, document_id, membership.organization_id)
    section = next((s for s in document.sections if s.section_id == section_id), None)
    if section is None:
        raise HTTPException(status_code=404, detail="Section not found")
    await _refuse_edit_under_review(db, document)

    choice = payload.choice
    prior_status = section.status
    required = (
        STATUS_CONFLICT
        if choice in ("keep_mine", "take_generated")
        else STATUS_PENDING_RETIREMENT
    )
    if prior_status != required:
        raise HTTPException(
            status_code=409,
            detail=(
                f"'{choice}' applies to a section in '{required}'; this section "
                f"is '{prior_status}'."
            ),
        )

    if choice == "keep_mine" and section.edited_content:
        # Keeping an edit re-affirms its text; an edit saved before the body
        # guard existed may carry a heading line, which must not be kept.
        _refuse_structural_body(section.edited_content, stored=True)

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    removed = False

    if choice in ("keep_mine", "take_generated"):
        generated_body: Optional[str] = None
        generated_layer: Optional[str] = None
        if choice == "take_generated":
            snapshot = (await db.execute(
                select(DocumentVersion)
                .where(DocumentVersion.document_id == document.id)
                .order_by(DocumentVersion.version.desc())
                .limit(1)
            )).scalar_one_or_none()
            markdown = await _version_markdown(snapshot) if snapshot else None
            parsed = (
                section_body_from_markdown(markdown, section_id) if markdown else None
            )
            if parsed is None:
                # The generated alternative is what this choice selects. Without
                # it there is nothing to take, and silently keeping the human
                # text while reporting "updated" would be a lie about which
                # side won.
                raise HTTPException(
                    status_code=409,
                    detail=(
                        "The generated alternative for this section is not in the "
                        "latest version snapshot, so it cannot be taken."
                    ),
                )
            generated_body = parsed.content
            if snapshot.version == document.generation_version:
                generated_layer = markdown
        else:
            generated_layer = await generated_layer_markdown(db, document)

        row = {
            "status": section.status,
            "human_edited": section.human_edited,
            "edited_content": section.edited_content,
            "content_hash": section.content_hash,
            "last_generated_hash": section.last_generated_hash,
        }
        row = resolve_section(row, choice, generated_body)

        section.status = row["status"]
        section.human_edited = bool(row["human_edited"])
        section.edited_content = row["edited_content"]
        section.content_hash = row["content_hash"]
        section.edited_by_user_id = _actor_id(membership)
        section.edited_at = now

        document.merged_content = _rebuild_merged(
            document,
            overrides={section_id: generated_body} if generated_body is not None else None,
            generated=generated_layer,
        )

    elif choice == "keep":
        position = _section_position(document, section)
        if position >= 0:
            document.merged_content = strip_markers_in_section(
                document.merged_content, position
            )
        section.status = (
            STATUS_HUMAN_PRESERVED if section.human_edited else STATUS_UNCHANGED
        )
        section.edited_by_user_id = _actor_id(membership)
        section.edited_at = now

    else:  # retire
        position = _section_position(document, section)
        # ``-1`` means the heading could not be located, and
        # :func:`_section_position` is explicit that callers must then leave the
        # markdown alone. Deleting the row anyway is worse than editing a
        # guessed span: the prose stays in ``merged_content`` with nothing
        # backing it, the reader re-parses it as an ordinary ``unchanged``
        # section with no decision controls, and the only handle on it is gone
        # -- so the section can never be retired, while the call reports
        # success. Refuse instead, leaving both layers intact and recoverable.
        if position < 0:
            raise HTTPException(
                status_code=409,
                detail=(
                    "This section's heading could not be located in the "
                    "document, so retiring it would leave its text behind with "
                    "nothing to remove it later. Regenerate the document and "
                    "try again."
                ),
            )
        document.merged_content = excise_section_block(
            document.merged_content, position
        )
        document.sections.remove(section)
        await db.delete(section)
        removed = True
        # Ordinals are the document's render order and the fallback identity
        # rule keys on them, so a gap left by a deletion is not cosmetic.
        for ordinal, remaining in enumerate(
            sorted(document.sections, key=lambda s: s.ordinal or 0)
        ):
            remaining.ordinal = ordinal

    document.updated_at = now

    next_status = lifecycle.transition_on_edit(document.lifecycle_status)
    if next_status:
        db.add(DocumentTransition(
            document_id=document.id,
            from_status=document.lifecycle_status,
            to_status=next_status,
            actor_user_id=_actor_id(membership),
            actor_email=membership.user.email,
            trigger="edit",
            reason=f"Section resolved ({choice}) after approval",
        ))
        document.lifecycle_status = next_status

    final_status = "removed" if removed else section.status
    await create_audit_entry(
        db,
        organization_id=membership.organization_id,
        entity_type="generated_document",
        entity_id=document.id,
        action="update",
        changed_by_user_id=_actor_id(membership),
        field_name=f"section:{section_id}:resolve",
        # As above: the clamped ``field_name`` stays readable, but the exact
        # section id must survive verbatim, so it rides in the Text columns.
        old_value=json.dumps({"section_id": section_id, "status": prior_status}),
        new_value=json.dumps(
            {"section_id": section_id, "status": final_status, "choice": choice}
        ),
        action_source=detect_action_source(request),
    )
    # A linked document is evidence: write this version into every
    # evidence item it is linked to (services/evidence_document_snapshots) --
    # unless a published copy is live, which the evidence keeps (#1404).
    snapshotted = (
        await _snapshot_linked(db, membership, document, request)
        if await _snapshot_allowed(db, document) else []
    )
    await db.commit()
    await schedule_assessments(membership.organization_id, snapshotted)

    remaining_sections = list(document.sections)
    return SectionResolveResponse(
        ok=True,
        section_id=section_id,
        status=final_status,
        removed=removed,
        conflict_count=sum(
            1 for s in remaining_sections if s.status == STATUS_CONFLICT
        ),
        pending_retirement_count=sum(
            1 for s in remaining_sections if s.status == STATUS_PENDING_RETIREMENT
        ),
        lifecycle_status=document.lifecycle_status,
    )


# ---------------------------------------------------------------------------
# Lifecycle
# ---------------------------------------------------------------------------


async def _apply_lifecycle_step(
    db: AsyncSession,
    membership: OrgMembership,
    document: GeneratedDocument,
    request: Request,
    from_status: str,
    action: str,
) -> Dict[str, Any]:
    """Audit, snapshot, commit, notify: the tail every lifecycle step shares."""
    await create_audit_entry(
        db,
        organization_id=membership.organization_id,
        entity_type="generated_document",
        entity_id=document.id,
        action="update",
        changed_by_user_id=_actor_id(membership),
        field_name="lifecycle_status",
        old_value=from_status,
        new_value=document.lifecycle_status,
        action_source=detect_action_source(request),
    )
    # A linked document is evidence: write this version into every evidence
    # item it is linked to -- unless a published copy is live and this step is
    # not the publish that replaces it (#1404).
    snapshotted = (
        await _snapshot_linked(db, membership, document, request)
        if await _snapshot_allowed(db, document) else []
    )
    await db.commit()
    await schedule_assessments(membership.organization_id, snapshotted)
    return {
        "ok": True,
        "action": action,
        "from_status": from_status,
        "to_status": document.lifecycle_status,
        "available_transitions": lifecycle.available_transitions(
            document.lifecycle_status, membership.role
        ),
    }


async def _notify_approvers(
    db: AsyncSession,
    membership: OrgMembership,
    document: GeneratedDocument,
    approval: DocumentApprovalRequest,
) -> None:
    """In-app notification (and e-mail where the user wants it) to each approver.

    Uses the shared notification writer; it commits on its own, so this runs
    after the request is committed and can never roll it back. Never raises.
    """
    try:
        from services.notifications import _emit, _get_user_name

        requester = await _get_user_name(db, _actor_id(membership))
        message = f'{requester} asked you to approve "{document.title}"'
        if approval.note:
            message += f': "{approval.note[:200]}"'
        await _emit(
            db,
            notification_type="document_approval_requested",
            reference_type="document",
            reference_id=document.id,
            organization_id=membership.organization_id,
            message=message,
            recipient_ids=[UUID(str(u)) for u in approval.approver_user_ids or []],
            email_subject=f'Approval requested: {document.title}',
        )
    except Exception as exc:  # noqa: BLE001 -- a notification must not fail the request
        logger.warning("Approval notifications not sent for document %s: %s", document.id, exc)


def _signoff_http(exc: "signoff.SignoffError") -> HTTPException:
    return HTTPException(status_code=exc.status_code, detail=exc.detail)


@router.post("/organizations/{org_id}/documents/{document_id}/transition")
async def transition_document(
    org_id: UUID,
    document_id: UUID,
    payload: TransitionRequest,
    request: Request,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """Move a document through its lifecycle (the original, generic door).

    Kept for existing callers, including the MCP server, and held to the same
    sign-off rules as the dedicated endpoints below, because it calls the same
    functions (:mod:`services.doc_gen.signoff`):

    - ``-> in_review`` opens an approval request. ``approver_user_ids`` names
      the approvers; omitted, every admin who did not prepare the document is
      asked. ``reason`` becomes the note.
    - ``in_review -> draft`` is a withdrawal from the requester, or a request
      for changes (``reason`` required) from a named approver.
    - ``in_review -> approved`` needs ``attestation: true`` and
      ``signature_name``, from an admin named on the request who did not
      prepare the document (unless the organisation allows self-approval).
    - ``approved -> published`` is any admin who did not prepare it (same
      exception), and writes the live publication.
    - ``approved -> draft`` voids the approval.

    403 when the rule is about who you are, 409 when it is about the state the
    document is in, 422 when something required is missing.
    """
    document = await _load_document(db, document_id, membership.organization_id,
                                    with_sections=False)
    actor = _actor(membership)
    from_status = document.lifecycle_status
    to_status = payload.to_status
    opened: Optional[DocumentApprovalRequest] = None
    action = "transition"
    try:
        # Legality and the role floor first, so the old 403/409 split holds.
        signoff._check(document, to_status, actor)
        if to_status == lifecycle.STATUS_IN_REVIEW:
            opened = await signoff.request_approval(
                db, document, actor, payload.approver_user_ids, payload.reason
            )
            action = "request_approval"
        elif from_status == lifecycle.STATUS_IN_REVIEW and to_status == lifecycle.STATUS_DRAFT:
            req = await signoff.open_request(db, document)
            if req is None or (actor.user_id is not None and req.requested_by_user_id == actor.user_id):
                await signoff.withdraw(db, document, actor)
                action = "withdraw"
            else:
                await signoff.request_changes(
                    db, document, actor, payload.reason or "Changes requested"
                )
                action = "request_changes"
        elif to_status == lifecycle.STATUS_APPROVED:
            await signoff.approve(db, document, actor, payload.attestation, payload.signature_name)
            action = "approve"
        elif to_status == lifecycle.STATUS_PUBLISHED:
            await signoff.publish(db, document, actor)
            action = "publish"
        else:
            await signoff.return_to_draft(db, document, actor, payload.reason)
            action = "return_to_draft"
    except signoff.SignoffError as exc:
        raise _signoff_http(exc) from exc

    result = await _apply_lifecycle_step(db, membership, document, request, from_status, action)
    if opened is not None:
        await _notify_approvers(db, membership, document, opened)
    return result


@router.post("/organizations/{org_id}/documents/{document_id}/approval-request")
async def request_document_approval(
    org_id: UUID,
    document_id: UUID,
    payload: ApprovalRequestIn,
    request: Request,
    membership: OrgMembership = Depends(require_org_role("editor")),
    db: AsyncSession = Depends(get_db),
):
    """Ask named admins to approve and sign (#1405). ``draft`` or ``published`` -> ``in_review``."""
    document = await _load_document(db, document_id, membership.organization_id,
                                    with_sections=False)
    from_status = document.lifecycle_status
    try:
        opened = await signoff.request_approval(
            db, document, _actor(membership), payload.approver_user_ids, payload.note
        )
    except signoff.SignoffError as exc:
        raise _signoff_http(exc) from exc
    result = await _apply_lifecycle_step(
        db, membership, document, request, from_status, "request_approval")
    await _notify_approvers(db, membership, document, opened)
    return result


@router.post("/organizations/{org_id}/documents/{document_id}/approval-request/withdraw")
async def withdraw_document_approval(
    org_id: UUID,
    document_id: UUID,
    request: Request,
    membership: OrgMembership = Depends(require_org_role("editor")),
    db: AsyncSession = Depends(get_db),
):
    """The requester takes the request back: ``in_review`` -> ``draft``."""
    document = await _load_document(db, document_id, membership.organization_id,
                                    with_sections=False)
    from_status = document.lifecycle_status
    try:
        await signoff.withdraw(db, document, _actor(membership))
    except signoff.SignoffError as exc:
        raise _signoff_http(exc) from exc
    return await _apply_lifecycle_step(db, membership, document, request, from_status, "withdraw")


@router.post("/organizations/{org_id}/documents/{document_id}/approval-request/request-changes")
async def request_document_changes(
    org_id: UUID,
    document_id: UUID,
    payload: RequestChangesIn,
    request: Request,
    membership: OrgMembership = Depends(require_org_role("admin")),
    db: AsyncSession = Depends(get_db),
):
    """A named approver sends it back with a reason: ``in_review`` -> ``draft``."""
    document = await _load_document(db, document_id, membership.organization_id,
                                    with_sections=False)
    from_status = document.lifecycle_status
    try:
        await signoff.request_changes(db, document, _actor(membership), payload.reason)
    except signoff.SignoffError as exc:
        raise _signoff_http(exc) from exc
    return await _apply_lifecycle_step(
        db, membership, document, request, from_status, "request_changes")


@router.post("/organizations/{org_id}/documents/{document_id}/approve")
async def approve_document(
    org_id: UUID,
    document_id: UUID,
    payload: ApproveIn,
    request: Request,
    membership: OrgMembership = Depends(require_org_role("admin")),
    db: AsyncSession = Depends(get_db),
):
    """Approve and sign: attestation, typed name, and a sha256 of the text approved."""
    document = await _load_document(db, document_id, membership.organization_id,
                                    with_sections=False)
    from_status = document.lifecycle_status
    try:
        await signoff.approve(
            db, document, _actor(membership), payload.attestation, payload.signature_name
        )
    except signoff.SignoffError as exc:
        raise _signoff_http(exc) from exc
    return await _apply_lifecycle_step(db, membership, document, request, from_status, "approve")


@router.post("/organizations/{org_id}/documents/{document_id}/publish")
async def publish_document(
    org_id: UUID,
    document_id: UUID,
    request: Request,
    membership: OrgMembership = Depends(require_org_role("admin")),
    db: AsyncSession = Depends(get_db),
):
    """Publish the approved text as the new live publication (#1404)."""
    document = await _load_document(db, document_id, membership.organization_id,
                                    with_sections=False)
    from_status = document.lifecycle_status
    try:
        publication = await signoff.publish(db, document, _actor(membership))
    except signoff.SignoffError as exc:
        raise _signoff_http(exc) from exc
    result = await _apply_lifecycle_step(db, membership, document, request, from_status, "publish")
    result["publication_id"] = str(publication.id)
    result["version_label"] = publication.version_label
    return result


@router.get("/organizations/{org_id}/documents/{document_id}/history")
async def document_history(
    org_id: UUID,
    document_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """The append-only transition log, plus the generated-version index."""
    # Imported here, as every other ``three_layer`` use in this module is: the
    # merge layer pulls in the parser and the renderer, and this module is
    # imported at app start.
    from services.doc_gen.three_layer import describe_version_summary

    document = await _load_document(db, document_id, membership.organization_id,
                                    with_sections=False)
    transitions = (await db.execute(
        select(DocumentTransition)
        .where(DocumentTransition.document_id == document.id)
        .order_by(DocumentTransition.created_at)
    )).scalars().all()
    versions = (await db.execute(
        select(DocumentVersion)
        .where(DocumentVersion.document_id == document.id)
        .order_by(DocumentVersion.version)
    )).scalars().all()
    requests = (await db.execute(
        select(DocumentApprovalRequest)
        .where(
            DocumentApprovalRequest.document_id == document.id,
            DocumentApprovalRequest.organization_id == membership.organization_id,
        )
        .order_by(DocumentApprovalRequest.created_at)
    )).scalars().all()
    publications = (await db.execute(
        select(DocumentPublication)
        .where(
            DocumentPublication.document_id == document.id,
            DocumentPublication.organization_id == membership.organization_id,
        )
        .order_by(DocumentPublication.publication_number)
    )).scalars().all()
    return {
        "transitions": [
            {
                "from_status": t.from_status, "to_status": t.to_status,
                "actor_email": t.actor_email, "reason": t.reason,
                "trigger": t.trigger,
                "created_at": t.created_at.isoformat() if t.created_at else None,
                # Sign-off record (#1405): present on approval rows.
                "actor_role": t.actor_role,
                "attestation": t.attestation,
                "signature_name": t.signature_name,
                "content_sha256": t.content_sha256,
                "self_approved": bool(t.self_approved),
            }
            for t in transitions
        ],
        "approval_requests": [await signoff.describe_request(db, r) for r in requests],
        "publications": [await signoff.describe_publication(db, p) for p in publications],
        "versions": [
            {
                "version": v.version, "model_id": v.model_id,
                "generator_version": v.generator_version,
                "input_fingerprint": v.input_fingerprint,
                # Which snapshot the operative document was merged from. The
                # list is otherwise a column of indistinguishable numbers, and
                # a reader comparing their text against "the generated version"
                # has no way to tell which row that is.
                "is_current": v.version == document.generation_version,
                # What the generation actually did. NULL on every row written
                # before the column existed, and the empty string it renders to
                # means "not recorded" -- the panel must not read that as
                # "nothing changed".
                "change_summary": v.change_summary,
                "change_description": describe_version_summary(v.change_summary),
                "created_at": v.created_at.isoformat() if v.created_at else None,
            }
            for v in versions
        ],
    }


# ---------------------------------------------------------------------------
# Export
# ---------------------------------------------------------------------------


@router.get("/organizations/{org_id}/documents/{document_id}/export")
async def export_document(
    org_id: UUID,
    document_id: UUID,
    format: str = Query("md", pattern="^(md|pdf|html|docx)$"),
    publication: Optional[str] = Query(
        None, description="A publication id, or 'live', to export a published copy (#1404)."
    ),
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """Export a document as Markdown, HTML, Word, or PDF.

    Merge markers are stripped in every format. They are review scaffolding;
    an exported document is the thing an auditor reads.

    The PDF is the branded export and the Word file deliberately is not: .docx
    is handed over to be edited, and a masthead the recipient cannot regenerate
    is worse than no masthead. See ``render_docx``.
    """
    document = await _load_document(db, document_id, membership.organization_id,
                                    with_sections=False)

    # Which copy: an asked-for publication, else the live one for a viewer
    # while a draft is open, else the working copy.
    pub = await _requested_publication(db, membership, document, publication)
    if pub is None and document.lifecycle_status == lifecycle.STATUS_PUBLISHED:
        # A published document with no draft open IS its live publication
        # (publishing snapshots merged_content; any edit leaves Published).
        # Exporting it as such is what puts the sign-off record in the PDF
        # and Word files; without this only an export of the published copy
        # while a draft was open carried it. A document published before
        # sign-off records existed has no publication row and is unchanged.
        pub = await signoff.live_publication(db, document)
    record = (
        await signoff.describe_publication(db, pub)
        if pub is not None and format in ("pdf", "docx") else None
    )

    if format == "md":
        body = export_markdown(_operative_markdown(document, pub), title=document.title)
        return Response(
            content=body,
            media_type="text/markdown; charset=utf-8",
            headers={
                "Content-Disposition":
                    f'attachment; filename="{safe_filename(document.title, "md", document.domain_id)}"'
            },
        )

    if format == "html":
        from services.doc_gen.renderer import markdown_to_html
        return Response(
            content=markdown_to_html(_operative_markdown(document, pub), title=document.title),
            media_type="text/html; charset=utf-8",
        )

    # Deliberately ahead of the organisation lookup below. That ordering is the
    # no-branding guarantee: the Word export cannot leak a logo or an org name
    # into the document because it returns before either is ever read. Moving
    # this branch below the lookup would still produce the same file today and
    # would quietly remove that guarantee.
    if format == "docx":
        from services.doc_gen.renderer import render_docx
        return Response(
            content=render_docx(_operative_markdown(document, pub, record), title=document.title),
            media_type=(
                "application/vnd.openxmlformats-officedocument"
                ".wordprocessingml.document"
            ),
            headers={
                "Content-Disposition":
                    f'attachment; filename="{safe_filename(document.title, "docx", document.domain_id)}"'
            },
        )

    # The masthead and footer name the organisation the document belongs to.
    # This used to be derived from the exporting user's email domain, which is a
    # property of the person clicking Export, not of the organisation — two
    # members with different email domains got different footers on the same
    # document. Read the org record.
    org_row = await db.execute(
        select(
            Organization.name,
            Organization.logo_data,
            Organization.logo_content_type,
        ).where(Organization.id == membership.organization_id)
    )
    org = org_row.one_or_none()
    org_name = (org.name if org else "") or ""

    # Inlined rather than linked: WeasyPrint would otherwise have to fetch the
    # logo endpoint over the network and authenticate to our own API to do it.
    logo_data_uri = ""
    if org and org.logo_data and org.logo_content_type:
        logo_data_uri = (
            f"data:{org.logo_content_type};base64,"
            f"{base64.b64encode(org.logo_data).decode('ascii')}"
        )

    # What kind of document this is and where it stands. The Document Control
    # table inside the prose is written by the generator and can drift; this
    # line is read straight off the platform record.
    try:
        type_label = get_generator(document.generator_name).display_name
    except GeneratorNotFound:
        type_label = (document.document_type or "Document").replace("_", " ").title()
    subtitle = " · ".join(
        part
        for part in (
            type_label,
            (
                f"Version {pub.version_label}" if pub else
                f"Version {display_doc_version(document.generation_version)}"
                if document.generation_version else ""
            ),
            "Published" if pub else (document.lifecycle_status or "").replace("_", " ").title(),
        )
        if part
    )

    try:
        pdf = render_pdf(
            _operative_markdown(document, pub, record),
            title=document.title,
            organisation=org_name,
            subtitle=subtitle,
            domain_id=document.domain_id or "",
            logo_data_uri=logo_data_uri,
        )
    except RuntimeError as exc:
        # PDF rendering needs native libraries. If they are missing, say so —
        # a 500 with a stack trace about a shared object helps nobody.
        raise HTTPException(status_code=503, detail=str(exc)) from exc

    return Response(
        content=pdf,
        media_type="application/pdf",
        headers={
            "Content-Disposition":
                f'attachment; filename="{safe_filename(document.title, "pdf", document.domain_id)}"'
        },
    )


@router.get("/organizations/{org_id}/documents/{document_id}/preview")
async def preview_document(
    org_id: UUID,
    document_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """Rendered HTML for the in-app reader.

    Returns a *fragment*, not a page. The previous version returned a full
    ``<!DOCTYPE html>`` document with the merge markers left in as HTML
    comments -- unusable inside the React tree, and invisible to a reader even
    if it had been used. The fragment wraps each section with its stored id and
    merge status so the reader can show the three-layer merge in the document
    flow rather than only in the editor's outline.
    """
    from services.doc_gen.renderer import markdown_to_reader_fragment

    document = await _load_document(db, document_id, membership.organization_id,
                                    with_sections=True)
    viewer_pub = await _viewer_publication(db, membership, document)
    if viewer_pub is not None:
        return _publication_preview(document, viewer_pub)
    return {
        "html": markdown_to_reader_fragment(
            _operative_markdown(document), document.sections
        ),
        "title": document.title,
        "lifecycle_status": document.lifecycle_status,
    }


@router.get("/organizations/{org_id}/documents/{document_id}/publications/{publication_id}/preview")
async def preview_publication(
    org_id: UUID,
    document_id: UUID,
    publication_id: str,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """The reader fragment for one published copy (``live`` for the live one)."""
    document = await _load_document(db, document_id, membership.organization_id,
                                    with_sections=True)
    pub = await _requested_publication(db, membership, document, publication_id)
    if pub is None:
        raise HTTPException(status_code=404, detail="Publication not found")
    return _publication_preview(document, pub)


def _publication_preview(document: GeneratedDocument, pub: DocumentPublication) -> Dict[str, Any]:
    """Same renderer as the working copy. Section rows are passed as plain
    ``unchanged`` stand-ins: the reader still gets ids for its contents rail,
    but none of the draft's merge state is painted onto the published text."""
    from types import SimpleNamespace

    from services.doc_gen.renderer import markdown_to_reader_fragment

    rows = [
        SimpleNamespace(
            section_id=s.section_id, heading_text=s.heading_text,
            heading_level=s.heading_level, ordinal=s.ordinal,
            status="unchanged", control_ids=s.control_ids or [],
        )
        for s in document.sections
    ]
    return {
        "html": markdown_to_reader_fragment(_operative_markdown(document, pub), rows),
        "title": pub.title,
        "lifecycle_status": lifecycle.STATUS_PUBLISHED,
        "publication_id": str(pub.id),
        "version_label": pub.version_label,
    }


async def _requested_publication(
    db: AsyncSession,
    membership: OrgMembership,
    document: GeneratedDocument,
    requested: Optional[str],
) -> Optional[DocumentPublication]:
    """Resolve ``?publication=<id|live>``; a viewer falls back to the live copy."""
    if requested:
        if requested == "live":
            pub = await signoff.live_publication(db, document)
        else:
            try:
                pub = await signoff.get_publication(db, document, UUID(requested))
            except ValueError:
                raise HTTPException(status_code=422, detail="publication must be an id or 'live'")
        if pub is None:
            raise HTTPException(status_code=404, detail="Publication not found")
        return pub
    return await _viewer_publication(db, membership, document)


def _with_signoff_block(markdown: str, record: Optional[Dict[str, Any]]) -> str:
    """Append the Prepared / Approved / Published record to an exported publication.

    Appended as an ordinary Markdown table so the PDF and Word renderers need
    no change. Self-approval is said in words, so an auditor sees it.
    """
    if not record:
        return markdown

    def day(value: Optional[str]) -> str:
        return value[:16].replace("T", " ") if value else ""

    approved = record.get("approved_by_name") or record.get("approved_by_email") or ""
    if record.get("signature_name"):
        approved += f' · signed "{record["signature_name"]}"'
    if record.get("self_approved"):
        approved += " · Self-approved"
    rows = [
        ("Prepared", record.get("prepared_by_name") or record.get("prepared_by_email") or "", ""),
        ("Approved", approved, day(record.get("approved_at"))),
        ("Published", record.get("published_by_name") or record.get("published_by_email") or "",
         day(record.get("published_at"))),
    ]
    lines = [
        "",
        f"## Sign-off record · v{record.get('label', '')}",
        "",
        "| Step | By | When |",
        "| --- | --- | --- |",
        *(f"| {step} | {who.replace('|', '/')} | {when} |" for step, who, when in rows),
        "",
        f"Text sha256: `{record.get('content_sha256', '')}`",
        "",
    ]
    return markdown.rstrip() + "\n" + "\n".join(lines)
