# SPDX-License-Identifier: AGPL-3.0-only
"""Emailed-link sign-in for external auditors.

An external auditor works for another firm. The organisation's own sign-in
provider (Google Workspace, Entra, Okta, any OIDC provider) exists to keep
people outside the organisation out, so it cannot be relied on to let an
auditor in. The platform therefore signs external auditors in itself:

1. An admin invites the auditor (``services.org_auditors``). The platform
   emails a link carrying a one-time token.
2. The auditor opens the link. The page posts the token to
   ``/api/auditor-auth/exchange`` and receives a platform session token.
3. The session token is the Bearer for the rest of the visit. It is resolved
   in ``auth._authenticate`` before any other sign-in method.

Later visits: the sign-in page has an "External auditor" form that emails a
fresh link (``/api/auditor-auth/request-link``).

Who may use it
--------------
Only someone who is on an auditor roster and is nothing else:

* a live roster entry (invited or active) in at least one organisation,
* no organisation membership anywhere,
* no consultant profile,
* not a platform administrator.

A session reaches an engagement only in an organisation where the roster entry
is live (``api.audit_engagements``), and a few routes that any signed-in person
may call are closed to it (``auth.refuse_auditor_session``).

Staff must sign in through their organisation's provider; this path must never
become a way round it. :func:`sign_in_eligible` is checked when a link is
issued, when it is exchanged and on every request made with a session.

Storage
-------
Links and sessions live in Redis under a SHA-256 hash of the token, with a
time to live. Nothing is written to Postgres, and the raw token is never
stored. Losing Redis costs an auditor one new link.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import secrets
import time
from typing import NamedTuple, Optional
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from models import (
    AuditEngagement,
    ConsultantProfile,
    EngagementAuditor,
    EngagementAuditorStatus,
    OrganizationAuditor,
    OrganizationAuditorStatus,
    OrganizationMember,
    User as DBUser,
)
from redis_client import get_redis_client

logger = logging.getLogger(__name__)

#: ``User.auth_method`` for a request made with an auditor session.
AUTH_METHOD = "auditor_link"

#: Prefixes make the two token kinds recognisable without a lookup. A Bearer
#: starting with ``SESSION_PREFIX`` is settled by this module alone.
LINK_PREFIX = "scfal_"
SESSION_PREFIX = "scfas_"

_LINK_KEY = "auditor_link:"
_SESSION_KEY = "auditor_session:"
_REQUEST_KEY = "auditor_link_requests:"
_GENERATION_KEY = "auditor_link_gen:"


def _env_seconds(name: str, default: float, unit_seconds: int) -> int:
    """Read a duration setting; fall back to the default on a bad value."""
    raw = os.getenv(name)
    try:
        value = float(raw) if raw not in (None, "") else default
    except ValueError:
        logger.warning("%s=%r is not a number; using %s", name, raw, default)
        value = default
    if value <= 0:
        value = default
    return int(value * unit_seconds)


#: How long the link in an invitation (or one an admin sends) stays usable.
INVITE_LINK_TTL_SECONDS = _env_seconds("AUDITOR_LINK_INVITE_TTL_HOURS", 168, 3600)
#: How long a link the auditor asked for from the sign-in page stays usable.
REQUEST_LINK_TTL_SECONDS = _env_seconds("AUDITOR_LINK_REQUEST_TTL_MINUTES", 15, 60)
#: How long a session lasts after the link is exchanged.
SESSION_TTL_SECONDS = _env_seconds("AUDITOR_SESSION_TTL_HOURS", 12, 3600)
#: Links one address may ask for inside one REQUEST_LINK_TTL window.
REQUESTS_PER_WINDOW = max(1, int(_env_seconds("AUDITOR_LINK_REQUESTS_PER_WINDOW", 3, 1)))

_LIVE_ROSTER_STATUSES = (
    OrganizationAuditorStatus.INVITED.value,
    OrganizationAuditorStatus.ACTIVE.value,
)


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def link_url(token: str) -> str:
    """The address to email. The token rides in the fragment, which browsers
    never send to a server, so it stays out of access logs and Referer headers."""
    base = os.getenv("APP_URL", "http://localhost:5173").rstrip("/")
    return f"{base}/#auditor_link={token}"


# ---------------------------------------------------------------------------
# Eligibility
# ---------------------------------------------------------------------------

async def sign_in_eligible(user_id: UUID, db: AsyncSession) -> Optional[DBUser]:
    """Return the user when they may sign in by emailed link, else ``None``.

    The rule is in the module docstring. It is deliberately all-or-nothing: a
    person with any membership has a staff sign-in and must use it.
    """
    user = (
        await db.execute(select(DBUser).where(DBUser.id == user_id))
    ).scalar_one_or_none()
    if user is None or user.is_platform_admin:
        return None

    live_entries = (
        await db.execute(
            select(func.count())
            .select_from(OrganizationAuditor)
            .where(
                OrganizationAuditor.user_id == user_id,
                OrganizationAuditor.status.in_(_LIVE_ROSTER_STATUSES),
            )
        )
    ).scalar_one()
    if not live_entries:
        return None

    is_member = (
        await db.execute(
            select(OrganizationMember.user_id)
            .where(OrganizationMember.user_id == user_id)
            .limit(1)
        )
    ).first()
    if is_member is not None:
        return None

    is_consultant = (
        await db.execute(
            select(ConsultantProfile.user_id)
            .where(ConsultantProfile.user_id == user_id)
            .limit(1)
        )
    ).first()
    if is_consultant is not None:
        return None

    return user


async def find_eligible_by_email(email: str, db: AsyncSession) -> Optional[DBUser]:
    """Look an address up for the public request form. ``None`` for anyone who
    may not use the link, with no distinction between the reasons."""
    normalised = (email or "").strip().lower()
    if not normalised:
        return None
    # ``users.email`` is unique but case-sensitive, so two rows can differ only
    # by case. Take whichever one may use the link.
    rows = (
        await db.execute(select(DBUser.id).where(func.lower(DBUser.email) == normalised).limit(5))
    ).scalars().all()
    for user_id in rows:
        user = await sign_in_eligible(user_id, db)
        if user is not None:
            return user
    return None


async def has_live_roster_entry(user_id: UUID, org_id: UUID, db: AsyncSession) -> bool:
    """Whether ``user_id`` is on ``org_id``'s auditor list and not disabled."""
    row = (
        await db.execute(
            select(OrganizationAuditor.id)
            .where(
                OrganizationAuditor.user_id == user_id,
                OrganizationAuditor.organization_id == org_id,
                OrganizationAuditor.status.in_(_LIVE_ROSTER_STATUSES),
            )
            .limit(1)
        )
    ).first()
    return row is not None


