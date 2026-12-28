# SPDX-License-Identifier: AGPL-3.0-only
"""
Organizations API endpoints.
Handles CRUD operations for organizations.

SECURITY: Multi-tenancy enforcement
- GET /organizations: Returns only organisations the user can access (membership + consultant)
- GET /organizations/{org_id}: Requires viewer role via membership or consultant relationship
- POST /organizations: Requires authentication, enforces subscription limits
- PATCH /organizations/{org_id}: Requires admin role
- GET /organizations/{org_id}/settings/assurance-policy: Requires viewer role
- PATCH /organizations/{org_id}/settings/assurance-policy: Requires admin role
- DELETE /organizations/{org_id}: Requires admin role

SUBSCRIPTION: Organisation creation limits
- Free tier: 1 organisation
- Professional tier: 10 organisations
- Enterprise tier: 999 organisations (effectively unlimited)
- API key authenticated requests bypass subscription limits
"""
import logging
from dataclasses import asdict
from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException, status, Request, File, UploadFile
from fastapi.responses import Response
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, func
from typing import List, get_args
from uuid import UUID

from database import get_db
from models import Organization, OrganizationMember
from schemas import (
    OrganizationResponse, OrganizationCreate, SuccessResponse, OrganizationSettingsResponse,
    OrganizationSettingsUpdate, OrganizationLogoResponse, OrganizationDeleteRequest, OrganizationDeleteResponse,
    BusinessSize, AssurancePolicyResponse, AssurancePolicyUpdate,
)
from auth import (
    refuse_auditor_session,
    require_auth,
    require_org_role,
    get_accessible_org_ids,
    User,
    OrgMembership
)
from services.subscription import get_user_subscription, can_create_organisation
from services.assurance_policy import get_assurance_policy, set_assurance_policy
from services.audit_service import (
    log_entity_changes, detect_action_source, get_request_id,
    ASSURANCE_POLICY_TRACKED_FIELDS, ORGANIZATION_TRACKED_FIELDS,
)
from services.jev_assessment import ENGINE_SETTING_KEY, resolve_engine
from services.task_generator import AUTO_TASK_GENERATION_SETTING_KEY, resolve_auto_task_generation
from services.isms_metrics.reminders import MEASUREMENT_REMINDER_DAYS_KEY, resolve_measurement_reminder_days
from services.target_maturity import (
    SETTINGS_KEY as MATURITY_TARGETS_KEY,
    stored_domain_targets,
    validate_domain_targets,
)
from services.organization_deletion import (
    OrganizationDeleteConflict,
    OrganizationNameMismatch,
    delete_organization_completely,
)

logger = logging.getLogger(__name__)
# Rate limiting temporarily disabled - see Phase 0 debugging
# from rate_limiting import limiter, READ_RATE_LIMIT, WRITE_RATE_LIMIT

router = APIRouter(
    prefix="/organizations",
    tags=["organizations"]
)


@router.get("", response_model=List[OrganizationResponse])
# @limiter.limit(READ_RATE_LIMIT)  # Temporarily disabled
async def list_organizations(
    request: Request,
    user: User = Depends(require_auth),
    db: AsyncSession = Depends(get_db)
):
    """
    Get organisations the authenticated user can access.

    Returns organisations via:
    - Direct membership (OrganizationMember table)
    - Active consultant relationships (ConsultantClientRelationship with status='active')

    SECURITY: Only returns organisations the user has explicit access to.
    """
    # Get the list of org IDs the user can access
    accessible_ids = await get_accessible_org_ids(user, db)

    if not accessible_ids:
        return []

    # Fetch the full organisation objects for accessible orgs
    result = await db.execute(
        select(Organization).where(Organization.id.in_(accessible_ids))
    )
    organizations = result.scalars().all()
    return organizations


