# SPDX-License-Identifier: AGPL-3.0-only
"""
Email Service - Send email notifications using Resend API.

This service handles sending email notifications for:
- Task assignments
- Task due reminders
- Task overdue alerts
- @mentions in comments
"""
import html
import os
import logging
from typing import List, Optional
from datetime import date

from services.secrets import get_secret, is_placeholder

logger = logging.getLogger(__name__)


def _mask_email(email: Optional[str]) -> str:
    """Mask a recipient email for logging (``j***@example.com``).

    Removes clear-text PII from logs (CodeQL ``py/clear-text-logging-sensitive-data``)
    while keeping enough signal for delivery debugging. Mirrors ``auth._mask_email`` —
    intentionally duplicated to avoid importing the auth module (and its import-time
    side effects) here; consolidate into a shared util when one exists.
    """
    if not email or "@" not in email:
        return "<unknown>"
    local, _, domain = email.partition("@")
    if not local:
        return f"***@{domain}"
    return f"{local[0]}***@{domain}"


# Resend configuration
RESEND_FROM_EMAIL = os.getenv("RESEND_FROM_EMAIL", "notifications@odin-scf.app")
APP_URL = os.getenv("APP_URL", "http://localhost:5173")

try:
    import resend
    _RESEND_INSTALLED = True
except ImportError:  # pragma: no cover - the package is in requirements.txt
    _RESEND_INSTALLED = False
    logger.error("❌ Resend package not installed. Run: pip install resend")


def resend_enabled() -> bool:
    """True when a usable Resend key is configured *right now*.

    This replaces the old `RESEND_ENABLED` module constant. That constant was
    computed at import, so an operator who added a key had to restart the API
    and every worker before a single email would send. Resolving per call also
    means the key can arrive from the database tier at runtime.

    Setting `resend.api_key` here, immediately before every send path, is what
    makes a rotated key take effect: the library holds it in module state.
    """
    if not _RESEND_INSTALLED:
        return False
    key = get_secret("RESEND_API_KEY")
    if not key or is_placeholder(key):
        return False
    resend.api_key = key
    return True


# Log email service configuration on startup
print("=" * 60)
print("📧 EMAIL SERVICE CONFIGURATION")
print("=" * 60)
print(f"   RESEND_API_KEY: {'SET' if get_secret('RESEND_API_KEY') else 'NOT SET'}")
print(f"   RESEND_FROM_EMAIL: {RESEND_FROM_EMAIL}")
print(f"   APP_URL: {APP_URL}")
print(f"   RESEND_ENABLED: {resend_enabled()}")
print("=" * 60)


async def send_assignment_notification_email(
    to_email: str,
    to_name: str,
    assignable_type: str,
    assignable_id: str,
    assigned_by_name: str
):
    """Send email when user is assigned to a control or evidence."""
    if not resend_enabled():
        logger.debug("Email notifications disabled - skipping assignment email")
        return None

    try:
        subject = f"You've been assigned to a {assignable_type}"

        html = f"""
        <html>
        <body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #1976d2;">New Assignment</h2>
            <p>Hi {to_name},</p>
            <p><strong>{assigned_by_name}</strong> has assigned you to a {assignable_type} in CG SCF.</p>
            <p style="margin: 20px 0;">
                <a href="{APP_URL}"
                   style="background-color: #1976d2; color: white; padding: 12px 24px;
                          text-decoration: none; border-radius: 4px; display: inline-block;">
                    View in CG SCF
                </a>
            </p>
            <p style="color: #666; font-size: 14px;">
                This is an automated notification from CG SCF Explorer.
            </p>
        </body>
        </html>
        """

        params = {
            "from": RESEND_FROM_EMAIL,
            "to": [to_email],
            "subject": subject,
            "html": html,
            "tags": [
                {"name": "type", "value": "assignment"},
                {"name": "assignable_type", "value": assignable_type}
            ]
        }

        email = resend.Emails.send(params)
        logger.info(f"✅ Assignment email sent to {_mask_email(to_email)}: {email['id']}")
        return email['id']

    except Exception as e:
        logger.error(f"❌ Failed to send assignment email: {e}")
        return None


