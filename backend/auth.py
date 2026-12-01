# SPDX-License-Identifier: AGPL-3.0-only
"""
Authentication module for CG SCF Backend.
Provides dual-mode authentication: Google OAuth2 JWT or API Key fallback.
Now includes user persistence to database.
"""
from fastapi import HTTPException, Security, status, Request, Depends
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from typing import Optional
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from datetime import datetime
import asyncio
import hashlib
import hmac
import json
import os
import logging

# Import database and models
from database import get_db
from services.service_account import SERVICE_ACCOUNT_EMAIL, get_service_account_id
from services.single_tenant import is_single_tenant_active, single_tenant_org_id, single_tenant_flag_set
from models import (
    User as DBUser,
    Organization,
    OrganizationMember,
    OrganizationInvite,
    OrgInviteStatus,
    ConsultantInvite,
    ConsultantInviteStatus,
    ConsultantProfile,
    ConsultantClientRelationship,
    UserSubscription,
    ApiKey,
)

# Initialize HTTP Bearer security scheme
security = HTTPBearer()
from services.secrets import get_secret
from redis_client import get_redis_client

logger = logging.getLogger(__name__)


def _mask_email(email: Optional[str]) -> str:
    """Mask an email address for logging.

    Keeps the first local-part character and the full domain (``j***@example.com``)
    so logs stay useful for ops triage while removing clear-text PII
    (CodeQL ``py/clear-text-logging-sensitive-data``).
    """
    if not email or "@" not in email:
        return "<unknown>"
    local, _, domain = email.partition("@")
    if not local:
        return f"***@{domain}"
    return f"{local[0]}***@{domain}"

# Configuration
GOOGLE_AUTH_ENABLED = os.getenv("GOOGLE_AUTH_ENABLED", "false").lower() == "true"
GOOGLE_CLIENT_ID = os.getenv("GOOGLE_CLIENT_ID")
# API_KEY is resolved per call via services.secrets.get_secret so a rotated
# key takes effect without restarting the API.

# Log authentication configuration on startup
if GOOGLE_AUTH_ENABLED:
    logger.info(f"Google authentication ENABLED (Client ID: {GOOGLE_CLIENT_ID[:20]}...)")
else:
    logger.info("Google authentication DISABLED (API key only mode)")


class User:
    """User class representing an authenticated user (in-memory, not persisted).

    The subscription field is lazily loaded via get_subscription() to avoid
    N+1 query problems. Once loaded, it's cached for the request lifetime.
    """
    def __init__(
        self,
        user_id: str,
        email: Optional[str] = None,
        name: Optional[str] = None,
        auth_method: str = "api_key",
        db_id: Optional[str] = None,
        subscription: Optional["UserSubscription"] = None
    ):
        self.user_id = user_id  # Google 'sub' or 'api_user'
        self.email = email
        self.name = name
        self.auth_method = auth_method  # "google" or "api_key"
        self.db_id = db_id  # UUID from database (if persisted)
        self._subscription = subscription  # Lazily loaded subscription

    @property
    def subscription(self) -> Optional["UserSubscription"]:
        """Get the cached subscription (if loaded)."""
        return self._subscription

    @subscription.setter
    def subscription(self, value: "UserSubscription") -> None:
        """Set the subscription cache."""
        self._subscription = value

    def has_subscription(self) -> bool:
        """Check if subscription has been loaded."""
        return self._subscription is not None