@router.get("/{org_id}", response_model=OrganizationResponse)
# @limiter.limit(READ_RATE_LIMIT)  # Temporarily disabled
async def get_organization(
    request: Request,
    org_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db)
):
    """
    Get organization by ID.

    SECURITY: Requires viewer role (direct membership or active consultant relationship).
    """
    result = await db.execute(select(Organization).where(Organization.id == org_id))
    organization = result.scalar_one_or_none()

    if not organization:
        raise HTTPException(status_code=404, detail="Organization not found")

    return organization


@router.post("", response_model=OrganizationResponse, status_code=status.HTTP_201_CREATED)
# # @limiter.limit(WRITE_RATE_LIMIT)  # Temporarily disabled  # Temporarily disabled
async def create_organization(
    request: Request,
    org_data: OrganizationCreate,
    user: User = Depends(refuse_auditor_session),
    db: AsyncSession = Depends(get_db)
):
    """
    Create a new organization.
    Slug must be unique.

    Note: This endpoint requires authentication but not membership checks,
    as it's used by the invite acceptance flow to create new organisations.

    SUBSCRIPTION: Enforces organisation limits based on user's subscription tier.
    - API key authenticated requests bypass subscription limits (for integrations)
    - Returns HTTP 402 Payment Required if limit is exceeded
    """
    # Skip subscription check for API key authenticated requests
    if user.auth_method != "api_key":
        # Get user's subscription (auto-creates free tier if none exists)
        subscription = await get_user_subscription(UUID(user.db_id), db)

        # Count organisations where user is an admin (owner)
        org_count_result = await db.execute(
            select(func.count(OrganizationMember.id))
            .where(OrganizationMember.user_id == UUID(user.db_id))
            .where(OrganizationMember.role == "admin")
        )
        current_org_count = org_count_result.scalar() or 0

        # Check if user can create another organisation
        if not can_create_organisation(subscription, current_org_count):
            logger.info(
                f"Organisation limit reached for user {user.db_id}: "
                f"current={current_org_count}, max={subscription.max_organisations}"
            )
            raise HTTPException(
                status_code=status.HTTP_402_PAYMENT_REQUIRED,
                detail={
                    "message": "Organisation limit reached. Upgrade your subscription to create more organisations.",
                    "current_count": current_org_count,
                    "max_allowed": subscription.max_organisations,
                    "upgrade_url": "/subscription/upgrade"
                }
            )

    # Validate evidence storage is configured before creating org
    from services.storage_service import is_configured as storage_configured
    if not storage_configured():
        logger.warning(
            "Evidence storage not configured — org creation by user %s will "
            "proceed but evidence uploads will fail until storage is configured.",
            user.db_id,
        )

    # Check if slug already exists
    result = await db.execute(
        select(Organization).where(Organization.slug == org_data.slug)
    )
    existing_org = result.scalar_one_or_none()

    if existing_org:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Organization with slug '{org_data.slug}' already exists"
        )

    # Create new organization
    new_org = Organization(**org_data.model_dump())
    db.add(new_org)
    await db.flush()  # Get the ID before audit logging

    # Log creation
    new_values = {f: getattr(new_org, f) for f in ORGANIZATION_TRACKED_FIELDS if hasattr(new_org, f)}
    await log_entity_changes(
        db=db, organization_id=new_org.id, entity_type='organization',
        entity_id=new_org.id, action='create',
        changed_by_user_id=UUID(user.db_id) if user and user.db_id else None,
        old_values={}, new_values=new_values,
        tracked_fields=ORGANIZATION_TRACKED_FIELDS,
        action_source=detect_action_source(request),
        request_id=get_request_id(request),
    )

    await db.commit()
    await db.refresh(new_org)

    return new_org