async def send_task_due_notification_email(
    to_email: str,
    to_name: str,
    evidence_id: str,
    due_date: date,
    days_until_due: int
):
    """Send email when evidence collection task is due soon."""
    if not resend_enabled():
        logger.debug("Email notifications disabled - skipping task due email")
        return None

    try:
        if days_until_due == 0:
            subject = f"Evidence Collection Due Today: {evidence_id}"
            urgency = "today"
        elif days_until_due == 1:
            subject = f"Evidence Collection Due Tomorrow: {evidence_id}"
            urgency = "tomorrow"
        else:
            subject = f"Evidence Collection Due in {days_until_due} Days: {evidence_id}"
            urgency = f"in {days_until_due} days"

        html = f"""
        <html>
        <body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #f57c00;">Evidence Collection Reminder</h2>
            <p>Hi {to_name},</p>
            <p>This is a reminder that evidence collection is due <strong>{urgency}</strong>:</p>
            <div style="background-color: #fff3e0; padding: 15px; border-radius: 4px; margin: 20px 0;">
                <p style="margin: 0; font-size: 16px;"><strong>Evidence ID:</strong> {evidence_id}</p>
                <p style="margin: 5px 0 0 0; font-size: 14px; color: #666;">
                    <strong>Due Date:</strong> {due_date.strftime('%B %d, %Y')}
                </p>
            </div>
            <p style="margin: 20px 0;">
                <a href="{APP_URL}"
                   style="background-color: #f57c00; color: white; padding: 12px 24px;
                          text-decoration: none; border-radius: 4px; display: inline-block;">
                    View Task Details
                </a>
            </p>
            <p style="color: #666; font-size: 14px;">
                This is an automated reminder from CG SCF Explorer.
            </p>
        </body>
        </html>
        """

        params = {
            "from": RESEND_FROM_EMAIL,
            "to": [to_email],
            "subject": subject,
            "html": html,
            "tags": [
                {"name": "type", "value": "task_due"},
                {"name": "evidence_id", "value": evidence_id}
            ]
        }

        email = resend.Emails.send(params)
        logger.info(f"✅ Task due email sent to {_mask_email(to_email)}: {email['id']}")
        return email['id']

    except Exception as e:
        logger.error(f"❌ Failed to send task due email: {e}")
        return None


async def send_task_overdue_notification_email(
    to_email: str,
    to_name: str,
    evidence_id: str,
    due_date: date,
    days_overdue: int
):
    """Send email when evidence collection task is overdue."""
    if not resend_enabled():
        logger.debug("Email notifications disabled - skipping overdue email")
        return None

    try:
        subject = f"⚠️ OVERDUE: Evidence Collection {evidence_id}"

        html = f"""
        <html>
        <body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #d32f2f;">⚠️ Overdue Evidence Collection</h2>
            <p>Hi {to_name},</p>
            <p>The following evidence collection task is <strong style="color: #d32f2f;">overdue by {days_overdue} day(s)</strong>:</p>
            <div style="background-color: #ffebee; padding: 15px; border-radius: 4px; margin: 20px 0; border-left: 4px solid #d32f2f;">
                <p style="margin: 0; font-size: 16px;"><strong>Evidence ID:</strong> {evidence_id}</p>
                <p style="margin: 5px 0 0 0; font-size: 14px; color: #666;">
                    <strong>Was Due:</strong> {due_date.strftime('%B %d, %Y')}
                </p>
                <p style="margin: 5px 0 0 0; font-size: 14px; color: #d32f2f;">
                    <strong>Overdue:</strong> {days_overdue} day(s)
                </p>
            </div>
            <p>Please complete this task as soon as possible to maintain compliance.</p>
            <p style="margin: 20px 0;">
                <a href="{APP_URL}"
                   style="background-color: #d32f2f; color: white; padding: 12px 24px;
                          text-decoration: none; border-radius: 4px; display: inline-block;">
                    Complete Task Now
                </a>
            </p>
            <p style="color: #666; font-size: 14px;">
                This is an automated alert from CG SCF Explorer.
            </p>
        </body>
        </html>
        """

        params = {
            "from": RESEND_FROM_EMAIL,
            "to": [to_email],
            "subject": subject,
            "html": html,
            "tags": [
                {"name": "type", "value": "task_overdue"},
                {"name": "evidence_id", "value": evidence_id},
                {"name": "days_overdue", "value": str(days_overdue)}
            ]
        }

        email = resend.Emails.send(params)
        logger.info(f"✅ Overdue email sent to {_mask_email(to_email)}: {email['id']}")
        return email['id']

    except Exception as e:
        logger.error(f"❌ Failed to send overdue email: {e}")
        return None