async def _persist_oidc_user(
    db: AsyncSession,
    *,
    sub: str,
    email: Optional[str],
    display_name: Optional[str],
    issuer: str,
    email_verified: bool = False,
) -> Optional[DBUser]:
    """Upsert the DB user for a validated OIDC/Google identity.

    Shared by the Google path (``validate_google_token``) and the generic OIDC
    path (``require_auth``). Identity is the composite ``(oidc_issuer, google_sub)``
    so the same subject value from two different issuers is two distinct users.

    ``email_verified`` gates every email-based linking path: any lookup keyed on
    the email *claim* (cross-issuer re-link, pending-link) may only fire when the
    issuer asserted the email is verified. Callers handling raw OIDC claims MUST
    pass the real ``email_verified`` value; it defaults to ``False`` (fail-closed)
    so an unverified BYO-IdP email can never adopt an existing account (F1). The
    Google path passes ``True`` (Google userinfo email is verified by definition).

    Behaviour:
      - Returning user: matched by ``(issuer, sub)``, or by a legacy pre-backfill
        row (``google_sub == sub`` with ``oidc_issuer IS NULL``) which is then
        adopted onto ``issuer``. Updates email / display_name / last_login_at.
      - Cross-issuer re-link/migration (F3): if the above miss AND ``email_verified``
        is True AND email is non-empty, an EXISTING real row with the same email
        (``google_sub NOT LIKE 'pending:%'``) is adopted onto the new
        ``(issuer, sub)``. Enables the Google->bundled-KC migration (#699) without
        tripping the email-unique constraint.
      - Pending-link: website-provisioned rows have ``google_sub == "pending:{email}"``
        (issuer-agnostic, NULL issuer); on first login they are relinked to the
        real ``sub`` AND stamped with ``issuer``. Only fires when ``email_verified``
        is True (F1): guards the seeded ``is_platform_admin`` bootstrap row against
        takeover via an unverified email claim.
      - Auto-provision on a valid pending consultant/org invite (free-tier sub),
        or under OPEN_REGISTRATION; both stamp ``issuer`` on the new row.
      - Otherwise raise 403 ``account_not_provisioned`` (website-first).
      - A non-HTTP DB failure rolls back and returns ``None`` so auth still
        succeeds with a transient (unpersisted) identity.

    Returns the persisted ``DBUser`` (refreshed) or ``None`` on rollback.
    """
    # WEBSITE-FIRST PROVISIONING: Users must sign up via the marketing website first.
    # The website creates a provisioned user with google_sub = "pending:{email}"
    # When they first log in, we link their identity to the real subject/issuer.
    try:
        # Primary lookup by composite (issuer, sub) identity.
        result = await db.execute(
            select(DBUser).where(
                (DBUser.oidc_issuer == issuer) & (DBUser.google_sub == sub)
            )
        )
        db_user = result.scalar_one_or_none()

        if db_user is None:
            # Legacy fallback: pre-backfill rows carry oidc_issuer IS NULL. Match
            # on the bare subject and adopt the row onto this issuer so accounts
            # created before the composite-identity migration keep authenticating.
            legacy_result = await db.execute(
                select(DBUser).where(
                    (DBUser.google_sub == sub) & (DBUser.oidc_issuer.is_(None))
                )
            )
            db_user = legacy_result.scalar_one_or_none()
            if db_user is not None:
                db_user.oidc_issuer = issuer
                logger.info(f"Adopted legacy user {_mask_email(email)} onto issuer {issuer}")

        if db_user is None and email_verified and email:
            # Cross-issuer re-link / migration (F3, issue #699): an EXISTING real
            # user (already linked to some issuer) now arrives from a DIFFERENT
            # issuer carrying the same VERIFIED email. Adopt that row onto the new
            # (issuer, sub) so the Google->bundled-Keycloak migration works and no
            # email-unique IntegrityError is raised. Only a verified email may
            # drive this. Exclude pending-link placeholders (they carry the real
            # email but are handled by the pending-link path below); step 1 already
            # proved no (issuer, sub) row exists so the adoption cannot collide.
            email_match_result = await db.execute(
                select(DBUser).where(
                    (DBUser.email == email) &
                    (~DBUser.google_sub.like("pending:%"))
                )
            )
            db_user = email_match_result.scalar_one_or_none()
            if db_user is not None:
                db_user.google_sub = sub
                db_user.oidc_issuer = issuer
                logger.info(f"Re-linked existing user {_mask_email(email)} onto issuer {issuer} via verified email")

        if db_user:
            # Update existing user (returning user)
            db_user.email = email
            db_user.display_name = display_name
            db_user.last_login_at = datetime.utcnow()
            logger.debug(f"Updated existing user {db_user.id}")
        else:
            # New login - check if this user is provisioned from the website.
            # Website creates users with google_sub = "pending:{email}" (NULL issuer).
            # F1: email-based pending-link may ONLY fire for a verified email, else
            # an unverified BYO-IdP email claim could adopt the seeded platform-admin
            # bootstrap row (google_sub="pending:{email}"). Unverified => skip and
            # fall through to invite / OPEN_REGISTRATION / 403 as if no pending row.
            provisioned_user = None
            if email_verified and email:
                provisioned_result = await db.execute(
                    select(DBUser).where(DBUser.google_sub == f"pending:{email}")
                )
                provisioned_user = provisioned_result.scalar_one_or_none()

            if provisioned_user:
                # WEBSITE-PROVISIONED USER: Link their identity (subject + issuer)
                provisioned_user.google_sub = sub
                provisioned_user.oidc_issuer = issuer
                provisioned_user.email = email
                provisioned_user.display_name = display_name
                provisioned_user.last_login_at = datetime.utcnow()
                db_user = provisioned_user
                logger.info(f"Linked provisioned user {_mask_email(email)} to identity")
            else:
                # NOT PROVISIONED via website — check if they have a pending
                # invitation (consultant OR org-member).  If so, auto-provision
                # the account so the invite-acceptance flow can proceed without
                # requiring the user to sign up through the marketing website.
                pending_invite_result = await db.execute(
                    select(ConsultantInvite).where(
                        (ConsultantInvite.email == email) &
                        (ConsultantInvite.status == ConsultantInviteStatus.PENDING.value)
                    )
                )
                # .first(): one email may hold pending invites from several
                # organisations; scalar_one_or_none() raised on the second.
                pending_consultant_invite = pending_invite_result.scalars().first()

                # Also check for pending org-member invites (e.g. consultant
                # invited an admin to a client organisation via User Management)
                pending_org_invite_result = await db.execute(
                    select(OrganizationInvite).where(
                        (OrganizationInvite.email == email) &
                        (OrganizationInvite.status == OrgInviteStatus.PENDING.value)
                    )
                )
                pending_org_invite = pending_org_invite_result.scalars().first()

                has_valid_invite = (
                    (pending_consultant_invite and not pending_consultant_invite.is_expired()) or
                    (pending_org_invite and not pending_org_invite.is_expired())
                )

                if has_valid_invite:
                    # Auto-provision: create a minimal user record so they can
                    # accept the invite.  They get a free-tier subscription by
                    # default; the consultant-invite acceptance flow will attach
                    # them to the correct organisation.
                    invite_type = "consultant" if pending_consultant_invite else "org-member"
                    logger.info(f"Auto-provisioning user {_mask_email(email)} — has pending {invite_type} invite")
                    db_user = DBUser(
                        google_sub=sub,
                        oidc_issuer=issuer,
                        email=email,
                        display_name=display_name,
                        last_login_at=datetime.utcnow(),
                    )
                    db.add(db_user)
                    await db.flush()

                    # Create a default free-tier subscription
                    subscription = UserSubscription(
                        user_id=db_user.id,
                        tier="free",
                        is_active=True,
                    )
                    db.add(subscription)
                elif os.getenv("OPEN_REGISTRATION", "false").lower() == "true":
                    # OPEN_REGISTRATION mode (test environments only):
                    # auto-provision user on first login without website signup.
                    logger.info(f"Open registration: auto-provisioning user {_mask_email(email)}")
                    db_user = DBUser(
                        google_sub=sub,
                        oidc_issuer=issuer,
                        email=email,
                        display_name=display_name,
                        last_login_at=datetime.utcnow(),
                    )
                    db.add(db_user)
                    await db.flush()
                    subscription = UserSubscription(
                        user_id=db_user.id,
                        tier="free",
                        is_active=True,
                    )
                    db.add(subscription)
                else:
                    # No pending invite — block signup (website-first provisioning enforced)
                    logger.warning(f"Direct signup blocked for {_mask_email(email)} - not provisioned via website")
                    # Self-hosted deployments have no marketing website to redirect
                    # to; point the operator at the CLI instead of stranding them
                    # on scfcontrolsplatform.com (issue #705).
                    if single_tenant_flag_set():
                        detail = {
                            "error": "account_not_provisioned",
                            "message": (
                                "Your account is not yet linked to an organisation. An "
                                "administrator must run: python -m cli.admin add-member "
                                "--email <you> --org-slug default --role admin "
                                "(or set OPEN_REGISTRATION=true for first-login provisioning)."
                            ),
                        }
                    else:
                        signup_url = os.getenv("SIGNUP_URL", "https://scfcontrolsplatform.com/signup")
                        detail = {
                            "error": "account_not_provisioned",
                            "message": f"Your account has not been provisioned. Please sign up at {signup_url} first.",
                            "redirect": signup_url,
                        }
                    raise HTTPException(
                        status_code=status.HTTP_403_FORBIDDEN,
                        detail=detail,
                    )

        await db.commit()
        await db.refresh(db_user)

        logger.debug(f"User persisted to database with ID: {db_user.id}")

        # Join the organisation(s) this identity was created for (#984 follow-up).
        # On a bundled-Keycloak install the invite created this very Keycloak
        # account, so signing in with it IS the acceptance: the invitee lands
        # in the organisation instead of on an empty workspace. Bound on the
        # subject the invite recorded, never on the email claim. Its own
        # transaction, after the user is committed: a failure here must leave
        # the login intact and the invite pending for the link-based path.
        try:
            from services.org_invite import accept_provisioned_invites

            joined = await accept_provisioned_invites(sub=sub, user_id=db_user.id, db=db)
            if joined:
                await db.commit()
                logger.info(
                    f"User {_mask_email(email)} joined {len(joined)} organisation(s) "
                    "via provisioned invite at sign-in"
                )
        except Exception as join_error:
            logger.warning(f"Provisioned-invite auto-join failed (login continues): {join_error}")
            await db.rollback()

        # External auditors: an invited auditor's roster entry and engagement
        # grants turn on at first sign-in. Bound on the user id the invite
        # recorded. Its own transaction, so a failure leaves the login intact.
        try:
            from services.org_auditors import activate_on_sign_in

            activated = await activate_on_sign_in(user_id=db_user.id, db=db)
            if activated:
                await db.commit()
                logger.info(f"External auditor {_mask_email(email)} activated in {activated} organisation(s)")
        except Exception as auditor_error:
            logger.warning(f"External auditor activation failed (login continues): {auditor_error}")
            await db.rollback()

        # WEBSITE-FIRST PROVISIONING: Organisation linking is handled by the website
        # The website sync API creates the user's organisation and membership.
        # We only need to check for pending consultant invites here for the invite flow.

        # Check for pending consultant invites for this user's email
        # If they have pending invites, log it so they can use the invite acceptance flow
        try:
            pending_invite_result = await db.execute(
                select(ConsultantInvite).where(
                    (ConsultantInvite.email == email) &
                    (ConsultantInvite.status == ConsultantInviteStatus.PENDING.value)
                )
            )
            pending_invite = pending_invite_result.scalars().first()
            if pending_invite and not pending_invite.is_expired():
                logger.info(f"User {_mask_email(email)} has pending consultant invite - they can accept it after login")
        except Exception as invite_check_error:
            logger.warning(f"Failed to check for pending invites: {invite_check_error}")
            # Non-fatal - user can still login

    except HTTPException:
        # Re-raise HTTPException (e.g., 403 for non-provisioned users)
        raise
    except Exception as db_error:
        logger.error(f"Failed to persist user to database: {db_error}")
        await db.rollback()
        # Don't fail authentication if DB persist fails - continue with transient user
        db_user = None

    return db_user