async def serves_other_organisations(user_id: UUID, org_id: UUID, db: AsyncSession) -> bool:
    """Whether the auditor has anything outside ``org_id``: a live roster entry
    or an engagement grant that is not revoked.

    A sign-in covers every organisation the auditor serves. A link may be put
    in an administrator's hands only when that administrator's organisation is
    the whole of it; otherwise it would open another organisation's engagements
    to them.
    """
    other_roster = (
        await db.execute(
            select(OrganizationAuditor.id)
            .where(
                OrganizationAuditor.user_id == user_id,
                OrganizationAuditor.organization_id != org_id,
                OrganizationAuditor.status.in_(_LIVE_ROSTER_STATUSES),
            )
            .limit(1)
        )
    ).first()
    if other_roster is not None:
        return True
    other_grant = (
        await db.execute(
            select(EngagementAuditor.id)
            .join(AuditEngagement, AuditEngagement.id == EngagementAuditor.engagement_id)
            .where(
                EngagementAuditor.user_id == user_id,
                EngagementAuditor.status != EngagementAuditorStatus.REVOKED.value,
                AuditEngagement.organization_id != org_id,
            )
            .limit(1)
        )
    ).first()
    return other_grant is not None


# ---------------------------------------------------------------------------
# One-time links
# ---------------------------------------------------------------------------

class LinkTicket(NamedTuple):
    """What a spent link was good for."""
    user_id: UUID
    #: Set when the link was handed to an administrator of this organisation
    #: instead of being emailed. See :func:`serves_other_organisations`.
    held_by_org: Optional[UUID]


async def _generation(redis, user_id: UUID) -> int:
    raw = await redis.get(f"{_GENERATION_KEY}{user_id}")
    try:
        return int(raw) if raw else 0
    except (TypeError, ValueError):
        return 0


async def invalidate_links(user_id: UUID) -> None:
    """Make every link already issued for ``user_id`` unusable.

    Each link records the user's generation number when it is issued; raising
    the number strands the earlier ones. Called when an administrator issues a
    new link and when an auditor is disabled, so a link nobody is thinking
    about cannot come back to life on a later re-invite.
    """
    redis = await get_redis_client()
    key = f"{_GENERATION_KEY}{user_id}"
    await redis.incr(key)
    # Outlive the longest link by a day; after that no older link can exist.
    await redis.expire(key, max(INVITE_LINK_TTL_SECONDS, REQUEST_LINK_TTL_SECONDS) + 86400)