async def send_mention_notification_email(
    to_email: str,
    to_name: str,
    commenter_name: str,
    commentable_type: str,
    comment_preview: str
):
    """Send email when user is @mentioned in a comment."""
    if not resend_enabled():
        logger.debug("Email notifications disabled - skipping mention email")
        return None

    try:
        subject = f"{commenter_name} mentioned you in a comment"

        # Truncate comment preview
        preview = comment_preview[:200] + "..." if len(comment_preview) > 200 else comment_preview

        html = f"""
        <html>
        <body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #1976d2;">You Were Mentioned</h2>
            <p>Hi {to_name},</p>
            <p><strong>{commenter_name}</strong> mentioned you in a comment on a {commentable_type}:</p>
            <div style="background-color: #f5f5f5; padding: 15px; border-radius: 4px; margin: 20px 0;
                        border-left: 4px solid #1976d2; font-style: italic;">
                "{preview}"
            </div>
            <p style="margin: 20px 0;">
                <a href="{APP_URL}"
                   style="background-color: #1976d2; color: white; padding: 12px 24px;
                          text-decoration: none; border-radius: 4px; display: inline-block;">
                    View Comment
                </a>
            </p>
            <p style="color: #666; font-size: 14px;">
                This is an automated notification from CG SCF Explorer.
            </p>
        </body>
        </html>
        """

        params = {
            "from": RESEND_FROM_EMAIL,
            "to": [to_email],
            "subject": subject,
            "html": html,
            "tags": [
                {"name": "type", "value": "mention"},
                {"name": "commentable_type", "value": commentable_type}
            ]
        }

        email = resend.Emails.send(params)
        logger.info(f"✅ Mention email sent to {_mask_email(to_email)}: {email['id']}")
        return email['id']

    except Exception as e:
        logger.error(f"❌ Failed to send mention email: {e}")
        return None


def send_event_notification_email_sync(
    to_email: str,
    to_name: str,
    subject: str,
    body_line: str,
    event_type: str,
    detail_lines: Optional[List[str]] = None,
    link_query: Optional[str] = None,
    link_label: str = "View in CG SCF",
):
    """Send a generic event notification email (rejections, reviews, queries).

    Sync variant for Celery task contexts where awaiting is not possible.

    ``detail_lines`` are extra escaped paragraphs under ``body_line``.
    ``link_query`` (e.g. ``?tab=evidence&view=workspace&item=E-AST-18``) makes
    the button open that screen instead of the app's front page.
    """
    if not resend_enabled():
        logger.debug(f"Email notifications disabled - skipping {event_type} email")
        return None

    try:
        email_html = f"""
        <html>
        <body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #1976d2;">{html.escape(subject)}</h2>
            <p>Hi {html.escape(to_name)},</p>
            <p>{html.escape(body_line)}</p>
            {"".join(f"<p>{html.escape(line)}</p>" for line in (detail_lines or []))}
            <p style="margin: 20px 0;">
                <a href="{html.escape((APP_URL.rstrip('/') + '/' + link_query) if link_query else APP_URL, quote=True)}"
                   style="background-color: #1976d2; color: white; padding: 12px 24px;
                          text-decoration: none; border-radius: 4px; display: inline-block;">
                    {html.escape(link_label)}
                </a>
            </p>
            <p style="color: #666; font-size: 14px;">
                This is an automated notification from CG SCF Explorer.
            </p>
        </body>
        </html>
        """

        params = {
            "from": RESEND_FROM_EMAIL,
            "to": [to_email],
            "subject": subject,
            "html": email_html,
            "tags": [
                {"name": "type", "value": event_type}
            ]
        }

        email = resend.Emails.send(params)
        logger.info(f"✅ {event_type} email sent to {_mask_email(to_email)}: {email['id']}")
        return email['id']

    except Exception as e:
        logger.error(f"❌ Failed to send {event_type} email: {e}")
        return None


async def send_event_notification_email(
    to_email: str,
    to_name: str,
    subject: str,
    body_line: str,
    event_type: str
):
    """Send a generic event notification email (rejections, reviews, queries)."""
    return send_event_notification_email_sync(
        to_email, to_name, subject, body_line, event_type
    )