async def seed_bootstrap_admin() -> None:
    """Seed an initial platform admin from BOOTSTRAP_ADMIN_EMAIL (idempotent).

    Self-hosted deployments need a first platform admin to bootstrap the user
    directory before anyone can log in. This:
      - no-ops if BOOTSTRAP_ADMIN_EMAIL is unset;
      - no-ops if ANY platform admin already exists (first-run only);
      - promotes an existing user with that email to platform admin; or
      - inserts a pending-link placeholder (google_sub="pending:{email}",
        oidc_issuer NULL) that the first-login relink flow adopts onto the real
        subject/issuer.

    Never logs the email in clear text. Callers should still wrap this so a
    seeding failure never blocks startup.
    """
    email = os.getenv("BOOTSTRAP_ADMIN_EMAIL")
    if not email:
        return

    from database import get_db_session

    async with get_db_session() as db:
        # First-run only: if any platform admin already exists, do nothing.
        existing_admin = await db.execute(
            select(DBUser).where(DBUser.is_platform_admin == True)  # noqa: E712
        )
        if existing_admin.scalars().first() is not None:
            logger.info("Bootstrap admin: a platform admin already exists — skipping")
            return

        # Promote an existing user with this email, if one is present.
        existing_user = await db.execute(
            select(DBUser).where(DBUser.email == email)
        )
        db_user = existing_user.scalar_one_or_none()
        if db_user is not None:
            db_user.is_platform_admin = True
            await db.commit()
            logger.info(f"Bootstrap admin: promoted existing user {_mask_email(email)} to platform admin")
            return

        # Otherwise insert a pending-link placeholder; first login fills in the
        # real subject and issuer via the pending-link relink path.
        db_user = DBUser(
            google_sub=f"pending:{email}",
            email=email,
            display_name="Bootstrap Admin",
            is_platform_admin=True,
        )
        db.add(db_user)
        await db.commit()
        logger.info(f"Bootstrap admin: seeded pending platform admin {_mask_email(email)}")


# Google access tokens are opaque, so each one is validated by calling Google
# (tokeninfo + userinfo). A single page load fans out 20-40 API requests, and
# validating every one with two live Google calls meant a single timeout or
# 429 in the burst 401'd that request — which the SPA treats as a dead session
# and signs the user out. The resolved identity is cached per token (keyed by
# its SHA-256, never the token itself) for at most the token's remaining life,
# and concurrent requests for the same token share one in-flight lookup.
_GOOGLE_IDENTITY_CACHE_PREFIX = "google_identity:"
_GOOGLE_IDENTITY_MAX_TTL_SECONDS = 300
_GOOGLE_HTTP_TIMEOUT_SECONDS = 10.0
_google_identity_inflight: dict[str, asyncio.Future] = {}


class GoogleIdentityUnavailable(Exception):
    """Google could not be reached or answered 5xx/429 — retryable, not a bad token."""


def _google_identity_cache_key(token: str) -> str:
    return _GOOGLE_IDENTITY_CACHE_PREFIX + hashlib.sha256(token.encode()).hexdigest()


async def _fetch_google_identity(token: str) -> tuple[dict, int]:
    """Validate ``token`` against Google; return (identity, seconds until it expires).

    Raises GoogleIdentityUnavailable for transient Google-side failures and a
    plain Exception when Google rejects the token.
    """
    import httpx

    try:
        async with httpx.AsyncClient(timeout=_GOOGLE_HTTP_TIMEOUT_SECONDS) as client:
            # Verify the token using Google's tokeninfo endpoint
            response = await client.get(
                f'https://oauth2.googleapis.com/tokeninfo?access_token={token}'
            )

            logger.debug(f"Google tokeninfo response status: {response.status_code}")

            if response.status_code == 429 or response.status_code >= 500:
                raise GoogleIdentityUnavailable(f"tokeninfo returned {response.status_code}")

            if response.status_code != 200:
                error_detail = response.text
                logger.error(f"Token validation failed with status {response.status_code}: {error_detail}")

                # Check if token is expired (common error from Google)
                if "invalid_token" in error_detail.lower() or "expired" in error_detail.lower():
                    logger.warning("Google access token has expired (tokens expire after ~1 hour)")
                    raise Exception("Token expired. Please sign in again.")
                else:
                    raise Exception(f"Token validation failed: {response.status_code} - {error_detail}")

            token_info = response.json()
            logger.debug(f"Token info keys: {list(token_info.keys())}")

            # Verify the token is for our app with robust audience check
            token_aud = token_info.get('aud')
            logger.debug(f"Token audience (aud): {token_aud}")

            audience_valid = False

            if isinstance(token_aud, list):
                # If aud is a list, check if our client ID is in it
                audience_valid = GOOGLE_CLIENT_ID in token_aud
                logger.debug(f"Audience is list, match found: {audience_valid}")
            elif isinstance(token_aud, str):
                # If aud is a string, check for equality
                audience_valid = token_aud == GOOGLE_CLIENT_ID
                logger.debug(f"Audience is string, match: {audience_valid} (expected: {GOOGLE_CLIENT_ID}, got: {token_aud})")

            if not audience_valid:
                logger.error(f"Audience validation failed. Expected: {GOOGLE_CLIENT_ID}, Got: {token_aud}")
                raise Exception(f"Token is for different client ID. Expected: {GOOGLE_CLIENT_ID}, Got: {token_aud}")

            # Get user info
            logger.debug("Fetching user info from Google")
            user_response = await client.get(
                'https://www.googleapis.com/oauth2/v3/userinfo',
                headers={'Authorization': f'Bearer {token}'}
            )

            logger.debug(f"User info response status: {user_response.status_code}")

            if user_response.status_code == 429 or user_response.status_code >= 500:
                raise GoogleIdentityUnavailable(f"userinfo returned {user_response.status_code}")

            if user_response.status_code != 200:
                error_detail = user_response.text
                logger.error(f"Failed to get user info: {user_response.status_code} - {error_detail}")
                raise Exception(f"Failed to get user info: {error_detail}")

            user_info = user_response.json()
            logger.debug(f"User info received: {_mask_email(user_info.get('email'))}")
    except httpx.HTTPError as exc:
        # Transport failure/timeout is transient, not an invalid token.
        raise GoogleIdentityUnavailable(f"Google unreachable: {type(exc).__name__}") from exc

    # Extract user information
    # The 'sub' claim is required for user identification
    google_sub = user_info.get('sub')
    if not google_sub:
        logger.error("Missing 'sub' claim in user info response")
        raise Exception("Missing required 'sub' claim in user info response")

    try:
        expires_in = int(token_info.get('expires_in', 0))
    except (TypeError, ValueError):
        expires_in = 0

    identity = {"sub": google_sub, "email": user_info.get('email'), "name": user_info.get('name')}
    return identity, expires_in