@router.patch("/{org_id}", response_model=OrganizationResponse)
# # @limiter.limit(WRITE_RATE_LIMIT)  # Temporarily disabled  # Temporarily disabled
async def update_organization(
    request: Request,
    org_id: UUID,
    org_data: OrganizationCreate,
    membership: OrgMembership = Depends(require_org_role("admin")),
    db: AsyncSession = Depends(get_db)
):
    """
    Update an existing organization.
    Only provided fields will be updated.

    SECURITY: Requires admin role (direct membership or active consultant relationship).
    """
    # Get existing organization (membership already verified by require_org_role)
    result = await db.execute(select(Organization).where(Organization.id == org_id))
    organization = result.scalar_one_or_none()

    if not organization:
        raise HTTPException(status_code=404, detail="Organization not found")

    # Check if new slug conflicts with another organization
    if org_data.slug != organization.slug:
        slug_check = await db.execute(
            select(Organization).where(Organization.slug == org_data.slug)
        )
        if slug_check.scalar_one_or_none():
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Organization with slug '{org_data.slug}' already exists"
            )

    # Capture old values for audit trail
    old_values = {f: getattr(organization, f) for f in ORGANIZATION_TRACKED_FIELDS if hasattr(organization, f)}

    # Update organization fields
    for key, value in org_data.model_dump(exclude_unset=True).items():
        setattr(organization, key, value)

    # Capture new values and log changes
    new_values = {f: getattr(organization, f) for f in ORGANIZATION_TRACKED_FIELDS if hasattr(organization, f)}
    await log_entity_changes(
        db=db, organization_id=org_id, entity_type='organization',
        entity_id=organization.id, action='update',
        changed_by_user_id=UUID(membership.user.db_id) if membership.user and membership.user.db_id else None,
        old_values=old_values, new_values=new_values,
        tracked_fields=ORGANIZATION_TRACKED_FIELDS,
        action_source=detect_action_source(request),
        request_id=get_request_id(request),
    )

    await db.commit()
    await db.refresh(organization)

    return organization


@router.delete("/{org_id}", response_model=OrganizationDeleteResponse)
# @limiter.limit(WRITE_RATE_LIMIT)  # Temporarily disabled
async def delete_organization(
    request: Request,
    org_id: UUID,
    body: OrganizationDeleteRequest,
    membership: OrgMembership = Depends(require_org_role("admin")),
    db: AsyncSession = Depends(get_db)
):
    """
    Delete an organization and ALL of its data: rows, stored evidence bytes,
    generated documents, audit history. There is no soft delete and no undo.

    The request body has to carry the organisation's exact name and an explicit
    acknowledgement — the same contract the consultant portal's delete uses, so
    neither door is a way around the other's confirmation. Machine callers (API
    keys) are refused outright: a tenant-ending action needs a person signed in.

    SECURITY: Requires admin role (direct membership or active consultant relationship).
    """
    _refuse_machine_callers(membership.user)

    result = await db.execute(select(Organization).where(Organization.id == org_id))
    organization = result.scalar_one_or_none()

    if not organization:
        raise HTTPException(status_code=404, detail="Organization not found")

    outcome = await _run_organization_delete(db, organization, body, membership.user, request)
    await db.commit()

    return OrganizationDeleteResponse(
        message=f"Organization '{outcome.organization_name}' and all of its data successfully deleted",
        organization_id=outcome.organization_id,
        evidence_files_deleted=outcome.evidence_files_deleted,
        storage_objects_failed=outcome.storage_objects_failed,
    )


def _refuse_machine_callers(user: User) -> None:
    """Organisation deletion is a signed-in person's action, never an API key's."""
    if user.auth_method in ("api_key", "user_api_key"):
        raise HTTPException(
            status_code=403,
            detail="Organisation deletion is not available to API key callers. Sign in to the web client to delete an organisation.",
        )


async def _run_organization_delete(db, organization, body, user, request):
    """Translate the shared service's refusals into HTTP. Shared with the consultant route."""
    try:
        return await delete_organization_completely(
            db,
            organization,
            confirm_name=body.confirm_name,
            actor_email=user.email,
            actor_user_id=UUID(user.db_id) if user.db_id else None,
            request=request,
        )
    except OrganizationNameMismatch as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except OrganizationDeleteConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc))


