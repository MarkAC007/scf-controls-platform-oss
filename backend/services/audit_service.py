# SPDX-License-Identifier: AGPL-3.0-only
"""
Audit Service - Create immutable audit log entries for SOC 2 Type II compliance.

This service provides helper functions to record field-level change history
for any auditable entity (scoped controls, evidence tracking, vendors, etc.).

Key design decisions:
- Records are added to the session but NOT committed - callers control
  transaction boundaries so audit entries live in the same transaction
  as the change they describe.
- Values are JSON-serialised for consistent storage regardless of type.
- Tracked-field sets allow callers to limit noise by auditing only the
  fields that matter for compliance.
"""
from sqlalchemy.ext.asyncio import AsyncSession
from uuid import UUID
from typing import Iterable, Optional
import hashlib
import json
import logging
import re

from fastapi import Request

from models import AuditLog

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Tracked field sets
# ---------------------------------------------------------------------------

SCOPED_CONTROL_TRACKED_FIELDS: set = {
    'selected',
    'selection_reason',
    'out_of_scope_justification',
    'scope_override',
    'scope_override_reason',
    'scope_override_set_at',
    'scope_override_set_by',
    # PIG R2: who approved an MCR exclusion, and the per-control basis override.
    'scope_override_approved_by',
    'basis_override',
    'basis_override_reason',
    # PIG R5: per-control target maturity override.
    'target_maturity_override',
    'target_maturity_reason',
    # PIG R6: materiality override. The control's procedure link was retired
    # for links on evidence (evidence_document_links); old audit rows that
    # name procedure_document_id still render through the webclient label.
    'material_override',
    'material_reason',
    # PIG R10: the control's last validation.
    'last_validated_at',
    'last_validated_by',
    'last_validation_note',
    'implementation_status',
    'priority',
    'owner',
    'assigned_to',
    'maturity_level',
    'target_date',
    'completion_date',
    'implementation_notes',
}

#: Obligation basis of a framework selection (PIG R2).
FRAMEWORK_SELECTION_TRACKED_FIELDS: set = {
    'basis',
    'obligation_type',
    'obligation_source',
}

EVIDENCE_TRACKING_TRACKED_FIELDS: set = {
    'is_tracked',
    'method_of_collection',
    'collecting_system',
    'owner',
    # Reassignment is a governance event — who is accountable for a piece of
    # evidence is exactly the sort of change an auditor asks you to evidence
    # (#781). Free-text `owner` was already tracked; the FK columns that
    # actually drive task assignment were not.
    'assigned_user_id',
    'owner_user_id',
    'frequency',
    'comments',
}

EVIDENCE_FILE_TRACKED_FIELDS: set = {
    'filename',
    's3_key',
    'content_type',
    'file_size_bytes',
    'evidence_id',
    'sha256_hash',
    'classification',
    'is_deleted',
    # Preparer assertions (#786, #802). Tracked because they are the fields an
    # auditor is most likely to ask about after the fact — "was the period
    # always 1 Jan to 31 Mar, or did someone widen it when the sample came up
    # short?" is exactly the question an audit trail exists to answer.
    'effective_period_start',
    'effective_period_end',
    'population_size',
    'population_source',
    'sample_size',
    'sample_method',
    'sample_basis',
    'ipe_source_system',
    'ipe_query_or_filter',
    'ipe_extracted_by_user_id',
    'ipe_extracted_at',
    'ipe_completeness_check',
}

# A person's review of one evidence file (#1485). Its own set: the set above is
# also logged in full on upload and delete, where no review has happened.
EVIDENCE_FILE_REVIEW_TRACKED_FIELDS: set = {
    'review_status',
    'reviewed_by_user_id',
    'reviewed_at',
    'review_notes',
}

# Per-window review fields (M4 PR 2, #574 — ISC-15).
WINDOW_ASSESSMENT_TRACKED_FIELDS: set = {
    'review_status',
    'reviewed_by_user_id',
    'reviewed_at',
    'review_notes',
}

# The organisation's risk thresholds, appetite and vendor limits (#1488).
RISK_PROFILE_TRACKED_FIELDS: set = {
    'low_max',
    'medium_max',
    'high_max',
    'acceptable_risk_level',
    'auto_escalate_above',
    'required_vendor_certifications',
    'preferred_vendor_certifications',
    'vendor_auto_approve_max',
    'vendor_auto_reject_min',
}

WEBHOOK_ENDPOINT_TRACKED_FIELDS: set = {
    'name',
    'description',
    'is_active',
    'allowed_evidence_ids',
}

