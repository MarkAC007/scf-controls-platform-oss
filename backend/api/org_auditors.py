# SPDX-License-Identifier: AGPL-3.0-only
"""External auditor list for an organisation.

``/api/organizations/{org_id}/auditors`` -- invite, list and disable external
auditors. An external auditor is not an organisation member (see
``services.org_auditors``); these routes never touch membership.
"""
import logging
from datetime import datetime, timedelta, timezone
from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from auth import OrgMembership, require_org_role
from database import get_db
from models import Organization, OrganizationAuditor
from schemas import (
    OrgAuditorCreate,
    OrgAuditorInviteResponse,
    OrgAuditorResponse,
    OrgAuditorSignInLinkResponse,
    OrgAuditorUpdate,
)
from services import auditor_link, keycloak_admin
from services import org_auditors as service
from services.audit_service import create_audit_entry
from services.email_service import (
    _mask_email,
    send_auditor_invitation_email,
    send_auditor_sign_in_link_email,
)
from services.org_invite import IdpProvisioningError

logger = logging.getLogger(__name__)

router = APIRouter(tags=["external-auditors"])


def _response(auditor: OrganizationAuditor, active_engagements: int = 0) -> dict:
    return {
        "id": auditor.id,
        "organization_id": auditor.organization_id,
        "user_id": auditor.user_id,
        "email": auditor.email,
        "display_name": auditor.display_name,
        "firm": auditor.firm,
        "status": auditor.status,
        "active_engagements": active_engagements,
        "created_at": auditor.created_at,
        "accepted_at": auditor.accepted_at,
        "disabled_at": auditor.disabled_at,
    }