def _business_size(settings: dict):
    """The recorded business size, or None if the stored value is not one we know.

    The settings JSON predates this field and is written by more than one path;
    a stray value must read as "not recorded", not fail the whole settings GET.
    """
    value = settings.get("business_size")
    return value if value in get_args(BusinessSize) else None


def _mission_statement(settings: dict):
    """The recorded mission statement, or None if what is stored is not text."""
    value = settings.get("mission_statement")
    return value if isinstance(value, str) else None


@router.get("/{org_id}/settings", response_model=OrganizationSettingsResponse)
async def get_organization_settings(
    org_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db)
):
    """
    Get organization settings (owner teams, etc.).

    SECURITY: Requires viewer role.
    """
    result = await db.execute(select(Organization).where(Organization.id == org_id))
    organization = result.scalar_one_or_none()

    if not organization:
        raise HTTPException(status_code=404, detail="Organization not found")

    settings = organization.settings or {}
    return OrganizationSettingsResponse(
        owner_teams=settings.get("owner_teams", []),
        is_trust_portal_enabled=settings.get("is_trust_portal_enabled", False),
        trust_portal_description=settings.get("trust_portal_description"),
        # name comes off the column, not the JSON blob (single source of truth)
        name=organization.name,
        industry=settings.get("industry"),
        evidence_assessment_engine=resolve_engine(settings),
        auto_task_generation_enabled=resolve_auto_task_generation(settings),
        business_size=_business_size(settings),
        mission_statement=_mission_statement(settings),
        maturity_targets=stored_domain_targets(settings),
        isms_measurement_reminder_days=resolve_measurement_reminder_days(settings),
    )


@router.patch("/{org_id}/settings", response_model=OrganizationSettingsResponse)
async def update_organization_settings(
    org_id: UUID,
    settings_data: OrganizationSettingsUpdate,
    request: Request,
    membership: OrgMembership = Depends(require_org_role("admin")),
    db: AsyncSession = Depends(get_db)
):
    """
    Update organization settings (partial merge).

    SECURITY: Requires admin role.
    """
    result = await db.execute(select(Organization).where(Organization.id == org_id))
    organization = result.scalar_one_or_none()

    if not organization:
        raise HTTPException(status_code=404, detail="Organization not found")

    # Capture old settings for audit trail
    old_settings = dict(organization.settings or {})
    old_name = organization.name

    current_settings = dict(organization.settings or {})
    update = settings_data.model_dump(exclude_unset=True)

    if "owner_teams" in update:
        current_settings["owner_teams"] = update["owner_teams"]
    if "is_trust_portal_enabled" in update:
        current_settings["is_trust_portal_enabled"] = update["is_trust_portal_enabled"]
    if "trust_portal_description" in update:
        current_settings["trust_portal_description"] = update["trust_portal_description"]
    if "industry" in update:
        current_settings["industry"] = update["industry"]
    if "business_size" in update:
        current_settings["business_size"] = update["business_size"]
    if "mission_statement" in update:
        current_settings["mission_statement"] = update["mission_statement"]
    if update.get("maturity_targets") is not None:
        # A target under a code the catalogue does not hold would apply to no
        # control while reading as configured, so it is refused, not stored.
        cleaned, unknown = await validate_domain_targets(db, update["maturity_targets"])
        if unknown:
            raise HTTPException(
                status_code=422,
                detail="Not SCF domain codes in this catalogue: " + ", ".join(unknown),
            )
        current_settings[MATURITY_TARGETS_KEY] = cleaned
    if update.get("evidence_assessment_engine") is not None:
        current_settings[ENGINE_SETTING_KEY] = update["evidence_assessment_engine"]
    if update.get("auto_task_generation_enabled") is not None:
        current_settings[AUTO_TASK_GENERATION_SETTING_KEY] = bool(update["auto_task_generation_enabled"])
    if update.get("isms_measurement_reminder_days") is not None:
        current_settings[MEASUREMENT_REMINDER_DAYS_KEY] = update["isms_measurement_reminder_days"]

    organization.settings = current_settings

    # `name` is deliberately NOT written into the settings JSON. It routes to the
    # Organization.name column, which doc-gen, the app header, org listings and the
    # consultant portal already read. Slug is left untouched on purpose — renaming an
    # organisation must not change its URL identity, and the slug-conflict path on
    # PATCH /{org_id} is not wanted here.
    if "name" in update and update["name"] is not None:
        organization.name = update["name"]

    # Capture new settings and log changes
    new_settings = dict(organization.settings or {})
    await log_entity_changes(
        db=db, organization_id=org_id, entity_type='organization',
        entity_id=organization.id, action='update',
        changed_by_user_id=UUID(membership.user.db_id) if membership.user and membership.user.db_id else None,
        old_values={'settings': old_settings, 'name': old_name},
        new_values={'settings': new_settings, 'name': organization.name},
        tracked_fields={'settings', 'name'},
        action_source=detect_action_source(request),
        request_id=get_request_id(request),
    )

    await db.commit()
    await db.refresh(organization)

    return OrganizationSettingsResponse(
        owner_teams=current_settings.get("owner_teams", []),
        is_trust_portal_enabled=current_settings.get("is_trust_portal_enabled", False),
        trust_portal_description=current_settings.get("trust_portal_description"),
        name=organization.name,
        industry=current_settings.get("industry"),
        evidence_assessment_engine=resolve_engine(current_settings),
        auto_task_generation_enabled=resolve_auto_task_generation(current_settings),
        business_size=_business_size(current_settings),
        mission_statement=_mission_statement(current_settings),
        maturity_targets=stored_domain_targets(current_settings),
        isms_measurement_reminder_days=resolve_measurement_reminder_days(current_settings),
    )