async def send_daily_digest_email(
    to_email: str,
    to_name: str,
    notifications: List[dict]
):
    """Send daily digest of notifications."""
    if not resend_enabled():
        logger.debug("Email notifications disabled - skipping digest email")
        return None

    try:
        subject = f"Daily Digest - {len(notifications)} Notifications"

        # Build notification list HTML
        notification_items = ""
        for notif in notifications:
            notification_items += f"""
            <li style="margin-bottom: 15px; padding-bottom: 15px; border-bottom: 1px solid #eee;">
                <strong style="color: #1976d2;">{notif.get('type', 'Notification').replace('_', ' ').title()}</strong><br/>
                <span style="color: #333;">{notif.get('message', 'No message')}</span><br/>
                <span style="color: #999; font-size: 12px;">
                    {notif.get('created_at', 'Unknown time')}
                </span>
            </li>
            """

        html = f"""
        <html>
        <body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #1976d2;">Your Daily Digest</h2>
            <p>Hi {to_name},</p>
            <p>Here's a summary of your notifications from today:</p>
            <ul style="list-style: none; padding: 0;">
                {notification_items}
            </ul>
            <p style="margin: 20px 0;">
                <a href="{APP_URL}"
                   style="background-color: #1976d2; color: white; padding: 12px 24px;
                          text-decoration: none; border-radius: 4px; display: inline-block;">
                    View All in CG SCF
                </a>
            </p>
            <p style="color: #666; font-size: 14px;">
                You're receiving this because you have daily digest notifications enabled.<br/>
                Update your preferences in CG SCF settings.
            </p>
        </body>
        </html>
        """

        params = {
            "from": RESEND_FROM_EMAIL,
            "to": [to_email],
            "subject": subject,
            "html": html,
            "tags": [
                {"name": "type", "value": "daily_digest"},
                {"name": "notification_count", "value": str(len(notifications))}
            ]
        }

        email = resend.Emails.send(params)
        logger.info(f"✅ Daily digest sent to {_mask_email(to_email)}: {email['id']}")
        return email['id']

    except Exception as e:
        logger.error(f"❌ Failed to send daily digest: {e}")
        return None


async def send_batch_emails(emails: List[dict]):
    """Send multiple emails in a single batch (up to 100)."""
    if not resend_enabled():
        logger.debug("Email notifications disabled - skipping batch emails")
        return None

    try:
        result = resend.Batch.send(emails)

        if "data" in result:
            logger.info(f"✅ Batch sent: {len(result['data'])} emails")

        if "errors" in result and result["errors"]:
            for error in result["errors"]:
                logger.error(f"❌ Email {error['index']} failed: {error['message']}")

        return result

    except Exception as e:
        logger.error(f"❌ Failed to send batch emails: {e}")
        return None