@router.get("/organizations/{org_id}/auditors", response_model=list[OrgAuditorResponse])
async def list_org_auditors(
    org_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """The organisation's external auditors. Requires: viewer+."""
    rows = await service.list_auditors(org_id, db)
    return [_response(r.auditor, r.active_engagements) for r in rows]


@router.post(
    "/organizations/{org_id}/auditors",
    response_model=OrgAuditorInviteResponse,
    status_code=201,
)
async def invite_org_auditor(
    org_id: UUID,
    payload: OrgAuditorCreate,
    membership: OrgMembership = Depends(require_org_role("admin")),
    db: AsyncSession = Depends(get_db),
):
    """Invite an external auditor by email. Requires: admin.

    Not limited to the organisation's email domain: the auditor is not a
    member and can only see engagements an admin assigns to them.
    """
    current_user = membership.user
    try:
        auditor, temporary_password = await service.invite_auditor(
            org_id=org_id,
            inviter_user_id=UUID(current_user.db_id),
            email=payload.email,
            display_name=payload.display_name,
            firm=payload.firm,
            db=db,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except IdpProvisioningError as e:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Identity provider {e.step} failed: {e.message}",
        )

    # How will this auditor sign in?
    #  - bundled Keycloak: the account and temporary password created above.
    #  - everywhere else: a one-time emailed link (services.auditor_link). The
    #    organisation's own sign-in provider admits only its own people, so it
    #    is never relied on for an outside auditor.
    #  - someone who already has a staff sign-in on this platform (a member or
    #    consultant of another organisation here) keeps using that one.
    sign_in_token: Optional[str] = None
    if temporary_password is None and not keycloak_admin.is_enabled():
        if await auditor_link.sign_in_eligible(auditor.user_id, db) is not None:
            sign_in_token = await auditor_link.issue_link(
                auditor.user_id, ttl_seconds=auditor_link.INVITE_LINK_TTL_SECONDS,
                supersede=True,
            )
    sign_in_link = auditor_link.link_url(sign_in_token) if sign_in_token else None

    org = (await db.execute(select(Organization).where(Organization.id == org_id))).scalar_one()
    emailed = False
    try:
        emailed = bool(await send_auditor_invitation_email(
            to_email=auditor.email,
            organization_name=org.name,
            inviter_name=current_user.name or current_user.email or "An administrator",
            custom_message=payload.message,
            temporary_password=temporary_password,
            sign_in_link=sign_in_link,
            sign_in_link_valid_days=auditor_link.INVITE_LINK_TTL_SECONDS // 86400,
        ))
    except Exception as e:  # the auditor is on the list; the admin can follow up
        logger.error("Auditor invitation email to %s failed: %s", _mask_email(auditor.email), e)

    if temporary_password:
        sign_in = "temporary_password"
    elif sign_in_token and emailed:
        sign_in = "link_emailed"
        await _record_link_issued(org_id, auditor, UUID(current_user.db_id), True, db)
    elif sign_in_token:
        # The email did not go. The link that was in it is withdrawn, and the
        # admin is handed one only when that is safe.
        sign_in_link = await _link_for_admin(org_id, auditor, sign_in_token, db)
        sign_in = "link_shown" if sign_in_link else "link_not_sent"
        if sign_in_link:
            await _record_link_issued(org_id, auditor, UUID(current_user.db_id), False, db)
    else:
        sign_in = "existing_account"

    return {
        **_response(auditor),
        "idp_temporary_password": temporary_password,
        "sign_in": sign_in,
        # Handed to the admin only when the auditor was not emailed it.
        "sign_in_link": sign_in_link if sign_in == "link_shown" else None,
    }


async def _link_for_admin(
    org_id: UUID, auditor: OrganizationAuditor, undelivered_token: str, db: AsyncSession,
) -> Optional[str]:
    """Replace a link that could not be emailed with one the admin may pass on.

    Returns ``None`` when the auditor also serves another organisation: their
    sign-in covers that organisation's engagements too, so it must not pass
    through this one's administrator. Such an auditor asks for a link from the
    sign-in page once email works.
    """
    await auditor_link.revoke_link(undelivered_token)
    if await auditor_link.serves_other_organisations(auditor.user_id, org_id, db):
        return None
    token = await auditor_link.issue_link(
        auditor.user_id, ttl_seconds=auditor_link.INVITE_LINK_TTL_SECONDS, held_by_org=org_id,
    )
    return auditor_link.link_url(token)


async def _record_link_issued(
    org_id: UUID, auditor: OrganizationAuditor, actor_id: UUID, emailed: bool, db: AsyncSession,
) -> None:
    """Put a sign-in link on the audit trail: who issued it and where it went.

    When no email could be sent the admin holds the link, so the trail says so.
    """
    await create_audit_entry(
        db=db, organization_id=org_id, entity_type=service.ENTITY_TYPE, entity_id=auditor.id,
        action="update", changed_by_user_id=actor_id, field_name="sign_in_link",
        new_value="emailed to the auditor" if emailed else "shown to the administrator (no email sent)",
    )
    await db.commit()


@router.post(
    "/organizations/{org_id}/auditors/{auditor_id}/sign-in-link",
    response_model=OrgAuditorSignInLinkResponse,
)
async def send_org_auditor_sign_in_link(
    org_id: UUID,
    auditor_id: UUID,
    membership: OrgMembership = Depends(require_org_role("admin")),
    db: AsyncSession = Depends(get_db),
):
    """Send an external auditor a fresh one-time sign-in link. Requires: admin.

    For an auditor whose invitation link has lapsed, or on an install with no
    email configured, where the reply carries the link for the admin to pass
    on. The auditor can also ask for one themselves from the sign-in page.
    """
    auditor = await service.get_auditor(org_id, auditor_id, db)
    if auditor is None:
        raise HTTPException(status_code=404, detail="Auditor not found")
    if auditor.status == "disabled":
        raise HTTPException(
            status_code=400,
            detail="This auditor is disabled. Invite them again to restore access.",
        )
    if await auditor_link.sign_in_eligible(auditor.user_id, db) is None:
        raise HTTPException(
            status_code=400,
            detail=(
                "This person already has a sign-in on this platform and uses it "
                "for their auditor access. A sign-in link is only for auditors "
                "with no other account here."
            ),
        )

    ttl = auditor_link.INVITE_LINK_TTL_SECONDS
    token = await auditor_link.issue_link(auditor.user_id, ttl_seconds=ttl, supersede=True)
    link: Optional[str] = auditor_link.link_url(token)
    org = (await db.execute(select(Organization).where(Organization.id == org_id))).scalar_one()
    emailed = False
    try:
        emailed = bool(await send_auditor_sign_in_link_email(
            to_email=auditor.email,
            sign_in_link=link,
            valid_minutes=ttl // 60,
            organization_name=org.name,
        ))
    except Exception as e:
        logger.error("Auditor sign-in link email to %s failed: %s", _mask_email(auditor.email), e)

    if not emailed:
        link = await _link_for_admin(org_id, auditor, token, db)
        if link is None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    "The email could not be sent, and this auditor also works with "
                    "another organisation, so their sign-in link cannot be shown "
                    "here. Set up email for this install, then send the link again."
                ),
            )
    await _record_link_issued(org_id, auditor, UUID(membership.user.db_id), emailed, db)
    return {
        "emailed": emailed,
        "sign_in_link": None if emailed else link,
        "expires_at": datetime.now(timezone.utc) + timedelta(seconds=ttl),
    }


@router.patch("/organizations/{org_id}/auditors/{auditor_id}", response_model=OrgAuditorResponse)
async def update_org_auditor(
    org_id: UUID,
    auditor_id: UUID,
    payload: OrgAuditorUpdate,
    membership: OrgMembership = Depends(require_org_role("admin")),
    db: AsyncSession = Depends(get_db),
):
    """Disable an external auditor, revoking all their engagement access here."""
    auditor = await service.get_auditor(org_id, auditor_id, db)
    if auditor is None:
        raise HTTPException(status_code=404, detail="Auditor not found")
    await service.disable_auditor(
        org_id=org_id, auditor=auditor, actor_id=UUID(membership.user.db_id), db=db,
    )
    try:  # any link still out for them stops working, here and on a re-invite
        await auditor_link.invalidate_links(auditor.user_id)
    except Exception as e:
        logger.error("Could not withdraw sign-in links for a disabled auditor: %s", type(e).__name__)
    await db.refresh(auditor)
    return _response(auditor, 0)