async def _require_organization(db: AsyncSession, org_id: UUID) -> None:
    result = await db.execute(select(Organization.id).where(Organization.id == org_id))
    if result.scalar_one_or_none() is None:
        raise HTTPException(status_code=404, detail="Organization not found")


@router.get("/{org_id}/settings/assurance-policy", response_model=AssurancePolicyResponse)
async def read_assurance_policy(
    org_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db)
):
    """
    Get the organization's assurance policy. Both rules are off until set.

    SECURITY: Requires viewer role.
    """
    await _require_organization(db, org_id)
    return await get_assurance_policy(db, org_id)


@router.patch("/{org_id}/settings/assurance-policy", response_model=AssurancePolicyResponse)
async def update_assurance_policy(
    org_id: UUID,
    policy_data: AssurancePolicyUpdate,
    request: Request,
    membership: OrgMembership = Depends(require_org_role("admin")),
    db: AsyncSession = Depends(get_db)
):
    """
    Update the organization's assurance policy (partial merge).

    Every flag that changes is written to the audit log with its old and new value.

    SECURITY: Requires admin role.
    """
    await _require_organization(db, org_id)
    before, after = await set_assurance_policy(
        db, org_id,
        require_evidence_attestation=policy_data.require_evidence_attestation,
        require_reviewer_independence=policy_data.require_reviewer_independence,
    )
    await log_entity_changes(
        db=db, organization_id=org_id, entity_type='organization',
        entity_id=org_id, action='update',
        changed_by_user_id=UUID(membership.user.db_id) if membership.user and membership.user.db_id else None,
        old_values=asdict(before),
        new_values=asdict(after),
        tracked_fields=ASSURANCE_POLICY_TRACKED_FIELDS,
        action_source=detect_action_source(request),
        request_id=get_request_id(request),
    )
    await db.commit()
    return after


ALLOWED_LOGO_CONTENT_TYPES = {
    "image/png", "image/jpeg", "image/webp", "image/svg+xml", "image/gif",
}
MAX_LOGO_SIZE_BYTES = 1 * 1024 * 1024  # 1 MB