async def _resolve_google_identity(token: str) -> dict:
    """Return the Google identity for ``token`` — cached, single-flight per token."""
    key = _google_identity_cache_key(token)

    try:
        redis = await get_redis_client()
        cached = await redis.get(key)
        if cached:
            return json.loads(cached)
    except Exception as exc:
        # The cache is an optimisation; a Redis blip must not fail auth.
        logger.warning("Google identity cache read failed: %s", type(exc).__name__)

    pending = _google_identity_inflight.get(key)
    if pending is not None:
        return await asyncio.shield(pending)

    future: asyncio.Future = asyncio.get_running_loop().create_future()
    # Mark the result retrieved even when no concurrent waiter awaited it.
    future.add_done_callback(lambda f: f.cancelled() or f.exception())
    _google_identity_inflight[key] = future
    try:
        identity, expires_in = await _fetch_google_identity(token)
        ttl = min(expires_in, _GOOGLE_IDENTITY_MAX_TTL_SECONDS)
        if ttl > 0:
            try:
                redis = await get_redis_client()
                await redis.set(key, json.dumps(identity), ex=ttl)
            except Exception as exc:
                logger.warning("Google identity cache write failed: %s", type(exc).__name__)
        future.set_result(identity)
        return identity
    except asyncio.CancelledError:
        future.cancel()
        raise
    except Exception as exc:
        future.set_exception(exc)
        raise
    finally:
        _google_identity_inflight.pop(key, None)


async def validate_google_token(token: str, db: AsyncSession) -> User:
    """
    Validate Google OAuth2 access token using tokeninfo endpoint.

    Args:
        token: Google OAuth2 access token

    Returns:
        User: Authenticated user from Google

    Raises:
        HTTPException: If token is invalid
    """
    # First, validate that GOOGLE_CLIENT_ID is configured
    if not GOOGLE_CLIENT_ID:
        logger.error("GOOGLE_CLIENT_ID is not set but Google authentication is enabled")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Google authentication is misconfigured on the server",
        )

    logger.debug(f"Validating Google token (length: {len(token)})")
    logger.debug(f"Expected GOOGLE_CLIENT_ID: {GOOGLE_CLIENT_ID[:20]}...")

    try:
        identity = await _resolve_google_identity(token)
        google_sub = identity["sub"]
        email = identity.get("email")
        display_name = identity.get("name")

        logger.info(f"✅ Successfully validated Google token for user: {_mask_email(email)}")

        # Persist user to database (create or update). The Google issuer is the
        # canonical Google Accounts issuer string. All the upsert / pending-link /
        # invite / open-registration / 403 logic now lives in _persist_oidc_user,
        # shared with the generic OIDC path.
        db_user = await _persist_oidc_user(
            db,
            sub=google_sub,
            email=email,
            display_name=display_name,
            issuer="https://accounts.google.com",
            # Google's userinfo email is verified by definition for this app.
            email_verified=True,
        )

        return User(
            user_id=google_sub,
            email=email,
            name=display_name,
            auth_method="google",
            db_id=str(db_user.id) if db_user else None
        )
    except HTTPException:
        # Re-raise HTTPException (e.g., 403 for non-provisioned users)
        # This must come BEFORE the generic Exception handler
        raise
    except GoogleIdentityUnavailable as e:
        # Google itself failed (timeout, 5xx, 429) — the token may be perfectly
        # valid. A 401 here makes the SPA clear the session and sign the user
        # out mid-click, so surface a retryable 503 instead.
        logger.warning(f"Google token validation unavailable: {e}")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Google sign-in is temporarily unavailable. Please retry.",
        )
    except Exception as e:
        logger.error(f"❌ Google token validation failed: {type(e).__name__}: {str(e)}")
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid Google authentication token",
            headers={"WWW-Authenticate": "Bearer"},
        )


async def validate_api_key(token: str) -> User:
    """
    Validate API key token.

    Args:
        token: API key token

    Returns:
        User: Authenticated user from API key

    Raises:
        HTTPException: If API key is invalid
    """
    expected = get_secret("API_KEY")
    if not expected or not hmac.compare_digest(token, expected):
        # compare_digest, not `!=`: a short-circuiting comparison leaks the
        # length of the matching prefix through its timing, which is enough to
        # recover the key one byte at a time.
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid API key",
            headers={"WWW-Authenticate": "Bearer"},
        )

    user = User(
        user_id="api_user",
        email=SERVICE_ACCOUNT_EMAIL,
        name="API User",
        auth_method="api_key",
    )
    if is_single_tenant_active():
        _svc_id = get_service_account_id()
        if _svc_id:
            user.db_id = _svc_id
    return user


async def _current_org_role(db: AsyncSession, user_id, org_id) -> Optional[str]:
    """The user's live role in ``org_id``, or None if they have no access.

    Same two paths and precedence as ``verify_org_membership``: a direct
    membership first, then an *active* consultant relationship.
    """
    member_role = (await db.execute(
        select(OrganizationMember.role).where(
            (OrganizationMember.organization_id == org_id) &
            (OrganizationMember.user_id == user_id)
        )
    )).scalar_one_or_none()
    if member_role is not None:
        return member_role

    return (await db.execute(
        select(ConsultantClientRelationship.role)
        .join(ConsultantProfile, ConsultantClientRelationship.consultant_id == ConsultantProfile.id)
        .where(
            (ConsultantClientRelationship.organization_id == org_id) &
            (ConsultantProfile.user_id == user_id) &
            (ConsultantClientRelationship.status == "active")
        )
    )).scalar_one_or_none()


async def validate_user_api_key(token: str, db: AsyncSession) -> User:
    """
    Validate a per-user, per-organisation API key (scf_... prefix).

    Extracts the 8-char prefix, looks up candidate keys, compares
    SHA-256 hashes, checks expiry, updates last_used_at, and returns
    an auth User with scoped organisation and role metadata.
    """
    import hashlib

    prefix = token[:8]
    token_hash = hashlib.sha256(token.encode()).hexdigest()

    # Find active keys matching the prefix
    result = await db.execute(
        select(ApiKey).where(
            (ApiKey.key_prefix == prefix) &
            (ApiKey.is_active == True)  # noqa: E712
        )
    )
    candidates = result.scalars().all()

    matched_key = None
    for candidate in candidates:
        if candidate.key_hash == token_hash:
            matched_key = candidate
            break

    if not matched_key:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid API key",
            headers={"WWW-Authenticate": "Bearer"},
        )

    # Check expiry
    if matched_key.expires_at:
        if datetime.utcnow() > matched_key.expires_at:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="API key has expired",
                headers={"WWW-Authenticate": "Bearer"},
            )

    # Update last_used_at
    matched_key.last_used_at = datetime.utcnow()
    await db.commit()

    # Load the owning user
    user_result = await db.execute(
        select(DBUser).where(DBUser.id == matched_key.user_id)
    )
    db_user = user_result.scalar_one_or_none()
    if not db_user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="API key owner not found",
            headers={"WWW-Authenticate": "Bearer"},
        )

    # The role frozen on the key is a ceiling, not a grant: the owner's
    # current access to the key's org caps it. A removed owner's keys stop
    # working, and a demoted owner's keys drop to the new role, without
    # anyone having to find and revoke them.
    current_role = await _current_org_role(db, db_user.id, matched_key.organization_id)
    if current_role is None:
        logger.warning(
            f"API key rejected: owner {_mask_email(db_user.email)} no longer has access "
            f"to org {matched_key.organization_id}"
        )
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="API key owner no longer has access to this organisation",
            headers={"WWW-Authenticate": "Bearer"},
        )
    effective_role = min(
        (matched_key.role, current_role), key=lambda r: ROLE_HIERARCHY.get(r, 0)
    )

    user = User(
        user_id=db_user.google_sub,
        email=db_user.email,
        name=db_user.display_name,
        auth_method="user_api_key",
        db_id=str(db_user.id),
    )
    # Attach scoped org/role metadata for downstream auth checks
    user._api_key_org_id = matched_key.organization_id
    user._api_key_role = effective_role

    logger.info(f"✅ User authenticated via user API key: {_mask_email(db_user.email)} (org={matched_key.organization_id}, role={effective_role})")
    return user