async def issue_link(
    user_id: UUID,
    *,
    ttl_seconds: int,
    supersede: bool = False,
    held_by_org: Optional[UUID] = None,
) -> str:
    """Create a one-time sign-in token for ``user_id`` and return it raw.

    The caller decides eligibility first. ``supersede`` strands every earlier
    link (an administrator's issue does; the auditor's own request from the
    sign-in page does not, or anyone who knows the address could cancel a link
    the auditor is holding). ``held_by_org`` marks a link given to that
    organisation's administrator because no email could be sent.
    """
    token = LINK_PREFIX + secrets.token_urlsafe(32)
    if supersede:
        await invalidate_links(user_id)
    redis = await get_redis_client()
    entry = json.dumps({
        "user_id": str(user_id),
        "created": int(time.time()),
        "gen": await _generation(redis, user_id),
        "held_by_org": str(held_by_org) if held_by_org else None,
    })
    await redis.set(f"{_LINK_KEY}{_hash(token)}", entry, ex=ttl_seconds)
    return token


async def revoke_link(token: str) -> None:
    """Withdraw a link that will not be delivered."""
    if not token or not token.startswith(LINK_PREFIX):
        return
    redis = await get_redis_client()
    await redis.delete(f"{_LINK_KEY}{_hash(token)}")


async def consume_link(token: str) -> Optional[LinkTicket]:
    """Spend a one-time token. Returns what it was issued for, or ``None``
    when the token is unknown, expired, already spent or superseded."""
    if not token or not token.startswith(LINK_PREFIX):
        return None
    redis = await get_redis_client()
    raw = await redis.getdel(f"{_LINK_KEY}{_hash(token)}")
    if not raw:
        return None
    try:
        entry = json.loads(raw)
        user_id = UUID(entry["user_id"])
        held = entry.get("held_by_org")
        ticket = LinkTicket(user_id=user_id, held_by_org=UUID(held) if held else None)
        issued_generation = int(entry.get("gen", 0))
    except (ValueError, KeyError, TypeError, AttributeError):
        return None
    if issued_generation != await _generation(redis, user_id):
        return None
    return ticket


async def allow_request(email: str) -> bool:
    """Throttle the public request form per address.

    At most ``REQUESTS_PER_WINDOW`` links per address in one window, whatever
    address the requests come from. Counted for every address, known or not,
    so the counter itself reveals nothing.
    """
    normalised = (email or "").strip().lower()
    redis = await get_redis_client()
    key = f"{_REQUEST_KEY}{_hash(normalised)}"
    # Create the counter with its expiry in one step, then count. Two separate
    # calls could leave a counter with no expiry and lock the address out.
    await redis.set(key, 0, ex=REQUEST_LINK_TTL_SECONDS, nx=True)
    count = await redis.incr(key)
    return count <= REQUESTS_PER_WINDOW


# ---------------------------------------------------------------------------
# Sessions
# ---------------------------------------------------------------------------

async def create_session(user_id: UUID) -> tuple[str, int]:
    """Start a session. Returns ``(raw token, seconds until it expires)``."""
    token = SESSION_PREFIX + secrets.token_urlsafe(32)
    redis = await get_redis_client()
    entry = json.dumps({"user_id": str(user_id), "created": int(time.time())})
    await redis.set(f"{_SESSION_KEY}{_hash(token)}", entry, ex=SESSION_TTL_SECONDS)
    return token, SESSION_TTL_SECONDS


async def resolve_session(token: str) -> Optional[UUID]:
    """The user id behind a session token, or ``None`` when it is not live.

    The expiry is absolute: using a session does not extend it.
    """
    if not token or not token.startswith(SESSION_PREFIX):
        return None
    redis = await get_redis_client()
    raw = await redis.get(f"{_SESSION_KEY}{_hash(token)}")
    if not raw:
        return None
    try:
        return UUID(json.loads(raw)["user_id"])
    except (ValueError, KeyError, TypeError):
        return None


async def revoke_session(token: str) -> None:
    """End a session (sign-out, or the user stopped being eligible)."""
    if not token or not token.startswith(SESSION_PREFIX):
        return
    redis = await get_redis_client()
    await redis.delete(f"{_SESSION_KEY}{_hash(token)}")