@router.put("/{org_id}/logo", response_model=OrganizationLogoResponse)
async def upload_organization_logo(
    org_id: UUID,
    request: Request,
    file: UploadFile = File(...),
    membership: OrgMembership = Depends(require_org_role("admin")),
    db: AsyncSession = Depends(get_db)
):
    """
    Upload or replace the organization's logo (stored in the database).

    SECURITY: Requires admin role. Content type allowlisted, size capped at 1 MB.
    """
    if file.content_type not in ALLOWED_LOGO_CONTENT_TYPES:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported logo content type '{file.content_type}'. "
                   f"Allowed: {', '.join(sorted(ALLOWED_LOGO_CONTENT_TYPES))}"
        )

    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="Uploaded logo file is empty")
    if len(data) > MAX_LOGO_SIZE_BYTES:
        raise HTTPException(status_code=400, detail="Logo must be 1 MB or smaller")

    result = await db.execute(select(Organization).where(Organization.id == org_id))
    organization = result.scalar_one_or_none()
    if not organization:
        raise HTTPException(status_code=404, detail="Organization not found")

    old_filename = organization.logo_filename
    organization.logo_data = data
    organization.logo_content_type = file.content_type
    organization.logo_filename = file.filename
    organization.logo_updated_at = datetime.now(timezone.utc).replace(tzinfo=None)

    await log_entity_changes(
        db=db, organization_id=org_id, entity_type='organization',
        entity_id=organization.id, action='update',
        changed_by_user_id=UUID(membership.user.db_id) if membership.user and membership.user.db_id else None,
        old_values={'logo_filename': old_filename},
        new_values={'logo_filename': file.filename},
        tracked_fields={'logo_filename'},
        action_source=detect_action_source(request),
        request_id=get_request_id(request),
    )

    await db.commit()

    return OrganizationLogoResponse(
        filename=organization.logo_filename,
        content_type=organization.logo_content_type,
        size_bytes=len(data),
        updated_at=organization.logo_updated_at,
    )


@router.get("/{org_id}/logo")
async def get_organization_logo(
    org_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db)
):
    """
    Serve the organization's logo bytes.

    SECURITY: Requires viewer role. CSP/nosniff headers guard direct navigation
    (SVG scripts do not execute in <img> contexts, headers cover the rest).
    """
    result = await db.execute(select(Organization).where(Organization.id == org_id))
    organization = result.scalar_one_or_none()
    if not organization or not organization.logo_data:
        raise HTTPException(status_code=404, detail="No logo uploaded for this organization")

    return Response(
        content=organization.logo_data,
        media_type=organization.logo_content_type or "application/octet-stream",
        headers={
            "Cache-Control": "private, max-age=300",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'",
        },
    )


@router.delete("/{org_id}/logo", status_code=status.HTTP_204_NO_CONTENT)
async def delete_organization_logo(
    org_id: UUID,
    request: Request,
    membership: OrgMembership = Depends(require_org_role("admin")),
    db: AsyncSession = Depends(get_db)
):
    """
    Remove the organization's logo.

    SECURITY: Requires admin role.
    """
    result = await db.execute(select(Organization).where(Organization.id == org_id))
    organization = result.scalar_one_or_none()
    if not organization:
        raise HTTPException(status_code=404, detail="Organization not found")

    old_filename = organization.logo_filename
    organization.logo_data = None
    organization.logo_content_type = None
    organization.logo_filename = None
    organization.logo_updated_at = None

    await log_entity_changes(
        db=db, organization_id=org_id, entity_type='organization',
        entity_id=organization.id, action='update',
        changed_by_user_id=UUID(membership.user.db_id) if membership.user and membership.user.db_id else None,
        old_values={'logo_filename': old_filename},
        new_values={'logo_filename': None},
        tracked_fields={'logo_filename'},
        action_source=detect_action_source(request),
        request_id=get_request_id(request),
    )

    await db.commit()