async def validate_auditor_session(token: str, db: AsyncSession) -> User:
    """Resolve an external auditor's session token (``services.auditor_link``).

    Eligibility is re-checked on every request, not only when the link was
    exchanged: a session dies the moment the auditor is disabled, or becomes an
    organisation member, consultant or platform administrator. That is what
    keeps this path from ever acting as a staff sign-in.
    """
    from services import auditor_link

    expired = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Your sign-in has ended. Ask for a new sign-in link.",
        headers={"WWW-Authenticate": "Bearer"},
    )
    try:
        user_id = await auditor_link.resolve_session(token)
    except Exception as exc:
        # The session store is unreachable. Not a bad token, so not a 401:
        # the page keeps the session and the auditor can retry.
        logger.error("Auditor session lookup failed: %s", type(exc).__name__)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Sign-in is temporarily unavailable. Try again shortly.",
        )
    if user_id is None:
        raise expired

    db_user = await auditor_link.sign_in_eligible(user_id, db)
    if db_user is None:
        logger.warning("Auditor session refused: user %s is no longer eligible", user_id)
        try:
            await auditor_link.revoke_session(token)
        except Exception:
            pass
        raise expired

    return User(
        user_id=db_user.google_sub,
        email=db_user.email,
        name=db_user.display_name,
        auth_method=auditor_link.AUTH_METHOD,
        db_id=str(db_user.id),
    )


async def require_auth(
    request: Request,
    credentials: HTTPAuthorizationCredentials = Security(security),
    db: AsyncSession = Depends(get_db)
) -> User:
    """
    Authentication dependency that requires a valid Bearer token.

    Resolves the user via :func:`_authenticate` and records it on
    ``request.state.user`` so request-scoped machinery that runs *outside*
    dependency injection — the audit middleware and
    ``services.audit_service.detect_action_source`` — can see who acted and
    how they authenticated. Before #922 nothing set this attribute, so the
    middleware skipped every request and every audit row read ``system``.
    """
    user = await _authenticate(credentials, db)
    request.state.user = user
    return user


async def _authenticate(
    credentials: HTTPAuthorizationCredentials,
    db: AsyncSession,
) -> User:
    """
    Resolve a Bearer token to a User (the body of ``require_auth``).

    Supports two authentication modes based on GOOGLE_AUTH_ENABLED:

    Mode 1 (GOOGLE_AUTH_ENABLED=true):
      1. Try Google OAuth2 token validation first
      2. Fallback to API key if Google validation fails

    Mode 2 (GOOGLE_AUTH_ENABLED=false):
      - Only validate API key, skip Google entirely

    Args:
        credentials: HTTP Authorization credentials from the request header

    Returns:
        User: Authenticated user object

    Raises:
        HTTPException: If authentication fails
    """
    if not credentials:
        logger.warning("Authentication failed: No credentials provided")
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing authentication credentials",
            headers={"WWW-Authenticate": "Bearer"},
        )

    token = credentials.credentials
    logger.debug(f"🔐 Auth attempt - Token length: {len(token)}, Google Auth: {GOOGLE_AUTH_ENABLED}")

    # External auditor session (services.auditor_link). The prefix is
    # unambiguous, so a token that carries it is settled here: it is never
    # handed to the OIDC provider, to Google or to the API-key lookups, and a
    # dead one is a 401 with no fall-through.
    from services import auditor_link
    if token.startswith(auditor_link.SESSION_PREFIX):
        return await validate_auditor_session(token, db)

    # Try generic OIDC first if a self-hosted IdP is configured. This is
    # independent of GOOGLE_AUTH_ENABLED (oidc.py imports nothing from auth, so a
    # module-level import here is safe against circular imports).
    from oidc import oidc_enabled, validate_oidc_token
    if oidc_enabled():
        logger.debug("Attempting OIDC token validation...")
        try:
            claims = await validate_oidc_token(token)
            db_user = await _persist_oidc_user(
                db,
                sub=claims["sub"],
                email=claims.get("email"),
                display_name=claims.get("name") or claims.get("preferred_username"),
                issuer=claims["iss"],
                # Standard OIDC claim; default False when absent (fail-closed).
                email_verified=bool(claims.get("email_verified", False)),
            )
            user = User(
                user_id=claims["sub"],
                email=claims.get("email"),
                name=claims.get("name") or claims.get("preferred_username"),
                auth_method="oidc",
                db_id=str(db_user.id) if db_user else None,
            )
            logger.info(f"✅ User authenticated via OIDC: {_mask_email(user.email)}")
            return user
        except HTTPException as e:
            # 403 = account not provisioned — DO NOT fall through; mirror Google.
            if e.status_code == status.HTTP_403_FORBIDDEN:
                logger.warning(f"OIDC account not provisioned, returning 403: {e.detail}")
                raise
            # Other HTTP errors (401/500) — fall through to the next auth method.
            logger.warning(f"OIDC auth failed (will try next method): {e.detail}")
            pass
        except Exception as e:
            # F6: ANY non-HTTP error (redis.ConnectionError from the cached
            # discovery/JWKS reads, KeyError on a missing claim, etc.) must NOT
            # 500 the request before the Google / API-key fallbacks run — a Redis
            # blip would otherwise take down the untouched API-key path platform
            # wide. Swallow and fall through. Never log token contents.
            logger.warning("OIDC auth attempt failed, falling through: %s", e)
            pass

    # Try Google Auth first if enabled
    if GOOGLE_AUTH_ENABLED:
        logger.debug("Attempting Google token validation...")
        try:
            user = await validate_google_token(token, db)
            logger.info(f"✅ User authenticated via Google: {_mask_email(user.email)}")
            return user
        except HTTPException as e:
            # 403 = account not provisioned - DO NOT fall back to API key
            # This must be returned to the frontend for proper redirect handling
            if e.status_code == status.HTTP_403_FORBIDDEN:
                logger.warning(f"Account not provisioned, returning 403: {e.detail}")
                raise
            # 503 = Google was unavailable, not a bad token. Falling through
            # would end in a 401 and sign the user out, so surface it as-is.
            if e.status_code == status.HTTP_503_SERVICE_UNAVAILABLE:
                raise
            # Other errors (401, 500, etc.) - try API key fallback
            logger.warning(f"Google auth failed (will try API key fallback): {e.detail}")
            pass

    # Fallback to static API key validation
    logger.debug("Attempting static API key validation...")
    try:
        user = await validate_api_key(token)
        logger.info("✅ User authenticated via static API key")
        return user
    except HTTPException:
        logger.debug("Static API key validation failed, trying user API key...")

    # Fallback to per-user API key (DB lookup)
    try:
        user = await validate_user_api_key(token, db)
        return user
    except HTTPException:
        pass

    # All methods failed
    logger.error("❌ All authentication methods failed")
    if GOOGLE_AUTH_ENABLED:
        detail = "Invalid authentication token. Provide a valid Google JWT, API key, or user API key."
    else:
        detail = "Invalid API key. Google Auth is not configured."

    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail=detail,
        headers={"WWW-Authenticate": "Bearer"},
    )


# Alias for dependency injection - same as require_auth but named for clarity
get_current_user = require_auth


async def load_user_subscription(user: User, db: AsyncSession) -> User:
    """
    Load subscription context for an authenticated user.

    This function populates the user's subscription field from the database,
    avoiding N+1 query problems by loading it once per request.

    If no subscription exists, a free tier subscription is auto-created.

    Args:
        user: Authenticated user object
        db: Database session

    Returns:
        User: Same user object with subscription populated
    """
    # API key users don't have subscriptions - skip loading
    if user.auth_method == "api_key" or not user.db_id:
        return user

    # Already loaded - return immediately
    if user.has_subscription():
        return user

    from uuid import UUID
    from services.subscription import get_user_subscription

    try:
        subscription = await get_user_subscription(UUID(user.db_id), db)
        user.subscription = subscription
        logger.debug(f"Loaded subscription for user {_mask_email(user.email)}: tier={subscription.tier}")
    except Exception as e:
        logger.warning(f"Failed to load subscription for user {_mask_email(user.email)}: {e}")
        # Don't fail auth if subscription loading fails

    return user