VENDOR_TRACKED_FIELDS: set = {
    'name',
    'website',
    'description',
    'criticality',
    'status',
    # PIG R4: data location and the contractual split of responsibility.
    'data_location',
    'flow_down_requirements',
    'shared_responsibility_note',
    # #1321: who published the vendor on the trust portal, and when.
    'is_subprocessor',
    'subprocessor_purpose',
    'subprocessor_location',
}

# #1484: what an assessment sets on the vendor. Deleting a sample that set them
# clears them, and that is logged against the vendor.
VENDOR_RATING_FIELDS: set = {
    'risk_score',
    'risk_level',
    'risk_score_source',
    'risk_scored_at',
    'next_review_date',
}

# #1484: every field the assessment edit route accepts, plus the supplier and
# the outcome, so a deletion records whose assessment it was and what it said.
VENDOR_ASSESSMENT_TRACKED_FIELDS: set = {
    'vendor_id',
    'assessment_type',
    'assessment_date',
    'status',
    'rag_status',
    'recommendation',
    'confidentiality_score',
    'integrity_score',
    'availability_score',
    'breach_score',
    'certification_score',
    'cve_score',
    'regulatory_score',
    'data_handling_score',
    'likelihood',
    'impact',
    'final_risk_score',
    'risk_level',
    'risk_rating',
    'findings',
    'next_assessment_date',
    'assessor_user_id',
    'inherent_risk_score',
    'inherent_risk_level',
    'control_effectiveness_pct',
}

RISK_ASSESSMENT_TRACKED_FIELDS: set = {
    'likelihood',
    'impact',
    'residual_likelihood',
    'residual_impact',
    'treatment_status',
    'treatment_plan',
    'treatment_due_date',
    'owner_user_id',
    'next_review_date',
    'notes',
    'accepted_by',
    'accepted_at',
    'acceptance_rationale',
    'acceptance_expires_on',
}

CUSTOM_RISK_TRACKED_FIELDS: set = {
    'title',
    'description',
    'category_name',
    'category_color',
}

CUSTOM_RISK_CONTROL_MAPPING_TRACKED_FIELDS: set = {
    'risk_code',
    'scf_id',
    'document_id',
}

ORGANIZATION_TRACKED_FIELDS: set = {
    'name',
    'slug',
    'settings',
}

# Written against the organisation itself: the policy row has no id of its own.
ASSURANCE_POLICY_TRACKED_FIELDS: frozenset = frozenset({
    'require_evidence_attestation',
    'require_reviewer_independence',
})

ORG_MEMBER_TRACKED_FIELDS: set = {
    'role',
    # #822 phase 2. The endpoint diffs the membership against this set, so a
    # member_type change that is not listed here still writes an audit row --
    # one with an empty diff. Present here, the change is actually recorded.
    'member_type',
}

SYSTEM_TRACKED_FIELDS: set = {
    'name',
    'description',
    'system_type',
    'vendor',
    'vendor_id',
    'status',
    'owner_user_id',
    'catalog_template_id',
    # PIG R4: the boundary and recovery record.
    'in_scope',
    'criticality',
    'rto_hours',
    'rpo_hours',
    'data_classification',
    'hosting_location',
}

SYSTEM_CAPABILITY_TRACKED_FIELDS: set = {
    'evidence_type_name',
    'collection_interface',
    'maturity_level',
    'notes',
}

COMMENT_TRACKED_FIELDS: set = {
    'content',
    'is_edited',
    'is_deleted',
}

ASSIGNMENT_TRACKED_FIELDS: set = {
    'assignable_type',
    'assignable_id',
    'user_id',
    'role',
}

API_KEY_TRACKED_FIELDS: set = {
    'name',
    'description',
    'role',
    'is_active',
    'last_used_at',
    # NEVER include: key_hash, plaintext key value
}

TEAM_TRACKED_FIELDS: set = {
    'name',
    'description',
    'function_id',
    'function_ids',
    # Archiving is the only "delete" a team gets (#822), so the is_active flip
    # IS the deletion record. It has to be tracked or the audit trail cannot
    # answer when a team stopped being used.
    'is_active',
}

#: Saved Control Library canvas views. Name and settings are recorded only
#: while a view is shared (the audit log is readable by every member); the
#: settings are bounded on the way in (see ``api/library_canvas.py``).
LIBRARY_VIEW_TRACKED_FIELDS: frozenset = frozenset({'name', 'is_shared', 'config'})