async def send_invitation_email(
    to_email: str,
    organization_name: str,
    inviter_name: str,
    invite_token: str,
    custom_message: Optional[str] = None,
    invite_type: str = "consultant",
    temporary_password: Optional[str] = None,
):
    """
    Send an invitation email to join the organization.

    Args:
        to_email: Email address to send invitation to
        organization_name: Name of the organization inviting the user
        inviter_name: Name of the person sending the invitation
        invite_token: The secure token for accepting the invitation
        custom_message: Optional custom message from the inviter
        invite_type: Which invitation flow the accept link should open
        temporary_password: One-time password for an account the platform just
            provisioned in the bundled identity provider. None on the external-IdP
            path, where the provider owns the credential. NEVER logged.

    Returns:
        Email ID if successful, None if email service is disabled or failed
    """
    logger.info(f"📧 INVITATION EMAIL REQUEST")
    logger.info(f"   To: {_mask_email(to_email)}")
    logger.info(f"   Organization: {organization_name}")
    logger.info(f"   Invited by: {inviter_name}")
    logger.info(f"   Invite token: {invite_token[:8]}...")
    logger.info(f"   Custom message: {'Yes' if custom_message else 'No'}")
    # Presence only. The password itself must never reach a log line.
    logger.info(f"   Temporary password included: {'Yes' if temporary_password else 'No'}")
    logger.info(f"   RESEND_ENABLED: {resend_enabled()}")
    logger.info(f"   RESEND_API_KEY set: {'Yes' if get_secret('RESEND_API_KEY') else 'No'}")
    logger.info(f"   RESEND_FROM_EMAIL: {RESEND_FROM_EMAIL}")
    logger.info(f"   APP_URL: {APP_URL}")

    if not resend_enabled():
        logger.warning(f"⚠️  EMAIL SERVICE DISABLED - Invitation to {_mask_email(to_email)} will NOT be sent")
        logger.warning(f"   To enable: Set RESEND_API_KEY environment variable")
        return None

    try:
        subject = f"You're invited to join {html.escape(organization_name)} on CG SCF"

        # Build custom message section if provided (TD-09: sanitise user input)
        custom_section = ""
        if custom_message:
            safe_message = html.escape(custom_message)
            safe_inviter = html.escape(inviter_name)
            custom_section = f"""
            <div style="background-color: #f8f9fa; padding: 16px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #1976d2;">
                <p style="margin: 0; font-style: italic; color: #555;">"{safe_message}"</p>
                <p style="margin: 8px 0 0 0; font-size: 13px; color: #888;">— {safe_inviter}</p>
            </div>
            """

        # Sanitise all user-provided values for HTML context
        safe_inviter_name = html.escape(inviter_name)
        safe_org_name = html.escape(organization_name)

        # Two sign-in paths, and the invitee cannot tell which one applies from
        # the outside. With the bundled Keycloak the platform has just created
        # the account and owns the first credential; with an external IdP the
        # provider owns the identity and there is nothing for us to hand over.
        if temporary_password:
            sign_in_line = (
                "An account has been created for you. Use the temporary password "
                "below the first time you sign in."
            )
            credentials_section = f"""
            <div style="background-color: #fff8e1; padding: 16px; border-radius: 8px; margin: 24px 0; border-left: 4px solid #f5a623;">
                <p style="margin: 0 0 8px 0; font-size: 14px; color: #555;">Your temporary password:</p>
                <p style="margin: 0 0 8px 0;">
                    <code style="font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 16px; background-color: #ffffff; padding: 8px 12px; border-radius: 6px; border: 1px solid #e5e7eb; display: inline-block;">{html.escape(temporary_password)}</code>
                </p>
                <p style="margin: 0; font-size: 13px; color: #666;">You will be asked to set a new one at first sign-in.</p>
            </div>
            """
        else:
            sign_in_line = (
                "Sign in with your organisation's identity provider, or the account "
                "you already use for this platform."
            )
            credentials_section = ""

        html_body = f"""
        <html>
        <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; color: #333;">
            <div style="text-align: center; margin-bottom: 30px;">
                <h1 style="color: #1976d2; margin: 0; font-size: 24px;">Welcome to SCF Controls Platform</h1>
            </div>

            <p style="font-size: 16px; line-height: 1.6;">Hi there,</p>

            <p style="font-size: 16px; line-height: 1.6;">
                <strong>{safe_inviter_name}</strong> has invited you to join <strong>{safe_org_name}</strong>
                on SCF Controls Platform — a platform for managing your organisation's Secure Controls Framework.
            </p>

            {custom_section}

            <p style="font-size: 16px; line-height: 1.6;">
                Click the button below to view and accept your invitation.
                {sign_in_line}
            </p>

            {credentials_section}

            <div style="text-align: center; margin: 32px 0;">
                <a href="{APP_URL}/?invite={invite_token}&invite_type={invite_type}"
                   style="display: inline-block; background-color: #1976d2; color: white; padding: 14px 32px;
                          text-decoration: none; border-radius: 8px; font-weight: 500; font-size: 16px;">
                    Accept Invitation
                </a>
            </div>

            <p style="font-size: 14px; color: #666; line-height: 1.6;">
                Or copy this link into your browser:
                <br>
                <a href="{APP_URL}/?invite={invite_token}&invite_type={invite_type}" style="color: #1976d2;">{APP_URL}/?invite={invite_token}&invite_type={invite_type}</a>
            </p>

            <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 30px 0;">

            <p style="font-size: 13px; color: #888; line-height: 1.5;">
                This invitation was sent by {safe_inviter_name} from {safe_org_name}.
                If you weren't expecting this email, you can safely ignore it.
            </p>
        </body>
        </html>
        """

        # Sanitize organization name for tags (only ASCII letters, numbers, underscores, dashes)
        import re
        sanitized_org_name = re.sub(r'[^a-zA-Z0-9_-]', '_', organization_name)[:50]

        params = {
            "from": RESEND_FROM_EMAIL,
            "to": [to_email],
            "subject": subject,
            "html": html_body,
            "tags": [
                {"name": "type", "value": "invitation"},
                {"name": "organization", "value": sanitized_org_name}
            ]
        }

        logger.info(f"📤 Sending invitation email via Resend API...")
        logger.info(f"   From: {RESEND_FROM_EMAIL}")
        logger.info(f"   To: {_mask_email(to_email)}")
        logger.info(f"   Subject: {subject}")

        email = resend.Emails.send(params)

        logger.info(f"✅ INVITATION EMAIL SENT SUCCESSFULLY!")
        logger.info(f"   Email ID: {email.get('id', 'unknown')}")
        logger.info(f"   Recipient: {_mask_email(to_email)}")
        return email['id']

    except Exception as e:
        logger.error(f"❌ FAILED TO SEND INVITATION EMAIL")
        logger.error(f"   Recipient: {_mask_email(to_email)}")
        logger.error(f"   Error type: {type(e).__name__}")
        logger.error(f"   Error message: {str(e)}")
        import traceback
        logger.error(f"   Traceback: {traceback.format_exc()}")
        return None