async def refuse_auditor_session(user: User = Depends(require_auth)) -> User:
    """``require_auth`` for routes an external auditor has no business on.

    Some routes ask only for a signed-in caller. An emailed-link session
    belongs to someone outside every organisation, so those routes use this
    instead and stay limited to people a sign-in provider admitted.
    """
    if getattr(user, "auth_method", None) == "auditor_link":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="External auditor access covers assigned engagements only.",
        )
    return user


async def require_auth_with_subscription(
    request: Request,
    credentials: HTTPAuthorizationCredentials = Security(security),
    db: AsyncSession = Depends(get_db)
) -> User:
    """
    Authentication dependency that also loads subscription context.

    Use this for endpoints that need subscription data (e.g., for limit checks).
    The subscription is available via user.subscription after authentication.

    Args:
        credentials: HTTP Authorization credentials from the request header
        db: Database session

    Returns:
        User: Authenticated user with subscription loaded

    Raises:
        HTTPException: If authentication fails
    """
    user = await require_auth(request, credentials, db)
    return await load_user_subscription(user, db)


async def require_admin(
    request: Request,
    credentials: HTTPAuthorizationCredentials = Security(security),
    db: AsyncSession = Depends(get_db)
) -> User:
    """
    Authentication dependency that requires a valid Bearer token AND admin role.

    This is used for sensitive operations like database backup/restore that should
    only be accessible to administrators.

    The user must be an admin of at least one organization to access admin-only endpoints.

    Args:
        credentials: HTTP Authorization credentials from the request header
        db: Database session

    Returns:
        User: Authenticated admin user object

    Raises:
        HTTPException: If authentication fails or user is not an admin
    """
    # First, authenticate the user
    user = await require_auth(request, credentials, db)

    # Static API key users are considered admins (for automation/CI purposes)
    if user.auth_method == "api_key":
        logger.info("Admin access granted via static API key")
        return user

    # User API key — check the frozen role on the key
    if user.auth_method == "user_api_key":
        if getattr(user, '_api_key_role', None) == "admin":
            logger.info(f"Admin access granted via user API key for {_mask_email(user.email)}")
            return user
        logger.warning(f"Admin access denied for user API key {_mask_email(user.email)} (role={getattr(user, '_api_key_role', '?')})")
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Admin access denied: Your API key does not have admin role",
        )

    # For Google-authenticated users, check if they're an admin of any organization
    if not user.db_id:
        logger.warning(f"User {_mask_email(user.email)} has no database ID - denying admin access")
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Admin access denied: User account not fully provisioned",
        )

    # Check for admin role in any organization
    from uuid import UUID
    admin_check = await db.execute(
        select(OrganizationMember).where(
            (OrganizationMember.user_id == UUID(user.db_id)) &
            (OrganizationMember.role == "admin")
        )
    )
    is_admin = admin_check.scalar_one_or_none() is not None

    if not is_admin:
        logger.warning(f"Admin access denied for user {_mask_email(user.email)} - not an admin of any organization")
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Admin access denied: This operation requires administrator privileges",
        )

    logger.info(f"Admin access granted for user {_mask_email(user.email)}")
    return user


async def require_platform_admin(
    request: Request,
    credentials: HTTPAuthorizationCredentials = Security(security),
    db: AsyncSession = Depends(get_db)
) -> User:
    """
    Authentication dependency that requires platform admin privileges.

    Platform admin is a cross-organisation role that grants access to:
    - View/manage all users across all organisations
    - View/manage all organisations
    - Grant/revoke platform admin privileges

    This is distinct from organisation-level admin (OrganizationMember.role='admin'),
    which only grants admin access within a specific organisation.

    Args:
        credentials: HTTP Authorization credentials from the request header
        db: Database session

    Returns:
        User: Authenticated platform admin user object

    Raises:
        HTTPException: If authentication fails or user is not a platform admin
    """
    # First, authenticate the user
    user = await require_auth(request, credentials, db)

    # Static API key users are considered platform admins (for automation/CI purposes)
    if user.auth_method == "api_key":
        logger.info("Platform admin access granted via static API key")
        return user

    # User API key — must check the actual DB user's is_platform_admin flag
    if user.auth_method == "user_api_key":
        if not user.db_id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Platform admin access denied: User account not fully provisioned",
            )
        from uuid import UUID as _UUID
        pa_check = await db.execute(
            select(DBUser).where(
                (DBUser.id == _UUID(user.db_id)) &
                (DBUser.is_platform_admin == True)  # noqa: E712
            )
        )
        if pa_check.scalar_one_or_none() is None:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Platform admin access denied: Your user account is not a platform administrator",
            )
        logger.info(f"Platform admin access granted via user API key for {_mask_email(user.email)}")
        return user

    # For Google-authenticated users, check the is_platform_admin flag
    if not user.db_id:
        logger.warning(f"User {_mask_email(user.email)} has no database ID - denying platform admin access")
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Platform admin access denied: User account not fully provisioned",
        )

    # Check the is_platform_admin flag on the user record
    from uuid import UUID
    platform_admin_check = await db.execute(
        select(DBUser).where(
            (DBUser.id == UUID(user.db_id)) &
            (DBUser.is_platform_admin == True)  # noqa: E712
        )
    )
    is_platform_admin = platform_admin_check.scalar_one_or_none() is not None

    if not is_platform_admin:
        logger.warning(f"Platform admin access denied for user {_mask_email(user.email)}")
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Platform admin access denied: This operation requires platform administrator privileges",
        )

    logger.info(f"Platform admin access granted for user {_mask_email(user.email)}")
    return user


async def require_platform_admin_user_session(
    user: User = Depends(require_platform_admin),
) -> User:
    """Platform admin via an accountable principal — refuses the static API key.

    The static API key is auto-granted platform admin for automation/CI, but
    destructive catalog operations (upgrade apply/revert, superseded pairings)
    must be attributable to a real person (plan §4.5, §4.8). Google/OIDC
    sessions and per-user API keys (which resolve to a DB user whose
    is_platform_admin flag was checked) pass; the anonymous static key does not.
    """
    if user.auth_method == "api_key":
        logger.warning(
            "Destructive catalog operation refused for the static API key principal"
        )
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=(
                "This operation requires a real platform-admin user session; "
                "the static API key may not drive destructive catalog operations"
            ),
        )
    return user


async def user_is_platform_admin(user: Optional[User], db: AsyncSession) -> bool:
    """Non-raising platform-admin check for optionally-authenticated handlers.

    Mirrors the authorization logic of ``require_platform_admin`` (static API key
    => admin; user-API-key/Google => the DB ``is_platform_admin`` flag) but
    returns a bool instead of raising, so endpoints using ``optional_auth`` can
    branch on it (e.g. gating the ``update`` object on ``/api/version``).
    """
    if user is None:
        return False
    if user.auth_method == "api_key":
        return True
    if not user.db_id:
        return False
    from uuid import UUID as _UUID
    result = await db.execute(
        select(DBUser).where(
            (DBUser.id == _UUID(user.db_id)) &
            (DBUser.is_platform_admin == True)  # noqa: E712
        )
    )
    return result.scalar_one_or_none() is not None