TEAM_MEMBER_TRACKED_FIELDS: set = {
    'team_id',
    'user_id',
    # Who holds 'primary' on a team is an accountability fact, and a promotion
    # silently demotes the incumbent -- both sides of that swap are logged.
    'membership_role',
}

#: Which team is accountable for a control is the answer to "who owns access
#: management?" -- a question auditors ask directly (#822). Assigning, demoting
#: and unassigning are all governance events, and a promotion silently clears
#: the incumbent's flag, so both sides of that swap are logged.
#:
#: frozenset, not set: these are read on every write and shared across
#: requests, and `log_entity_changes` takes them as a filter. A mutable module
#: global here would be a cross-request footgun for no benefit.
CONTROL_TEAM_ASSIGNMENT_TRACKED_FIELDS: frozenset = frozenset({
    'scoped_control_id',
    'team_id',
    'is_accountable',
})

EVIDENCE_TEAM_ASSIGNMENT_TRACKED_FIELDS: frozenset = frozenset({
    'evidence_tracking_id',
    'team_id',
    'is_accountable',
})

#: #822 phase 4. A task's team is an *inherited* ownership override, not a
#: join-table row, so its audit trail lives on the task rather than on an
#: assignment entity. These are the ownership columns on their own; what a
#: task's PATCH audits is the wider set below.
EVIDENCE_TASK_OWNERSHIP_TRACKED_FIELDS: frozenset = frozenset({
    'owning_team_id',
    'assigned_user_id',
})

#: The entity type every audit row about a task is filed under, so the task
#: page can read a task's whole history with one filter.
EVIDENCE_TASK_AUDIT_ENTITY_TYPE = 'evidence_collection_task'

#: The entity type a task's checklist steps are filed under. Deliberately not
#: the task's own type: the task page's Activity feed reads that type, and a
#: tick is not a change to the task. Each row's entity id is the step's id; the
#: create and delete rows carry the task id in their values.
EVIDENCE_TASK_CHECKLIST_AUDIT_ENTITY_TYPE = 'evidence_task_checklist_item'

#: What a step's update rows record: its wording and whether it is ticked.
EVIDENCE_TASK_CHECKLIST_TRACKED_FIELDS: frozenset = frozenset({'text', 'done'})

#: What a task's history records: the ownership columns above plus the four
#: fields the task page shows changes to. The description and the completion
#: notes are deliberately left out; they are long free text, and the history
#: is a record of what happened to the task, not of every edit to its wording.
EVIDENCE_TASK_HISTORY_TRACKED_FIELDS: frozenset = EVIDENCE_TASK_OWNERSHIP_TRACKED_FIELDS | frozenset({
    'status',
    'due_date',
    'priority',
    'title',
})


# ---------------------------------------------------------------------------
# Column-width guards
# ---------------------------------------------------------------------------

#: Derived from the model so the guard cannot drift from the schema. If the
#: column is ever widened (or narrowed) the clamp follows automatically.
MAX_FIELD_NAME_LENGTH: int = AuditLog.field_name.type.length

#: Hex digits of the digest appended to a clamped ``field_name``. Enough to
#: keep two different long names distinguishable in the audit trail.
_FIELD_NAME_DIGEST_CHARS = 10

#: Separator between the readable head and the digest. Chosen so a clamped
#: name is visually obvious and cannot be mistaken for a real field path.
_FIELD_NAME_TRUNCATION_MARK = "~"


def clamp_field_name(field_name: Optional[str]) -> Optional[str]:
    """Fit ``field_name`` inside its column without ever raising.

    ``AuditLog.field_name`` is a bounded ``varchar``, but several callers
    compose it from data of unbounded length -- most notably document
    section identifiers, which are derived from heading text
    (``section:statement-of-applicability.controls.gov-...-35-controls``).
    A composed name longer than the column silently worked until the data
    grew, then failed the *entire* transaction with
    ``StringDataRightTruncationError``, taking the user's action down with
    it. An audit write must never break the thing it is auditing.

    Over-long names are truncated to a readable head plus a short digest of
    the full original, so distinct names stay distinct in the trail and the
    entry is visibly marked as clamped. Callers that must retain the exact
    value should also record it in ``old_value``/``new_value``, which are
    unbounded ``Text``.

    Args:
        field_name: The composed field name, or ``None``.

    Returns:
        ``field_name`` unchanged when it already fits, ``None`` when given
        ``None``, otherwise a clamped form of exactly
        ``MAX_FIELD_NAME_LENGTH`` characters or fewer.
    """
    if field_name is None or len(field_name) <= MAX_FIELD_NAME_LENGTH:
        return field_name

    digest = hashlib.sha256(field_name.encode("utf-8")).hexdigest()[
        :_FIELD_NAME_DIGEST_CHARS
    ]
    suffix = f"{_FIELD_NAME_TRUNCATION_MARK}{digest}"
    head = field_name[: MAX_FIELD_NAME_LENGTH - len(suffix)]
    clamped = f"{head}{suffix}"

    logger.warning(
        "Audit field_name exceeded %s chars (%s); clamped to %r",
        MAX_FIELD_NAME_LENGTH,
        len(field_name),
        clamped,
    )
    return clamped