async def send_auditor_invitation_email(
    to_email: str,
    organization_name: str,
    inviter_name: str,
    custom_message: Optional[str] = None,
    temporary_password: Optional[str] = None,
    sign_in_link: Optional[str] = None,
    sign_in_link_valid_days: Optional[int] = None,
):
    """Tell an external auditor they can sign in to review engagements.

    No accept link: an external auditor is not joining the organisation, so
    there is nothing to accept. Signing in is enough -- the access an admin
    assigned turns on at first sign-in.

    ``sign_in_link`` is the one-time link from ``services.auditor_link``: when
    given, the button signs the auditor in directly, with no password and no
    visit to the organisation's sign-in provider. ``temporary_password`` and
    ``sign_in_link`` are never logged.
    """
    logger.info("📧 AUDITOR INVITATION EMAIL REQUEST to %s", _mask_email(to_email))
    if not resend_enabled():
        logger.warning("⚠️  EMAIL SERVICE DISABLED - auditor invitation to %s will NOT be sent",
                       _mask_email(to_email))
        return None

    try:
        safe_org = html.escape(organization_name)
        safe_inviter = html.escape(inviter_name)
        subject = f"{organization_name} has invited you to review an audit on CG SCF"
        custom_section = ""
        if custom_message:
            custom_section = f"""
            <div style="background-color: #f8f9fa; padding: 16px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #1976d2;">
                <p style="margin: 0; font-style: italic; color: #555;">"{html.escape(custom_message)}"</p>
                <p style="margin: 8px 0 0 0; font-size: 13px; color: #888;">— {safe_inviter}</p>
            </div>
            """
        if temporary_password:
            credentials = f"""
            <p style="font-size: 16px; line-height: 1.6;">An account has been created for you. Sign in with this email address and the temporary password below; you will be asked to set your own.</p>
            <p><code style="font-family: ui-monospace, Menlo, monospace; font-size: 16px; padding: 8px 12px; border: 1px solid #e5e7eb; border-radius: 6px;">{html.escape(temporary_password)}</code></p>
            """
        elif sign_in_link:
            lifetime = (
                f"for {sign_in_link_valid_days} days" if sign_in_link_valid_days and sign_in_link_valid_days > 1
                else "for a limited time"
            )
            credentials = f"""
            <p style="font-size: 16px; line-height: 1.6;">The button below signs you in. You do not need a password or an account. The link works once and {lifetime}.</p>
            <p style="font-size: 14px; line-height: 1.6; color: #555;">To sign in again later, open <a href="{APP_URL}/">{html.escape(APP_URL)}</a>, choose <strong>External auditor sign-in</strong> and enter this email address. A new link will be sent to you.</p>
            """
        else:
            credentials = """
            <p style="font-size: 16px; line-height: 1.6;">Sign in with the account you already use for this platform, or your organisation's identity provider.</p>
            """
        button_href = html.escape(sign_in_link, quote=True) if sign_in_link and not temporary_password else f"{APP_URL}/"
        html_body = f"""
        <html>
        <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; color: #333;">
            <h1 style="color: #1976d2; font-size: 22px;">You're invited to review an audit</h1>
            <p style="font-size: 16px; line-height: 1.6;">
                <strong>{safe_inviter}</strong> at <strong>{safe_org}</strong> has added you as an external auditor
                on SCF Controls Platform. You will see only the audit engagements they assign to you.
            </p>
            {custom_section}
            {credentials}
            <div style="text-align: center; margin: 32px 0;">
                <a href="{button_href}" style="display: inline-block; background-color: #1976d2; color: white; padding: 14px 32px; text-decoration: none; border-radius: 8px; font-weight: 500;">Sign in</a>
            </div>
            <p style="font-size: 13px; color: #888;">If you weren't expecting this email, you can ignore it.</p>
        </body>
        </html>
        """
        email = resend.Emails.send({
            "from": RESEND_FROM_EMAIL,
            "to": [to_email],
            "subject": subject,
            "html": html_body,
            "tags": [{"name": "type", "value": "auditor_invitation"}],
        })
        logger.info("✅ Auditor invitation email sent to %s", _mask_email(to_email))
        return email.get("id")
    except Exception as e:
        logger.error("❌ Auditor invitation email to %s failed: %s", _mask_email(to_email), type(e).__name__)
        return None