async def optional_auth(
    request: Request,
    db: AsyncSession = Depends(get_db),
) -> Optional[User]:
    """
    Optional authentication dependency that allows unauthenticated access.

    Returns:
        Optional[User]: Authenticated user object if valid credentials provided, None otherwise
    """
    # Check if Authorization header is present
    authorization = request.headers.get("Authorization")
    if not authorization:
        return None

    # Try to extract and validate the token
    try:
        scheme, credentials = authorization.split()
        if scheme.lower() != "bearer":
            return None

        # Create credentials object manually
        from fastapi.security import HTTPAuthorizationCredentials
        creds = HTTPAuthorizationCredentials(scheme=scheme, credentials=credentials)

        # Pass the resolved db session through — calling require_auth(creds)
        # bare would leave its `db` parameter as the unresolved Depends sentinel
        # and crash Google-token validation on the first db.execute.
        return await require_auth(request, creds, db)
    except (ValueError, HTTPException):
        return None


# =============================================================================
# Organization Membership Authorization
# =============================================================================

from dataclasses import dataclass
from uuid import UUID
from typing import Literal

# Role hierarchy: admin > editor > viewer
ROLE_HIERARCHY = {"admin": 3, "editor": 2, "viewer": 1}


@dataclass
class OrgMembership:
    """Represents a user's membership in an organization.

    Users can access an organisation via two paths:
    1. Direct membership - OrganizationMember table (client admins, team members)
    2. Consultant relationship - ConsultantClientRelationship table (consultants)

    The is_consultant field distinguishes between these access paths.
    """
    user: User
    organization_id: UUID
    role: str  # "admin", "editor", or "viewer"
    is_consultant: bool = False  # True if access is via ConsultantClientRelationship

    def has_role(self, min_role: str) -> bool:
        """Check if user has at least the specified role level."""
        return ROLE_HIERARCHY.get(self.role, 0) >= ROLE_HIERARCHY.get(min_role, 0)

    @property
    def is_admin(self) -> bool:
        return self.role == "admin"

    @property
    def is_editor(self) -> bool:
        return self.role in ("admin", "editor")

    @property
    def is_viewer(self) -> bool:
        return self.role in ("admin", "editor", "viewer")


async def verify_org_membership(
    org_id: UUID,
    user: User,
    db: AsyncSession,
    min_role: str = "viewer"
) -> OrgMembership:
    """
    Verify that a user has access to an organization with sufficient role.

    Users can access an organisation via TWO paths:
    1. Direct Membership - OrganizationMember table
       Used for: Client admins, client team members
    2. Consultant Relationship - ConsultantClientRelationship table
       Used for: Consultants managing client organisations (must be 'active' status)

    Args:
        org_id: Organization UUID to check access for
        user: Authenticated user
        db: Database session
        min_role: Minimum required role ("viewer", "editor", or "admin")

    Returns:
        OrgMembership: The user's membership details (includes is_consultant flag)

    Raises:
        HTTPException: 403 if user has no access or lacks required role
        HTTPException: 404 if organization doesn't exist
    """
    # External auditor session: never an organisation member, whatever rows
    # exist. Engagement access comes only from a grant, checked by
    # api.audit_engagements.resolve_engagement_access.
    if user.auth_method == "auditor_link":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access denied: an external auditor is not a member of this organisation",
        )

    # Static API key: full org access in single-tenant mode only (security: prevents IDOR in multi-tenant/prod)
    if user.auth_method == "api_key":
        if is_single_tenant_active() and (single_tenant_org_id() is None or str(org_id) == single_tenant_org_id()):
            logger.debug(f"Static API key granted {min_role} on org {org_id} (single-tenant, pinned)")
            return OrgMembership(user=user, organization_id=org_id, role="admin", is_consultant=False)
        else:
            logger.critical(
                f"SECURITY: Static API key attempted org-scoped access to {org_id} in "
                f"{os.getenv('ENVIRONMENT', 'production')} — denied. Use per-org API keys instead."
            )
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Static API key cannot access organization-scoped endpoints in this environment. Use a per-organization API key.",
            )

    # User API key — scoped to a single organisation with frozen role
    if user.auth_method == "user_api_key":
        api_key_org_id = getattr(user, '_api_key_org_id', None)
        api_key_role = getattr(user, '_api_key_role', None)

        if api_key_org_id is None or api_key_role is None:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Access denied: Malformed API key metadata",
            )

        # Enforce single-org scoping
        if UUID(str(api_key_org_id)) != org_id:
            logger.warning(
                f"API key org mismatch: key scoped to {api_key_org_id}, request for {org_id}"
            )
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Access denied: API key is not scoped to this organisation",
            )

        # Check role level
        user_role_level = ROLE_HIERARCHY.get(api_key_role, 0)
        required_role_level = ROLE_HIERARCHY.get(min_role, 0)
        if user_role_level < required_role_level:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Access denied: API key role '{api_key_role}' insufficient, requires '{min_role}'",
            )

        logger.debug(
            f"Access granted (user API key): {_mask_email(user.email)} ({api_key_role}) "
            f"accessing org {org_id} (required: {min_role})"
        )
        return OrgMembership(user=user, organization_id=org_id, role=api_key_role, is_consultant=False)

    # User must have a database ID for membership checks
    if not user.db_id:
        logger.warning(f"User {_mask_email(user.email)} has no database ID - cannot verify org membership")
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access denied: User account not fully provisioned",
        )

    user_uuid = UUID(user.db_id)

    # Check organization exists
    org_result = await db.execute(
        select(Organization).where(Organization.id == org_id)
    )
    org = org_result.scalar_one_or_none()
    if not org:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Organization not found",
        )

    # Path 1: Check direct membership (OrganizationMember)
    membership_result = await db.execute(
        select(OrganizationMember).where(
            (OrganizationMember.organization_id == org_id) &
            (OrganizationMember.user_id == user_uuid)
        )
    )
    membership = membership_result.scalar_one_or_none()

    if membership:
        # Check role level for direct membership
        user_role_level = ROLE_HIERARCHY.get(membership.role, 0)
        required_role_level = ROLE_HIERARCHY.get(min_role, 0)

        if user_role_level < required_role_level:
            logger.warning(
                f"Access denied: User {_mask_email(user.email)} has role '{membership.role}' "
                f"but '{min_role}' is required for organization {org_id}"
            )
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Access denied: This action requires '{min_role}' role or higher",
            )

        logger.debug(
            f"Access granted (direct member): User {_mask_email(user.email)} ({membership.role}) "
            f"accessing organization {org_id} (required: {min_role})"
        )

        return OrgMembership(
            user=user,
            organization_id=org_id,
            role=membership.role,
            is_consultant=False
        )

    # Path 2: Check consultant relationship (ConsultantClientRelationship)
    # Must have an active status to access
    consultant_result = await db.execute(
        select(ConsultantClientRelationship)
        .join(ConsultantProfile, ConsultantClientRelationship.consultant_id == ConsultantProfile.id)
        .where(
            (ConsultantClientRelationship.organization_id == org_id) &
            (ConsultantProfile.user_id == user_uuid) &
            (ConsultantClientRelationship.status == "active")
        )
    )
    consultant_rel = consultant_result.scalar_one_or_none()

    if consultant_rel:
        # Check role level for consultant relationship
        user_role_level = ROLE_HIERARCHY.get(consultant_rel.role, 0)
        required_role_level = ROLE_HIERARCHY.get(min_role, 0)

        if user_role_level < required_role_level:
            logger.warning(
                f"Access denied: Consultant {_mask_email(user.email)} has role '{consultant_rel.role}' "
                f"but '{min_role}' is required for organization {org_id}"
            )
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Access denied: This action requires '{min_role}' role or higher",
            )

        logger.debug(
            f"Access granted (consultant): User {_mask_email(user.email)} ({consultant_rel.role}) "
            f"accessing organization {org_id} (required: {min_role})"
        )

        return OrgMembership(
            user=user,
            organization_id=org_id,
            role=consultant_rel.role,
            is_consultant=True
        )

    # No access via either path
    logger.warning(
        f"Access denied: User {_mask_email(user.email)} has no membership or active consultant "
        f"relationship with organization {org_id}"
    )
    raise HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        detail="Access denied: You are not a member of this organization",
    )