# ---------------------------------------------------------------------------
# Core functions
# ---------------------------------------------------------------------------

async def create_audit_entry(
    db: AsyncSession,
    organization_id: UUID,
    entity_type: str,
    entity_id: UUID,
    action: str,
    changed_by_user_id: UUID,
    field_name: Optional[str] = None,
    old_value: Optional[str] = None,
    new_value: Optional[str] = None,
    scf_id: Optional[str] = None,
    ip_address: Optional[str] = None,
    user_agent: Optional[str] = None,
    action_source: Optional[str] = None,
    request_id: Optional[UUID] = None,
) -> AuditLog:
    """Create a single audit log entry and add it to the session.

    The caller is responsible for committing the transaction. This keeps
    the audit record in the same transaction as the entity change so
    they are atomically committed together.

    Args:
        db: Async database session.
        organization_id: Organisation that owns the entity.
        entity_type: Type of entity changed (e.g. 'scoped_control').
        entity_id: UUID of the changed record.
        action: One of 'create', 'update', or 'delete'.
        changed_by_user_id: UUID of the user who made the change.
        field_name: Optional specific field that changed.
        old_value: Optional previous value (JSON-encoded string).
        new_value: Optional new value (JSON-encoded string).
        scf_id: Optional denormalised SCF control identifier.
        ip_address: Optional client IP address.
        user_agent: Optional client user-agent string.

    Returns:
        The newly created AuditLog instance (already added to session).
    """
    entry = AuditLog(
        organization_id=organization_id,
        entity_type=entity_type,
        entity_id=entity_id,
        action=action,
        changed_by_user_id=changed_by_user_id,
        field_name=clamp_field_name(field_name),
        old_value=old_value,
        new_value=new_value,
        scf_id=scf_id,
        ip_address=ip_address,
        user_agent=user_agent,
        action_source=action_source,
        request_id=request_id,
    )
    db.add(entry)

    logger.info(
        "Audit entry created: %s %s/%s field=%s by user %s",
        action,
        entity_type,
        entity_id,
        field_name,
        changed_by_user_id,
    )

    return entry