async def send_auditor_sign_in_link_email(
    to_email: str,
    sign_in_link: str,
    valid_minutes: int,
    organization_name: Optional[str] = None,
):
    """Email an external auditor a fresh one-time sign-in link.

    Sent when the auditor asks for one from the sign-in page, or when an admin
    sends one from the auditor list (``organization_name`` is then given).
    Returns the provider's message id, or ``None`` when nothing was sent. The
    link is never logged.
    """
    logger.info("📧 AUDITOR SIGN-IN LINK EMAIL REQUEST to %s", _mask_email(to_email))
    if not resend_enabled():
        logger.warning("⚠️  EMAIL SERVICE DISABLED - auditor sign-in link to %s will NOT be sent",
                       _mask_email(to_email))
        return None

    try:
        if valid_minutes >= 2880:
            lifetime = f"{valid_minutes // 1440} days"
        elif valid_minutes >= 120:
            lifetime = f"{valid_minutes // 60} hours"
        else:
            lifetime = f"{valid_minutes} minutes"
        sender = (
            f"<strong>{html.escape(organization_name)}</strong> has sent you a new sign-in link"
            if organization_name else "Here is the sign-in link you asked for"
        )
        html_body = f"""
        <html>
        <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; color: #333;">
            <h1 style="color: #1976d2; font-size: 22px;">Your sign-in link</h1>
            <p style="font-size: 16px; line-height: 1.6;">
                {sender} for SCF Controls Platform. The button below signs you in as an external auditor.
                It works once and for {lifetime}.
            </p>
            <div style="text-align: center; margin: 32px 0;">
                <a href="{html.escape(sign_in_link, quote=True)}" style="display: inline-block; background-color: #1976d2; color: white; padding: 14px 32px; text-decoration: none; border-radius: 8px; font-weight: 500;">Sign in</a>
            </div>
            <p style="font-size: 13px; color: #888;">If you did not ask for this, you can ignore it. Nobody can sign in without opening this email.</p>
        </body>
        </html>
        """
        email = resend.Emails.send({
            "from": RESEND_FROM_EMAIL,
            "to": [to_email],
            "subject": "Your sign-in link for SCF Controls Platform",
            "html": html_body,
            "tags": [{"name": "type", "value": "auditor_sign_in_link"}],
        })
        logger.info("✅ Auditor sign-in link email sent to %s", _mask_email(to_email))
        return email.get("id")
    except Exception as e:
        logger.error("❌ Auditor sign-in link email to %s failed: %s", _mask_email(to_email), type(e).__name__)
        return None


# Test function
async def test_email_service():
    """Test the email service configuration."""
    if not resend_enabled():
        print("❌ Email service not configured")
        print("   Set RESEND_API_KEY environment variable")
        return False

    try:
        # Send test email
        params = {
            "from": RESEND_FROM_EMAIL,
            "to": ["test@example.com"],  # Change to your email for testing
            "subject": "CG SCF - Email Service Test",
            "html": "<h1>Email service is working!</h1><p>This is a test email from CG SCF.</p>"
        }

        email = resend.Emails.send(params)
        print(f"✅ Test email sent successfully: {email['id']}")
        return True

    except Exception as e:
        print(f"❌ Test email failed: {e}")
        return False


if __name__ == "__main__":
    """Test the email service"""
    import asyncio
    asyncio.run(test_email_service())
