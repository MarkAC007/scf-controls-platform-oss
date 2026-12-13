# SPDX-License-Identifier: AGPL-3.0-only
"""Document sign-off with separation of duties (#1405) and live publications (#1404).

Before this, one admin could generate, edit, approve and publish a document,
and the record said nothing about who stood behind the text. The rules here:

- **Request approval** (``draft`` or ``published`` -> ``in_review``) names one
  or more org admins. The preparer cannot be one of them.
- **Approve and sign** (``in_review`` -> ``approved``) is open only to an admin
  named on the open request. It needs an attestation and a typed signature
  name, and it records a sha256 of the exact ``merged_content`` approved.
- **Publish** (``approved`` -> ``published``) is any admin who is not the
  preparer. It refuses text that no longer matches the signed hash and writes
  a :class:`DocumentPublication` snapshot; the previous one is superseded.
- **Withdraw** (requester) and **request changes** (named approver, with a
  reason) return the document to ``draft``.

The *preparer* is the person who requested approval plus everyone who edited a
section since the current generation. ``allow_self_approval`` (org setting, off
by default) lets a preparer approve and publish anyway, and every record it
touches says ``self_approved`` so an auditor can see it.

Every function here raises :class:`SignoffError` carrying the HTTP status the
API should return: 403 for "not you", 409 for "not now", 422 for "not like
that". The API module is the only caller and owns commit and audit.
"""
from __future__ import annotations

import hashlib
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Dict, Iterable, List, Optional, Set
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from models import (
    AuditLog,
    DocGenSettings,
    DocumentApprovalRequest,
    DocumentPublication,
    DocumentSection,
    DocumentTransition,
    DocumentVersion,
    GeneratedDocument,
    OrganizationMember,
    User,
)
from services.doc_gen import lifecycle
from services.doc_gen.versioning import display_doc_version


