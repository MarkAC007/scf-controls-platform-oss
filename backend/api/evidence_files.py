# SPDX-License-Identifier: AGPL-3.0-only
"""
Evidence Files API endpoints (Issues #324, #325, #482).
Handles pre-signed URL generation, file record tracking, lifecycle management,
and evidence file review/approval workflow.

Endpoints:
  POST   /organizations/{org_id}/evidence/{evidence_id}/files/upload-url  — Get pre-signed upload URL
  POST   /organizations/{org_id}/evidence/{evidence_id}/files/confirm     — Confirm upload, create record
  GET    /organizations/{org_id}/evidence/{evidence_id}/files             — List files for evidence item
  GET    /organizations/{org_id}/evidence/{evidence_id}/files/{file_id}   — Get single file metadata
  GET    /organizations/{org_id}/evidence/{evidence_id}/files/{file_id}/download — Stream file content
  DELETE /organizations/{org_id}/evidence/{evidence_id}/files/{file_id}   — Soft-delete a file
  PATCH  /organizations/{org_id}/evidence/{evidence_id}/files/{file_id}/review — Review a file
  GET    /organizations/{org_id}/evidence-files/awaiting-review           — Files no person has reviewed
"""
from datetime import datetime
from fastapi import APIRouter, Depends, HTTPException, Request, Query, Security
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.security import HTTPAuthorizationCredentials
from uuid import UUID
from typing import List, Optional
import asyncio
import logging

from sqlalchemy import String, and_, cast, desc, func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import joinedload

from auth import (
    OrgMembership,
    _current_org_role,
    require_auth,
    require_org_role,
    security,
    verify_org_membership,
)
from database import get_db
from models import (
    AuditEngagement,
    DocumentVersion,
    EngagementAuditor,
    EngagementAuditorStatus,
    EngagementEvidenceReview,
    EvidenceFile,
    EvidenceTracking,
    EvidenceWindowAssessment,
)
from schemas import (
    EvidenceFileAwaitingReviewItem,
    EvidenceFileAwaitingReviewResponse,
    EvidenceFileUploadUrlRequest,
    EvidenceFileUploadUrlResponse,
    EvidenceFileConfirmRequest,
    EvidenceFileResponse,
    EvidenceFileListResponse,
    EvidenceFileReviewRequest,
)
from services.storage_service import (
    generate_upload_presigned_post,
    generate_download_url,
    tag_evidence_object,
    download_blob_stream,
)
from services.audit_service import (
    log_entity_changes,
    get_request_id,
    detect_action_source,
    EVIDENCE_FILE_REVIEW_TRACKED_FIELDS,
    EVIDENCE_FILE_TRACKED_FIELDS,
)
from services import evidence_file_types, evidence_preview_service
from services.validation_service import run_validation
from services.download_token import generate_download_token, verify_download_token
from services.upload_ticket import mint_upload_ticket, verify_upload_ticket
from services.evidence_integrity_service import (
    HASH_PENDING,
    integrity_badge,
    is_download_blocked,
)
from services.audit_service import create_audit_entry, get_client_ip, get_user_agent
from services.evidence_quarantine import enqueue_integrity_verification
from services.window_assessment_trigger import schedule_window_assessment_on_ingest
from api.evidence_window_assessment import windows_newest_first
from api.features import flag_enabled
from services.ai_switches import ai_evidence_assessment_enabled
from services.preparer_assertions import PREPARER_ASSERTION_FIELDS
from services.collection_date import advance_last_collection_date, collection_date_from
from services.assurance_policy import get_assurance_policy
from services.responsibility import is_callers_evidence_item
from services.review_workflow import (
    SOD_REFUSAL_DETAIL,
    reviewer_is_sole_uploader,
    transition_allowed,
    transition_error,
)
from services.notifications import create_evidence_rejected_notifications
from services.deficiencies import on_evidence_rejected

from api.storage_gate import storage_not_configured
from services.storage_config import StorageNotConfigured

logger = logging.getLogger(__name__)

router = APIRouter(tags=["evidence_files"])

#: Callers that arrive on a key rather than as a signed-in person.
_API_KEY_AUTH_METHODS = ("api_key", "user_api_key")


# ---------------------------------------------------------------------------
# Who may hand in a file
# ---------------------------------------------------------------------------

async def _viewer_may_upload(
    db: AsyncSession, membership: OrgMembership, evidence_id: str
) -> bool:
    """A signed-in viewer, on an evidence item that is theirs (#1498).

    An API key is not a person handing in their own evidence, so a key bound to
    a viewer keeps exactly what it had: the read routes and nothing else.
    """
    if membership.user.auth_method in _API_KEY_AUTH_METHODS:
        return False
    return await is_callers_evidence_item(
        db,
        organization_id=membership.organization_id,
        evidence_id=evidence_id,
        user_id=UUID(membership.user.db_id),
    )


async def require_evidence_uploader(
    request: Request,
    org_id: UUID,
    evidence_id: str,
    credentials: HTTPAuthorizationCredentials = Security(security),
    db: AsyncSession = Depends(get_db),
) -> OrgMembership:
    """Editor or above; or a viewer for whom this evidence item is theirs.

    Used by the two upload routes and by nothing else. Review and delete stay
    on ``require_org_role("editor")``: handing in a file gives no say over it.
    """
    user = await require_auth(request, credentials, db)
    membership = await verify_org_membership(org_id, user, db, "viewer")
    if membership.is_editor or await _viewer_may_upload(db, membership, evidence_id):
        return membership
    # Not theirs: the refusal every editor route gives, in the same words.
    return await verify_org_membership(org_id, user, db, "editor")


# ---------------------------------------------------------------------------
# Accepted file types — the one list the page builds its upload control from
# ---------------------------------------------------------------------------

@router.get(
    "/evidence-file-types",
    summary="List accepted evidence file types",
    description=(
        "The content types an evidence upload may declare, with the file "
        "extensions, a display label and how the viewer shows each one. The "
        "page builds its upload control from this instead of keeping its own "
        "list."
    ),
)
async def list_evidence_file_types(_user=Depends(require_auth)):
    """Accepted evidence file types. Requires a signed-in user.

    Not organisation-scoped: the list is platform policy, the same for every
    organisation, and holds nothing about any of them.
    """
    return evidence_file_types.public_listing()