async def log_entity_changes(
    db: AsyncSession,
    organization_id: UUID,
    entity_type: str,
    entity_id: UUID,
    action: str,
    changed_by_user_id: UUID,
    old_values: dict,
    new_values: dict,
    scf_id: Optional[str] = None,
    ip_address: Optional[str] = None,
    user_agent: Optional[str] = None,
    tracked_fields: Optional[Iterable[str]] = None,
    action_source: Optional[str] = None,
    request_id: Optional[UUID] = None,
) -> list[AuditLog]:
    """Log field-level changes for an entity by diffing old and new values.

    Behaviour varies by action:
    - 'create': One entry per field in new_values (old_value is None).
    - 'update': One entry per field whose value actually changed.
    - 'delete': One entry per field in old_values (new_value is None).

    If *tracked_fields* is provided, only those fields are considered.

    Args:
        db: Async database session.
        organization_id: Organisation that owns the entity.
        entity_type: Type of entity changed.
        entity_id: UUID of the changed record.
        action: One of 'create', 'update', or 'delete'.
        changed_by_user_id: UUID of the user who made the change.
        old_values: Dict of previous field values.
        new_values: Dict of new field values.
        scf_id: Optional denormalised SCF control identifier.
        ip_address: Optional client IP address.
        user_agent: Optional client user-agent string.
        tracked_fields: Optional field names to limit auditing to. Any
            iterable; callers keep these as sets, lists and tuples.

    Returns:
        List of AuditLog instances that were added to the session.
    """
    entries: list[AuditLog] = []

    if tracked_fields is not None:
        tracked_fields = set(tracked_fields)

    if action == 'create':
        fields = new_values.keys()
        if tracked_fields is not None:
            fields = [f for f in fields if f in tracked_fields]

        for field in fields:
            entry = await create_audit_entry(
                db=db,
                organization_id=organization_id,
                entity_type=entity_type,
                entity_id=entity_id,
                action=action,
                changed_by_user_id=changed_by_user_id,
                field_name=field,
                old_value=None,
                new_value=json.dumps(new_values[field], default=str),
                scf_id=scf_id,
                ip_address=ip_address,
                user_agent=user_agent,
                action_source=action_source,
                request_id=request_id,
            )
            entries.append(entry)

    elif action == 'update':
        all_fields = set(old_values.keys()) | set(new_values.keys())
        if tracked_fields is not None:
            all_fields = all_fields & tracked_fields

        for field in all_fields:
            old_val = old_values.get(field)
            new_val = new_values.get(field)

            # Skip fields with identical values
            if old_val == new_val:
                continue

            entry = await create_audit_entry(
                db=db,
                organization_id=organization_id,
                entity_type=entity_type,
                entity_id=entity_id,
                action=action,
                changed_by_user_id=changed_by_user_id,
                field_name=field,
                old_value=json.dumps(old_val, default=str),
                new_value=json.dumps(new_val, default=str),
                scf_id=scf_id,
                ip_address=ip_address,
                user_agent=user_agent,
                action_source=action_source,
                request_id=request_id,
            )
            entries.append(entry)

    elif action == 'delete':
        fields = old_values.keys()
        if tracked_fields is not None:
            fields = [f for f in fields if f in tracked_fields]

        for field in fields:
            entry = await create_audit_entry(
                db=db,
                organization_id=organization_id,
                entity_type=entity_type,
                entity_id=entity_id,
                action=action,
                changed_by_user_id=changed_by_user_id,
                field_name=field,
                old_value=json.dumps(old_values[field], default=str),
                new_value=None,
                scf_id=scf_id,
                ip_address=ip_address,
                user_agent=user_agent,
                action_source=action_source,
                request_id=request_id,
            )
            entries.append(entry)

    logger.info(
        "Logged %d audit entries for %s on %s/%s",
        len(entries),
        action,
        entity_type,
        entity_id,
    )

    return entries


# ---------------------------------------------------------------------------
# Source detection helpers
# ---------------------------------------------------------------------------

# MCP User-Agent patterns
_MCP_UA_PATTERN = re.compile(r'mcp|model.context.protocol', re.IGNORECASE)

#: ``auth.User.auth_method`` values of an interactive browser sign-in: Google
#: OAuth and a self-hosted OIDC provider such as Keycloak (#1269).
INTERACTIVE_AUTH_METHODS = frozenset({"google", "oidc", "auditor_link"})


def detect_action_source(request: Request) -> str:
    """Detect the origin of a mutation from request context.

    Priority:
    1. Explicit X-Audit-Source header (trusted override)
    2. Auth method from request.state.user
    3. Fallback to 'system'
    """
    # 1. Explicit header override
    explicit = request.headers.get("x-audit-source")
    if explicit and explicit in ("ui", "api_key", "mcp", "system"):
        return explicit

    # 2. Infer from auth method
    user = getattr(request.state, "user", None)
    if user is not None:
        auth_method = getattr(user, "auth_method", None)
        if auth_method in INTERACTIVE_AUTH_METHODS:
            return "ui"
        if auth_method == "api_key":
            return "api_key"
        if auth_method == "user_api_key":
            # Check User-Agent for MCP patterns
            ua = request.headers.get("user-agent", "")
            if _MCP_UA_PATTERN.search(ua):
                return "mcp"
            return "api_key"

    # 3. Fallback
    return "system"


def get_request_id(request: Request) -> Optional['UUID']:
    """Read the middleware-generated request_id from request state."""
    return getattr(request.state, "audit_request_id", None)


def get_client_ip(request: Request) -> Optional[str]:
    """Best-effort client IP for an audit row, honouring the reverse proxy.

    `X-Forwarded-For` is a list and the left-most entry is the originating
    client; the platform sits behind a proxy in every deployment shape it
    supports, so reading `request.client.host` alone records the load balancer.

    Truncated to `audit_log.ip_address`'s 45 characters (IPv6 with a scope id is
    the worst case) rather than risking a write failure on a long or malicious
    header — a clipped address in the audit trail beats no audit row at all.
    """
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        first = forwarded.split(",")[0].strip()
        if first:
            return first[:45]
    client = getattr(request, "client", None)
    host = getattr(client, "host", None)
    return host[:45] if host else None


def get_user_agent(request: Request) -> Optional[str]:
    """The requesting client's User-Agent, or None. `audit_log.user_agent` is Text."""
    return request.headers.get("user-agent")