class SignoffError(Exception):
    def __init__(self, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


@dataclass
class Actor:
    user_id: Optional[UUID]
    email: Optional[str]
    role: str


SELF_APPROVAL_OFF = (
    "You prepared this document, so you cannot approve or publish it. Ask another "
    "admin, or turn on Allow self-approval in Document Generation settings."
)


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def content_sha256(text: Optional[str]) -> str:
    """The fingerprint of the text an approver signs: sha256 of the UTF-8 bytes."""
    return hashlib.sha256((text or "").encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# Reads
# ---------------------------------------------------------------------------


async def allow_self_approval(db: AsyncSession, organization_id: UUID) -> bool:
    value = (await db.execute(
        select(DocGenSettings.allow_self_approval)
        .where(DocGenSettings.organization_id == organization_id)
    )).scalar_one_or_none()
    return bool(value)


async def open_request(db: AsyncSession, document: GeneratedDocument) -> Optional[DocumentApprovalRequest]:
    return (await db.execute(
        select(DocumentApprovalRequest).where(
            DocumentApprovalRequest.document_id == document.id,
            DocumentApprovalRequest.organization_id == document.organization_id,
            DocumentApprovalRequest.status == "open",
        )
    )).scalar_one_or_none()


async def latest_request(db: AsyncSession, document: GeneratedDocument) -> Optional[DocumentApprovalRequest]:
    return (await db.execute(
        select(DocumentApprovalRequest)
        .where(
            DocumentApprovalRequest.document_id == document.id,
            DocumentApprovalRequest.organization_id == document.organization_id,
        )
        .order_by(DocumentApprovalRequest.created_at.desc())
        .limit(1)
    )).scalar_one_or_none()


async def live_publication(db: AsyncSession, document: GeneratedDocument) -> Optional[DocumentPublication]:
    return (await db.execute(
        select(DocumentPublication).where(
            DocumentPublication.document_id == document.id,
            DocumentPublication.organization_id == document.organization_id,
            DocumentPublication.superseded_at.is_(None),
        )
    )).scalar_one_or_none()


async def get_publication(
    db: AsyncSession, document: GeneratedDocument, publication_id: UUID
) -> Optional[DocumentPublication]:
    return (await db.execute(
        select(DocumentPublication).where(
            DocumentPublication.id == publication_id,
            DocumentPublication.document_id == document.id,
            DocumentPublication.organization_id == document.organization_id,
        )
    )).scalar_one_or_none()


async def latest_approval(db: AsyncSession, document: GeneratedDocument) -> Optional[DocumentTransition]:
    return (await db.execute(
        select(DocumentTransition)
        .where(
            DocumentTransition.document_id == document.id,
            DocumentTransition.to_status == lifecycle.STATUS_APPROVED,
        )
        .order_by(DocumentTransition.created_at.desc())
        .limit(1)
    )).scalar_one_or_none()


async def org_admins(db: AsyncSession, organization_id: UUID) -> List[User]:
    """Admins by membership. Consultant access is not a membership and is not listed."""
    rows = (await db.execute(
        select(User)
        .join(OrganizationMember, OrganizationMember.user_id == User.id)
        .where(
            OrganizationMember.organization_id == organization_id,
            OrganizationMember.role == "admin",
        )
        .order_by(func.coalesce(User.display_name, User.email))
    )).scalars().all()
    return list(rows)


async def editors_since_generation(db: AsyncSession, document: GeneratedDocument) -> Set[UUID]:
    """Everyone who edited a section of this document since its current generation.

    Two sources, because a section row keeps only its *latest* editor: the
    section rows, and the per-edit audit entries (``section:<id>`` and
    ``section:<id>:resolve``), which keep every editor.
    """
    generated_at = (await db.execute(
        select(DocumentVersion.created_at).where(
            DocumentVersion.document_id == document.id,
            DocumentVersion.version == document.generation_version,
        )
    )).scalar_one_or_none()
    stmt = select(DocumentSection.edited_by_user_id).where(
        DocumentSection.document_id == document.id,
        DocumentSection.edited_by_user_id.is_not(None),
    )
    audit = select(AuditLog.changed_by_user_id).where(
        AuditLog.organization_id == document.organization_id,
        AuditLog.entity_type == "generated_document",
        AuditLog.entity_id == document.id,
        AuditLog.field_name.like("section:%"),
        AuditLog.changed_by_user_id.is_not(None),
    )
    if generated_at is not None:
        stmt = stmt.where(DocumentSection.edited_at >= generated_at)
        aware = generated_at if generated_at.tzinfo else generated_at.replace(tzinfo=timezone.utc)
        audit = audit.where(AuditLog.changed_at >= aware)
    ids = set((await db.execute(stmt)).scalars().all())
    ids |= set((await db.execute(audit)).scalars().all())
    return {uid for uid in ids if uid is not None}


async def preparers(
    db: AsyncSession,
    document: GeneratedDocument,
    request: Optional[DocumentApprovalRequest] = None,
    requester_id: Optional[UUID] = None,
) -> Set[UUID]:
    ids = await editors_since_generation(db, document)
    if request is not None and request.requested_by_user_id is not None:
        ids.add(request.requested_by_user_id)
    if requester_id is not None:
        ids.add(requester_id)
    return ids


def _label_key(label: Optional[str]) -> tuple:
    out = []
    for part in (label or "").split("."):
        try:
            out.append(int(part))
        except ValueError:
            return ()
    return tuple(out)


def _bump(label: str) -> str:
    """``1.4`` -> ``1.5``; ``1.4.2`` (an old counter label) -> ``1.5``."""
    key = _label_key(label)
    if len(key) < 2:
        return "1.0"
    return f"{key[0]}.{key[1] + 1}"


def publication_label(document: GeneratedDocument, last_label: Optional[str]) -> str:
    """The label the next publication of this document takes.

    The first publication takes the label the app already shows for the
    document (``display_doc_version``: stored generation 5 reads ``1.4``), so a
    published copy matches its own Document Control table. Every later one is
    the higher of that and the last publication's label plus one minor step:
    edit a published ``1.4`` and the draft publishes as ``1.5``; regenerate
    afterwards and the label still moves forward, never back onto one already
    used.
    """
    base = display_doc_version(document.generation_version) or "1.0"
    if not last_label:
        return base
    bumped = _bump(last_label)
    return base if _label_key(base) > _label_key(bumped) else bumped


async def next_publication_label(db: AsyncSession, document: GeneratedDocument) -> str:
    last = (await db.execute(
        select(DocumentPublication.version_label)
        .where(DocumentPublication.document_id == document.id)
        .order_by(DocumentPublication.publication_number.desc())
        .limit(1)
    )).scalar_one_or_none()
    return publication_label(document, last)


def _ids(values: Iterable) -> List[UUID]:
    out: List[UUID] = []
    for v in values or []:
        try:
            out.append(v if isinstance(v, UUID) else UUID(str(v)))
        except (TypeError, ValueError):
            continue
    return out


# ---------------------------------------------------------------------------
# What the current user may do
# ---------------------------------------------------------------------------


async def available_actions(
    db: AsyncSession, document: GeneratedDocument, actor: Actor
) -> Dict[str, object]:
    status = document.lifecycle_status
    rank = lifecycle.ROLE_RANK.get(actor.role, 0)
    is_editor = rank >= lifecycle.ROLE_RANK["editor"]
    is_admin = rank >= lifecycle.ROLE_RANK["admin"]
    allow_self = await allow_self_approval(db, document.organization_id)
    req = await open_request(db, document)
    preps = await preparers(db, document, req)
    you_prepared = actor.user_id is not None and actor.user_id in preps
    approver_ids = set(_ids(req.approver_user_ids)) if req else set()

    can_edit = is_editor and not (status == lifecycle.STATUS_IN_REVIEW and req is not None)
    edit_reason = None
    if not is_editor:
        edit_reason = "Editing needs the editor role."
    elif not can_edit:
        edit_reason = "Withdraw the approval request to edit."

    can_request = is_editor and status in (lifecycle.STATUS_DRAFT, lifecycle.STATUS_PUBLISHED) and req is None
    can_withdraw = bool(
        req is not None and actor.user_id is not None
        and req.requested_by_user_id == actor.user_id
    )
    named = req is not None and actor.user_id is not None and actor.user_id in approver_ids
    legacy_review = status == lifecycle.STATUS_IN_REVIEW and req is None
    can_changes = status == lifecycle.STATUS_IN_REVIEW and is_admin and (named or legacy_review)

    approve_reason = None
    can_approve = False
    if status == lifecycle.STATUS_IN_REVIEW and is_admin and (named or legacy_review):
        if you_prepared and not allow_self:
            approve_reason = SELF_APPROVAL_OFF
        else:
            can_approve = True

    publish_reason = None
    can_publish = False
    if status == lifecycle.STATUS_APPROVED and is_admin:
        approval = await latest_approval(db, document)
        approving_req = None
        if approval is not None and approval.approval_request_id is not None:
            approving_req = await db.get(DocumentApprovalRequest, approval.approval_request_id)
        pub_preps = await preparers(db, document, approving_req)
        if actor.user_id is not None and actor.user_id in pub_preps and not allow_self:
            publish_reason = SELF_APPROVAL_OFF
        else:
            can_publish = True

    return {
        "can_edit": can_edit,
        "edit_blocked_reason": None if can_edit else edit_reason,
        "can_request_approval": can_request,
        "can_withdraw": can_withdraw,
        "can_request_changes": can_changes,
        "can_approve": can_approve,
        "approve_blocked_reason": approve_reason,
        "can_publish": can_publish,
        "publish_blocked_reason": publish_reason,
        "you_prepared": you_prepared,
        "allow_self_approval": allow_self,
    }


# ---------------------------------------------------------------------------
# Writes. Each mutates the session and returns the transition row it added;
# the caller writes the audit entry and commits.
# ---------------------------------------------------------------------------


def _move(document: GeneratedDocument, to_status: str, actor: Actor, **fields) -> DocumentTransition:
    row = DocumentTransition(
        document_id=document.id,
        from_status=document.lifecycle_status,
        to_status=to_status,
        actor_user_id=actor.user_id,
        actor_email=actor.email,
        actor_role=actor.role,
        trigger=fields.pop("trigger", "manual"),
        **fields,
    )
    document.lifecycle_status = to_status
    document.updated_at = _now()
    return row


def _check(document: GeneratedDocument, to_status: str, actor: Actor) -> None:
    try:
        lifecycle.validate_transition(document.lifecycle_status, to_status, actor.role)
    except lifecycle.TransitionError as exc:
        legal = lifecycle.can_transition(document.lifecycle_status, to_status)
        raise SignoffError(403 if legal else 409, str(exc)) from exc


async def eligible_approver_ids(
    db: AsyncSession, document: GeneratedDocument, actor: Actor
) -> List[UUID]:
    """Admins who could approve if the actor asked now: everyone, less the preparers."""
    allow_self = await allow_self_approval(db, document.organization_id)
    preps = await preparers(db, document, requester_id=actor.user_id)
    return [
        u.id for u in await org_admins(db, document.organization_id)
        if allow_self or u.id not in preps
    ]


async def request_approval(
    db: AsyncSession,
    document: GeneratedDocument,
    actor: Actor,
    approver_ids: Optional[List[UUID]],
    note: Optional[str],
) -> DocumentApprovalRequest:
    _check(document, lifecycle.STATUS_IN_REVIEW, actor)
    if await open_request(db, document) is not None:
        raise SignoffError(409, "An approval request is already open for this document.")

    allow_self = await allow_self_approval(db, document.organization_id)
    admins = {u.id: u for u in await org_admins(db, document.organization_id)}
    preps = await preparers(db, document, requester_id=actor.user_id)

    if approver_ids is None:
        chosen = [uid for uid in admins if allow_self or uid not in preps]
        if not chosen:
            raise SignoffError(
                409,
                "No admin other than the preparer can approve this document. Add an "
                "admin, or turn on Allow self-approval in Document Generation settings.",
            )
    else:
        chosen = list(dict.fromkeys(approver_ids))
        if not chosen:
            raise SignoffError(422, "Choose at least one approver.")
        for uid in chosen:
            if uid not in admins:
                raise SignoffError(422, f"Approvers must be admins of this organisation ({uid} is not).")
            if uid in preps and not allow_self:
                who = admins[uid].display_name or admins[uid].email
                if uid == actor.user_id:
                    raise SignoffError(403, SELF_APPROVAL_OFF)
                raise SignoffError(
                    403,
                    f"{who} edited this document, so they cannot approve it unless "
                    "Allow self-approval is on.",
                )

    req = DocumentApprovalRequest(
        organization_id=document.organization_id,
        document_id=document.id,
        requested_by_user_id=actor.user_id,
        requested_by_email=actor.email,
        approver_user_ids=[str(uid) for uid in chosen],
        note=(note or "").strip() or None,
        status="open",
    )
    db.add(req)
    await db.flush()
    db.add(_move(document, lifecycle.STATUS_IN_REVIEW, actor,
                 reason=req.note, approval_request_id=req.id))
    return req


def _close(req: DocumentApprovalRequest, status: str, actor: Actor, reason: Optional[str] = None) -> None:
    req.status = status
    req.resolved_at = _now()
    req.resolved_by_user_id = actor.user_id
    req.resolved_by_email = actor.email
    if reason:
        req.resolution_reason = reason


async def withdraw(db: AsyncSession, document: GeneratedDocument, actor: Actor) -> DocumentTransition:
    _check(document, lifecycle.STATUS_DRAFT, actor)
    req = await open_request(db, document)
    if req is not None:
        if actor.user_id is None or req.requested_by_user_id != actor.user_id:
            raise SignoffError(403, "Only the person who requested approval can withdraw the request.")
        _close(req, "withdrawn", actor)
    row = _move(document, lifecycle.STATUS_DRAFT, actor,
                reason="Approval request withdrawn",
                approval_request_id=req.id if req else None)
    db.add(row)
    return row


async def request_changes(
    db: AsyncSession, document: GeneratedDocument, actor: Actor, reason: Optional[str]
) -> DocumentTransition:
    _check(document, lifecycle.STATUS_DRAFT, actor)
    reason = (reason or "").strip()
    if not reason:
        raise SignoffError(422, "Say what needs to change.")
    req = await open_request(db, document)
    if req is not None:
        if actor.user_id is None or actor.user_id not in set(_ids(req.approver_user_ids)):
            raise SignoffError(403, "Only an approver named on the request can request changes.")
    elif lifecycle.ROLE_RANK.get(actor.role, 0) < lifecycle.ROLE_RANK["admin"]:
        raise SignoffError(403, "Requesting changes needs the admin role.")
    if req is not None:
        _close(req, "changes_requested", actor, reason)
    row = _move(document, lifecycle.STATUS_DRAFT, actor, reason=f"Changes requested: {reason}",
                approval_request_id=req.id if req else None)
    db.add(row)
    return row


async def approve(
    db: AsyncSession,
    document: GeneratedDocument,
    actor: Actor,
    attestation: Optional[bool],
    signature_name: Optional[str],
) -> DocumentTransition:
    _check(document, lifecycle.STATUS_APPROVED, actor)
    req = await open_request(db, document)
    if req is not None and (actor.user_id is None or actor.user_id not in set(_ids(req.approver_user_ids))):
        raise SignoffError(403, "You are not named on this approval request.")
    if attestation is not True:
        raise SignoffError(
            422, "Approving needs the attestation: confirm you have read this version and approve it."
        )
    name = (signature_name or "").strip()
    if not name:
        raise SignoffError(422, "Type your full name to sign.")

    preps = await preparers(db, document, req)
    self_approved = actor.user_id is not None and actor.user_id in preps
    if self_approved and not await allow_self_approval(db, document.organization_id):
        raise SignoffError(403, SELF_APPROVAL_OFF)

    if req is not None:
        _close(req, "approved", actor)
    row = _move(
        document, lifecycle.STATUS_APPROVED, actor,
        reason="Self-approved" if self_approved else None,
        approval_request_id=req.id if req else None,
        attestation=True,
        signature_name=name[:255],
        content_sha256=content_sha256(document.merged_content),
        self_approved=self_approved,
    )
    db.add(row)
    return row


async def publish(
    db: AsyncSession, document: GeneratedDocument, actor: Actor
) -> DocumentPublication:
    _check(document, lifecycle.STATUS_PUBLISHED, actor)
    approval = await latest_approval(db, document)
    req = None
    if approval is not None and approval.approval_request_id is not None:
        req = await db.get(DocumentApprovalRequest, approval.approval_request_id)

    sha = content_sha256(document.merged_content)
    if approval is not None and approval.content_sha256 and approval.content_sha256 != sha:
        raise SignoffError(
            409, "The text changed after it was approved. Request approval again before publishing."
        )

    preps = await preparers(db, document, req)
    publisher_prepared = actor.user_id is not None and actor.user_id in preps
    if publisher_prepared and not await allow_self_approval(db, document.organization_id):
        raise SignoffError(403, SELF_APPROVAL_OFF)

    now = _now()
    previous = await live_publication(db, document)
    if previous is not None:
        previous.superseded_at = now
        await db.flush()  # the one-live partial index must see the old row retire first

    number = int((await db.execute(
        select(func.coalesce(func.max(DocumentPublication.publication_number), 0))
        .where(DocumentPublication.document_id == document.id)
    )).scalar_one()) + 1

    pub = DocumentPublication(
        organization_id=document.organization_id,
        document_id=document.id,
        publication_number=number,
        version_label=await next_publication_label(db, document),
        generation_version=document.generation_version or 0,
        title=document.title,
        merged_content=document.merged_content or "",
        content_sha256=sha,
        published_at=now,
        published_by_user_id=actor.user_id,
        published_by_email=actor.email,
        approved_at=approval.created_at if approval else None,
        approved_by_user_id=approval.actor_user_id if approval else None,
        approved_by_email=approval.actor_email if approval else None,
        signature_name=approval.signature_name if approval else None,
        self_approved=bool((approval and approval.self_approved) or publisher_prepared),
        prepared_by_user_id=req.requested_by_user_id if req else None,
        prepared_by_email=req.requested_by_email if req else None,
    )
    db.add(pub)
    db.add(_move(
        document, lifecycle.STATUS_PUBLISHED, actor,
        reason=f"Published as v{pub.version_label}" + (" (self-approved)" if pub.self_approved else ""),
        approval_request_id=req.id if req else None,
        content_sha256=sha,
        self_approved=pub.self_approved,
    ))
    await db.flush()
    return pub


async def return_to_draft(db: AsyncSession, document: GeneratedDocument, actor: Actor, reason: Optional[str]) -> DocumentTransition:
    """``approved -> draft``: the approval is void; the next publish needs a new one."""
    _check(document, lifecycle.STATUS_DRAFT, actor)
    row = _move(document, lifecycle.STATUS_DRAFT, actor, reason=reason or "Approval voided")
    db.add(row)
    return row


# ---------------------------------------------------------------------------
# Serialisers shared by the detail and history endpoints
# ---------------------------------------------------------------------------


async def users_by_id(db: AsyncSession, ids: Iterable[Optional[UUID]]) -> Dict[UUID, User]:
    wanted = {i for i in ids if i is not None}
    if not wanted:
        return {}
    rows = (await db.execute(select(User).where(User.id.in_(wanted)))).scalars().all()
    return {u.id: u for u in rows}


def _name(users: Dict[UUID, User], uid: Optional[UUID], email: Optional[str]) -> Optional[str]:
    u = users.get(uid) if uid else None
    return (u.display_name or u.email) if u else email


def _iso(value: Optional[datetime]) -> Optional[str]:
    return value.isoformat() if value else None


async def describe_request(db: AsyncSession, req: Optional[DocumentApprovalRequest]) -> Optional[Dict[str, object]]:
    if req is None:
        return None
    approver_ids = _ids(req.approver_user_ids)
    users = await users_by_id(db, [req.requested_by_user_id, req.resolved_by_user_id, *approver_ids])
    return {
        "id": str(req.id),
        "status": req.status,
        "requested_by_user_id": str(req.requested_by_user_id) if req.requested_by_user_id else None,
        "requested_by_email": req.requested_by_email,
        "requested_by_name": _name(users, req.requested_by_user_id, req.requested_by_email),
        "approvers": [
            {
                "user_id": str(uid),
                "email": users[uid].email if uid in users else None,
                "name": _name(users, uid, None),
            }
            for uid in approver_ids
        ],
        "note": req.note,
        "resolution_reason": req.resolution_reason,
        "created_at": _iso(req.created_at),
        "resolved_at": _iso(req.resolved_at),
        "resolved_by_email": req.resolved_by_email,
    }


async def describe_publication(db: AsyncSession, pub: Optional[DocumentPublication]) -> Optional[Dict[str, object]]:
    if pub is None:
        return None
    users = await users_by_id(db, [pub.published_by_user_id, pub.approved_by_user_id, pub.prepared_by_user_id])
    return {
        "id": str(pub.id),
        "publication_number": pub.publication_number,
        "label": pub.version_label,
        "title": pub.title,
        "content_sha256": pub.content_sha256,
        "published_at": _iso(pub.published_at),
        "published_by_email": pub.published_by_email,
        "published_by_name": _name(users, pub.published_by_user_id, pub.published_by_email),
        "approved_at": _iso(pub.approved_at),
        "approved_by_email": pub.approved_by_email,
        "approved_by_name": _name(users, pub.approved_by_user_id, pub.approved_by_email),
        "signature_name": pub.signature_name,
        "self_approved": bool(pub.self_approved),
        "prepared_by_email": pub.prepared_by_email,
        "prepared_by_name": _name(users, pub.prepared_by_user_id, pub.prepared_by_email),
        "superseded_at": _iso(pub.superseded_at),
    }


async def describe_signoff(db: AsyncSession, document: GeneratedDocument) -> Optional[Dict[str, object]]:
    """The Prepared / Approved / Published record for the document as it stands.

    Approved and Published come from the latest approval while the document is
    approved or published; a draft has no live sign-off of its own (the live
    publication, if any, carries its own record).
    """
    status = document.lifecycle_status
    req = await latest_request(db, document)
    approval = await latest_approval(db, document) if status in (
        lifecycle.STATUS_APPROVED, lifecycle.STATUS_PUBLISHED) else None
    pub = await live_publication(db, document) if status == lifecycle.STATUS_PUBLISHED else None
    if req is None and approval is None and pub is None:
        return None
    users = await users_by_id(db, [
        req.requested_by_user_id if req else None,
        approval.actor_user_id if approval else None,
        pub.published_by_user_id if pub else None,
    ])
    return {
        "prepared": {
            "name": _name(users, req.requested_by_user_id, req.requested_by_email),
            "email": req.requested_by_email,
            "at": _iso(req.created_at),
        } if req else ({
            # A publication backfilled from before sign-off existed has no request.
            "name": pub.prepared_by_email,
            "email": pub.prepared_by_email,
            "at": None,
        } if pub and pub.prepared_by_email else None),
        "approved": {
            "name": _name(users, approval.actor_user_id, approval.actor_email),
            "email": approval.actor_email,
            "role": approval.actor_role,
            "at": _iso(approval.created_at),
            "signature_name": approval.signature_name,
            "content_sha256": approval.content_sha256,
            "self_approved": bool(approval.self_approved),
        } if approval else None,
        "published": {
            "name": _name(users, pub.published_by_user_id, pub.published_by_email),
            "email": pub.published_by_email,
            "at": _iso(pub.published_at),
            "label": pub.version_label,
            "self_approved": bool(pub.self_approved),
        } if pub else None,
    }