# ---------------------------------------------------------------------------
# Upload URL generation
# ---------------------------------------------------------------------------

@router.post(
    "/organizations/{org_id}/evidence/{evidence_id}/files/upload-url",
    response_model=EvidenceFileUploadUrlResponse,
    summary="Get pre-signed upload URL",
    description="Generate a pre-signed S3 POST URL for uploading evidence files. Validates content type against the allowlist and enforces a 50 MB size limit.",
)
async def get_upload_url(
    org_id: UUID,
    evidence_id: str,
    request: EvidenceFileUploadUrlRequest,
    membership: OrgMembership = Depends(require_evidence_uploader),
):
    """
    Generate a pre-signed POST URL for uploading evidence to S3.
    Requires: editor role or higher, or a viewer whose own evidence item this is.

    Validates content_type against allowlist and file_size_bytes <= 50MB.
    Returns URL, form fields, and the S3 key needed for the confirm step.
    """
    try:
        # The name decides the stored type at confirm, so a name that says
        # nothing is refused now and not quarantined later (#1309).
        refusal = evidence_file_types.refusal_for_filename(request.filename)
        if refusal:
            raise ValueError(refusal)
        result = generate_upload_presigned_post(
            org_id=str(org_id),
            filename=request.filename,
            content_type=request.content_type,
        )
        return EvidenceFileUploadUrlResponse(
            # The verb the signer signed, carried through rather than left for
            # the browser to guess from the shape of `fields` (ISA phase 5,
            # frontend defect 1). Indexed, not `.get`-with-a-default: a driver
            # that does not say which verb it signed is a bug to find here, not
            # a POST to assume.
            method=result["method"],
            provider=result["provider"],
            url=result["url"],
            fields=result["fields"],
            s3_key=result["object_key"],
            # The expiry that was actually signed, not a module constant
            # frozen at import (ISA R8).
            expires_in=result["expires_in"],
            # The confirm endpoint will not create a record for a key that
            # arrives without this. See services/upload_ticket.py for why a
            # prefix check was not enough.
            upload_ticket=mint_upload_ticket(
                object_key=result["object_key"],
                org_id=str(org_id),
                evidence_id=evidence_id,
                user_id=str(UUID(membership.user.db_id)),
            ),
        )
    except StorageNotConfigured:
        # The gate that used to sit in front of org creation (ISC 52) lives
        # here now: this is the first moment a missing store actually stops
        # anyone, and the refusal names the screen that fixes it (ISC 53).
        raise storage_not_configured()
    except ValueError as e:
        # A genuinely bad argument — an unsupported content type, a filename
        # the key builder refuses. Still the caller's fault, still a 400.
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        logger.error("Failed to generate upload URL: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail="Failed to generate upload URL")


# ---------------------------------------------------------------------------
# Confirm upload — creates EvidenceFile record
# ---------------------------------------------------------------------------

@router.post(
    "/organizations/{org_id}/evidence/{evidence_id}/files/confirm",
    response_model=EvidenceFileResponse,
    status_code=201,
    summary="Confirm evidence file upload",
    description="Confirm a successful S3 upload by creating an EvidenceFile metadata record. Tags the S3 object and triggers automatic validation.",
)
async def confirm_upload(
    org_id: UUID,
    evidence_id: str,
    request: EvidenceFileConfirmRequest,
    http_request: Request,
    membership: OrgMembership = Depends(require_evidence_uploader),
    db: AsyncSession = Depends(get_db),
):
    """
    Confirm a successful S3 upload by creating an EvidenceFile metadata record.
    Requires: editor role or higher, or a viewer whose own evidence item this is.

    1. Tags the S3 object with org/evidence/user metadata.
    2. Creates the EvidenceFile database record.
    3. Logs to audit trail.
    """
    # Validate s3_key belongs to this org. The prefix test is kept as the cheap
    # first gate; on its own it only ever proved the key was *somewhere* in the
    # caller's own tenant, which let any editor attach any existing object to
    # any evidence item under their own name.
    expected_prefix = f"evidence/{org_id}/"
    if not request.s3_key.startswith(expected_prefix):
        raise HTTPException(status_code=403, detail="S3 key does not belong to this organization")

    # The real gate: this key must be the one *this* user was granted for *this*
    # evidence item, and the grant must still be live.
    if not verify_upload_ticket(
        ticket=request.upload_ticket,
        object_key=request.s3_key,
        org_id=str(org_id),
        evidence_id=evidence_id,
        user_id=str(UUID(membership.user.db_id)),
    ):
        raise HTTPException(
            status_code=403,
            detail=(
                "Invalid or missing upload ticket. Request a fresh upload URL and pass "
                "its upload_ticket to this endpoint."
            ),
        )

    # Tag the S3 object (non-fatal — tagging is audit metadata, not critical)
    try:
        tag_evidence_object(
            file_key=request.s3_key,
            org_id=str(org_id),
            evidence_id=evidence_id,
            uploaded_by=str(UUID(membership.user.db_id)),
        )
    except Exception as e:
        logger.warning("Failed to tag S3 object %s: %s (non-fatal, continuing)", request.s3_key, e, exc_info=True)

    # Extract filename from s3_key (last segment after uuid prefix)
    key_filename = request.s3_key.rsplit("/", 1)[-1]
    # Remove the uuid12_ prefix to get original sanitized filename
    if "_" in key_filename:
        key_filename = key_filename.split("_", 1)[1]

    # Detect content_type from s3_key extension (fallback)
    content_type = _guess_content_type(key_filename)

    evidence_file = EvidenceFile(
        organization_id=org_id,
        evidence_id=evidence_id,
        filename=key_filename,
        s3_key=request.s3_key,
        content_type=content_type,
        # Which store these bytes went to. Recorded now, while the answer is
        # known, because after this organisation switches store nothing can
        # work it out again — and a file whose store is unknown is a file that
        # becomes unreadable at the moment of the switch. NULL means the
        # environment-synthesised configuration, which has no row.
        #
        # Resolved at confirm rather than carried from the presign call: the
        # two are separate requests and the configuration could have changed
        # between them. That window is small and unavoidable either way; the
        # later reading is the one more likely to match where the object
        # actually landed.
        storage_config_id=_current_storage_config_id(str(org_id)),
        # Both of these are placeholders that the verification task replaces with
        # measurements taken over the bytes themselves. They are deliberately not
        # guessed at here: the backend has not seen the object at this point, and
        # writing a size or a verification state it cannot support would be the
        # same mistake the client-side hash already made.
        file_size_bytes=0,
        sha256_hash=request.sha256_hash,  # the uploader's claim, never treated as verified
        hash_verification_status=HASH_PENDING,
        uploaded_by_user_id=UUID(membership.user.db_id),
        # Preparer assertions (#786, #802). Copied straight through: unlike the
        # size and the hash above, these are not measurements the server could
        # take for itself even in principle, and a field the preparer left blank
        # stays blank. Nothing here is defaulted — see PreparerAssertionFields.
        **{field: getattr(request, field) for field in PREPARER_ASSERTION_FIELDS},
    )
    db.add(evidence_file)
    await db.flush()

    # --- Stamp the collection date on the tracker -------------------------
    #
    # The webhook inbox has always done this; the browser-upload path never did,
    # so the maturity engine and the health dashboard agreed about webhook
    # evidence and disagreed about everything a human uploaded. Closing that gap
    # here, on the rule in services/collection_date.py: the end of the asserted
    # effective period if the preparer gave one, the upload date otherwise, and
    # never backwards — back-filling an old document must not make a live
    # programme look as though it had stopped collecting.
    tracker = (await db.execute(
        select(EvidenceTracking).where(
            and_(
                EvidenceTracking.organization_id == org_id,
                EvidenceTracking.evidence_id == evidence_id,
            )
        )
    )).scalar_one_or_none()
    collected_on = collection_date_from(
        request.effective_period_end,
        uploaded_at=datetime.utcnow(),
    )
    if advance_last_collection_date(tracker, collected_on):
        logger.info(
            "Evidence tracker last_collection_date advanced to %s: evidence_id=%s org=%s "
            "basis=%s",
            tracker.last_collection_date, evidence_id, org_id,
            "asserted_period_end" if request.effective_period_end else "upload_date",
        )

    # Run validation (never raises — results stored in DB)
    await run_validation(
        db=db,
        evidence_file=evidence_file,
        validation_source="manual_upload",
    )

    # Audit trail
    new_values = {f: getattr(evidence_file, f) for f in EVIDENCE_FILE_TRACKED_FIELDS}
    await log_entity_changes(
        db=db,
        organization_id=org_id,
        entity_type="evidence_file",
        entity_id=evidence_file.id,
        action="create",
        changed_by_user_id=UUID(membership.user.db_id),
        old_values={},
        new_values=new_values,
        tracked_fields=EVIDENCE_FILE_TRACKED_FIELDS,
        ip_address=get_client_ip(http_request),
        user_agent=get_user_agent(http_request),
        action_source=detect_action_source(http_request),
        request_id=get_request_id(http_request),
    )

    await db.commit()
    # Full refresh loads server defaults (uploaded_at) then relationship
    await db.refresh(evidence_file)
    await db.refresh(evidence_file, attribute_names=["uploaded_by"])

    # Hash, scan and size the stored object — one fetch, off the request path.
    # Enqueued after commit so the worker cannot race the row into existence.
    enqueue_integrity_verification(evidence_file.id)

    # Record-level verdict: schedule the window assessment now rather than
    # leaving it to the 04:00 UTC sweep. Debounced per evidence item so a
    # burst of uploads yields one assessment; only meaningful when the item
    # is tracked, since the window is derived from the tracker's frequency.
    if tracker is not None:
        await schedule_window_assessment_on_ingest(org_id, evidence_id, trigger="upload")

    # Generate proxy download URL for response
    download_url = _proxy_download_url(org_id, evidence_id, evidence_file.id, membership)

    return _to_response(evidence_file, download_url)


# ---------------------------------------------------------------------------
# List files for an evidence item
# ---------------------------------------------------------------------------

@router.get(
    "/organizations/{org_id}/evidence/{evidence_id}/files",
    response_model=EvidenceFileListResponse,
    summary="List evidence files",
    description="List all non-deleted evidence files for an evidence item. Includes pre-signed download URLs with 15-minute expiry.",
)
async def list_evidence_files(
    org_id: UUID,
    evidence_id: str,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """
    List all non-deleted evidence files for an evidence item.
    Requires: viewer role or higher.
    Includes pre-signed download URLs (15-min expiry).
    """
    result = await db.execute(
        select(EvidenceFile)
        .options(
            joinedload(EvidenceFile.uploaded_by),
            joinedload(EvidenceFile.reviewed_by),
        )
        .where(
            and_(
                EvidenceFile.organization_id == org_id,
                EvidenceFile.evidence_id == evidence_id,
                EvidenceFile.is_deleted == False,
            )
        )
        .order_by(EvidenceFile.uploaded_at.desc())
    )
    files = result.unique().scalars().all()

    # The generation number behind each linked-document snapshot, for the
    # "Linked document · vN" tag. One query for the page.
    version_ids = {f.source_document_version_id for f in files if f.source_document_version_id}
    versions = dict((await db.execute(
        select(DocumentVersion.id, DocumentVersion.version).where(
            DocumentVersion.id.in_(version_ids)
        )
    )).all()) if version_ids else {}

    file_responses = []
    for f in files:
        download_url = _proxy_download_url(org_id, evidence_id, f.id, membership)
        file_responses.append(
            _to_response(f, download_url, versions.get(f.source_document_version_id))
        )

    return EvidenceFileListResponse(
        files=file_responses,
        total=len(file_responses),
        can_upload=membership.is_editor
        or await _viewer_may_upload(db, membership, evidence_id),
    )


# ---------------------------------------------------------------------------
# Files waiting for a person to review them
# ---------------------------------------------------------------------------

def _awaiting_review_conditions(org_id: UUID):
    """Live files in this organisation that no person has reviewed (#1498).

    One rule for both review modes, so the list does not depend on the flag. A
    file has been reviewed when either

    * its own ``review_status`` is set (per-file review), or
    * a window holding it has been given a review status since the file arrived
      (per-window review). The date matters: a window that is assessed again
      can take in a newer file while keeping the review it already had.

    ``needs_revision`` counts as reviewed: a person has looked and answered.
    An AI verdict, confirmed or not, does not count. That is the "Awaiting
    confirmation" queue's question, and it is empty when AI is switched off.
    """
    reviewed_in_a_window = (
        select(EvidenceWindowAssessment.id)
        .where(
            and_(
                EvidenceWindowAssessment.organization_id == EvidenceFile.organization_id,
                EvidenceWindowAssessment.evidence_id == EvidenceFile.evidence_id,
                EvidenceWindowAssessment.review_status != "not_reviewed",
                EvidenceWindowAssessment.reviewed_at >= EvidenceFile.uploaded_at,
                EvidenceWindowAssessment.file_ids.has_key(cast(EvidenceFile.id, String)),
            )
        )
        .exists()
    )
    return and_(
        EvidenceFile.organization_id == org_id,
        EvidenceFile.is_deleted.is_(False),
        EvidenceFile.review_status == "not_reviewed",
        ~reviewed_in_a_window,
    )


@router.get(
    "/organizations/{org_id}/evidence-files/awaiting-review",
    response_model=EvidenceFileAwaitingReviewResponse,
    summary="List evidence files awaiting review",
    description=(
        "Evidence files in the organisation that no person has reviewed yet, "
        "newest first. Read-only: the review itself is done on the evidence item."
    ),
)
async def list_files_awaiting_review(
    org_id: UUID,
    limit: int = Query(20, ge=1, le=100),
    offset: int = Query(0, ge=0),
    membership: OrgMembership = Depends(require_org_role("editor")),
    db: AsyncSession = Depends(get_db),
):
    """
    List the files waiting for a person, newest first.
    Requires: editor role or higher, as the review routes do.
    """
    waiting = _awaiting_review_conditions(org_id)
    total = (
        await db.execute(select(func.count(EvidenceFile.id)).where(waiting))
    ).scalar_one()
    files = (
        await db.execute(
            select(EvidenceFile)
            .options(
                joinedload(EvidenceFile.uploaded_by),
                joinedload(EvidenceFile.reviewed_by),
            )
            .where(waiting)
            .order_by(EvidenceFile.uploaded_at.desc(), EvidenceFile.id.desc())
            .limit(limit)
            .offset(offset)
        )
    ).scalars().all()
    return EvidenceFileAwaitingReviewResponse(
        files=[EvidenceFileAwaitingReviewItem.model_validate(f) for f in files],
        total=total,
    )


# ---------------------------------------------------------------------------
# Get single file
# ---------------------------------------------------------------------------

@router.get(
    "/organizations/{org_id}/evidence/{evidence_id}/files/{file_id}",
    response_model=EvidenceFileResponse,
    summary="Get a single evidence file",
    description="Get metadata and a pre-signed download URL for a single evidence file. The download URL expires after 15 minutes.",
)
async def get_evidence_file(
    org_id: UUID,
    evidence_id: str,
    file_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """
    Get a single evidence file by ID.
    Requires: viewer role or higher.
    Returns metadata and a pre-signed download URL (15-min expiry).
    """
    result = await db.execute(
        select(EvidenceFile)
        .options(
            joinedload(EvidenceFile.uploaded_by),
            joinedload(EvidenceFile.reviewed_by),
        )
        .where(
            and_(
                EvidenceFile.organization_id == org_id,
                EvidenceFile.evidence_id == evidence_id,
                EvidenceFile.id == file_id,
                EvidenceFile.is_deleted == False,
            )
        )
    )
    evidence_file = result.unique().scalar_one_or_none()

    if not evidence_file:
        raise HTTPException(status_code=404, detail="Evidence file not found")

    download_url = _proxy_download_url(org_id, evidence_id, file_id, membership)
    return _to_response(evidence_file, download_url)


# ---------------------------------------------------------------------------
# Download proxy — streams blob content through the backend
# ---------------------------------------------------------------------------

@router.get(
    "/organizations/{org_id}/evidence/{evidence_id}/files/{file_id}/download",
    summary="Download an evidence file",
    description="Stream evidence file content. Auth: Bearer token (API) or signed URL params (browser).",
)
async def download_evidence_file(
    org_id: UUID,
    evidence_id: str,
    file_id: UUID,
    request: Request,
    disposition: str = "inline",
    token: Optional[str] = Query(None),
    expires: Optional[int] = Query(None),
    db: AsyncSession = Depends(get_db),
):
    """
    Stream evidence file content through the backend.

    Two auth methods (at least one required):
    1. Bearer token (Authorization header) — for API/MCP clients
    2. Signed URL token (?token=...&expires=...) — for browser navigation
    """
    # Who is reading this file. Both branches used to answer only "somebody
    # allowed to" and throw the identity away — which is why the one handler
    # that sees 100% of evidence reads could not write a custody record, and why
    # "who has seen this evidence?" had no answer anywhere in the platform.
    reader_user_id: Optional[str] = None
    auth_method: Optional[str] = None

    # Method 1: Bearer auth — extract credentials and delegate to require_org_role.
    # A caller who presents a bearer token is judged on it: the checker's
    # 401/403/404 is the answer, and nothing falls through to the signed link.
    # Swallowing failures here once hid a TypeError that refused every token.
    auth_header = request.headers.get("authorization", "")
    if auth_header.startswith("Bearer "):
        bearer_token = auth_header[len("Bearer "):]
        creds = HTTPAuthorizationCredentials(scheme="Bearer", credentials=bearer_token)
        checker = require_org_role("viewer")
        membership = await checker(request=request, org_id=org_id, credentials=creds, db=db)
        reader_user_id = getattr(getattr(membership, "user", None), "db_id", None)
        auth_method = "bearer"

    # Method 2: Signed URL token. The token now carries the id of the user it was
    # minted for, so a browser navigation is as attributable as an API call.
    if auth_method is None and token and expires is not None:
        token_user_id = verify_download_token(str(file_id), str(org_id), token, expires)
        if token_user_id and await _auditor_link_still_valid(db, org_id, evidence_id, token_user_id):
            reader_user_id = token_user_id
            auth_method = "signed_url"

    if auth_method is None:
        raise HTTPException(status_code=401, detail="Not authenticated")

    result = await db.execute(
        select(EvidenceFile).where(
            and_(
                EvidenceFile.organization_id == org_id,
                EvidenceFile.evidence_id == evidence_id,
                EvidenceFile.id == file_id,
                EvidenceFile.is_deleted == False,
            )
        )
    )
    evidence_file = result.scalar_one_or_none()

    if not evidence_file:
        raise HTTPException(status_code=404, detail="Evidence file not found")

    # A file the scanner called infected is never served — not to the uploader,
    # not to an admin, not over an API key. Everything else is served, including
    # files not yet scanned: withholding those would punish customers for a
    # backlog that is the platform's own, and the UI badges them instead.
    if is_download_blocked(evidence_file.scan_status):
        raise HTTPException(
            status_code=403,
            detail="This file was quarantined by the malware scanner and cannot be downloaded.",
        )

    try:
        chunks = download_blob_stream(
            evidence_file.s3_key,
            org_id=str(org_id),
            storage_config_id=(
                str(evidence_file.storage_config_id)
                if evidence_file.storage_config_id
                else None
            ),
        )
    except StorageNotConfigured:
        # Same condition, same answer as the upload path. The two used to
        # disagree on the status for one condition (D46).
        raise storage_not_configured()

    if chunks is None:
        raise HTTPException(status_code=404, detail="Evidence file not found in storage")

    # Custody record. Written before the stream is handed back, because a row
    # that depends on the client finishing the download is a row that quietly
    # goes missing for exactly the reads someone would most want to hide.
    await _log_download(
        db=db,
        request=request,
        org_id=org_id,
        evidence_file=evidence_file,
        reader_user_id=reader_user_id,
        auth_method=auth_method,
        disposition=disposition,
    )

    media_type, disp = _served_as(evidence_file.content_type, disposition)
    content_disposition = f'{disp}; filename="{evidence_file.filename}"'

    return StreamingResponse(
        chunks,
        media_type=media_type,
        headers={
            "Content-Disposition": content_disposition,
            # The declared type is the type: a browser must not look inside a
            # text file, decide it is HTML and run it under this origin.
            "X-Content-Type-Options": "nosniff",
        },
    )


# ---------------------------------------------------------------------------
# Preview — the inside of a file a browser cannot draw (Word, Excel,
# PowerPoint, ZIP, email), read on the server and returned as plain data
# ---------------------------------------------------------------------------

#: How long a preview request waits for a free slot before it asks the caller
#: to try again (429).
PREVIEW_WAIT_TRIES = 15
PREVIEW_WAIT_SECONDS = 0.2


@router.get(
    "/organizations/{org_id}/evidence/{evidence_id}/files/{file_id}/preview",
    summary="Preview an evidence file the browser cannot show itself",
    description=(
        "Reads a Word, Excel, PowerPoint, ZIP or email file on the server and "
        "returns its text as plain data for the viewer to draw. Other types "
        "are shown from the download and return 415 here."
    ),
)
async def preview_evidence_file(
    org_id: UUID,
    evidence_id: str,
    file_id: UUID,
    request: Request,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """
    Structured preview of one evidence file.
    Requires: viewer role or higher in the file's organisation.

    A preview shows what is in the file, so it is held to the same rules as a
    download: the same refusal for a quarantined file, and the same custody
    record.
    """
    result = await db.execute(
        select(EvidenceFile).where(
            and_(
                EvidenceFile.organization_id == org_id,
                EvidenceFile.evidence_id == evidence_id,
                EvidenceFile.id == file_id,
                EvidenceFile.is_deleted == False,
            )
        )
    )
    evidence_file = result.scalar_one_or_none()
    if not evidence_file:
        raise HTTPException(status_code=404, detail="Evidence file not found")

    if is_download_blocked(evidence_file.scan_status):
        raise HTTPException(
            status_code=403,
            detail="This file was quarantined by the malware scanner and cannot be previewed.",
        )

    if not evidence_preview_service.has_structured_preview(
        evidence_file.content_type, evidence_file.filename,
    ):
        raise HTTPException(
            status_code=415,
            detail="This kind of file has no server-side preview; it is shown from the download.",
        )

    if (evidence_file.file_size_bytes or 0) > evidence_preview_service.PREVIEW_MAX_FILE_BYTES:
        raise HTTPException(
            status_code=413,
            detail="This file is too large to preview. Download it to open it.",
        )

    def _read() -> Optional[bytes]:
        chunks = download_blob_stream(
            evidence_file.s3_key,
            org_id=str(org_id),
            storage_config_id=(
                str(evidence_file.storage_config_id)
                if evidence_file.storage_config_id
                else None
            ),
        )
        if chunks is None:
            return None
        # The size on the record is what the uploader declared. Count what
        # actually arrives and stop at the limit.
        limit = evidence_preview_service.PREVIEW_MAX_FILE_BYTES
        buffer = bytearray()
        for chunk in chunks:
            buffer.extend(chunk)
            if len(buffer) > limit:
                raise OverflowError
        return bytes(buffer)

    try:
        data = await asyncio.to_thread(_read)
    except StorageNotConfigured:
        raise storage_not_configured()
    except OverflowError:
        raise HTTPException(
            status_code=413,
            detail="This file is too large to preview. Download it to open it.",
        )
    if data is None:
        raise HTTPException(status_code=404, detail="Evidence file not found in storage")

    await _log_download(
        db=db,
        request=request,
        org_id=org_id,
        evidence_file=evidence_file,
        reader_user_id=getattr(getattr(membership, "user", None), "db_id", None),
        auth_method="bearer",
        disposition="preview",
    )

    try:
        # Parsing is CPU-bound and the file is hostile until read: off the
        # loop, and only a few at a time. A request that finds every slot
        # taken waits a short while here, where waiting costs nothing.
        for _ in range(PREVIEW_WAIT_TRIES):
            try:
                return await asyncio.to_thread(
                    evidence_preview_service.build_preview_in_turn,
                    data, evidence_file.content_type, evidence_file.filename,
                )
            except evidence_preview_service.PreviewBusy:
                await asyncio.sleep(PREVIEW_WAIT_SECONDS)
        raise HTTPException(
            status_code=429,
            detail="The server is busy building other previews. Try again in a moment.",
            headers={"Retry-After": "5"},
        )
    except evidence_preview_service.PreviewNotAvailable:
        raise HTTPException(
            status_code=415,
            detail="This kind of file has no server-side preview; it is shown from the download.",
        )
    except evidence_preview_service.EvidenceReadError as exc:
        raise HTTPException(status_code=422, detail=str(exc))


# ---------------------------------------------------------------------------
# Soft delete
# ---------------------------------------------------------------------------

@router.delete(
    "/organizations/{org_id}/evidence/{evidence_id}/files/{file_id}",
    response_model=EvidenceFileResponse,
    summary="Soft-delete an evidence file",
    description="Soft-delete an evidence file. Marks the record as deleted but retains the S3 object for audit and retention requirements.",
)
async def delete_evidence_file(
    org_id: UUID,
    evidence_id: str,
    file_id: UUID,
    request: Request,
    membership: OrgMembership = Depends(require_org_role("editor")),
    db: AsyncSession = Depends(get_db),
):
    """
    Soft-delete an evidence file.
    Requires: editor role or higher.

    Sets is_deleted=true, deleted_at, deleted_by_user_id.
    Does NOT delete from S3 (retention/audit requirements).
    """
    result = await db.execute(
        select(EvidenceFile)
        .options(
            joinedload(EvidenceFile.uploaded_by),
            joinedload(EvidenceFile.reviewed_by),
        )
        .where(
            and_(
                EvidenceFile.organization_id == org_id,
                EvidenceFile.evidence_id == evidence_id,
                EvidenceFile.id == file_id,
            )
        )
    )
    evidence_file = result.unique().scalar_one_or_none()

    if not evidence_file:
        raise HTTPException(status_code=404, detail="Evidence file not found")

    if evidence_file.is_deleted:
        raise HTTPException(status_code=410, detail="Evidence file already deleted")

    # A snapshot of a linked document follows the link: deleting it here would
    # only be undone by the next document change, so the link owns its removal.
    if evidence_file.source_document_id is not None:
        raise HTTPException(
            status_code=409,
            detail="This file is a snapshot of a linked document. Unlink the document from this evidence item to remove it.",
        )

    # Capture before state
    old_values = {f: getattr(evidence_file, f) for f in EVIDENCE_FILE_TRACKED_FIELDS}

    # Soft delete
    evidence_file.is_deleted = True
    evidence_file.deleted_at = datetime.utcnow()
    evidence_file.deleted_by_user_id = UUID(membership.user.db_id)

    # Capture after state
    new_values = {f: getattr(evidence_file, f) for f in EVIDENCE_FILE_TRACKED_FIELDS}

    await log_entity_changes(
        db=db,
        organization_id=org_id,
        entity_type="evidence_file",
        entity_id=evidence_file.id,
        action="update",
        changed_by_user_id=UUID(membership.user.db_id),
        old_values=old_values,
        new_values=new_values,
        tracked_fields=EVIDENCE_FILE_TRACKED_FIELDS,
        ip_address=get_client_ip(request),
        user_agent=get_user_agent(request),
        action_source=detect_action_source(request),
        request_id=get_request_id(request),
    )

    await db.commit()
    await db.refresh(evidence_file, attribute_names=["uploaded_by"])

    return _to_response(evidence_file, download_url=None)


# ---------------------------------------------------------------------------
# Review evidence file (#482)
# ---------------------------------------------------------------------------

@router.patch(
    "/organizations/{org_id}/evidence/{evidence_id}/files/{file_id}/review",
    response_model=EvidenceFileResponse,
    summary="Review an evidence file",
    description="Approve, reject, or request revision on an uploaded evidence file.",
)
async def review_evidence_file(
    org_id: UUID,
    evidence_id: str,
    file_id: UUID,
    body: EvidenceFileReviewRequest,
    request: Request,
    membership: OrgMembership = Depends(require_org_role("editor")),
    db: AsyncSession = Depends(get_db),
):
    """
    Set the review status of an evidence file.
    Requires: editor role or higher.

    M4 PR 2 (#574 — ISC-23..26): when ``ENABLE_PER_WINDOW_REVIEW`` is on
    AND a window assessment exists for this org+evidence_id, the legacy
    per-file review path returns 410 Gone with a pointer to the new
    per-window endpoint. Tracking-only evidence with no window assessment
    falls through to the legacy 200 response, preserving backward
    compatibility for freshly added evidence IDs.

    The 410 holds only while the file can be reviewed through a window
    (#1500). Only an AI run makes a window, so with AI evidence assessment
    off, a file the latest window does not list is reviewed here. "Latest" is
    then the window the evidence page shows, which is the first one the list
    route returns; with AI on it is the window that ends last, as before.
    """
    # ISC-23: lazy env read so monkeypatch works in tests.
    if flag_enabled("ENABLE_PER_WINDOW_REVIEW"):
        ai_on = ai_evidence_assessment_enabled()
        windows = windows_newest_first(org_id, evidence_id)
        if ai_on:
            windows = windows.order_by(None).order_by(
                desc(EvidenceWindowAssessment.window_end)
            )
        ewa_lookup = await db.execute(windows.limit(1))
        latest_ewa = ewa_lookup.scalar_one_or_none()
        if latest_ewa is not None and (
            ai_on or str(file_id) in (latest_ewa.file_ids or [])
        ):
            # ISC-24: 410 Gone with pointer payload + Sunset header (RFC 8594).
            payload = {
                "detail": (
                    "Per-file review has been replaced by per-window review "
                    "for this evidence object."
                ),
                "code": "PER_FILE_REVIEW_DEPRECATED",
                "evidence_id": evidence_id,
                "pointer": {
                    "method": "PUT",
                    "path": (
                        f"/api/organizations/{org_id}/window-assessments/"
                        f"{latest_ewa.id}/review"
                    ),
                    "latest_window_assessment_id": str(latest_ewa.id),
                },
            }
            return JSONResponse(
                status_code=410,
                content=payload,
                headers={"Sunset": "Sat, 09 May 2026 00:00:00 GMT"},
            )

    valid_statuses = {"approved", "rejected", "needs_revision"}
    if body.review_status not in valid_statuses:
        raise HTTPException(
            status_code=422,
            detail=f"review_status must be one of: {', '.join(sorted(valid_statuses))}",
        )

    result = await db.execute(
        select(EvidenceFile)
        .options(
            joinedload(EvidenceFile.uploaded_by),
            joinedload(EvidenceFile.reviewed_by),
        )
        .where(
            and_(
                EvidenceFile.organization_id == org_id,
                EvidenceFile.evidence_id == evidence_id,
                EvidenceFile.id == file_id,
                EvidenceFile.is_deleted == False,
            )
        )
    )
    evidence_file = result.unique().scalar_one_or_none()

    if not evidence_file:
        raise HTTPException(status_code=404, detail="Evidence file not found")

    # D9 — constrained transitions. Same rule as the per-window review path
    # (api/evidence_window_assessment.py); this is the path that is live by
    # default, so a rule that only landed on the window endpoint would be a
    # control nothing exercises.
    if not transition_allowed(evidence_file.review_status, body.review_status):
        raise HTTPException(
            status_code=409,
            detail=transition_error(evidence_file.review_status, body.review_status),
        )

    reviewer_id = UUID(membership.user.db_id)

    # D8 — segregation of duties, opt-in per org, approvals only. A single
    # file has a single uploader, so the "sole uploader" set has at most one
    # member; the shared helper still decides it, so the two review paths
    # cannot drift on what independence means.
    policy = await get_assurance_policy(db, org_id)
    if policy.require_reviewer_independence and body.review_status == "approved":
        if reviewer_is_sole_uploader(
            [evidence_file.uploaded_by_user_id], reviewer_id
        ):
            raise HTTPException(status_code=403, detail=SOD_REFUSAL_DETAIL)

    old_values = {f: getattr(evidence_file, f) for f in EVIDENCE_FILE_REVIEW_TRACKED_FIELDS}

    evidence_file.review_status = body.review_status
    evidence_file.reviewed_by_user_id = reviewer_id
    evidence_file.reviewed_at = datetime.utcnow()
    evidence_file.review_notes = body.review_notes

    new_values = {f: getattr(evidence_file, f) for f in EVIDENCE_FILE_REVIEW_TRACKED_FIELDS}

    await log_entity_changes(
        db=db,
        organization_id=org_id,
        entity_type="evidence_file",
        entity_id=evidence_file.id,
        action="update",
        changed_by_user_id=UUID(membership.user.db_id),
        old_values=old_values,
        new_values=new_values,
        tracked_fields=EVIDENCE_FILE_REVIEW_TRACKED_FIELDS,
        ip_address=get_client_ip(request),
        user_agent=get_user_agent(request),
        action_source=detect_action_source(request),
        request_id=get_request_id(request),
    )
    if body.review_status == "rejected":
        # PIG R8: a rejection raises a deficiency on each control it supports.
        await on_evidence_rejected(
            db, org_id, evidence_id, UUID(membership.user.db_id),
            detect_action_source(request), get_request_id(request),
        )

    await db.commit()
    await db.refresh(evidence_file, attribute_names=["uploaded_by", "reviewed_by"])

    if body.review_status == "rejected":
        await create_evidence_rejected_notifications(
            db,
            organization_id=org_id,
            evidence_id=evidence_id,
            rejected_by_user_id=UUID(membership.user.db_id),
        )

    download_url = _proxy_download_url(org_id, evidence_id, file_id, membership)
    return _to_response(evidence_file, download_url=download_url)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _current_storage_config_id(org_id: str):
    """The configuration row an upload for ``org_id`` is landing in, or None.

    Never raises: a storage configuration that cannot be resolved must not turn
    a successful upload into a failed confirm. An unstamped row resolves by
    organisation, which is the behaviour every row had before this column.
    """
    try:
        from services.storage_service import current_config_row_id

        raw = current_config_row_id(org_id)
        return UUID(raw) if raw else None
    except Exception:  # noqa: BLE001 — a stamp is not worth failing a confirm
        logger.warning(
            "Could not determine the evidence store for organisation %s; "
            "leaving the file unstamped",
            org_id,
            exc_info=True,
        )
        return None


def _safe_download_url(
    org_id: str,
    s3_key: str,
    filename: str,
    storage_config_id: str | None = None,
) -> str | None:
    """Generate direct SAS/pre-signed download URL. Used as fallback only."""
    try:
        return generate_download_url(
            org_id=org_id,
            file_key=s3_key,
            filename=filename,
            storage_config_id=storage_config_id,
        )
    except (ValueError, Exception):
        return None


async def _log_download(
    db: AsyncSession,
    request: Request,
    org_id: UUID,
    evidence_file: EvidenceFile,
    reader_user_id: Optional[str],
    auth_method: Optional[str],
    disposition: str,
) -> None:
    """Append the custody row for one evidence read. Never raises.

    A failure to write the audit row must not deny the read — but it must be
    loud, because a silently missing custody record is indistinguishable from a
    read that never happened.
    """
    try:
        await create_audit_entry(
            db=db,
            organization_id=org_id,
            entity_type="evidence_file",
            entity_id=evidence_file.id,
            action="download",
            changed_by_user_id=UUID(reader_user_id) if reader_user_id else None,
            field_name="download",
            old_value=None,
            new_value=f"{evidence_file.filename} ({disposition}, {auth_method})",
            ip_address=get_client_ip(request),
            user_agent=get_user_agent(request),
            action_source=detect_action_source(request),
            request_id=get_request_id(request),
        )
        await db.commit()
    except Exception as exc:  # noqa: BLE001
        logger.error(
            "Failed to write download audit row for evidence file %s: %s",
            evidence_file.id,
            exc,
            exc_info=True,
        )
        try:
            await db.rollback()
        except Exception:  # noqa: BLE001
            pass


async def _auditor_link_still_valid(db: AsyncSession, org_id: UUID, evidence_id: str, user_id) -> bool:
    """A signed link minted for an engagement auditor dies with their grant.

    The token proves who the link was minted for and that it has not expired;
    it does not prove that person can still read the file. An external auditor
    reads evidence only through an active grant on an engagement that reviews
    it, so a link opened after the grant is revoked must fail at once, not
    when the token runs out.

    Only someone the organisation knows solely as an auditor is checked. A
    member or consultant, and a caller with no auditor grant in this
    organisation at all, keep the behaviour they had.
    """
    try:
        uid = user_id if isinstance(user_id, UUID) else UUID(str(user_id))
    except (TypeError, ValueError):
        return True  # not a user id this rule can apply to; the token already verified

    grants = (await db.execute(
        select(EngagementAuditor.engagement_id, EngagementAuditor.status)
        .join(AuditEngagement, AuditEngagement.id == EngagementAuditor.engagement_id)
        .where(
            AuditEngagement.organization_id == org_id,
            EngagementAuditor.user_id == uid,
        )
    )).all()
    if not grants:
        return True
    if await _current_org_role(db, uid, org_id) is not None:
        return True

    active = [eng_id for eng_id, grant_status in grants
              if grant_status == EngagementAuditorStatus.ACTIVE.value]
    if not active:
        return False
    covered = (await db.execute(
        select(EngagementEvidenceReview.id).where(
            EngagementEvidenceReview.organization_id == org_id,
            EngagementEvidenceReview.evidence_id == evidence_id,
            EngagementEvidenceReview.engagement_id.in_(active),
        ).limit(1)
    )).scalar_one_or_none()
    return covered is not None


def _served_as(content_type: Optional[str], disposition: str) -> tuple[str, str]:
    """The content type and disposition a download is actually sent with.

    Downloads come from the application's own origin, so a file a browser
    would run as a document (XML with an XHTML script in it, an email with an
    HTML part) is a stored script if it is served as itself. Those types are
    always sent as a plain-text attachment, whatever the caller asked for. The
    viewer still reads them: it fetches the bytes and draws them as text.
    """
    if not evidence_file_types.is_inline_safe(content_type):
        return "text/plain; charset=utf-8", "attachment"
    disp = "attachment" if disposition == "attachment" else "inline"
    return content_type or "application/octet-stream", disp


def _proxy_download_url(
    org_id: UUID,
    evidence_id: str,
    file_id: UUID,
    membership: OrgMembership,
) -> Optional[str]:
    """Generate a backend-proxied download URL with a signed, user-bound token.

    Includes HMAC token + expiry in query params so browsers can access
    the URL without sending Authorization headers (img src, iframe, window.open).
    The token names the user it was minted for, so the download handler can write
    a custody row for a browser navigation.

    Returns None when the deployment has no signing secret: an unsigned link
    would be forgeable by anyone who can guess a file id, so no link is offered
    and API downloads over Bearer auth continue to work.
    """
    minted = generate_download_token(
        str(file_id), str(org_id), str(UUID(membership.user.db_id))
    )
    if minted is None:
        return None
    token, expires = minted
    return f"/api/organizations/{org_id}/evidence/{evidence_id}/files/{file_id}/download?token={token}&expires={expires}"


def _to_response(
    evidence_file: EvidenceFile,
    download_url: str | None,
    source_document_version: Optional[int] = None,
) -> EvidenceFileResponse:
    """Convert an EvidenceFile ORM instance to a response schema."""
    return EvidenceFileResponse(
        id=evidence_file.id,
        organization_id=evidence_file.organization_id,
        evidence_id=evidence_file.evidence_id,
        filename=evidence_file.filename,
        s3_key=evidence_file.s3_key,
        content_type=evidence_file.content_type,
        file_size_bytes=evidence_file.file_size_bytes,
        sha256_hash=evidence_file.sha256_hash,
        classification=evidence_file.classification,
        # scan_status and scan_details were absent here, so every response
        # reported the schema default "pending" — including for files the inbox
        # had already scanned and, worse, for files it had quarantined.
        scan_status=evidence_file.scan_status,
        scan_details=evidence_file.scan_details,
        computed_sha256=evidence_file.computed_sha256,
        hash_verification_status=evidence_file.hash_verification_status,
        hash_verified_at=evidence_file.hash_verified_at,
        hash_verification_details=evidence_file.hash_verification_details,
        # Preparer assertions (#786, #802) — round-tripped verbatim so a
        # preparer can check what the platform recorded against what they meant.
        **{field: getattr(evidence_file, field) for field in PREPARER_ASSERTION_FIELDS},
        integrity_badge=integrity_badge(
            evidence_file.scan_status, evidence_file.hash_verification_status
        ),
        uploaded_by_user_id=evidence_file.uploaded_by_user_id,
        uploaded_at=evidence_file.uploaded_at,
        expires_at=evidence_file.expires_at,
        is_deleted=evidence_file.is_deleted,
        download_url=download_url,
        uploaded_by=evidence_file.uploaded_by,
        review_status=evidence_file.review_status,
        reviewed_by_user_id=evidence_file.reviewed_by_user_id,
        reviewed_at=evidence_file.reviewed_at,
        review_notes=evidence_file.review_notes,
        reviewed_by=getattr(evidence_file, 'reviewed_by', None),
        source_document_id=evidence_file.source_document_id,
        source_document_version_id=evidence_file.source_document_version_id,
        source_document_version=source_document_version,
    )


# Extension to content type. Defined once, in services/evidence_file_types.py.
_EXTENSION_CONTENT_TYPES = evidence_file_types.EXTENSION_CONTENT_TYPES


def _guess_content_type(filename: str) -> str:
    """Content type for a stored file name, by its extension.

    The record's content type is taken from the name rather than from what the
    uploader declared, so a file cannot be stored under a type its name does
    not carry. A name with no accepted extension is opaque bytes.
    """
    return evidence_file_types.content_type_for_filename(filename) or "application/octet-stream"
