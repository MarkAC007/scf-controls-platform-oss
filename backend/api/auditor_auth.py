# SPDX-License-Identifier: AGPL-3.0-only
"""Emailed-link sign-in for external auditors (see ``services.auditor_link``).

``POST /api/auditor-auth/request-link``  the sign-in page's "External auditor"
                                          form: email a fresh link.
``POST /api/auditor-auth/exchange``      swap a one-time link token for a
                                          session token.
``POST /api/auditor-auth/logout``        end the session.

None of these routes involves the organisation's sign-in provider. They work
the same on every install: Google, OIDC, bundled Keycloak or API-key only.
"""
import logging
from datetime import datetime, timezone

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, Response, Security, status
from fastapi.security import HTTPAuthorizationCredentials
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from auth import security
from database import AsyncSessionLocal, get_db
from models import OrganizationAuditor
from rate_limiting import rate_limit_auth
from services import auditor_link
from services.audit_service import create_audit_entry
from services.email_service import _mask_email, send_auditor_sign_in_link_email
from services.org_auditors import ENTITY_TYPE, activate_on_sign_in

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/auditor-auth", tags=["external-auditors"])

#: One message for every way a link can fail, so a caller learns nothing about
#: which tokens exist or whose they are.
LINK_REFUSED = "This sign-in link is not valid any more. Ask for a new one."


class LinkRequest(BaseModel):
    email: str = Field(..., min_length=5, max_length=255)


class LinkRequestResponse(BaseModel):
    status: str = "accepted"
    #: How long a requested link lasts. The same for every caller, so it says
    #: nothing about the address that was entered.
    valid_minutes: int


class ExchangeRequest(BaseModel):
    token: str = Field(..., min_length=20, max_length=200)


class ExchangeResponse(BaseModel):
    session_token: str
    #: Seconds until the session ends. Using it does not extend it.
    expires_in: int


@router.post("/request-link", response_model=LinkRequestResponse, status_code=status.HTTP_202_ACCEPTED)
@rate_limit_auth
async def request_link(
    request: Request,
    response: Response,
    body: LinkRequest,
    background: BackgroundTasks,
    db: AsyncSession = Depends(get_db),
):
    """Email a sign-in link to an external auditor.

    Always answers 202 with the same body: whether the address is on an
    auditor list is not disclosed. The lookup, the link and the email all
    happen after the response, so the time taken does not disclose it either.
    """
    email = body.email.strip().lower()
    try:
        if await auditor_link.allow_request(email):
            background.add_task(_send_requested_link, email)
        else:
            logger.warning("Auditor sign-in link requests throttled for %s", _mask_email(email))
    except Exception as exc:  # never let a failure change the answer
        logger.error("Auditor sign-in link request failed: %s", type(exc).__name__)
    return LinkRequestResponse(valid_minutes=auditor_link.REQUEST_LINK_TTL_SECONDS // 60)


async def _send_requested_link(email: str) -> None:
    """Runs after the 202 has gone out. Uses its own database session: the
    request's one is closed by then."""
    try:
        async with AsyncSessionLocal() as db:
            user = await auditor_link.find_eligible_by_email(email, db)
            to_email = user.email if user is not None else None
            user_id = user.id if user is not None else None
        if user_id is None:
            return
        token = await auditor_link.issue_link(
            user_id, ttl_seconds=auditor_link.REQUEST_LINK_TTL_SECONDS,
        )
        logger.info("Auditor sign-in link issued on request for %s", _mask_email(email))
        await send_auditor_sign_in_link_email(
            to_email=to_email,
            sign_in_link=auditor_link.link_url(token),
            valid_minutes=auditor_link.REQUEST_LINK_TTL_SECONDS // 60,
        )
    except Exception as exc:
        logger.error("Auditor sign-in link request failed: %s", type(exc).__name__)


@router.post("/exchange", response_model=ExchangeResponse)
@rate_limit_auth
async def exchange_link(
    request: Request,
    response: Response,
    body: ExchangeRequest,
    db: AsyncSession = Depends(get_db),
):
    """Swap a one-time link token for a session token.

    The link is spent by this call whether or not it succeeds. First use turns
    on the auditor's roster entry and the engagement access an admin assigned.
    """
    refused = HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=LINK_REFUSED)

    unavailable = HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="Sign-in is temporarily unavailable. Try again in a few minutes.",
    )
    try:
        ticket = await auditor_link.consume_link(body.token)
    except Exception as exc:  # the link store is down; the link is not spent
        logger.error("Auditor sign-in link could not be read: %s", type(exc).__name__)
        raise unavailable
    if ticket is None:
        raise refused
    user_id = ticket.user_id
    user = await auditor_link.sign_in_eligible(user_id, db)
    if user is None:
        logger.warning("Auditor sign-in link refused: user %s is not eligible", user_id)
        raise refused
    # A link an administrator was handed is good only while their organisation
    # is the only one the auditor serves. The auditor may have been added
    # elsewhere since it was issued.
    if ticket.held_by_org is not None and await auditor_link.serves_other_organisations(
        user_id, ticket.held_by_org, db,
    ):
        logger.warning(
            "Auditor sign-in link refused: issued to an administrator of %s, "
            "and user %s now serves another organisation", ticket.held_by_org, user_id,
        )
        raise refused

    # Start the session before anything is committed: if the session store is
    # down the auditor is told to try again and nothing has been half-done.
    try:
        session_token, expires_in = await auditor_link.create_session(user.id)
    except Exception as exc:
        logger.error("Auditor session could not be started: %s", type(exc).__name__)
        unavailable.detail = "Sign-in is temporarily unavailable. Ask for a new sign-in link in a few minutes."
        raise unavailable

    try:
        activated = await activate_on_sign_in(user_id=user.id, db=db)
        user.last_login_at = datetime.now(timezone.utc).replace(tzinfo=None)
        entries = (
            await db.execute(
                select(OrganizationAuditor).where(
                    OrganizationAuditor.user_id == user.id,
                    OrganizationAuditor.status != "disabled",
                )
            )
        ).scalars().all()
        for entry in entries:
            await create_audit_entry(
                db=db, organization_id=entry.organization_id, entity_type=ENTITY_TYPE,
                entity_id=entry.id, action="update", changed_by_user_id=user.id,
                field_name="signed_in", new_value="emailed sign-in link",
                action_source="ui",
            )
        await db.commit()
    except Exception:
        await db.rollback()
        try:
            await auditor_link.revoke_session(session_token)
        except Exception:  # it expires by itself
            pass
        raise

    logger.info(
        "External auditor %s signed in by emailed link (activated=%s)",
        _mask_email(user.email), activated,
    )
    return ExchangeResponse(session_token=session_token, expires_in=expires_in)


@router.post("/logout", status_code=status.HTTP_204_NO_CONTENT)
async def logout(
    credentials: HTTPAuthorizationCredentials = Security(security),
):
    """End an auditor session. Safe to call with a token that is already dead."""
    if credentials and credentials.credentials:
        try:
            await auditor_link.revoke_session(credentials.credentials)
        except Exception as exc:  # the session still ends at its expiry
            logger.error("Auditor session could not be revoked: %s", type(exc).__name__)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