async def get_accessible_org_ids(
    user: User,
    db: AsyncSession
) -> list[UUID]:
    """
    Get all organization IDs the user can access.

    Returns organisations accessible via:
    1. Direct membership (OrganizationMember)
    2. Active consultant relationships (ConsultantClientRelationship with status='active')

    Args:
        user: Authenticated user
        db: Database session

    Returns:
        List of organization UUIDs the user can access
    """
    # External auditor session: no organisation, by definition.
    if user.auth_method == "auditor_link":
        return []

    # Static API key: all orgs in single-tenant mode only (security: prevents IDOR in multi-tenant/prod)
    if user.auth_method == "api_key":
        if is_single_tenant_active():
            result = await db.execute(select(Organization.id))
            return [row[0] for row in result.fetchall()]
        else:
            logger.warning("Static API key cannot enumerate organizations in non-dev environment")
            return []

    # User API key — scoped to a single organisation
    if user.auth_method == "user_api_key":
        api_key_org_id = getattr(user, '_api_key_org_id', None)
        if api_key_org_id:
            return [api_key_org_id]
        return []

    # User must have a database ID
    if not user.db_id:
        return []

    user_uuid = UUID(user.db_id)
    org_ids = set()

    # Path 1: Direct memberships
    member_result = await db.execute(
        select(OrganizationMember.organization_id).where(
            OrganizationMember.user_id == user_uuid
        )
    )
    for row in member_result.fetchall():
        org_ids.add(row[0])

    # Path 2: Active consultant relationships
    consultant_result = await db.execute(
        select(ConsultantClientRelationship.organization_id)
        .join(ConsultantProfile, ConsultantClientRelationship.consultant_id == ConsultantProfile.id)
        .where(
            (ConsultantProfile.user_id == user_uuid) &
            (ConsultantClientRelationship.status == "active")
        )
    )
    for row in consultant_result.fetchall():
        org_ids.add(row[0])

    return list(org_ids)


# =============================================================================
# Assignability
# =============================================================================

async def is_user_in_org(user_id: UUID, org_id: UUID, db: AsyncSession) -> bool:
    """True when ``user_id`` may be given work inside ``org_id``.

    "May be given work" is deliberately the same reachability rule as
    :func:`get_accessible_org_ids` read from the other end: a direct
    ``OrganizationMember`` row, or an active consultant relationship. Consultants
    are included because they can legitimately own remediation for a client org
    even though ``GET /organizations/{id}/members`` does not list them — a guard
    narrower than the access rule would lock a consultant out of their own work.
    """
    member = await db.execute(
        select(OrganizationMember.id).where(
            OrganizationMember.user_id == user_id,
            OrganizationMember.organization_id == org_id,
        ).limit(1)
    )
    if member.scalar_one_or_none() is not None:
        return True

    consultant = await db.execute(
        select(ConsultantClientRelationship.id)
        .join(ConsultantProfile, ConsultantClientRelationship.consultant_id == ConsultantProfile.id)
        .where(
            ConsultantProfile.user_id == user_id,
            ConsultantClientRelationship.organization_id == org_id,
            ConsultantClientRelationship.status == "active",
        )
        .limit(1)
    )
    return consultant.scalar_one_or_none() is not None


async def assert_user_in_org(user_id: UUID, org_id: UUID, db: AsyncSession) -> None:
    """Raise 404 unless ``user_id`` may be given work inside ``org_id``.

    Every endpoint that accepts a user id from the caller and stores it on an
    org-scoped row must call this. Without it, an editor can assign work to an
    arbitrary user UUID from another tenant, and that user then receives
    notifications and work-queue rows naming this org's evidence IDs — a
    cross-tenant leak driven entirely by request body.

    **404, not 403, and the same message either way.** A distinct "user exists
    but is not a member" response would turn this endpoint into an oracle for
    enumerating accounts across the whole platform. The caller cannot tell
    whether the id is unknown or simply not theirs, which is the point.
    """
    if not await is_user_in_org(user_id, org_id, db):
        raise HTTPException(
            status_code=404,
            detail="Assigned user not found in this organisation",
        )


# =============================================================================
# Organization-scoped dependency factories
# =============================================================================

def require_org_role(min_role: Literal["viewer", "editor", "admin"] = "viewer"):
    """
    Factory function that creates a dependency requiring organization membership.

    Usage in endpoint:
        @router.get("/organizations/{org_id}/data")
        async def get_data(
            org_id: UUID,
            membership: OrgMembership = Depends(require_org_role("viewer")),
            db: AsyncSession = Depends(get_db)
        ):
            # membership.user, membership.organization_id, membership.role available
            ...

    Args:
        min_role: Minimum required role ("viewer", "editor", or "admin")

    Returns:
        A FastAPI dependency function
    """
    async def dependency(
        request: Request,
        org_id: UUID,
        credentials: HTTPAuthorizationCredentials = Security(security),
        db: AsyncSession = Depends(get_db)
    ) -> OrgMembership:
        user = await require_auth(request, credentials, db)
        return await verify_org_membership(org_id, user, db, min_role)

    return dependency


# Pre-built dependencies for common use cases
require_org_viewer = require_org_role("viewer")
require_org_editor = require_org_role("editor")
require_org_admin = require_org_role("admin")


async def require_org_admin_or_platform_admin(
    request: Request,
    org_id: UUID,
    credentials: HTTPAuthorizationCredentials = Security(security),
    db: AsyncSession = Depends(get_db),
) -> OrgMembership:
    """Org admin (member or consultant) OR platform admin, for the org-level
    catalog reconciliation routes (plan §4.5).

    Membership is checked first, exactly as ``require_org_role("admin")``
    would. On a 403 only, a platform administrator with a REAL user identity
    (Google session or user API key with the DB ``is_platform_admin`` flag)
    is granted admin-level access to the org — this is what lets the platform
    console operate tenant-by-tenant. The static API key never takes the
    platform-admin fallback: it is auto-granted platform admin for CI
    convenience, and letting it through here would reopen the multi-tenant
    IDOR that ``verify_org_membership`` explicitly closes.
    """
    user = await require_auth(request, credentials, db)
    try:
        return await verify_org_membership(org_id, user, db, "admin")
    except HTTPException as exc:
        if exc.status_code != status.HTTP_403_FORBIDDEN:
            raise
        if user.auth_method != "api_key" and user.db_id:
            pa_check = await db.execute(
                select(DBUser).where(
                    (DBUser.id == UUID(user.db_id)) &
                    (DBUser.is_platform_admin == True)  # noqa: E712
                )
            )
            if pa_check.scalar_one_or_none() is not None:
                org_check = await db.execute(
                    select(Organization).where(Organization.id == org_id)
                )
                if org_check.scalar_one_or_none() is None:
                    raise HTTPException(
                        status_code=status.HTTP_404_NOT_FOUND,
                        detail="Organization not found",
                    )
                logger.info(
                    f"Org admin access granted via platform admin for "
                    f"{_mask_email(user.email)} on org {org_id}"
                )
                return OrgMembership(
                    user=user, organization_id=org_id, role="admin", is_consultant=False
                )
        raise
