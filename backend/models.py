# SPDX-License-Identifier: AGPL-3.0-only
"""
SQLAlchemy ORM models for CG SCF database.
Maps to PostgreSQL tables: organizations, users, scoped_controls, evidence_tracking,
assignments, comments, evidence_collection_tasks, notifications, systems.

Note: Migrated from CCF (Common Controls Framework) to SCF (Secure Controls Framework)
as of v4.0.0. The scf_id field replaces the former ccf_id field.
"""
from datetime import datetime
from enum import Enum
from typing import Optional, List, Tuple
from sqlalchemy import Column, String, Boolean, Text, Date, ForeignKey, ForeignKeyConstraint, DateTime, JSON, Integer, Numeric, UniqueConstraint, Index, BigInteger, Float, LargeBinary, CheckConstraint, Computed, SmallInteger, Table, DDL, FetchedValue, event
from sqlalchemy.dialects.postgresql import UUID, JSONB, ARRAY, TSVECTOR
from sqlalchemy.sql import func, text
from sqlalchemy.orm import relationship
import uuid

from database import Base
from services.crypto import EncryptedString


# =============================================================================
# Implementation Status Enum and Workflow
# =============================================================================

class ImplementationStatus(str, Enum):
    """
    Control implementation status values aligned with SCFConnect workflow.

    Workflow Progression:
        NOT_STARTED -> IN_PROGRESS -> IMPLEMENTED -> READY_FOR_REVIEW -> MONITORED

    Special States (can be set at any time):
        - NOT_APPLICABLE: Control does not apply to this organisation
        - AT_RISK: Control implementation is at risk (flag state)
        - DEFERRED: Control implementation has been deferred

    State Descriptions:
        - NOT_STARTED: Control has not begun implementation
        - IN_PROGRESS: Control is actively being implemented
        - IMPLEMENTED: Control implementation is complete, awaiting review
        - READY_FOR_REVIEW: Control is ready for formal review/assessment
        - MONITORED: Control is in ongoing monitoring state (steady state)
        - NOT_APPLICABLE: Control does not apply to this organisation
        - AT_RISK: Control implementation is at risk
        - DEFERRED: Control implementation has been deferred
    """
    NOT_STARTED = "not_started"
    IN_PROGRESS = "in_progress"
    IMPLEMENTED = "implemented"
    READY_FOR_REVIEW = "ready_for_review"
    MONITORED = "monitored"
    NOT_APPLICABLE = "not_applicable"
    AT_RISK = "at_risk"
    DEFERRED = "deferred"

    @classmethod
    def values(cls) -> List[str]:
        """Return all valid status values as strings."""
        return [status.value for status in cls]

    @classmethod
    def workflow_states(cls) -> List["ImplementationStatus"]:
        """Return the primary workflow states in order."""
        return [
            cls.NOT_STARTED,
            cls.IN_PROGRESS,
            cls.IMPLEMENTED,
            cls.READY_FOR_REVIEW,
            cls.MONITORED,
        ]

    @classmethod
    def special_states(cls) -> List["ImplementationStatus"]:
        """Return special states that can be set at any time."""
        return [cls.NOT_APPLICABLE, cls.AT_RISK, cls.DEFERRED]

    def is_terminal(self) -> bool:
        """Check if this is a terminal/steady state."""
        return self in (
            ImplementationStatus.MONITORED,
            ImplementationStatus.NOT_APPLICABLE,
        )

    def is_active(self) -> bool:
        """Check if this status indicates active work."""
        return self in (
            ImplementationStatus.IN_PROGRESS,
            ImplementationStatus.IMPLEMENTED,
            ImplementationStatus.READY_FOR_REVIEW,
        )


# Valid status transitions for the primary workflow
# Format: {current_status: [list of valid next statuses]}
STATUS_TRANSITIONS = {
    ImplementationStatus.NOT_STARTED: [
        ImplementationStatus.IN_PROGRESS,
        ImplementationStatus.NOT_APPLICABLE,
        ImplementationStatus.DEFERRED,
    ],
    ImplementationStatus.IN_PROGRESS: [
        ImplementationStatus.IMPLEMENTED,
        ImplementationStatus.NOT_STARTED,  # Allow reverting
        ImplementationStatus.AT_RISK,
        ImplementationStatus.DEFERRED,
    ],
    ImplementationStatus.IMPLEMENTED: [
        ImplementationStatus.READY_FOR_REVIEW,
        ImplementationStatus.IN_PROGRESS,  # Allow reverting
        ImplementationStatus.AT_RISK,
    ],
    ImplementationStatus.READY_FOR_REVIEW: [
        ImplementationStatus.MONITORED,
        ImplementationStatus.IMPLEMENTED,  # Allow reverting if review fails
        ImplementationStatus.IN_PROGRESS,  # Major rework needed
        ImplementationStatus.AT_RISK,
    ],
    ImplementationStatus.MONITORED: [
        ImplementationStatus.IN_PROGRESS,  # Control needs rework
        ImplementationStatus.READY_FOR_REVIEW,  # Re-review needed
        ImplementationStatus.AT_RISK,
        ImplementationStatus.NOT_APPLICABLE,  # Scope changed
    ],
    ImplementationStatus.NOT_APPLICABLE: [
        ImplementationStatus.NOT_STARTED,  # Scope changed, now applicable
    ],
    ImplementationStatus.AT_RISK: [
        ImplementationStatus.IN_PROGRESS,  # Risk addressed, back to work
        ImplementationStatus.IMPLEMENTED,
        ImplementationStatus.DEFERRED,
        ImplementationStatus.NOT_APPLICABLE,
    ],
    ImplementationStatus.DEFERRED: [
        ImplementationStatus.NOT_STARTED,  # Un-defer, start fresh
        ImplementationStatus.IN_PROGRESS,  # Resume work
        ImplementationStatus.NOT_APPLICABLE,
    ],
}


def is_valid_status_transition(
    current_status: Optional[str],
    new_status: str,
    strict: bool = False
) -> Tuple[bool, Optional[str]]:
    """
    Validate whether a status transition is allowed.

    Args:
        current_status: The current implementation status (or None for new controls)
        new_status: The proposed new status
        strict: If True, enforce workflow rules. If False, allow any transition.

    Returns:
        Tuple of (is_valid, error_message).
        If valid, error_message is None.

    Examples:
        >>> is_valid_status_transition(None, "not_started")
        (True, None)
        >>> is_valid_status_transition("not_started", "in_progress")
        (True, None)
        >>> is_valid_status_transition("not_started", "monitored", strict=True)
        (False, "Cannot transition from 'not_started' to 'monitored'...")
    """
    # Validate new_status is a valid value
    try:
        new_enum = ImplementationStatus(new_status)
    except ValueError:
        return (False, f"Invalid status value: '{new_status}'. Valid values: {ImplementationStatus.values()}")

    # If no current status (new control), any valid status is allowed
    if current_status is None:
        return (True, None)

    # Validate current status
    try:
        current_enum = ImplementationStatus(current_status)
    except ValueError:
        # Current status is invalid/legacy - allow any transition to fix it
        return (True, None)

    # Same status - always valid (no-op)
    if current_enum == new_enum:
        return (True, None)

    # If not strict mode, allow any transition
    if not strict:
        return (True, None)

    # Check if transition is in the allowed list
    allowed = STATUS_TRANSITIONS.get(current_enum, [])
    if new_enum in allowed:
        return (True, None)

    return (
        False,
        f"Cannot transition from '{current_status}' to '{new_status}'. "
        f"Allowed transitions: {[s.value for s in allowed]}"
    )


class User(Base):
    """User model - represents authenticated users (Google OAuth).

    Platform Admin:
        The is_platform_admin flag grants cross-organisation administrative access.
        Platform admins can manage all users and organisations via the admin API/CLI.
        This is separate from organisation-level admin roles (OrganizationMember.role).
    """
    __tablename__ = "users"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    # Subject identifier from the IdP (Google 'sub', or generic OIDC 'sub').
    # Uniqueness is scoped per-issuer via the composite constraint below, so the
    # same subject value from two different IdPs is two distinct users.
    google_sub = Column(String(255), nullable=False)
    # Issuer ('iss') of the IdP that owns google_sub. NULL for pending-link
    # placeholders (pre-first-login) and for pre-backfill legacy rows.
    oidc_issuer = Column(String(255), nullable=True)
    email = Column(String(255), unique=True, nullable=False)
    display_name = Column(String(255))
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    last_login_at = Column(DateTime(timezone=False))
    email_notifications_enabled = Column(Boolean, default=True)
    notification_frequency = Column(String(50), default='immediate')
    # Platform-level admin flag (cross-organisation access)
    is_platform_admin = Column(Boolean, default=False, nullable=False)

    __table_args__ = (
        UniqueConstraint("oidc_issuer", "google_sub", name="uq_users_oidc_issuer_google_sub"),
    )

    # Relationships
    memberships = relationship("OrganizationMember", back_populates="user", cascade="all, delete-orphan")
    assignments = relationship("Assignment", foreign_keys="[Assignment.user_id]", back_populates="user", cascade="all, delete-orphan")
    comments = relationship("Comment", back_populates="user", cascade="all, delete-orphan")
    notifications = relationship("Notification", back_populates="user", cascade="all, delete-orphan")
    assigned_tasks = relationship("EvidenceCollectionTask", foreign_keys="[EvidenceCollectionTask.assigned_user_id]", back_populates="assigned_user")
    consultant_profile = relationship("ConsultantProfile", back_populates="user", uselist=False, cascade="all, delete-orphan")
    subscription = relationship("UserSubscription", back_populates="user", uselist=False, cascade="all, delete-orphan")
    api_keys = relationship("ApiKey", back_populates="user", cascade="all, delete-orphan")

    def __repr__(self):
        return f"<User(id={self.id}, email={self.email})>"


class Organization(Base):
    """Organization model - represents a company/team using the system."""
    __tablename__ = "organizations"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    name = Column(String(255), nullable=False)
    slug = Column(String(100), unique=True, nullable=False)
    awaiting_admin = Column(Boolean, default=False, nullable=False)
    created_by_consultant_id = Column(UUID(as_uuid=True), ForeignKey("consultant_profiles.id", ondelete="SET NULL"), nullable=True)
    settings = Column(JSON, nullable=False, default=dict, server_default='{}')
    logo_data = Column(LargeBinary, nullable=True)
    logo_content_type = Column(String(100), nullable=True)
    logo_filename = Column(String(255), nullable=True)
    logo_updated_at = Column(DateTime(timezone=False), nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())

    # Relationships
    members = relationship("OrganizationMember", back_populates="organization", cascade="all, delete-orphan")
    scoped_controls = relationship("ScopedControl", back_populates="organization", cascade="all, delete-orphan")
    evidence_tracking = relationship("EvidenceTracking", back_populates="organization", cascade="all, delete-orphan")
    systems = relationship("System", back_populates="organization", cascade="all, delete-orphan")
    consultant_relationships = relationship("ConsultantClientRelationship", back_populates="organization", cascade="all, delete-orphan")
    invites = relationship("OrganizationInvite", back_populates="organization", cascade="all, delete-orphan")
    created_by_consultant = relationship("ConsultantProfile", foreign_keys=[created_by_consultant_id])
    risk_profile = relationship("OrganizationRiskProfile", back_populates="organization", uselist=False, cascade="all, delete-orphan")
    vendors = relationship("Vendor", back_populates="organization", cascade="all, delete-orphan")
    # audit_log is append-only at the database level (revision
    # auditappendonly1): its DELETE trigger permits a row to go only when its
    # organization has already gone. Without passive_deletes the ORM would
    # helpfully delete the children first, while the parent is still very much
    # there — exactly the shape the trigger refuses — and every delete-org path
    # would start failing. The FK is already ON DELETE CASCADE, so deferring to
    # it is both the correct semantics and one fewer full table load.
    audit_logs = relationship(
        "AuditLog",
        back_populates="organization",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )
    evidence_files = relationship("EvidenceFile", back_populates="organization", cascade="all, delete-orphan")
    evidence_validation_results = relationship("EvidenceValidationResult", back_populates="organization", cascade="all, delete-orphan")
    evidence_assessments = relationship("EvidenceAssessment", back_populates="organization", cascade="all, delete-orphan")
    webhook_endpoints = relationship("WebhookEndpoint", back_populates="organization", cascade="all, delete-orphan")
    audit_engagements = relationship("AuditEngagement", back_populates="organization", cascade="all, delete-orphan")

    def __repr__(self):
        return f"<Organization(id={self.id}, name={self.name})>"


class OrganizationRiskProfile(Base):
    """Per-organisation risk profile with configurable thresholds.

    Replaces hardcoded risk level boundaries (1-4/5-9/10-16/17-25) with
    configurable values per organisation. Each org has at most one profile
    (enforced by unique constraint on organization_id).
    """
    __tablename__ = "organization_risk_profiles"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, unique=True)

    # Risk level thresholds (score boundaries)
    low_max = Column(Integer, nullable=False, default=4)
    medium_max = Column(Integer, nullable=False, default=9)
    high_max = Column(Integer, nullable=False, default=16)

    # Risk appetite
    acceptable_risk_level = Column(String(20), nullable=False, default='medium')
    auto_escalate_above = Column(String(20), nullable=False, default='high')

    # Vendor certification preferences (JSON arrays stored as text)
    required_vendor_certifications = Column(Text, nullable=False, default='[]')
    preferred_vendor_certifications = Column(Text, nullable=False, default='[]')

    # Vendor risk auto-action thresholds
    vendor_auto_approve_max = Column(Integer, nullable=False, default=4)
    vendor_auto_reject_min = Column(Integer, nullable=False, default=20)

    # Audit
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())
    updated_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)

    # Relationships
    organization = relationship("Organization", back_populates="risk_profile")
    updated_by = relationship("User", foreign_keys=[updated_by_user_id])

    def __repr__(self):
        return f"<OrganizationRiskProfile(org={self.organization_id}, low_max={self.low_max}, medium_max={self.medium_max}, high_max={self.high_max})>"


class OrganizationMember(Base):
    """Organization membership - links users to organizations with roles."""
    __tablename__ = "organization_members"
    __table_args__ = (
        # Unique constraint: each user can only have one membership per organization
        UniqueConstraint('organization_id', 'user_id', name='uq_organization_members_org_user'),
        CheckConstraint(
            "member_type IN ('internal', 'external_contractor')",
            name='ck_organization_members_member_type',
        ),
        Index('ix_organization_members_member_type', 'organization_id', 'member_type'),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    role = Column(String(50), nullable=False, default='viewer')
    #: Employment type at THIS organisation, and only this one. It sits on the
    #: membership rather than on users because one person can be permanent
    #: staff at one organisation and an external contractor at another, and a
    #: single global field would publish whichever answer it held into every
    #: tenant's view. A label, not a grant — authorisation stays on `role`.
    member_type = Column(String(30), nullable=False, server_default='internal')
    joined_at = Column(DateTime(timezone=False), server_default=func.now())

    # Relationships
    organization = relationship("Organization", back_populates="members")
    user = relationship("User", back_populates="memberships")

    def __repr__(self):
        return f"<OrganizationMember(org={self.organization_id}, user={self.user_id}, role={self.role})>"


class ApiKey(Base):
    """Per-organisation API key for programmatic access.

    Keys are scoped to a single organisation and inherit the creating user's
    role (admin/editor/viewer) at creation time.  The plaintext key is shown
    once; only a SHA-256 hash is stored.
    """
    __tablename__ = "api_keys"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    name = Column(String(255), nullable=False)
    key_prefix = Column(String(8), nullable=False)
    key_hash = Column(String(64), nullable=False)
    role = Column(String(50), nullable=False)
    is_active = Column(Boolean, default=True, nullable=False)
    expires_at = Column(DateTime(timezone=False), nullable=True)
    last_used_at = Column(DateTime(timezone=False), nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now())

    # Relationships
    user = relationship("User", back_populates="api_keys")
    organization = relationship("Organization")

    def __repr__(self):
        return f"<ApiKey(id={self.id}, name={self.name}, prefix={self.key_prefix}, active={self.is_active})>"


def assessment_is_stale(
    *,
    selected,
    implementation_status,
    maturity_level,
    scope_restored_at,
    assessment_recorded_at,
) -> bool:
    """One declaration of the re-scope staleness rule (see ScopedControl)."""
    if not selected or scope_restored_at is None:
        return False
    if not implementation_status and not maturity_level:
        return False
    return assessment_recorded_at is None or assessment_recorded_at < scope_restored_at


class ScopedControl(Base):
    """Scoped Control model - tracks control selections and implementation status.

    Note: Migrated from CCF to SCF in v4.0.0. The scf_id field replaces ccf_id.

    Implementation Status Workflow (SCFConnect-aligned):
        NOT_STARTED -> IN_PROGRESS -> IMPLEMENTED -> READY_FOR_REVIEW -> MONITORED

    Special states (can be set at any time):
        - NOT_APPLICABLE: Control does not apply to this organisation
        - AT_RISK: Control implementation is at risk
        - DEFERRED: Control implementation has been deferred
    """
    __tablename__ = "scoped_controls"
    __table_args__ = (
        CheckConstraint(
            "scope_override IS NULL OR scope_override IN ('include', 'exclude')",
            name='ck_scoped_controls_scope_override',
        ),
        CheckConstraint(
            "scope_override <> 'exclude' OR length(btrim(scope_override_reason)) > 0",
            name='ck_scoped_controls_exclusion_reason',
        ),
        CheckConstraint(
            "basis_override IS NULL OR basis_override IN ('mcr', 'dsr')",
            name='ck_scoped_controls_basis_override',
        ),
        CheckConstraint(
            "basis_override IS NULL OR (basis_override_reason IS NOT NULL "
            "AND length(btrim(basis_override_reason)) > 0)",
            name='ck_scoped_controls_basis_override_reason',
        ),
        CheckConstraint(
            "target_maturity_override IS NULL OR target_maturity_override IN "
            "('L0', 'L1', 'L2', 'L3', 'L4', 'L5')",
            name='ck_scoped_controls_target_maturity',
        ),
        CheckConstraint(
            "target_maturity_override IS NULL OR (target_maturity_reason IS NOT NULL "
            "AND length(btrim(target_maturity_reason)) > 0)",
            name='ck_scoped_controls_target_maturity_reason',
        ),
        CheckConstraint(
            "material_override IS NULL OR (material_reason IS NOT NULL "
            "AND length(btrim(material_reason)) > 0)",
            name='ck_scoped_controls_material_reason',
        ),
        Index('ix_scoped_controls_org_scope_override', 'organization_id', 'scope_override'),
        # Redundant against the primary key as a uniqueness statement, and not
        # redundant at all as a foreign-key target: it is what lets
        # ControlTeamAssignment prove its denormalised organization_id matches
        # its control's. Added in `ctrlteamassign1`.
        UniqueConstraint('organization_id', 'id', name='uq_scoped_controls_org_id'),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    scf_id = Column(String(50), nullable=False)  # References SCF control ID (formerly ccf_id)
    selected = Column(Boolean, default=False)
    selection_reason = Column(Text)  # Rationale for INCLUSION (selected=True)
    out_of_scope_justification = Column(Text)  # Rationale for EXCLUSION (selected=False); surfaced to auditors in engagements
    # Structured precedence for effective scope (#1049). A null value means
    # the control follows the union of active framework selections. Explicit
    # per-control decisions always win over that baseline and survive catalog
    # reconciliation.
    scope_override = Column(String(10), nullable=True)  # include | exclude | NULL
    scope_override_reason = Column(Text, nullable=True)
    scope_override_set_at = Column(DateTime(timezone=False), nullable=True)
    scope_override_set_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    # Admin who approved excluding a control whose obligation basis is MCR (PIG R2).
    scope_override_approved_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    # Per-control obligation basis that replaces the one derived from framework
    # selections. Always carries a reason. See services/obligation_basis.py.
    basis_override = Column(String(10), nullable=True)  # mcr | dsr | NULL (derive)
    basis_override_reason = Column(Text, nullable=True)
    basis_override_set_at = Column(DateTime(timezone=False), nullable=True)
    basis_override_set_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    # Per-control target maturity (PIG R5) that replaces the target the
    # control inherits from its domain in Organization.settings
    # ``maturity_targets``. Always carries a reason. See
    # services/target_maturity.py.
    target_maturity_override = Column(String(2), nullable=True)  # L0..L5 | NULL (inherit)
    target_maturity_reason = Column(Text, nullable=True)
    target_maturity_set_at = Column(DateTime(timezone=False), nullable=True)
    target_maturity_set_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    # Materiality (PIG R6). A control is material by default when its catalogue
    # weighting is 10; this override replaces that default for one control and
    # always carries a reason. See services/materiality.py.
    material_override = Column(Boolean, nullable=True)  # true | false | NULL (weighting)
    material_reason = Column(Text, nullable=True)
    material_set_at = Column(DateTime(timezone=False), nullable=True)
    material_set_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    # The control's last validation (PIG R10): with its validation cadence it
    # gives the next validation date; see services/due_care.py.
    last_validated_at = Column(DateTime(timezone=False), nullable=True)
    last_validated_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    last_validation_note = Column(Text, nullable=True)
    implementation_status = Column(String(50))  # See ImplementationStatus enum for valid values
    # Re-scope staleness (scope-aware evidence work). Un-scoping keeps
    # implementation_status / maturity_level by design; when the control comes
    # back into scope those values describe a control nobody was maintaining.
    # `scope_restored_at` is stamped on every selected False→True flip;
    # `assessment_recorded_at` on every write that changes status or
    # maturity. `assessment_stale` (property below) is the comparison.
    scope_restored_at = Column(DateTime(timezone=False), nullable=True)
    assessment_recorded_at = Column(DateTime(timezone=False), nullable=True)
    priority = Column(String(20))
    # DEPRECATED (#1052). Free-text control owner, superseded by team
    # assignment. The Journey ownership gate counts an accountable row in
    # `control_team_assignments` and deliberately does NOT fall back to this
    # column: a fallback would leave a live non-team ownership path after the
    # user-assignment UI was removed, which is the thing #1052 decided against.
    # The column survives on purpose — like its evidence twin below it holds
    # team labels that never resolved to a user, so nothing can migrate them
    # and dropping it would destroy them irreversibly. Inert, not live.
    owner = Column(String(255))  # Legacy text field
    assigned_to = Column(String(255))  # Legacy text field
    maturity_level = Column(String(50))
    target_date = Column(Date)
    completion_date = Column(Date)
    implementation_notes = Column(Text)
    related_documentation = Column(JSON)  # JSONB in PostgreSQL
    custom_fields = Column(JSON)  # JSONB in PostgreSQL
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())

    # SCF-specific fields (added in v4.0.0)
    control_weighting = Column(Integer)  # Priority 1-10
    validation_cadence = Column(String(50))  # Review frequency
    nist_csf_function = Column(String(20))  # CSF 2.0 function (Identify, Protect, Detect, Respond, Recover, Govern)
    control_question = Column(Text)  # Assessment question

    # PPTDF Applicability flags (People, Process, Technology, Data, Facility)
    pptdf_people = Column(Boolean, default=False)
    pptdf_process = Column(Boolean, default=False)
    pptdf_technology = Column(Boolean, default=False)
    pptdf_data = Column(Boolean, default=False)
    pptdf_facility = Column(Boolean, default=False)

    # User FK columns
    assigned_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))
    owner_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))
    created_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))
    updated_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))

    # Relationships
    organization = relationship("Organization", back_populates="scoped_controls")
    assigned_user = relationship("User", foreign_keys=[assigned_user_id])
    owner_user = relationship("User", foreign_keys=[owner_user_id])
    created_by = relationship("User", foreign_keys=[created_by_user_id])
    updated_by = relationship("User", foreign_keys=[updated_by_user_id])
    scope_override_actor = relationship("User", foreign_keys=[scope_override_set_by])

    def __repr__(self):
        return f"<ScopedControl(id={self.id}, scf_id={self.scf_id}, status={self.implementation_status})>"

    @property
    def assessment_stale(self) -> bool:
        """Status/maturity were last recorded before the control was re-scoped.

        True only when there is something to be stale: an in-scope control that
        carries a status or maturity, was restored to scope, and has not had
        either re-recorded since. A never-assessed control has nothing stale.
        """
        return assessment_is_stale(
            selected=self.selected,
            implementation_status=self.implementation_status,
            maturity_level=self.maturity_level,
            scope_restored_at=self.scope_restored_at,
            assessment_recorded_at=self.assessment_recorded_at,
        )

    def get_status_enum(self) -> Optional[ImplementationStatus]:
        """Get the implementation status as an enum, or None if not set/invalid."""
        if self.implementation_status is None:
            return None
        try:
            return ImplementationStatus(self.implementation_status)
        except ValueError:
            return None

    def can_transition_to(self, new_status: str, strict: bool = False) -> Tuple[bool, Optional[str]]:
        """
        Check if this control can transition to the given status.

        Args:
            new_status: The proposed new status value
            strict: If True, enforce workflow rules

        Returns:
            Tuple of (is_valid, error_message)
        """
        return is_valid_status_transition(self.implementation_status, new_status, strict)

    def is_in_review_workflow(self) -> bool:
        """Check if this control is in the review/monitoring workflow stages."""
        status = self.get_status_enum()
        return status in (
            ImplementationStatus.IMPLEMENTED,
            ImplementationStatus.READY_FOR_REVIEW,
            ImplementationStatus.MONITORED,
        )

    def needs_attention(self) -> bool:
        """Check if this control needs attention (at risk or in progress for too long)."""
        status = self.get_status_enum()
        return status == ImplementationStatus.AT_RISK


class EvidenceTracking(Base):
    """Evidence Tracking model - tracks evidence collection status."""
    __tablename__ = "evidence_tracking"
    __table_args__ = (
        # A foreign-key target, not a uniqueness rule: it is what lets
        # EvidenceTeamAssignment prove its denormalised organization_id matches
        # its evidence record's. Added in `ctrlteamassign1`.
        UniqueConstraint('organization_id', 'id', name='uq_evidence_tracking_org_id'),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    evidence_id = Column(String(50), nullable=False)  # References ERL evidence ID
    is_tracked = Column(Boolean, default=False)
    method_of_collection = Column(Text)
    collecting_system = Column(String(255))
    # DEPRECATED (#781). Free-text owner: no longer readable or writable through
    # the API, and no longer rendered anywhere. The column survives on purpose —
    # it holds team labels ("Security Operations", "DevSecOps", "GRC") that by
    # definition never resolve to a user, so `evassign001` cannot migrate them
    # and dropping it would destroy them irreversibly. Bulk import and catalog
    # reconciliation still carry existing values forward so a catalog upgrade
    # does not silently bin them. Drop it in a later release once the labels are
    # confirmed dead; until then it is inert, not live.
    owner = Column(String(255))
    frequency = Column(String(50))
    comments = Column(Text)
    maturity_level = Column(String(2))  # Evidence collection maturity L0-L5
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())

    # New user FK columns and collection date tracking
    assigned_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))
    owner_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))
    created_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))
    updated_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))
    next_collection_date = Column(Date)
    last_collection_date = Column(Date)

    # System reference - links evidence to a collecting system
    system_id = Column(UUID(as_uuid=True), ForeignKey("systems.id", ondelete="SET NULL"))

    # Relationships
    organization = relationship("Organization", back_populates="evidence_tracking")
    assigned_user = relationship("User", foreign_keys=[assigned_user_id])
    owner_user = relationship("User", foreign_keys=[owner_user_id])
    created_by = relationship("User", foreign_keys=[created_by_user_id])
    updated_by = relationship("User", foreign_keys=[updated_by_user_id])
    #: Explicit foreign_keys/primaryjoin: EvidenceCollectionTask reaches this
    #: table by two separate foreign keys (evidence_tracking_id, and the
    #: composite organization_id + evidence_tracking_id added in #822 phase 4),
    #: which SQLAlchemy cannot choose between on its own.
    collection_tasks = relationship(
        "EvidenceCollectionTask",
        primaryjoin="EvidenceTracking.id == EvidenceCollectionTask.evidence_tracking_id",
        foreign_keys="[EvidenceCollectionTask.evidence_tracking_id]",
        back_populates="evidence_tracking",
        cascade="all, delete-orphan",
    )
    system = relationship("System", back_populates="evidence_tracking")

    def __repr__(self):
        return f"<EvidenceTracking(id={self.id}, evidence_id={self.evidence_id})>"


class Assignment(Base):
    """Assignment model - polymorphic assignment of users to controls or evidence."""
    __tablename__ = "assignments"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    assignable_type = Column(String(50), nullable=False)  # 'control' or 'evidence'
    assignable_id = Column(UUID(as_uuid=True), nullable=False)
    user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    role = Column(String(50), default='primary')  # 'primary' or 'collaborator'
    assigned_at = Column(DateTime(timezone=False), server_default=func.now())
    assigned_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))

    # Relationships
    user = relationship("User", foreign_keys=[user_id], back_populates="assignments")
    assigned_by = relationship("User", foreign_keys=[assigned_by_user_id])

    def __repr__(self):
        return f"<Assignment(type={self.assignable_type}, id={self.assignable_id}, user={self.user_id})>"


class Comment(Base):
    """Comment model - polymorphic comments for controls, evidence, or tasks."""
    __tablename__ = "comments"
    __table_args__ = (
        CheckConstraint("visibility IN ('shared', 'internal')", name='ck_comments_visibility'),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    commentable_type = Column(String(50), nullable=False)  # 'control', 'evidence', or 'task'
    commentable_id = Column(UUID(as_uuid=True), nullable=False)
    user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    parent_comment_id = Column(UUID(as_uuid=True), ForeignKey("comments.id", ondelete="CASCADE"))  # For threading/replies
    content = Column(Text, nullable=False)
    mentions = Column(JSONB, default=[])  # array of user IDs
    is_edited = Column(Boolean, default=False)
    edited_at = Column(DateTime(timezone=False))
    is_deleted = Column(Boolean, default=False)
    deleted_at = Column(DateTime(timezone=False))
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    # 'shared' is visible to everyone who can see the thing commented on.
    # 'internal' is an org-only note: on an engagement it is never returned to
    # an auditor, through any endpoint, including counts and edit history.
    # Only the engagement-scoped comment routes write 'internal' (engrev001).
    visibility = Column(String(20), nullable=False, default='shared', server_default='shared')

    VISIBILITY_SHARED = "shared"
    VISIBILITY_INTERNAL = "internal"

    # Relationships
    user = relationship("User", back_populates="comments")
    history = relationship("CommentHistory", back_populates="comment", cascade="all, delete-orphan")
    parent = relationship("Comment", remote_side=[id], backref="replies")

    def __repr__(self):
        return f"<Comment(type={self.commentable_type}, id={self.commentable_id}, user={self.user_id})>"


class CommentHistory(Base):
    """CommentHistory model - audit trail for comment edits."""
    __tablename__ = "comment_history"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    comment_id = Column(UUID(as_uuid=True), ForeignKey("comments.id", ondelete="CASCADE"), nullable=False)
    old_content = Column(Text, nullable=False)
    edited_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    edited_at = Column(DateTime(timezone=False), server_default=func.now())

    # Relationships
    comment = relationship("Comment", back_populates="history")
    edited_by = relationship("User")

    def __repr__(self):
        return f"<CommentHistory(comment={self.comment_id}, edited_at={self.edited_at})>"


#: Task statuses that mean "nobody needs to act on this any more". `completed`
#: is the work being done; `wont_do` is a deliberate decision not to do it
#: (a resolution, not a completion — the task was never actioned). Every
#: predicate that used to read ``status != 'completed'`` reads this instead,
#: so a won't-do task neither counts as overdue nor sits in anyone's queue.
#: The one deliberate exception is the generator's duplicate window
#: (services/task_generator.py): closing a task as won't-do must not stop
#: the next scheduled collection from being minted.
CLOSED_TASK_STATUSES = ('completed', 'wont_do')


class EvidenceCollectionTask(Base):
    """EvidenceCollectionTask model - tracks evidence lifecycle tasks.

    A task **inherits** ownership rather than owning it (#822 §6). It is an
    ``ON DELETE CASCADE`` child of an evidence item that already carries team
    ownership, and it is atomic — one title, one due date, one status, one
    doer — so there is deliberately no ``task_team_assignments`` join table.
    ``owning_team_id`` is a nullable override for the case that motivates it:
    ``task_type`` spans ``setup``, ``collection`` and ``review``, which on a
    single evidence item are routinely different functions.

    * ``owning_team_id IS NULL`` — inherit from the parent evidence item.
    * ``owning_team_id`` set — override, for the setup/collect/review split.

    ``organization_id`` is denormalised beside ``owning_team_id`` so that two
    composite foreign keys can force the parent evidence item and the team to
    belong to the same organisation. Before it, this table had no organisation
    column at all: tenancy was only transitive through ``evidence_tracking``,
    which left no composite foreign key available and nothing in the database
    stopping a task from naming another tenant's team.

    Both halves are needed. With only the team-side check, a row could name
    another tenant's ``evidence_tracking_id`` while setting
    ``organization_id`` to the caller's own org, and the team check would pass.
    """
    __tablename__ = "evidence_collection_tasks"
    __table_args__ = (
        #: The parent evidence item belongs to this organisation. CASCADE
        #: matches the single-column foreign key on evidence_tracking_id —
        #: deleting an evidence item already takes its tasks with it.
        ForeignKeyConstraint(
            ['organization_id', 'evidence_tracking_id'],
            ['evidence_tracking.organization_id', 'evidence_tracking.id'],
            name='fk_evidence_collection_tasks_evidence_org', ondelete='CASCADE',
        ),
        #: And so does the team. The live constraint carries
        #: ``ON DELETE SET NULL (owning_team_id)`` — the PostgreSQL 15 column
        #: list — because deleting a team must return its tasks to inheriting
        #: from the evidence item, never delete them, and a bare SET NULL
        #: would try to null the NOT NULL ``organization_id`` alongside it and
        #: leave the team undeletable.
        #:
        #: That action cannot be declared here: SQLAlchemy validates
        #: ``ondelete`` against a fixed list and rejects the column form, so
        #: the migration emits this constraint as raw DDL and this declaration
        #: exists for the ORM's benefit — it is what tells SQLAlchemy the two
        #: columns reach ``teams`` together. Alembic autogenerate does not
        #: compare referential actions, so the omission produces no phantom
        #: diff; a ``create_all`` development database would get NO ACTION
        #: here, one of several ways that fallback already diverges from the
        #: migrated schema (it cannot seed ``functions`` either).
        ForeignKeyConstraint(
            ['organization_id', 'owning_team_id'],
            ['teams.organization_id', 'teams.id'],
            name='fk_evidence_collection_tasks_team_org',
        ),
        Index('ix_evidence_collection_tasks_owning_team_id', 'owning_team_id'),
        #: The number people quote (TSK-0142) is unique inside an organisation,
        #: not across the deployment: every organisation counts from 1.
        UniqueConstraint(
            'organization_id', 'task_number',
            name='uq_evidence_collection_tasks_org_number',
        ),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    evidence_tracking_id = Column(UUID(as_uuid=True), ForeignKey("evidence_tracking.id", ondelete="CASCADE"), nullable=False)
    #: Denormalised from the parent evidence item — the column the composite
    #: foreign keys above join through. Set it explicitly on every insert.
    organization_id = Column(UUID(as_uuid=True), nullable=False)
    #: The task's number inside its organisation, shown to people as TSK-0142.
    #: The UUID stays the key everywhere; this is only for reading aloud and
    #: writing down. It has no default on purpose: every insert takes the next
    #: number from ``services.task_numbers.next_task_number``, and an insert
    #: that forgets is refused by NOT NULL rather than numbered wrongly. A
    #: number is never changed and never given to another task.
    task_number = Column(Integer, nullable=False)

    # Task classification
    task_type = Column(String(50), default='collection')  # 'feasibility', 'setup', 'collection', 'review', 'documentation', 'issue'
    title = Column(String(255))  # e.g., "Confirm AWS CloudTrail Access"
    description = Column(Text)  # Detailed instructions/context
    priority = Column(String(20), default='medium')  # 'low', 'medium', 'high', 'critical'

    # Scheduling and assignment
    due_date = Column(Date, nullable=False)
    status = Column(String(50), default='not_started')  # 'not_started', 'in_progress', 'completed', 'wont_do'
    assigned_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))
    #: NULL means inherit the parent evidence item's team, which is the common
    #: case. Constrained by fk_evidence_collection_tasks_team_org above, not by
    #: a foreign key of its own.
    owning_team_id = Column(UUID(as_uuid=True), nullable=True)

    # Completion tracking
    completed_date = Column(Date)
    completion_notes = Column(Text)

    # Metadata
    dependencies = Column(JSONB, default=[])  # Array of task IDs that must complete first
    attachments = Column(JSONB, default=[])  # Array of {url, name, type}
    auto_generated = Column(Boolean, default=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now())

    # Relationships
    evidence_tracking = relationship(
        "EvidenceTracking",
        primaryjoin="EvidenceCollectionTask.evidence_tracking_id == EvidenceTracking.id",
        foreign_keys="[EvidenceCollectionTask.evidence_tracking_id]",
        back_populates="collection_tasks",
    )
    assigned_user = relationship("User", back_populates="assigned_tasks")
    #: viewonly: writes go through owning_team_id, which the composite foreign
    #: key validates against organization_id. Letting the ORM set the team via
    #: this relationship would leave organization_id untouched and the write
    #: would be rejected by the constraint.
    owning_team = relationship(
        "Team",
        primaryjoin="EvidenceCollectionTask.owning_team_id == Team.id",
        foreign_keys="[EvidenceCollectionTask.owning_team_id]",
        viewonly=True,
    )

    def __repr__(self):
        return f"<EvidenceCollectionTask(type={self.task_type}, title={self.title}, status={self.status})>"


class EvidenceTaskCounter(Base):
    """The last task number handed out in an organisation.

    One row per organisation that has ever had a task. Creating a task
    increments the row inside the same transaction, so the row lock makes two
    creates at once take different numbers, and a create that rolls back gives
    its number back. Deleting a task does not touch it, which is what keeps a
    number from being given to a second task.

    Derived state: a restore rebuilds it from the numbers the restored tasks
    carry (``services.task_numbers.number_restored_tasks``), so it is not part
    of the tenant export.
    """
    __tablename__ = "evidence_task_counters"

    organization_id = Column(
        UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), primary_key=True,
    )
    last_number = Column(Integer, nullable=False)

    def __repr__(self):
        return f"<EvidenceTaskCounter(org={self.organization_id}, last={self.last_number})>"


#: The most steps one task may carry. A checklist is a short list of what has
#: to be done, not a project plan; the API refuses the 51st with a 422.
TASK_CHECKLIST_LIMIT = 50


class EvidenceTaskChecklistItem(Base):
    """One step of a task's checklist.

    A task can be completed with steps unticked (decided 2026-12-04): the steps
    are a guide for the person doing it, not a gate. The screens ask before
    completing such a task; the API does not refuse.

    ``organization_id`` is denormalised from the task, never taken from the
    caller, so a restore and an export can scope the rows without a join.
    Deleting the task (or the organisation) deletes its steps through the
    foreign keys; nothing in the application has to remember to.

    ``position`` orders the steps. A new step goes after the last one; the
    unique constraint is what stops two steps added at the same moment from
    taking the same place (the API also locks the task row while it counts).
    Positions are not renumbered when a step is removed, so they can have gaps.
    """
    __tablename__ = "evidence_task_checklist_items"
    __table_args__ = (
        UniqueConstraint('task_id', 'position', name='uq_evidence_task_checklist_items_task_position'),
        Index('ix_evidence_task_checklist_items_organization_id', 'organization_id'),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    task_id = Column(
        UUID(as_uuid=True), ForeignKey("evidence_collection_tasks.id", ondelete="CASCADE"), nullable=False,
    )
    organization_id = Column(
        UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False,
    )
    position = Column(Integer, nullable=False)
    # Named `text` as the column is. Inside this class body the name hides
    # `sqlalchemy.sql.text`, which is why the default below is a plain string.
    text = Column(String(255), nullable=False)
    done = Column(Boolean, nullable=False, default=False, server_default='false')
    #: Who ticked it and when. Both cleared when it is unticked.
    done_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    done_at = Column(DateTime(timezone=False), nullable=True)
    created_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now(), nullable=False)
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now(), nullable=False)

    def __repr__(self):
        return f"<EvidenceTaskChecklistItem(task={self.task_id}, position={self.position}, done={self.done})>"


class Notification(Base):
    """Notification model - in-app notifications for users."""
    __tablename__ = "notifications"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    # Org boundary (#852): a notification always belongs to exactly one tenant.
    # reference_id is untyped, so the DB cannot enforce that the referenced
    # entity belongs to this org — creation paths derive it from the reference.
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    # 'assignment', 'mention', 'task_due', 'task_overdue', 'evidence_rejected',
    # 'control_ready_for_review', 'composite_insufficient', 'engagement_query_raised',
    # 'risk_acceptance_expired', 'control_validation_due'
    type = Column(String(50), nullable=False)
    reference_type = Column(String(50), nullable=False)  # 'control', 'evidence', 'comment', 'task', 'engagement_query', 'risk'
    reference_id = Column(UUID(as_uuid=True), nullable=False)
    message = Column(Text, nullable=False)
    is_read = Column(Boolean, default=False)
    read_at = Column(DateTime(timezone=False))
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    # Set on engagement review events (engrev001). An external auditor is not a
    # member of the organisation, so organization_id alone would hide every
    # notification from them. With this set, the holder of an ACTIVE auditor
    # grant on that engagement can read it — and nothing else in the org.
    engagement_id = Column(
        UUID(as_uuid=True),
        ForeignKey("audit_engagements.id", ondelete="CASCADE", name="fk_notifications_engagement_id"),
        nullable=True,
    )

    # Relationships
    user = relationship("User", back_populates="notifications")

    __table_args__ = (
        # Matches engrev001, so autogenerate does not propose dropping it.
        Index('ix_notifications_engagement_id', 'engagement_id',
              postgresql_where=text('engagement_id IS NOT NULL')),
    )

    def __repr__(self):
        return f"<Notification(user={self.user_id}, type={self.type}, read={self.is_read})>"


class System(Base):
    """System model - represents tools and systems that can provide evidence.

    Examples: AWS (cloud_provider), Okta (identity_provider), Jira (ticketing),
    Splunk (logging), CrowdStrike (security_tool), GitHub (code_repository).
    """
    __tablename__ = "systems"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)

    # Core fields
    name = Column(String(255), nullable=False)  # e.g., "AWS Production", "Okta SSO"
    system_type = Column(String(50), nullable=False)  # cloud_provider, identity_provider, etc.
    category = Column(String(100))  # Optional grouping, e.g., "Infrastructure", "Security"
    description = Column(Text)
    vendor = Column(String(255))  # e.g., "Amazon Web Services", "Okta Inc."
    status = Column(String(20), default='active')  # active, inactive, deprecated

    # Connection configuration (for future integrations)
    connection_config = Column(JSONB, default={})  # API endpoints, auth method hints, etc.

    # Link to the systems knowledge catalog (template picker / recipe resolution)
    catalog_template_id = Column(
        Integer,
        ForeignKey("system_catalog_templates.id", ondelete="SET NULL"),
        nullable=True,
    )

    # Structural link to the rich TPRM Vendor entity. Distinct from the legacy
    # free-text `vendor` column above (which is retained): this is the FK to the
    # org-scoped vendors table. SET NULL so retiring a vendor never deletes systems.
    vendor_id = Column(
        UUID(as_uuid=True),
        ForeignKey("vendors.id", ondelete="SET NULL"),
        nullable=True,
    )

    # PIG R4: the boundary and recovery record. NULL in_scope means nobody has
    # decided yet — it is neither inside nor outside the boundary.
    in_scope = Column(Boolean, nullable=True)
    criticality = Column(String(20), nullable=True)  # low, medium, high, critical
    rto_hours = Column(Float, nullable=True)
    rpo_hours = Column(Float, nullable=True)
    data_classification = Column(String(50), nullable=True)  # public, internal, confidential, restricted
    hosting_location = Column(String(255), nullable=True)

    # Timestamps
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())

    # Audit user FKs
    created_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))
    updated_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))

    __table_args__ = (
        CheckConstraint(
            "criticality IS NULL OR criticality IN ('low', 'medium', 'high', 'critical')",
            name="ck_systems_criticality",
        ),
        CheckConstraint(
            "data_classification IS NULL OR data_classification IN "
            "('public', 'internal', 'confidential', 'restricted')",
            name="ck_systems_data_classification",
        ),
        CheckConstraint(
            "(rto_hours IS NULL OR rto_hours >= 0) AND (rpo_hours IS NULL OR rpo_hours >= 0)",
            name="ck_systems_recovery_objectives",
        ),
    )

    # Relationships
    organization = relationship("Organization", back_populates="systems")
    catalog_template = relationship("SystemCatalogTemplate", foreign_keys=[catalog_template_id])
    linked_vendor = relationship("Vendor", foreign_keys=[vendor_id], back_populates="systems")
    created_by = relationship("User", foreign_keys=[created_by_user_id])
    updated_by = relationship("User", foreign_keys=[updated_by_user_id])
    evidence_tracking = relationship("EvidenceTracking", back_populates="system")
    capabilities = relationship("SystemEvidenceCapability", back_populates="system", cascade="all, delete-orphan")

    def __repr__(self):
        return f"<System(id={self.id}, name={self.name}, type={self.system_type})>"


class SystemEvidenceCapability(Base):
    """Junction model - maps systems to evidence they can provide.

    This represents CAPABILITY - what evidence a system CAN provide,
    not what IS being collected (that's EvidenceTracking.system_id).

    Examples:
    - AWS CloudTrail can provide ERL-AM-001 (Asset Inventory)
    - Okta can provide ERL-IAM-002 (User Access Reviews)
    - CrowdStrike can provide ERL-VM-003 (Vulnerability Scans)
    """
    __tablename__ = "system_evidence_capabilities"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    system_id = Column(UUID(as_uuid=True), ForeignKey("systems.id", ondelete="CASCADE"), nullable=False)
    evidence_id = Column(String(50), nullable=False)  # References ERL evidence ID

    # Capability metadata
    capability_status = Column(String(20), default='potential')  # potential, configured, active
    collection_method = Column(String(50))  # api, export, manual, webhook, scheduled
    confidence_level = Column(String(20), default='medium')  # high, medium, low
    data_format = Column(String(50))  # json, csv, pdf, logs, etc.
    notes = Column(Text)  # Implementation notes, requirements, etc.

    # Timestamps
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())

    # Audit user FKs
    created_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))
    updated_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))

    # Relationships
    system = relationship("System", back_populates="capabilities")
    created_by = relationship("User", foreign_keys=[created_by_user_id])
    updated_by = relationship("User", foreign_keys=[updated_by_user_id])

    def __repr__(self):
        return f"<SystemEvidenceCapability(system={self.system_id}, evidence={self.evidence_id}, status={self.capability_status})>"


class RecipeFeedback(Base):
    """Recipe feedback model - tracks user feedback on collection recipes.

    Used to identify recipes that need improvement or don't match
    real-world system configurations.
    """
    __tablename__ = "recipe_feedback"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    evidence_id = Column(String(50), nullable=False)
    system_type = Column(String(50), nullable=False)
    vendor = Column(String(255), nullable=True)
    feedback_type = Column(String(20), nullable=False)  # "helpful" or "not_matching"
    maturity_level = Column(String(5), nullable=False)  # L0-L5
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    created_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))

    # Relationships
    organization = relationship("Organization")
    created_by = relationship("User", foreign_keys=[created_by_user_id])

    def __repr__(self):
        return f"<RecipeFeedback(evidence={self.evidence_id}, type={self.feedback_type}, level={self.maturity_level})>"


# =============================================================================
# Consultant Portal Enums
# =============================================================================

class ConsultantClientRole(str, Enum):
    """Role a consultant has for a specific client organisation."""
    ADMIN = "admin"
    EDITOR = "editor"
    VIEWER = "viewer"

    @classmethod
    def values(cls) -> List[str]:
        """Return all valid role values as strings."""
        return [role.value for role in cls]


class ConsultantClientStatus(str, Enum):
    """Status of a consultant-client relationship."""
    ACTIVE = "active"
    SUSPENDED = "suspended"
    PENDING = "pending"

    @classmethod
    def values(cls) -> List[str]:
        """Return all valid status values as strings."""
        return [status.value for status in cls]


class InviteStatus(str, Enum):
    """Unified status enum for all invitation types (consultant and org member)."""
    PENDING = "pending"
    ACCEPTED = "accepted"
    EXPIRED = "expired"
    CANCELLED = "cancelled"

    @classmethod
    def values(cls) -> List[str]:
        """Return all valid status values as strings."""
        return [status.value for status in cls]


# Backwards-compatible aliases
ConsultantInviteStatus = InviteStatus
OrgInviteStatus = InviteStatus


# =============================================================================
# Audit Engagement Enums
# =============================================================================

class AuditEngagementStatus(str, Enum):
    """Status workflow for audit engagements.

    Workflow Progression:
        DRAFT -> ACTIVE -> UNDER_REVIEW -> CLOSED
    """
    DRAFT = "draft"
    ACTIVE = "active"
    UNDER_REVIEW = "under_review"
    CLOSED = "closed"

    @classmethod
    def values(cls) -> List[str]:
        """Return all valid status values as strings."""
        return [status.value for status in cls]


class ScopeStatus(str, Enum):
    """Scope status of a control within an engagement's materialised snapshot.

    The engagement captures the *complete* set of framework-mapped controls so
    an auditor can see, in one place, which mapped controls the organisation
    put out of scope and why:

        IN_SCOPE     - a ScopedControl exists with selected=True
        EXCLUDED     - a ScopedControl exists with selected=False (carries the
                       org's out_of_scope_justification, frozen at materialisation)
        NOT_TRACKED  - the org has no ScopedControl row for this mapped control
    """
    IN_SCOPE = "in_scope"
    EXCLUDED = "excluded"
    NOT_TRACKED = "not_tracked"

    @classmethod
    def values(cls) -> List[str]:
        """Return all valid scope status values as strings."""
        return [status.value for status in cls]


# =============================================================================
# Risk Assessment Enums
# =============================================================================

class TreatmentStatus(str, Enum):
    """Risk treatment workflow status values.

    Workflow Progression:
        IDENTIFIED -> ANALYSED -> TREATING -> TREATED -> MONITORING

    Special States:
        - ACCEPTED: Risk has been formally accepted (no further treatment)

    State Descriptions:
        - IDENTIFIED: Risk has been identified but not yet analysed
        - ANALYSED: Risk has been analysed and scored
        - TREATING: Risk treatment actions are in progress
        - TREATED: Risk treatment actions are complete
        - ACCEPTED: Risk has been formally accepted
        - MONITORING: Risk is being actively monitored
    """
    IDENTIFIED = "identified"
    ANALYSED = "analysed"
    TREATING = "treating"
    TREATED = "treated"
    ACCEPTED = "accepted"
    MONITORING = "monitoring"

    @classmethod
    def values(cls) -> List[str]:
        """Return all valid status values as strings."""
        return [status.value for status in cls]

    @classmethod
    def workflow_states(cls) -> List["TreatmentStatus"]:
        """Return the primary workflow states in order."""
        return [
            cls.IDENTIFIED,
            cls.ANALYSED,
            cls.TREATING,
            cls.TREATED,
            cls.MONITORING,
        ]


# =============================================================================
# Consultant Portal Models
# =============================================================================

class ConsultantProfile(Base):
    """ConsultantProfile model - links a user to consultant capabilities.

    A consultant can manage multiple client organisations from a single dashboard.
    This model tracks the consultant's subscription tier (max_clients) and
    their consulting firm details.

    The max_clients field enforces subscription tier limits:
        - Starter: 5 clients
        - Professional: 20 clients (default)
        - Enterprise: unlimited (999)
    """
    __tablename__ = "consultant_profiles"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, unique=True)
    company_name = Column(String(255), nullable=True)  # Consultant's firm name
    is_active = Column(Boolean, default=True, nullable=False)
    max_clients = Column(Integer, default=20, nullable=False)  # Subscription tier limit
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())

    # Relationships
    user = relationship("User", back_populates="consultant_profile")
    client_relationships = relationship("ConsultantClientRelationship", back_populates="consultant", cascade="all, delete-orphan")
    invites = relationship("ConsultantInvite", back_populates="consultant", cascade="all, delete-orphan")

    def __repr__(self):
        return f"<ConsultantProfile(id={self.id}, user_id={self.user_id}, company={self.company_name})>"

    def active_client_count(self) -> int:
        """Return count of active client relationships."""
        return len([r for r in self.client_relationships if r.status == ConsultantClientStatus.ACTIVE.value])

    def can_add_client(self) -> bool:
        """Check if consultant can add another client (subscription tier check)."""
        return self.active_client_count() < self.max_clients


class ConsultantClientRelationship(Base):
    """ConsultantClientRelationship model - maps consultant to client organisations.

    This is the core multi-tenancy junction table that allows consultants to
    manage multiple organisations. The role field controls what actions the
    consultant can perform within the client organisation.

    Roles:
        - admin: Full access, can manage users and settings
        - editor: Can modify controls, evidence, and assignments
        - viewer: Read-only access to client data

    Status:
        - active: Relationship is active
        - suspended: Temporarily disabled (e.g., payment issue)
        - pending: Awaiting client acceptance
    """
    __tablename__ = "consultant_client_relationships"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    consultant_id = Column(UUID(as_uuid=True), ForeignKey("consultant_profiles.id", ondelete="CASCADE"), nullable=False)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    role = Column(String(20), nullable=False, default='editor')
    status = Column(String(20), nullable=False, default='pending')
    invited_at = Column(DateTime(timezone=False), server_default=func.now())
    accepted_at = Column(DateTime(timezone=False), nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())

    # Relationships
    consultant = relationship("ConsultantProfile", back_populates="client_relationships")
    organization = relationship("Organization", back_populates="consultant_relationships")

    def __repr__(self):
        return f"<ConsultantClientRelationship(consultant={self.consultant_id}, org={self.organization_id}, role={self.role})>"

    def is_active(self) -> bool:
        """Check if relationship is currently active."""
        return self.status == ConsultantClientStatus.ACTIVE.value


class InviteMixin:
    """Shared behaviour for invitation models (ConsultantInvite, OrganizationInvite)."""

    def is_expired(self) -> bool:
        """Check if invite has expired."""
        from datetime import datetime, timezone as tz
        if not self.expires_at:
            return False
        # Use timezone-aware comparison; strip tzinfo for naive DB columns
        now = datetime.now(tz.utc).replace(tzinfo=None)
        return now > self.expires_at

    def is_pending(self) -> bool:
        """Check if invite is still pending and not expired."""
        return self.status == InviteStatus.PENDING.value and not self.is_expired()


class ConsultantInvite(InviteMixin, Base):
    """ConsultantInvite model - tracks pending client invitations.

    When a consultant invites a new client, an invite record is created with
    a unique token. The client can use this token to accept the invitation
    and create their organisation.

    The invite can be in one of four states:
        - pending: Awaiting client action
        - accepted: Client accepted, organisation created
        - expired: Invite link has expired
        - cancelled: Consultant cancelled the invite
    """
    __tablename__ = "consultant_invites"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    consultant_id = Column(UUID(as_uuid=True), ForeignKey("consultant_profiles.id", ondelete="CASCADE"), nullable=False)
    email = Column(String(255), nullable=False)  # Invitee email address
    organization_name = Column(String(255), nullable=False)  # Proposed organisation name
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="SET NULL"), nullable=True)  # Pre-created org
    #: Encrypted at rest (#947). Lookups go through invite_token_hash, because
    #: Fernet ciphertext is non-deterministic and cannot be matched by equality.
    invite_token = Column(EncryptedString, nullable=False)  # Secure random token
    invite_token_hash = Column(String(64), nullable=False, unique=True, index=True)
    status = Column(String(20), nullable=False, default='pending')
    expires_at = Column(DateTime(timezone=False), nullable=False)
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())

    # Relationships
    consultant = relationship("ConsultantProfile", back_populates="invites")
    organization = relationship("Organization", foreign_keys=[organization_id])

    def __repr__(self):
        return f"<ConsultantInvite(id={self.id}, email={self.email}, status={self.status})>"


class OrganizationInvite(InviteMixin, Base):
    """OrganizationInvite model - tracks pending member invitations.

    When an org admin invites a new member, an invite record is created with
    a unique token. The invitee can use this token to accept the invitation
    and join the organisation with a specified role.

    The invite can be in one of four states:
        - pending: Awaiting invitee action
        - accepted: Invitee accepted, membership created
        - expired: Invite link has expired
        - cancelled: Admin cancelled the invite
    """
    __tablename__ = "organization_invites"
    __table_args__ = (
        CheckConstraint(
            "member_type IN ('internal', 'external_contractor')",
            name='ck_organization_invites_member_type',
        ),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    invited_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    email = Column(String(255), nullable=False)
    role = Column(String(50), nullable=False, default='viewer')
    #: Employment type the invited person will hold at THIS organisation, kept
    #: here so the choice survives from sending to acceptance and can be copied
    #: onto the OrganizationMember. Same two values as
    #: ck_organization_members_member_type, and they must stay in step. A label,
    #: not a grant — authorisation stays on `role`.
    member_type = Column(String(30), nullable=False, server_default='internal')
    #: Encrypted at rest (#947); matched via invite_token_hash, never by value.
    invite_token = Column(EncryptedString, nullable=False)
    invite_token_hash = Column(String(64), nullable=False, unique=True, index=True)
    status = Column(String(20), nullable=False, default='pending')
    custom_message = Column(Text, nullable=True)
    expires_at = Column(DateTime(timezone=False), nullable=False)
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())
    #: The Keycloak identity created for this invite by the bundled-IdP
    #: provisioning path (#984), and when. Nullable: unset on external-IdP
    #: installs, where the platform does not own the directory and provisions
    #: nothing, and unset on a bundled install where the person already had an
    #: account. A plain string, not a UUID column — an opaque identifier minted
    #: by another system, with no foreign key to point at.
    idp_user_id = Column(String(64), nullable=True)
    idp_provisioned_at = Column(DateTime(timezone=True), nullable=True)

    # Relationships
    organization = relationship("Organization", back_populates="invites")
    invited_by = relationship("User", foreign_keys=[invited_by_user_id])

    def __repr__(self):
        return f"<OrganizationInvite(id={self.id}, email={self.email}, org={self.organization_id}, status={self.status})>"


# =============================================================================
# Audit Engagement Models (Issue #370 — Phase D)
# =============================================================================

class AuditEngagement(Base):
    """Audit Engagement Workspace — a named, framework-scoped audit project.

    An engagement represents a discrete audit or compliance review. It captures
    the frameworks in scope, the lifecycle status, and materialises a snapshot
    of in-scope controls at creation time.
    """
    __tablename__ = "audit_engagements"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    name = Column(String(255), nullable=False)
    frameworks = Column(ARRAY(String), nullable=False, default=[])
    status = Column(String(20), nullable=False, default=AuditEngagementStatus.DRAFT.value)
    start_date = Column(Date, nullable=True)
    end_date = Column(Date, nullable=True)
    # Catalog version the engagement scope was materialised under (frozen scope
    # renders against this version forever). Backfilled by migration catupg006.
    catalog_version = Column(String(20), nullable=True)
    created_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())

    # Relationships
    organization = relationship("Organization", back_populates="audit_engagements")
    created_by = relationship("User", foreign_keys=[created_by_user_id])
    control_scope = relationship("EngagementControlScope", back_populates="engagement", cascade="all, delete-orphan")

    def __repr__(self):
        return f"<AuditEngagement(id={self.id}, name={self.name}, status={self.status})>"


class EngagementControlScope(Base):
    """Materialised snapshot of the framework-mapped control set for an engagement.

    Created at engagement creation time by taking every SCF control that maps to
    the engagement's frameworks (via the crosswalk) and tagging each with the
    organisation's scope decision. Unlike the original Phase D behaviour (which
    captured only selected controls), this holds the *complete* mapped set so an
    auditor sees excluded controls and their justification inline.

    Frozen at creation: scf_id, scope_status, out_of_scope_justification,
    source_frameworks (the audit assertion). Read live via scoped_control_id:
    evidence, implementation status, maturity, owner. Clause ordering is derived
    on read from the read-only catalog framework_mappings.

    Append-only: controls can be added later but the initial set is fixed.
    """
    __tablename__ = "engagement_control_scope"
    __table_args__ = (
        UniqueConstraint('engagement_id', 'scf_id', name='uq_engagement_scf_id'),
        CheckConstraint(
            "obligation_basis IS NULL OR obligation_basis IN ('mcr', 'dsr')",
            name='ck_engagement_control_scope_obligation_basis',
        ),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    engagement_id = Column(UUID(as_uuid=True), ForeignKey("audit_engagements.id", ondelete="CASCADE"), nullable=False)
    # scf_id keys the row so mapped-but-untracked controls (no ScopedControl) can be represented.
    scf_id = Column(String(50), nullable=False)
    # Nullable: NULL when the org never tracked this mapped control (scope_status=not_tracked).
    scoped_control_id = Column(UUID(as_uuid=True), ForeignKey("scoped_controls.id", ondelete="CASCADE"), nullable=True)
    scope_status = Column(String(20), nullable=False, default=ScopeStatus.IN_SCOPE.value)  # See ScopeStatus enum
    out_of_scope_justification = Column(Text)  # Frozen copy from ScopedControl at materialisation (for excluded controls)
    source_frameworks = Column(ARRAY(String), nullable=False, default=[])  # Which engagement frameworks pulled this control in
    obligation_basis = Column(String(10), nullable=True)  # mcr | dsr, frozen at materialisation (PIG R2)
    added_at = Column(DateTime(timezone=False), server_default=func.now())

    # Relationships
    engagement = relationship("AuditEngagement", back_populates="control_scope")
    scoped_control = relationship("ScopedControl")

    def __repr__(self):
        return f"<EngagementControlScope(engagement={self.engagement_id}, scf_id={self.scf_id}, status={self.scope_status})>"


class EngagementAuditorStatus(str, Enum):
    """Lifecycle of an external auditor's access grant to an engagement."""
    INVITED = "invited"    # grant created, auditor has not yet accepted
    ACTIVE = "active"      # grant is live — the auditor can read this engagement
    REVOKED = "revoked"    # access withdrawn

    @classmethod
    def values(cls) -> List[str]:
        return [s.value for s in cls]


class EngagementAuditor(Base):
    """Engagement-scoped read grant for an external auditor.

    An auditor is a User granted access to ONE engagement (not the whole org).
    Access is enforced separately from OrganizationMember / consultant paths so
    an auditor can never reach general org endpoints — only the engagement they
    hold an active grant to. See api/audit_engagements.require_engagement_read.
    """
    __tablename__ = "engagement_auditors"
    __table_args__ = (
        UniqueConstraint('engagement_id', 'user_id', name='uq_engagement_auditor'),
        CheckConstraint("kind IN ('external', 'internal')", name='ck_engagement_auditors_kind'),
    )

    KIND_EXTERNAL = "external"
    KIND_INTERNAL = "internal"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    engagement_id = Column(UUID(as_uuid=True), ForeignKey("audit_engagements.id", ondelete="CASCADE"), nullable=False)
    user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    status = Column(String(20), nullable=False, default=EngagementAuditorStatus.ACTIVE.value)
    # 'external' = an outside auditor, confined to this engagement.
    # 'internal' = an org member acting as the auditor (engrev001). Makes every
    # auditor move, but may not accept an evidence object they own or whose
    # accountable team they belong to (segregation of duties).
    kind = Column(String(20), nullable=False, default='external', server_default='external')
    invited_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    invited_at = Column(DateTime(timezone=False), server_default=func.now())
    accepted_at = Column(DateTime(timezone=False), nullable=True)
    revoked_at = Column(DateTime(timezone=False), nullable=True)

    # Relationships
    engagement = relationship("AuditEngagement")
    user = relationship("User", foreign_keys=[user_id])
    invited_by = relationship("User", foreign_keys=[invited_by_user_id])

    def __repr__(self):
        return f"<EngagementAuditor(engagement={self.engagement_id}, user={self.user_id}, status={self.status})>"


class OrganizationAuditorStatus(str, Enum):
    """Lifecycle of an organisation's external auditor (roster entry)."""
    INVITED = "invited"    # invited; has not signed in yet
    ACTIVE = "active"      # has signed in at least once
    DISABLED = "disabled"  # removed by an admin; every grant in this org revoked

    @classmethod
    def values(cls) -> List[str]:
        return [s.value for s in cls]


class OrganizationAuditor(Base):
    """An organisation's roster of external auditors.

    An external auditor is invited by email and is deliberately NOT an
    ``OrganizationMember``: every org-scoped permission check treats a
    membership row as "inside the organisation". Being on this roster grants
    nothing by itself; access comes only from an ACTIVE ``EngagementAuditor``
    grant, checked by ``api.audit_engagements.resolve_engagement_access``.

    Because the auditor is not a member, the organisation's email-domain rule
    (``services.domain_validation.validate_invite_domain``) does not apply to
    this invite. Public mail domains are still refused.
    """
    __tablename__ = "organization_auditors"
    __table_args__ = (
        UniqueConstraint('organization_id', 'email', name='uq_organization_auditor_email'),
        CheckConstraint(
            "status IN ('invited', 'active', 'disabled')",
            name='ck_organization_auditors_status',
        ),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, index=True)
    # Set at invite time: an existing account is reused, otherwise a
    # ``pending:{email}`` placeholder is created and linked at first sign-in.
    user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    email = Column(String(255), nullable=False)
    display_name = Column(String(255), nullable=True)
    firm = Column(String(255), nullable=True)
    status = Column(String(20), nullable=False, default=OrganizationAuditorStatus.INVITED.value)
    # Keycloak account this invite created (bundled IdP only). Null when the
    # account already existed or the IdP is external: we own only what we made.
    idp_user_id = Column(String(255), nullable=True)
    invited_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    accepted_at = Column(DateTime(timezone=False), nullable=True)
    disabled_at = Column(DateTime(timezone=False), nullable=True)

    user = relationship("User", foreign_keys=[user_id])
    invited_by = relationship("User", foreign_keys=[invited_by_user_id])

    def __repr__(self):
        return f"<OrganizationAuditor(org={self.organization_id}, email={self.email}, status={self.status})>"


class EngagementQueryStatus(str, Enum):
    """Lifecycle of an auditor's query on a control within an engagement.

        OPEN     - auditor has raised a question/request; awaiting a response
        ANSWERED - someone (typically the control owner) has responded
        CLOSED   - the auditor is satisfied and has closed the query
    """
    OPEN = "open"
    ANSWERED = "answered"
    CLOSED = "closed"

    @classmethod
    def values(cls) -> List[str]:
        return [s.value for s in cls]


class EngagementQuery(Base):
    """A structured auditor query raised against a control within an engagement.

    Gives an auditable PBC/query-log trail: the header carries the
    open/answered/closed lifecycle, while the back-and-forth reuses the polymorphic
    Comment model (commentable_type='engagement_query', commentable_id=query.id).
    """
    __tablename__ = "engagement_queries"
    __table_args__ = (
        # A query is about exactly one thing: a control or an evidence object.
        CheckConstraint(
            "(scf_id IS NOT NULL) <> (evidence_id IS NOT NULL)",
            name='ck_engagement_queries_one_target',
        ),
        Index('ix_engagement_queries_engagement_evidence', 'engagement_id', 'evidence_id'),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    engagement_id = Column(UUID(as_uuid=True), ForeignKey("audit_engagements.id", ondelete="CASCADE"), nullable=False)
    scf_id = Column(String(50), nullable=True)  # the control the query is about, or
    evidence_id = Column(String(50), nullable=True)  # the evidence object (ERL id) it is about
    raised_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    title = Column(String(255), nullable=False)
    body = Column(Text, nullable=False)
    status = Column(String(20), nullable=False, default=EngagementQueryStatus.OPEN.value)
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())
    closed_at = Column(DateTime(timezone=False), nullable=True)

    # Relationships
    engagement = relationship("AuditEngagement")
    raised_by = relationship("User", foreign_keys=[raised_by_user_id])

    # Query responses reuse the Comment table (commentable_type='engagement_query').
    COMMENTABLE_TYPE = "engagement_query"

    def __repr__(self):
        return f"<EngagementQuery(engagement={self.engagement_id}, scf_id={self.scf_id}, status={self.status})>"


class EngagementEvidenceReviewStatus(str, Enum):
    """Review stage of one evidence object within an engagement.

        OPEN             - evidence not yet tested
        IN_PROGRESS      - the auditor is testing the evidence
        ACTION_REQUIRED  - the auditor needs more from the organisation
        SUBMITTED        - the organisation responded; back with the auditor
        ACCEPTED         - evidence passed testing

    These are stages of the *review*. How collection is going (files, in-window
    counts) is shown on the card and is never a stage. The permitted moves live
    in services/engagement_evidence_review.py.
    """
    OPEN = "open"
    IN_PROGRESS = "in_progress"
    ACTION_REQUIRED = "action_required"
    SUBMITTED = "submitted"
    ACCEPTED = "accepted"

    @classmethod
    def values(cls) -> List[str]:
        return [s.value for s in cls]


class EngagementEvidenceReview(Base):
    """The auditor's review of one evidence object (ERL id) in one engagement.

    The card on the engagement review board. One row per (engagement,
    evidence_id), materialised from the evidence objects that map to the
    engagement's in-scope, non-retired controls. The controls and framework
    clauses a card supports are derived on read from the catalog; only the
    review state lives here.
    """
    __tablename__ = "engagement_evidence_reviews"
    __table_args__ = (
        UniqueConstraint('engagement_id', 'evidence_id', name='uq_engagement_evidence_review'),
        CheckConstraint(
            "status IN ('open', 'in_progress', 'action_required', 'submitted', 'accepted')",
            name='ck_engagement_evidence_reviews_status',
        ),
        Index('ix_engagement_evidence_reviews_engagement_status', 'engagement_id', 'status'),
        Index('ix_engagement_evidence_reviews_reviewer', 'assigned_reviewer_user_id'),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4,
                server_default=text('gen_random_uuid()'))
    engagement_id = Column(UUID(as_uuid=True), ForeignKey("audit_engagements.id", ondelete="CASCADE"), nullable=False)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    evidence_id = Column(String(50), nullable=False)  # SCF ERL id, e.g. E-IAC-07
    status = Column(String(20), nullable=False, default=EngagementEvidenceReviewStatus.OPEN.value,
                    server_default='open')
    assigned_reviewer_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    last_decision_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    last_decision_at = Column(DateTime(timezone=False), nullable=True)
    decision_note = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=False), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=False), nullable=False, server_default=func.now(), onupdate=func.now())

    # Relationships
    engagement = relationship("AuditEngagement")
    assigned_reviewer = relationship("User", foreign_keys=[assigned_reviewer_user_id])
    last_decision_by = relationship("User", foreign_keys=[last_decision_by_user_id])

    # The discussion thread reuses the Comment table with this type. It is
    # served ONLY by the engagement-scoped comment routes; the org-level
    # /api/comments paths refuse it, so an auditor never reaches them.
    COMMENTABLE_TYPE = "engagement_evidence_review"

    def __repr__(self):
        return f"<EngagementEvidenceReview(engagement={self.engagement_id}, evidence_id={self.evidence_id}, status={self.status})>"


class EngagementEvidenceReviewEvent(Base):
    """One recorded event in the life of an evidence review. Append-only.

    Every status move writes one row (and an audit_log entry). A reviewer
    assignment writes one too, with from_status == to_status. UPDATE and DELETE
    are refused by database triggers (revision engrev001); rows go only when
    the review, engagement or organisation they belong to goes.
    """
    __tablename__ = "engagement_evidence_review_events"
    __table_args__ = (
        CheckConstraint("actor_kind IN ('auditor', 'org')",
                        name='ck_engagement_evidence_review_events_actor_kind'),
        CheckConstraint("event_type IN ('transition', 'reviewer_assigned')",
                        name='ck_engagement_evidence_review_events_event_type'),
        CheckConstraint(
            "from_status IN ('open', 'in_progress', 'action_required', 'submitted', 'accepted') "
            "AND to_status IN ('open', 'in_progress', 'action_required', 'submitted', 'accepted')",
            name='ck_engagement_evidence_review_events_statuses',
        ),
        Index('ix_engagement_evidence_review_events_review_created', 'review_id', 'created_at'),
    )

    EVENT_TRANSITION = "transition"
    EVENT_REVIEWER_ASSIGNED = "reviewer_assigned"
    ACTOR_AUDITOR = "auditor"
    ACTOR_ORG = "org"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4,
                server_default=text('gen_random_uuid()'))
    review_id = Column(UUID(as_uuid=True), ForeignKey("engagement_evidence_reviews.id", ondelete="CASCADE"), nullable=False)
    engagement_id = Column(UUID(as_uuid=True), ForeignKey("audit_engagements.id", ondelete="CASCADE"), nullable=False)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    evidence_id = Column(String(50), nullable=False)
    event_type = Column(String(30), nullable=False, default='transition', server_default='transition')
    from_status = Column(String(20), nullable=False)
    to_status = Column(String(20), nullable=False)
    actor_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    actor_kind = Column(String(10), nullable=False)
    note = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=False), nullable=False, server_default=func.now())

    # Relationships
    review = relationship("EngagementEvidenceReview")
    actor = relationship("User", foreign_keys=[actor_user_id])

    def __repr__(self):
        return f"<EngagementEvidenceReviewEvent(review={self.review_id}, {self.from_status}->{self.to_status})>"


# =============================================================================
# Subscription Tier Enum
# =============================================================================

class SubscriptionTier(str, Enum):
    """User subscription tier levels.

    Tier limits:
        - FREE: 1 organisation
        - PROFESSIONAL: 10 organisations
        - ENTERPRISE: Unlimited organisations

    No tier caps team members (see MAX_TEAM_MEMBERS).
    """
    FREE = "free"
    PROFESSIONAL = "professional"
    ENTERPRISE = "enterprise"

    @classmethod
    def values(cls) -> List[str]:
        """Return all valid tier values as strings."""
        return [tier.value for tier in cls]


# =============================================================================
# Vendor Management Enums
# =============================================================================

class VendorStatus(str, Enum):
    """Status workflow for third-party vendors.

    Workflow Progression:
        PROSPECT -> ACTIVE -> UNDER_REVIEW -> APPROVED -> SUSPENDED -> OFFBOARDED
    """
    PROSPECT = "prospect"
    ACTIVE = "active"
    UNDER_REVIEW = "under_review"
    APPROVED = "approved"
    SUSPENDED = "suspended"
    OFFBOARDED = "offboarded"

    @classmethod
    def values(cls) -> List[str]:
        return [s.value for s in cls]


class VendorCriticality(str, Enum):
    """Criticality level of a vendor to the organisation."""
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"
    CRITICAL = "critical"

    @classmethod
    def values(cls) -> List[str]:
        return [c.value for c in cls]


class VendorAssessmentStatus(str, Enum):
    """Status of a vendor assessment.

    AI assessment lifecycle: pending -> running -> completed | failed.
    Legacy manual lifecycle: scheduled -> in_progress -> completed | cancelled.
    """
    PENDING = "pending"
    RUNNING = "running"
    FAILED = "failed"
    SCHEDULED = "scheduled"
    IN_PROGRESS = "in_progress"
    COMPLETED = "completed"
    CANCELLED = "cancelled"

    @classmethod
    def values(cls) -> List[str]:
        return [s.value for s in cls]


class VendorCertificationStatus(str, Enum):
    """Status of a vendor certification."""
    VALID = "valid"
    EXPIRED = "expired"
    REVOKED = "revoked"
    PENDING = "pending"

    @classmethod
    def values(cls) -> List[str]:
        return [s.value for s in cls]


# =============================================================================
# User Subscription Model
# =============================================================================

# Self-hosted platform: no billing, so no tier should cap an organisation's members.
# The ceiling is kept only as a sanity bound; every tier gets the same value.
# Checks and API responses read this constant, never a subscription row: rows
# written by earlier releases still store the old per-tier caps (5 on free).
MAX_TEAM_MEMBERS = 999


class UserSubscription(Base):
    """UserSubscription model - tracks user subscription tiers and limits.

    Each user has at most one subscription (enforced by unique constraint on user_id).
    If no subscription exists, the user is treated as having a free tier subscription.

    Tier Limits:
        - free: 1 organisation
        - professional: 10 organisations
        - enterprise: 999 organisations (effectively unlimited)

    max_team_members is stored but not enforced: older rows hold small per-tier
    values, so member checks use MAX_TEAM_MEMBERS instead.

    Stripe Integration:
        The stripe_customer_id and stripe_subscription_id fields are for future
        Stripe billing integration. They are nullable to support free tier users.
    """
    __tablename__ = "user_subscriptions"

    id: int = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, unique=True)
    tier: str = Column(String(20), nullable=False, default='free')
    max_organisations: int = Column(Integer, nullable=False, default=1)
    max_team_members: int = Column(Integer, nullable=False, default=MAX_TEAM_MEMBERS)
    is_active: bool = Column(Boolean, nullable=False, default=True)
    stripe_customer_id: Optional[str] = Column(String(255), nullable=True)
    stripe_subscription_id: Optional[str] = Column(String(255), nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())

    # Relationships
    user = relationship("User", back_populates="subscription")

    def __repr__(self):
        return f"<UserSubscription(id={self.id}, user_id={self.user_id}, tier={self.tier})>"

    def can_create_organisation(self, current_count: int) -> bool:
        """Check if user can create another organisation."""
        if not self.is_active:
            return False
        return current_count < self.max_organisations


# =============================================================================
# Risk Assessment Models
# =============================================================================

class RiskAssessment(Base):
    """RiskAssessment model - organisation-scoped risk assessments.

    Tracks the assessment of SCF-aligned risk codes (e.g., R-AC-1) for each
    organisation. Each risk code maps to multiple controls via the
    SCFCatalogControl.risk_codes JSONB field.

    Risk Scoring:
        Uses a 5x5 likelihood/impact matrix where:
        - Likelihood: 1 (Rare) to 5 (Almost Certain)
        - Impact: 1 (Insignificant) to 5 (Catastrophic)
        - Score = Likelihood × Impact (1-25)

        Risk Levels:
        - Low: 1-4 (Green)
        - Medium: 5-9 (Yellow)
        - High: 10-16 (Orange)
        - Critical: 17-25 (Red)

    Treatment Workflow:
        IDENTIFIED -> ANALYSED -> TREATING -> TREATED -> MONITORING
        (ACCEPTED can be set at any stage to formally accept the risk)
    """
    __tablename__ = "risk_assessments"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    risk_code = Column(String(20), nullable=False)  # e.g., "R-AC-1"

    # Inherent risk (1-5 scale) - risk without controls
    likelihood = Column(Integer, nullable=True)  # CHECK 1-5 enforced in DB
    impact = Column(Integer, nullable=True)  # CHECK 1-5 enforced in DB

    # Residual risk (after controls) - risk with current controls
    residual_likelihood = Column(Integer, nullable=True)
    residual_impact = Column(Integer, nullable=True)

    # Treatment workflow
    treatment_status = Column(String(30), nullable=False, default='identified')
    treatment_plan = Column(Text, nullable=True)
    treatment_due_date = Column(Date, nullable=True)

    # Ownership
    owner_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)

    # Review tracking
    next_review_date = Column(Date, nullable=True)
    notes = Column(Text, nullable=True)

    # Recorded acceptance (PIG R7). Set only by an admin through the acceptance
    # endpoint; a treatment_status of 'accepted' without these is an
    # acceptance nobody has answered for, and the journey gate counts it.
    accepted_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    accepted_at = Column(DateTime(timezone=False), nullable=True)
    acceptance_rationale = Column(Text, nullable=True)
    acceptance_expires_on = Column(Date, nullable=True)

    # Audit timestamps
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())
    created_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    updated_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)

    # Relationships
    organization = relationship("Organization")
    owner = relationship("User", foreign_keys=[owner_user_id])
    created_by = relationship("User", foreign_keys=[created_by_user_id])
    updated_by = relationship("User", foreign_keys=[updated_by_user_id])

    __table_args__ = (
        CheckConstraint(
            "accepted_at IS NULL OR (acceptance_rationale IS NOT NULL "
            "AND length(btrim(acceptance_rationale)) > 0 "
            "AND acceptance_expires_on IS NOT NULL)",
            name="ck_risk_assessments_acceptance_record",
        ),
    )

    def __repr__(self):
        return f"<RiskAssessment(org={self.organization_id}, risk_code={self.risk_code}, status={self.treatment_status})>"

    @property
    def inherent_risk_score(self) -> Optional[int]:
        """Calculate inherent risk score (likelihood × impact)."""
        if self.likelihood is not None and self.impact is not None:
            return self.likelihood * self.impact
        return None

    @property
    def residual_risk_score(self) -> Optional[int]:
        """Calculate residual risk score (residual_likelihood × residual_impact)."""
        if self.residual_likelihood is not None and self.residual_impact is not None:
            return self.residual_likelihood * self.residual_impact
        return None

    @staticmethod
    def _score_to_level(score: int, low_max: int = 4, medium_max: int = 9, high_max: int = 16) -> str:
        """Convert a risk score to a level string using configurable thresholds."""
        if score <= low_max:
            return "low"
        if score <= medium_max:
            return "medium"
        if score <= high_max:
            return "high"
        return "critical"

    def get_inherent_risk_level(self, low_max: int = 4, medium_max: int = 9, high_max: int = 16) -> Optional[str]:
        """Get the inherent risk level based on score."""
        score = self.inherent_risk_score
        if score is None:
            return None
        return self._score_to_level(score, low_max, medium_max, high_max)

    def get_residual_risk_level(self, low_max: int = 4, medium_max: int = 9, high_max: int = 16) -> Optional[str]:
        """Get the residual risk level based on score."""
        score = self.residual_risk_score
        if score is None:
            return None
        return self._score_to_level(score, low_max, medium_max, high_max)


class CustomRiskDefinition(Base):
    """Organization-defined custom risk definitions.

    Stores metadata (title, description, category) for risks created by
    organizations, complementing the static SCF risk catalog. Custom risks
    use auto-generated codes in the format R-ORG-N.
    """
    __tablename__ = "custom_risk_definitions"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    risk_code = Column(String(20), nullable=False)
    title = Column(String(100), nullable=False)
    description = Column(Text, nullable=False)
    category_name = Column(String(50), nullable=False, default='Custom')
    category_color = Column(String(7), nullable=False, default='#6b7280')

    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())
    created_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)

    # Relationships
    organization = relationship("Organization")
    created_by = relationship("User", foreign_keys=[created_by_user_id])

    def __repr__(self):
        return f"<CustomRiskDefinition(org={self.organization_id}, code={self.risk_code}, title={self.title})>"


class CustomRiskControlMapping(Base):
    """Manual mapping between custom risks and scoped controls.

    Allows organizations to link their custom risks (R-ORG-N) to
    scoped controls, since custom risks have no automatic SCF catalog mappings.
    """
    __tablename__ = "custom_risk_control_mappings"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    risk_code = Column(String(20), nullable=False)
    scf_id = Column(String(50), nullable=False)
    # The document that sets the standard this risk is an exception against
    # (PIG R7). A custom risk with a document on its control link is a
    # standards exception, accepted through the same path as any risk.
    document_id = Column(UUID(as_uuid=True), ForeignKey("generated_documents.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    created_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)

    # Relationships
    organization = relationship("Organization")
    created_by = relationship("User", foreign_keys=[created_by_user_id])

    __table_args__ = (
        Index("ix_custom_risk_control_mappings_document_id", "document_id"),
    )

    def __repr__(self):
        return f"<CustomRiskControlMapping(org={self.organization_id}, risk={self.risk_code}, scf_id={self.scf_id})>"


# =============================================================================
# Vendor Management Models (TPRM)
# =============================================================================

class Vendor(Base):
    """Vendor model - represents a third-party vendor/supplier.

    Tracks vendor details, contract information, risk scoring, and
    data classification for Third-Party Risk Management (TPRM).

    Status Workflow:
        prospect -> active -> under_review -> approved -> suspended -> offboarded
    """
    __tablename__ = "vendors"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)

    # Core fields
    name = Column(String(255), nullable=False)
    description = Column(Text)
    website = Column(String(500))
    category = Column(String(100))
    status = Column(String(30), nullable=False, default='prospect')
    criticality = Column(String(20), nullable=False, default='low')

    # Contact information
    contact_name = Column(String(255))
    contact_email = Column(String(255))
    contact_phone = Column(String(50))

    # Contract details
    contract_start_date = Column(Date)
    contract_end_date = Column(Date)
    contract_value = Column(Numeric(12, 2))

    # Risk scoring — one authoritative score, written only from the latest
    # *completed* AI assessment. risk_score_source records which assessment
    # set it (provenance); next_review_date drives the annual-review loop.
    risk_score = Column(Integer)
    risk_level = Column(String(20))
    risk_score_source = Column(UUID(as_uuid=True), ForeignKey("vendor_assessments.id", ondelete="SET NULL", use_alter=True, name="fk_vendors_risk_score_source"), nullable=True)
    risk_scored_at = Column(DateTime(timezone=False))
    next_review_date = Column(Date)
    data_classification = Column(String(50))

    # PIG R4: where the vendor holds our data, what flows down to them by
    # contract, and who is responsible for what.
    data_location = Column(String(255), nullable=True)
    flow_down_requirements = Column(Text, nullable=True)
    shared_responsibility_note = Column(Text, nullable=True)

    # #1321: the public subprocessor list on the trust portal. The switch is
    # the decision to publish the name; purpose and location are the only
    # text published beside it (description and data_location stay internal).
    is_subprocessor = Column(Boolean, nullable=False, default=False, server_default="false")
    subprocessor_purpose = Column(String(255), nullable=True)
    subprocessor_location = Column(String(255), nullable=True)

    # Audit timestamps and user FKs
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())
    created_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))
    updated_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))

    # Relationships
    organization = relationship("Organization", back_populates="vendors")
    created_by = relationship("User", foreign_keys=[created_by_user_id])
    updated_by = relationship("User", foreign_keys=[updated_by_user_id])
    assessments = relationship(
        "VendorAssessment",
        back_populates="vendor",
        foreign_keys="VendorAssessment.vendor_id",
        cascade="all, delete-orphan",
    )
    risk_score_source_assessment = relationship("VendorAssessment", foreign_keys=[risk_score_source], viewonly=True)
    certifications = relationship("VendorCertification", back_populates="vendor", cascade="all, delete-orphan")
    reports = relationship("VendorReport", back_populates="vendor", cascade="all, delete-orphan")
    claim_verifications = relationship("VendorClaimVerification", back_populates="vendor", cascade="all, delete-orphan")
    action_items = relationship("VendorActionItem", back_populates="vendor", cascade="all, delete-orphan")
    compensating_controls = relationship("VendorCompensatingControl", back_populates="vendor", cascade="all, delete-orphan")
    # Systems that reference this vendor. passive_deletes defers to the DB-level
    # ON DELETE SET NULL on systems.vendor_id — deleting a vendor never cascades
    # into (or deletes) its systems; their vendor_id is simply nulled.
    systems = relationship(
        "System",
        back_populates="linked_vendor",
        foreign_keys="System.vendor_id",
        passive_deletes=True,
    )

    def __repr__(self):
        return f"<Vendor(id={self.id}, name={self.name}, status={self.status})>"


class VendorAssessment(Base):
    """VendorAssessment model - THE single vendor assessment record.

    One row per assessment run (AI-driven or manual). AI assessments carry a
    job_id and progress through pending -> running -> completed | failed,
    with the full report (markdown + JSON), RAG status, recommendation and
    research sources stored directly on the row. Legacy manual assessments
    (job_id IS NULL) keep the scheduled/in_progress/completed/cancelled
    lifecycle.

    Residual (authoritative) risk lives in final_risk_score / risk_level;
    inherent risk in inherent_risk_score / inherent_risk_level.
    """
    __tablename__ = "vendor_assessments"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    vendor_id = Column(UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="CASCADE"), nullable=False)

    # Assessment details
    assessment_type = Column(String(50), nullable=False, default='initial')
    assessment_date = Column(Date, nullable=False)
    status = Column(String(30), nullable=False, default='scheduled')

    # AI assessment job tracking (nullable for legacy/manual rows)
    job_id = Column(String(50), unique=True, nullable=True)
    started_at = Column(DateTime(timezone=False))
    completed_at = Column(DateTime(timezone=False))
    error_message = Column(Text)
    triggered_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))

    # Assessment inputs
    data_role = Column(String(30))
    services_used = Column(Text)
    client_name = Column(String(255))
    additional_context = Column(Text)

    # AI assessment outcome + report (content lives here, not in vendor_reports)
    rag_status = Column(String(10))            # GREEN / AMBER / RED
    recommendation = Column(String(30))        # APPROVED / CONDITIONAL / REJECTED
    executive_summary = Column(Text)
    report_markdown = Column(Text)
    report_json = Column(JSONB)
    research_sources = Column(JSONB)
    processing_time_ms = Column(Integer)

    # CIA scores (1-5 scale)
    confidentiality_score = Column(Integer)
    integrity_score = Column(Integer)
    availability_score = Column(Integer)

    # Risk scoring fields (Issue #60)
    breach_score = Column(Integer)
    certification_score = Column(Integer)
    cve_score = Column(Integer)
    regulatory_score = Column(Integer)
    data_handling_score = Column(Integer)
    likelihood = Column(Integer)  # 1-5
    impact = Column(Integer)  # 1-5
    final_risk_score = Column(Integer)  # 1-25
    risk_level = Column(String(20))  # low, medium, high, critical
    ai_analysis = Column(Text)  # Claude-generated summary

    # Inherent/residual risk model (DPSIA Enhancement - Phase 2)
    inherent_risk_score = Column(Integer)
    inherent_risk_level = Column(String(20))
    control_effectiveness_pct = Column(Integer)  # 0-100

    # Findings and outcome
    findings = Column(Text)
    risk_rating = Column(String(20))
    next_assessment_date = Column(Date)

    # Assessor
    assessor_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))

    # Audit timestamps and user FKs
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())
    created_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))
    updated_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))

    # Relationships
    vendor = relationship("Vendor", back_populates="assessments", foreign_keys=[vendor_id])
    assessor = relationship("User", foreign_keys=[assessor_user_id])
    created_by = relationship("User", foreign_keys=[created_by_user_id])
    updated_by = relationship("User", foreign_keys=[updated_by_user_id])
    triggered_by = relationship("User", foreign_keys=[triggered_by_user_id])

    def __repr__(self):
        return f"<VendorAssessment(vendor={self.vendor_id}, type={self.assessment_type}, status={self.status})>"


class VendorCertification(Base):
    """VendorCertification model - tracks vendor compliance certifications.

    Records certifications like ISO 27001, SOC 2, etc. held by vendors.
    """
    __tablename__ = "vendor_certifications"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    vendor_id = Column(UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="CASCADE"), nullable=False)

    # Certification details
    certification_name = Column(String(255), nullable=False)
    certification_body = Column(String(255))
    certificate_number = Column(String(100))
    status = Column(String(30), nullable=False, default='valid')

    # Dates
    issue_date = Column(Date)
    expiry_date = Column(Date)

    # Scope and verification
    scope = Column(Text)
    verification_url = Column(String(500))

    # Audit timestamps and user FKs
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())
    created_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))
    updated_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))

    # Relationships
    vendor = relationship("Vendor", back_populates="certifications")
    created_by = relationship("User", foreign_keys=[created_by_user_id])
    updated_by = relationship("User", foreign_keys=[updated_by_user_id])

    def __repr__(self):
        return f"<VendorCertification(vendor={self.vendor_id}, name={self.certification_name}, status={self.status})>"


# =============================================================================
# Vendor Research Results (AI-Powered TPRM)
# =============================================================================

class VendorResearchResult(Base):
    """VendorResearchResult model - stores AI-powered vendor research job results.

    Each record represents a single research job that queries external sources
    (HIBP, CISA KEV, CVE/NVD, regulatory) for vendor security intelligence.

    Job Status Workflow:
        pending -> running -> completed | partial | failed
    """
    __tablename__ = "vendor_research_results"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    vendor_id = Column(UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="CASCADE"), nullable=False)
    job_id = Column(String(50), unique=True, nullable=False)
    status = Column(String(30), nullable=False, default='pending')

    # Per-source results (JSONB)
    hibp_results = Column(JSONB, default={})
    cisa_kev_results = Column(JSONB, default={})
    cve_nvd_results = Column(JSONB, default={})
    regulatory_results = Column(JSONB, default={})

    # Aggregated output
    summary = Column(Text)
    risk_indicators = Column(JSONB, default={})
    overall_risk_signal = Column(String(20))

    # Per-source status tracking
    source_statuses = Column(JSONB, default={})
    errors = Column(JSONB, default=[])

    # Research metadata
    researched_domain = Column(String(500))
    triggered_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)

    # Timestamps
    started_at = Column(DateTime(timezone=False))
    completed_at = Column(DateTime(timezone=False))
    created_at = Column(DateTime(timezone=False), server_default=func.now())

    # Relationships
    vendor = relationship("Vendor")
    triggered_by = relationship("User", foreign_keys=[triggered_by_user_id])

    def __repr__(self):
        return f"<VendorResearchResult(vendor={self.vendor_id}, job={self.job_id}, status={self.status})>"


class VendorReport(Base):
    """VendorReport model - generated assessment reports for audit evidence."""
    __tablename__ = "vendor_reports"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    vendor_id = Column(UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="CASCADE"), nullable=False)
    assessment_id = Column(UUID(as_uuid=True), ForeignKey("vendor_assessments.id", ondelete="SET NULL"))
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)

    # Report content
    report_type = Column(String(50), nullable=False, default='comprehensive')
    title = Column(String(255), nullable=False)
    content_markdown = Column(Text, nullable=False)
    content_json = Column(JSONB)

    # Risk summary
    risk_score = Column(Integer)
    risk_level = Column(String(20))
    recommendation = Column(String(50))

    # Versioning
    version = Column(Integer, default=1)

    # Audit
    generated_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())

    # Relationships
    vendor = relationship("Vendor", back_populates="reports")
    assessment = relationship("VendorAssessment")
    organization = relationship("Organization")
    generated_by = relationship("User", foreign_keys=[generated_by_user_id])

    def __repr__(self):
        return f"<VendorReport(vendor={self.vendor_id}, type={self.report_type}, version={self.version})>"


# =============================================================================
# Vendor Claim Verification (DPSIA Enhancement - Phase 1)
# =============================================================================

class VendorClaimVerification(Base):
    """Tracks independent verification of vendor claims against research data."""
    __tablename__ = "vendor_claim_verifications"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    vendor_id = Column(UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="CASCADE"), nullable=False)
    assessment_id = Column(UUID(as_uuid=True), ForeignKey("vendor_assessments.id", ondelete="SET NULL"), nullable=True)

    claim_type = Column(String(50), nullable=False)  # certification, breach_disclosure, compliance, security_control
    claim_description = Column(Text, nullable=False)
    verification_status = Column(String(30), nullable=False, default='unverified')  # confirmed, unverified, discrepancy, anomaly
    verification_source = Column(String(255))
    verification_detail = Column(Text)
    evidence_url = Column(String(500))

    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())

    # Relationships
    vendor = relationship("Vendor", back_populates="claim_verifications")
    assessment = relationship("VendorAssessment")

    def __repr__(self):
        return f"<VendorClaimVerification(vendor={self.vendor_id}, type={self.claim_type}, status={self.verification_status})>"


# =============================================================================
# CIA Control Breakdown (DPSIA Enhancement - Phase 2)
# =============================================================================

class VendorCIAControl(Base):
    """Per-control breakdown within CIA triad pillars for vendor assessments."""
    __tablename__ = "vendor_cia_controls"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    assessment_id = Column(UUID(as_uuid=True), ForeignKey("vendor_assessments.id", ondelete="CASCADE"), nullable=False)

    pillar = Column(String(20), nullable=False)  # confidentiality, integrity, availability
    control_name = Column(String(255), nullable=False)  # e.g., "Encryption at Rest", "Access Control Model"
    control_category = Column(String(100))  # e.g., "encryption", "access_control", "audit_logging"
    score = Column(Integer)  # 1-5
    detail = Column(Text)
    evidence = Column(Text)

    created_at = Column(DateTime(timezone=False), server_default=func.now())

    # Relationships
    assessment = relationship("VendorAssessment")

    def __repr__(self):
        return f"<VendorCIAControl(assessment={self.assessment_id}, pillar={self.pillar}, control={self.control_name})>"


# =============================================================================
# Action Items and Compensating Controls (DPSIA Enhancement - Phase 3)
# =============================================================================

class VendorActionItem(Base):
    """An organisation's action item: against a vendor, a control or a risk.

    Vendor assessments raise items against a vendor. An item with no vendor
    is a control deficiency (PIG R8, see ``services/deficiencies.py``): it is
    raised against a scoped control or a risk, and completing it needs a
    retest note.
    """
    __tablename__ = "vendor_action_items"
    __table_args__ = (
        CheckConstraint(
            "vendor_id IS NOT NULL OR status <> 'completed' "
            "OR (retest_note IS NOT NULL AND length(btrim(retest_note)) > 0)",
            name="ck_vendor_action_items_deficiency_retest",
        ),
        Index("ix_vendor_action_items_org_status", "organization_id", "status"),
        Index("ix_vendor_action_items_scoped_control_id", "scoped_control_id"),
        Index("ix_vendor_action_items_capability_test_id", "capability_test_id"),
        #: A deficiency has a number (DEF-0031) and a vendor action item has
        #: none. The column cannot be NOT NULL because both share the table.
        CheckConstraint(
            "(vendor_id IS NULL) = (deficiency_number IS NOT NULL)",
            name="ck_vendor_action_items_deficiency_number",
        ),
        #: Unique inside an organisation, not across the deployment.
        UniqueConstraint(
            "organization_id", "deficiency_number",
            name="uq_vendor_action_items_org_deficiency_number",
        ),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    vendor_id = Column(UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="CASCADE"), nullable=True)
    #: A deficiency's number inside its organisation, shown as DEF-0031. The
    #: UUID stays the key; this is for reading aloud and writing down. Never
    #: set by the application: the database's BEFORE INSERT trigger takes the
    #: next number from ``deficiency_counters`` for every deficiency inserted
    #: without one (revision ``defnum001``), and the value is read back on
    #: insert. NULL on a vendor action item. A number is never changed and
    #: never given to another deficiency.
    deficiency_number = Column(Integer, nullable=True, server_default=FetchedValue())
    scoped_control_id = Column(UUID(as_uuid=True), ForeignKey("scoped_controls.id", ondelete="SET NULL"), nullable=True)
    # The control's SCF id, kept when the control is deleted (domain, gates).
    scf_id = Column(String(50), nullable=True)
    risk_code = Column(String(50), nullable=True)
    assessment_id = Column(UUID(as_uuid=True), ForeignKey("vendor_assessments.id", ondelete="SET NULL"), nullable=True)
    report_id = Column(UUID(as_uuid=True), ForeignKey("vendor_reports.id", ondelete="SET NULL"), nullable=True)

    title = Column(String(255), nullable=False)
    description = Column(Text)
    priority = Column(String(20), nullable=False, default='medium')  # critical, high, medium, low
    status = Column(String(30), nullable=False, default='open')  # open, in_progress, completed, cancelled
    category = Column(String(100))

    owner_name = Column(String(255))
    owner_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    due_date = Column(Date)
    completed_date = Column(Date)
    auto_generated = Column(Boolean, default=False)
    # What raised an automatic deficiency: control_at_risk,
    # composite_insufficient or evidence_rejected (with the evidence id in
    # source_ref). NULL for an item someone raised by hand.
    source = Column(String(30), nullable=True)
    source_ref = Column(String(100), nullable=True)
    retest_note = Column(Text, nullable=True)
    closed_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    # PIG R11: the capability test a deficiency was found in, and why it arose.
    capability_test_id = Column(
        UUID(as_uuid=True), ForeignKey("capability_tests.id", ondelete="SET NULL"), nullable=True
    )
    root_cause = Column(Text, nullable=True)

    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())

    # Relationships
    vendor = relationship("Vendor", back_populates="action_items")
    assessment = relationship("VendorAssessment")
    report = relationship("VendorReport")
    owner_user = relationship("User", foreign_keys=[owner_user_id])
    closed_by = relationship("User", foreign_keys=[closed_by_user_id])

    def __repr__(self):
        return f"<VendorActionItem(vendor={self.vendor_id}, title={self.title}, status={self.status})>"


class DeficiencyCounter(Base):
    """The last deficiency number handed out in an organisation.

    One row per organisation that has ever had a deficiency. The insert
    trigger on ``vendor_action_items`` increments it in the inserting
    transaction, so the row lock makes two deficiencies raised at once take
    different numbers, and one that rolls back gives its number back.
    Deleting a deficiency does not touch it (none is deleted today), which is
    what keeps a number from being given to a second one.
    """
    __tablename__ = "deficiency_counters"

    organization_id = Column(
        UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), primary_key=True,
    )
    last_number = Column(Integer, nullable=False)

    def __repr__(self):
        return f"<DeficiencyCounter(org={self.organization_id}, last={self.last_number})>"


# A database built with ``create_all`` (DB_INIT_MODE other than alembic) gets
# the same numbering trigger as a migrated one; without it the check above
# would refuse every deficiency. Same SQL as revision ``defnum001``.
_DEFICIENCY_NUMBER_FN = DDL("""
CREATE OR REPLACE FUNCTION vendor_action_items_number_deficiency() RETURNS trigger AS $fn$
BEGIN
    IF NEW.vendor_id IS NOT NULL THEN
        RETURN NEW;
    END IF;
    IF NEW.deficiency_number IS NULL THEN
        INSERT INTO deficiency_counters AS c (organization_id, last_number)
        VALUES (NEW.organization_id, 1)
        ON CONFLICT (organization_id) DO UPDATE SET last_number = c.last_number + 1
        RETURNING c.last_number INTO NEW.deficiency_number;
    ELSE
        INSERT INTO deficiency_counters AS c (organization_id, last_number)
        VALUES (NEW.organization_id, NEW.deficiency_number)
        ON CONFLICT (organization_id)
        DO UPDATE SET last_number = greatest(c.last_number, EXCLUDED.last_number);
    END IF;
    RETURN NEW;
END;
$fn$ LANGUAGE plpgsql
""")
_DEFICIENCY_NUMBER_TRIGGER = DDL(
    "CREATE OR REPLACE TRIGGER trg_vendor_action_items_number_deficiency "
    "BEFORE INSERT ON vendor_action_items "
    "FOR EACH ROW EXECUTE FUNCTION vendor_action_items_number_deficiency()"
)
# After every table exists (the trigger sits on one table and writes the
# other). Both statements replace, so a second create_all is harmless.
event.listen(Base.metadata, "after_create", _DEFICIENCY_NUMBER_FN.execute_if(dialect="postgresql"))
event.listen(Base.metadata, "after_create", _DEFICIENCY_NUMBER_TRIGGER.execute_if(dialect="postgresql"))


class VendorCompensatingControl(Base):
    """A compensating control, for a vendor or for one of the organisation's controls.

    Vendor ones document compensation when a vendor fails the certification
    minimum bar. One with no vendor is an organisation compensating control
    (PIG R9, see ``services/compensating_controls.py``): it is recorded
    against a scoped control, and on a material control it needs an accepted
    risk (``risk_code``) with an approval in force.
    """
    __tablename__ = "vendor_compensating_controls"
    __table_args__ = (
        CheckConstraint(
            "vendor_id IS NOT NULL OR scf_id IS NOT NULL",
            name="ck_vendor_compensating_controls_subject",
        ),
        Index("ix_vendor_compensating_controls_org_scf", "organization_id", "scf_id"),
        Index("ix_vendor_compensating_controls_scoped_control_id", "scoped_control_id"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    vendor_id = Column(UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="CASCADE"), nullable=True)
    scoped_control_id = Column(UUID(as_uuid=True), ForeignKey("scoped_controls.id", ondelete="SET NULL"), nullable=True)
    # The control's SCF id, kept when the control is deleted.
    scf_id = Column(String(50), nullable=True)
    # The accepted risk that justifies compensating rather than meeting the control.
    risk_code = Column(String(50), nullable=True)
    assessment_id = Column(UUID(as_uuid=True), ForeignKey("vendor_assessments.id", ondelete="SET NULL"), nullable=True)

    gap_description = Column(Text, nullable=False)
    compensating_control = Column(Text, nullable=False)
    effectiveness_rating = Column(String(20), nullable=False, default='partial')  # full, partial, minimal
    risk_reduction_notes = Column(Text)

    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())

    # Relationships
    vendor = relationship("Vendor", back_populates="compensating_controls")
    assessment = relationship("VendorAssessment")

    def __repr__(self):
        return f"<VendorCompensatingControl(vendor={self.vendor_id}, effectiveness={self.effectiveness_rating})>"


class PostureSnapshot(Base):
    """One organisation's control posture, taken once a month (PIG R10).

    ``period`` is the first day of the month the snapshot was taken in, and
    an organisation has at most one per month. ``counts`` holds in-scope
    controls by implementation status, obligation basis and materiality, and
    open deficiencies; see ``services/due_care.py``. A snapshot is a record:
    nothing updates it once taken.
    """
    __tablename__ = "posture_snapshots"
    __table_args__ = (
        UniqueConstraint("organization_id", "period", name="uq_posture_snapshots_org_period"),
        CheckConstraint("trigger IN ('scheduled', 'manual')", name="ck_posture_snapshots_trigger"),
        CheckConstraint("EXTRACT(DAY FROM period) = 1", name="ck_posture_snapshots_period_month"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    period = Column(Date, nullable=False)
    taken_at = Column(DateTime(timezone=False), nullable=False, server_default=func.now())
    trigger = Column(String(16), nullable=False)
    taken_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    counts = Column(JSONB, nullable=False)

    def __repr__(self):
        return f"<PostureSnapshot(org={self.organization_id}, period={self.period})>"


class CapabilityTest(Base):
    """A test of the organisation's capability (PIG R11).

    An incident response exercise, a continuity test, or another test of
    whether the organisation can do what its controls say: when it was run,
    the scenario, the result and the outcome. Its findings are deficiencies
    (``VendorActionItem.capability_test_id``); see
    ``services/capability_tests.py``. A test is a record: it is corrected,
    never deleted.
    """
    __tablename__ = "capability_tests"
    __table_args__ = (
        CheckConstraint(
            "test_type IN ('incident_response', 'continuity', 'other')", name="ck_capability_tests_type"
        ),
        CheckConstraint(
            "result IN ('passed', 'passed_with_findings', 'failed')", name="ck_capability_tests_result"
        ),
        CheckConstraint(
            "length(btrim(scenario)) > 0 AND length(btrim(outcome)) > 0", name="ck_capability_tests_written"
        ),
        Index("ix_capability_tests_org_tested_on", "organization_id", "tested_on"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    test_type = Column(String(30), nullable=False)
    title = Column(String(255), nullable=False)
    tested_on = Column(Date, nullable=False)
    scenario = Column(Text, nullable=False)
    result = Column(String(30), nullable=False)
    outcome = Column(Text, nullable=False)
    recorded_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=False), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=False), nullable=False, server_default=func.now(), onupdate=func.now())

    def __repr__(self):
        return f"<CapabilityTest(org={self.organization_id}, type={self.test_type}, on={self.tested_on})>"


# =============================================================================
# Audit Log Model
# =============================================================================

class AuditLog(Base):
    """AuditLog model - immutable record of entity-level changes.

    Captures field-level change history for any auditable entity (controls,
    evidence, vendors, risk assessments, etc.) within an organisation.

    The entity_type/entity_id pair is a generic polymorphic reference
    (no FK constraint) so the same table can track changes across all
    entity types without schema coupling.

    Fields:
        - entity_type: The type of entity changed (e.g., 'scoped_control', 'vendor')
        - entity_id: UUID of the changed entity
        - scf_id: Optional SCF control ID for control-related changes
        - action: The action performed (e.g., 'create', 'update', 'delete')
        - field_name: The specific field that changed (nullable for create/delete)
        - old_value/new_value: Serialised before/after values
        - ip_address: Client IP (supports IPv4 and IPv6, max 45 chars)
    """
    __tablename__ = "audit_log"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    entity_type = Column(String(50), nullable=False)
    entity_id = Column(UUID(as_uuid=True), nullable=False)
    scf_id = Column(String(20), nullable=True)
    action = Column(String(20), nullable=False)
    field_name = Column(String(100), nullable=True)
    old_value = Column(Text, nullable=True)
    new_value = Column(Text, nullable=True)
    # Nullable since revision auditlognull01, which made the column match its
    # own ON DELETE SET NULL: deleting a user must not destroy the record of
    # what they did. The model kept saying nullable=False, so an autogenerate
    # would have emitted an alter_column reverting it -- and the append-only
    # trigger's one permitted UPDATE is exactly that anonymisation.
    changed_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    changed_at = Column(DateTime(timezone=True), server_default=func.now())
    ip_address = Column(String(45), nullable=True)
    user_agent = Column(Text, nullable=True)
    action_source = Column(String(20), nullable=True)  # ui, api_key, mcp, system
    request_id = Column(UUID(as_uuid=True), nullable=True)  # Correlates middleware + field-level records

    # Relationships
    organization = relationship("Organization", back_populates="audit_logs")
    changed_by = relationship("User", foreign_keys=[changed_by_user_id])

    def __repr__(self):
        return f"<AuditLog(entity={self.entity_type}/{self.entity_id}, action={self.action}, field={self.field_name})>"


class EvidenceFile(Base):
    """Evidence File model - tracks uploaded evidence artifacts in S3.

    Stores metadata only; actual files live in S3 at the path in s3_key.
    Links to EvidenceTracking via evidence_id (string match, no FK).
    Supports soft deletion for retention/audit requirements.
    """
    __tablename__ = "evidence_files"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    evidence_id = Column(String(50), nullable=False)  # ERL evidence ID (e.g., "ERL-001")

    # Which evidence store these bytes are actually in (ISA 20260912-0930).
    #
    # NULL means legacy: the row predates per-organisation storage, so resolve
    # it the way everything resolved before — the organisation's own config,
    # then the configuration synthesised from the environment. When the column
    # IS set it is authoritative and beats any resolution by organisation,
    # which is what lets a file stay readable from its old store while a copy
    # to a new one is in flight.
    #
    # ondelete is RESTRICT deliberately: a config a file still points at must
    # not be deletable, or the row loses the only record of where its bytes
    # live. SET NULL would silently re-point the file at whatever the
    # organisation happens to be using now, which is a different store.
    storage_config_id = Column(
        UUID(as_uuid=True),
        ForeignKey("evidence_storage_configs.id", ondelete="RESTRICT"),
        nullable=True,
    )

    # File metadata (never the actual file)
    filename = Column(String(255), nullable=False)
    s3_key = Column(String(1024), nullable=False, unique=True)
    content_type = Column(String(100), nullable=False)
    file_size_bytes = Column(Integer, nullable=False)
    sha256_hash = Column(String(64), nullable=True)  # Computed client-side before upload

    # Classification
    classification = Column(String(20), default="internal", server_default="internal", nullable=False)

    # Malware scan status (#217)
    scan_status = Column(String(20), default="pending", server_default="pending", nullable=False)
    scan_details = Column(JSONB, nullable=True)  # {"engine": "clamav", "signature": "...", "message": "..."}

    # Server-side integrity verification (#57).
    #
    # `sha256_hash` above is the uploader's *claim* and is never overwritten —
    # replacing a wrong claim with the right answer would erase the only record
    # that the claim was ever wrong. These four columns hold what the server
    # itself measured over the bytes it fetched back out of storage, and how
    # that measurement relates to the claim. See
    # services/evidence_integrity_service.py for the state vocabulary.
    computed_sha256 = Column(String(64), nullable=True)
    hash_verification_status = Column(String(20), default="pending", server_default="pending", nullable=False)
    hash_verified_at = Column(DateTime(timezone=False), nullable=True)
    hash_verification_details = Column(JSONB, nullable=True)

    # ------------------------------------------------------------------
    # Preparer assertions (#786, #802)
    # ------------------------------------------------------------------
    #
    # Facts only the preparer knows, asserted at upload. Everything above this
    # block is either measured by the server or derived from the object itself;
    # everything in it is a claim a person made about what the artefact *is*.
    #
    # **Every column is nullable, and that is load-bearing.** Back-filling any
    # of them — most temptingly `effective_period_*` from `uploaded_at` — would
    # manufacture an assertion no preparer ever made, and would do it in the one
    # place where the whole point is that a human took responsibility for the
    # claim. "Not asserted" has to stay visibly distinct from "asserted",
    # including in the UI, which is why nothing here carries a server_default.

    # The window the evidence actually covers, as distinct from when it happened
    # to be uploaded (#786). A 2023 access review dragged in this morning is
    # fresh by upload date and three years stale by effective period.
    effective_period_start = Column(Date, nullable=True)
    effective_period_end = Column(Date, nullable=True)

    # What the artefact was drawn from (#802). "E-HRS-16 has 2 files" is not a
    # conclusion: two of two joiners and two of four hundred are different
    # findings, and without a declared population neither is expressible.
    population_size = Column(Integer, nullable=True)
    population_source = Column(Text, nullable=True)

    # How it was drawn (#802). Sampling adequacy is unassessable without these,
    # and an unassessable sample supports nothing.
    sample_size = Column(Integer, nullable=True)
    sample_method = Column(String(100), nullable=True)
    sample_basis = Column(Text, nullable=True)

    # Information Produced by the Entity (#802) — completeness and accuracy of
    # IPE is the most-failed area in Big 4 testing. For a system-generated
    # export the auditor asks who ran it, against which system, on what filter,
    # on what date, and how anyone knows the extract is complete.
    ipe_source_system = Column(String(255), nullable=True)
    ipe_query_or_filter = Column(Text, nullable=True)
    ipe_extracted_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    ipe_extracted_at = Column(DateTime(timezone=False), nullable=True)
    ipe_completeness_check = Column(Text, nullable=True)

    # Lifecycle
    # NOTE: like most datetime columns here, these are naive (timestamp without
    # time zone) and hold UTC instants by convention rather than by type. The
    # UTC designator is added at the serialisation boundary by
    # ``schemas.UtcDateTime``; do not assume a reader can infer the zone from
    # the column. Migrating this class of column to timestamptz is separate work.
    uploaded_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    uploaded_at = Column(DateTime(timezone=False), default=datetime.utcnow, server_default=func.now(), nullable=False)
    expires_at = Column(DateTime(timezone=False), nullable=True)
    is_deleted = Column(Boolean, default=False, server_default="false", nullable=False)
    deleted_at = Column(DateTime(timezone=False), nullable=True)
    deleted_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)

    # Review/approval workflow (#482)
    review_status = Column(String(20), default="not_reviewed", server_default="not_reviewed", nullable=False)
    reviewed_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    reviewed_at = Column(DateTime(timezone=False), nullable=True)
    review_notes = Column(Text, nullable=True)

    # Written from a linked generated document (decided 2026-12-08): the
    # platform snapshots each linked version into the evidence as a Markdown
    # file so the assessments read it as they read an upload. NULL for every
    # upload and webhook file. SET NULL on delete: the evidence outlives its
    # source. See services/evidence_document_snapshots.py.
    source_document_id = Column(
        UUID(as_uuid=True), ForeignKey("generated_documents.id", ondelete="SET NULL"), nullable=True,
    )
    source_document_version_id = Column(
        UUID(as_uuid=True), ForeignKey("document_versions.id", ondelete="SET NULL"), nullable=True,
    )

    # Relationships
    organization = relationship("Organization", back_populates="evidence_files")
    uploaded_by = relationship("User", foreign_keys=[uploaded_by_user_id])
    deleted_by = relationship("User", foreign_keys=[deleted_by_user_id])
    reviewed_by = relationship("User", foreign_keys=[reviewed_by_user_id])
    ipe_extracted_by = relationship("User", foreign_keys=[ipe_extracted_by_user_id])
    validation_result = relationship("EvidenceValidationResult", back_populates="evidence_file", uselist=False, cascade="all, delete-orphan")

    def __repr__(self):
        return f"<EvidenceFile(id={self.id}, evidence_id={self.evidence_id}, filename={self.filename})>"


class WebhookEndpoint(Base):
    """Webhook endpoint for evidence inbox ingestion.

    External systems POST evidence payloads to per-org webhook URLs.
    HMAC-SHA256 signature validation authenticates requests.
    The plaintext secret is stored (not just a hash) because HMAC
    verification requires the server to recompute the signature.
    """
    __tablename__ = "webhook_endpoints"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    name = Column(String(200), nullable=False)
    description = Column(Text, nullable=True)
    #: Encrypted at rest (#947). HMAC verification needs the value back, so this
    #: is reversible encryption, not a hash. secret_prefix stays cleartext for display.
    secret = Column(EncryptedString, nullable=False)  # "whsec_..." for HMAC verification
    secret_prefix = Column(String(12), nullable=False)  # first 12 chars for display
    is_active = Column(Boolean, default=True, server_default="true", nullable=False)
    allowed_evidence_ids = Column(JSON, nullable=True)  # null = allow any evidence_id
    created_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    last_delivery_at = Column(DateTime(timezone=False), nullable=True)
    delivery_count = Column(Integer, default=0, server_default="0", nullable=False)
    rate_limit_per_minute = Column(Integer, nullable=True)  # Per-endpoint rate limit (null = use org/global default)
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())

    # Relationships
    organization = relationship("Organization", back_populates="webhook_endpoints")
    created_by = relationship("User", foreign_keys=[created_by_user_id])
    deliveries = relationship("WebhookDelivery", back_populates="webhook_endpoint", cascade="all, delete-orphan")

    def __repr__(self):
        return f"<WebhookEndpoint(id={self.id}, name={self.name}, active={self.is_active})>"


class WebhookDelivery(Base):
    """Record of a single webhook delivery attempt.

    Every inbound request to the evidence inbox creates a delivery record
    regardless of whether it succeeds or fails. This provides a complete
    audit trail of all webhook traffic.
    """
    __tablename__ = "webhook_deliveries"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    webhook_endpoint_id = Column(UUID(as_uuid=True), ForeignKey("webhook_endpoints.id", ondelete="CASCADE"), nullable=False)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    evidence_id = Column(String(50), nullable=False)
    event_id = Column(String(100), nullable=True)  # sender-provided idempotency key
    payload_json = Column(JSON, nullable=True)
    content_type = Column(String(100), nullable=True)
    signature_valid = Column(Boolean, nullable=False)
    status = Column(String(20), default="received", server_default="received", nullable=False)
    error_message = Column(Text, nullable=True)
    evidence_file_id = Column(UUID(as_uuid=True), ForeignKey("evidence_files.id", ondelete="SET NULL"), nullable=True)
    ip_address = Column(String(45), nullable=True)
    user_agent = Column(String(500), nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    processed_at = Column(DateTime(timezone=False), nullable=True)

    # Relationships
    webhook_endpoint = relationship("WebhookEndpoint", back_populates="deliveries")
    evidence_file = relationship("EvidenceFile")

    def __repr__(self):
        return f"<WebhookDelivery(id={self.id}, endpoint={self.webhook_endpoint_id}, status={self.status})>"


class EvidenceValidationResult(Base):
    """Validation result for a single evidence file.

    Stores structured findings from the four validation rules:
    1. catalog_exists — evidence_id is a known ERL entry
    2. content_type_ok — MIME type in allowed set
    3. field_coverage — JSON payload field completeness
    4. freshness — file age vs collection frequency

    One result per EvidenceFile (unique constraint on evidence_file_id).
    Overall status = worst level across all findings.
    """
    __tablename__ = "evidence_validation_results"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    evidence_file_id = Column(UUID(as_uuid=True), ForeignKey("evidence_files.id", ondelete="CASCADE"), nullable=False, unique=True)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    evidence_id = Column(String(50), nullable=False)
    status = Column(String(20), nullable=False)  # valid, warning, partial, invalid
    completeness_score = Column(Numeric(5, 4), nullable=True)  # 0.0-1.0
    findings = Column(JSONB, nullable=False, default=list)
    validation_source = Column(String(30), nullable=False)  # webhook, manual_upload
    validated_at = Column(DateTime(timezone=False), server_default=func.now(), nullable=False)

    # Relationships
    evidence_file = relationship("EvidenceFile", back_populates="validation_result")
    organization = relationship("Organization", back_populates="evidence_validation_results")

    def __repr__(self):
        return f"<EvidenceValidationResult(file={self.evidence_file_id}, status={self.status})>"


class EvidenceHealthConfig(Base):
    """Per-org evidence staleness threshold configuration.

    Allows organisations to override default staleness thresholds
    for specific evidence items. Used by the Evidence Health Dashboard (#220).

    TOMBSTONE (#789 audit lane) — this table has a read path and no write path.
    Nothing in the API or the UI creates a row; the only way one exists is a
    direct INSERT. That is deliberate for now: it gives support a lever for a
    one-off exception without promising self-serve threshold editing, which is
    a product decision nobody has taken.

    Two things follow, and both are load-bearing:

    * ``staleness_critical_days`` is read by nothing at all. The amber/red split
      is derived (1.5x the warning threshold, ``evidence_health._calculate_status``),
      so this column can only ever disagree with the code. Do not start reading
      it without deciding which of the two wins.
    * ``staleness_warning_days`` outranks the frequency vocabulary when a row
      exists. Anyone building the missing write path has to surface that — an
      override that silently beats the cadence an organisation configured is
      exactly the class of bug #783 was about.
    """
    __tablename__ = "evidence_health_config"
    __table_args__ = (
        UniqueConstraint('organization_id', 'evidence_id', name='uq_evidence_health_config_org_evidence'),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    evidence_id = Column(String(50), nullable=False)
    staleness_warning_days = Column(Integer, nullable=False, default=30)
    staleness_critical_days = Column(Integer, nullable=False, default=60)
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())

    # Relationships
    organization = relationship("Organization")

    def __repr__(self):
        return f"<EvidenceHealthConfig(org={self.organization_id}, evidence={self.evidence_id})>"


class EvidenceAssessment(Base):
    """AI-based content assessment of an evidence file.

    Evaluates whether uploaded evidence content actually satisfies
    the control requirements it's mapped to. Runs asynchronously
    after upload, stores structured findings with full audit trail.

    One assessment per EvidenceFile (unique constraint on evidence_file_id).
    Assessment is advisory only — never auto-approves or rejects.
    """
    __tablename__ = "evidence_assessments"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    evidence_file_id = Column(UUID(as_uuid=True), ForeignKey("evidence_files.id", ondelete="CASCADE"), nullable=False, unique=True)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    evidence_id = Column(String(50), nullable=False)  # ERL evidence ID

    # Assessment result
    status = Column(String(20), default="pending", server_default="pending", nullable=False)  # pending, processing, sufficient, partial, insufficient, unassessable, error
    relevance_score = Column(Numeric(5, 2), nullable=True)  # 0.00-100.00
    findings = Column(JSONB, nullable=False, default=list)  # [{category, level, message, control_id, suggestion}]
    summary = Column(Text, nullable=True)  # Human-readable assessment summary

    # Per-assessment-objective findings — the AO-grounded verdict (#881 WS2).
    # [{ao_id, suggested_designation, rationale, suggestion}]. Denormalized from
    # the current version row so the detail view and the review queue read one
    # table; the frozen copy lives on EvidenceAssessmentVersion.
    ao_findings = Column(JSONB, nullable=False, default=list, server_default="[]")
    gap_count = Column(SmallInteger, nullable=False, default=0, server_default="0")
    cannot_assess_count = Column(SmallInteger, nullable=False, default=0, server_default="0")

    # Evidence currency, as read out of the document by the model. This is the
    # date the CONTENT is effective, not the upload date, and it is null
    # whenever the model could not determine one — a guessed date in a
    # compliance record is worse than no date. It never propagates to
    # EvidenceFile.effective_period_start/end: those are preparer assertions
    # and must stay human-asserted.
    evidence_effective_date = Column(Date, nullable=True)
    effective_date_source = Column(Text, nullable=True)  # where in the document the date was found
    # Server-computed from evidence_effective_date (>365 days). NULL when there
    # is no date to measure — not False, which would read as "this is current".
    age_exceeds_12_months = Column(Boolean, nullable=True)

    # Only the head of the document was assessed. Wave 1 (#881) carried this
    # inside the findings JSONB because the column did not exist; it is a real
    # column now and the JSONB carrier is no longer the source of truth.
    truncated = Column(Boolean, nullable=False, default=False, server_default="false")
    # Which bytes this verdict was computed over. Lets the cache gate compare
    # hashes instead of merely checking that a hash exists.
    assessed_file_sha256 = Column(String(64), nullable=True)
    # Why the pipeline could not assess the file at all (extraction failure,
    # every objective unassessable). Empty for every other status.
    unassessable_reason = Column(Text, nullable=True)

    # Audit trail (frozen inference chain)
    model_id = Column(String(100), nullable=True)  # e.g. "claude-sonnet-4-6"
    prompt_hash = Column(String(64), nullable=True)  # SHA-256 of the full prompt
    # Which prompt template produced this verdict. The hash above proves a
    # specific prompt was used; it cannot tell an auditor *which release* of
    # the template that was, and it cannot be searched for "every verdict
    # produced before we fixed the prompt". Nullable because rows written
    # before this column existed have no knowable version — writing a guess
    # into an audit trail is worse than writing nothing.
    prompt_version = Column(String(16), nullable=True)  # services.assessment_prompts.PROMPT_VERSION
    control_context_hash = Column(String(64), nullable=True)  # SHA-256 of assembled control context
    framework_version = Column(String(50), nullable=True)  # SCF catalog version used
    input_token_count = Column(Integer, nullable=True)
    output_token_count = Column(Integer, nullable=True)
    cost_cents = Column(Numeric(8, 4), nullable=True)
    processing_time_ms = Column(Integer, nullable=True)

    # Source tracking
    assessment_source = Column(String(30), nullable=False, default="on_demand")  # on_demand, auto, bulk
    requested_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)

    # Version pointer. The row above is a mutable read cache; the immutable
    # record of every verdict this file has ever received lives in
    # evidence_assessment_versions. use_alter defers the constraint because the
    # two tables reference each other.
    current_version_id = Column(
        UUID(as_uuid=True),
        ForeignKey(
            "evidence_assessment_versions.id",
            ondelete="SET NULL",
            use_alter=True,
            name="fk_evidence_assessments_current_version",
        ),
        nullable=True,
    )
    version_number = Column(Integer, nullable=False, default=0, server_default="0")  # 0 = never assessed

    # Human review of the AI verdict, denormalized from the current version so
    # the review queue and the quality-axis SQL need no join. NULL here is the
    # definition of "awaiting review".
    review_decision = Column(String(16), nullable=True)  # confirmed, overridden
    reviewed_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    reviewed_at = Column(DateTime(timezone=False), nullable=True)

    # Lifecycle
    assessed_at = Column(DateTime(timezone=False), nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now(), nullable=False)

    # Relationships
    evidence_file = relationship("EvidenceFile", backref="assessment")
    organization = relationship("Organization", back_populates="evidence_assessments")
    requested_by = relationship("User", foreign_keys=[requested_by_user_id])
    # Two FKs to users now, so both relationships must name theirs. post_update
    # breaks the insert-order cycle with the versions table.
    reviewed_by = relationship("User", foreign_keys=[reviewed_by_user_id])
    current_version = relationship(
        "EvidenceAssessmentVersion",
        foreign_keys=[current_version_id],
        post_update=True,
    )

    def __repr__(self):
        return f"<EvidenceAssessment(file={self.evidence_file_id}, status={self.status})>"


class EvidenceAssessmentVersion(Base):
    """One frozen AI verdict for an evidence file, plus its provenance.

    ``evidence_assessments`` is unique per evidence_file_id and is rewritten in
    place on every re-assessment, so before this table each re-run destroyed
    the previous verdict *and* the inference chain that produced it — the model
    id, the prompt hash, the control context, the findings a reviewer may have
    already acted on. An assessment history that can be overwritten is not an
    audit trail.

    Rows here are append-only, enforced by database triggers (revision
    ``evassessver1``), with exactly one permitted mutation: the review block
    below, written once, NULL -> set. A corrected verdict is a new version, not
    an edit.

    ``schema_version`` says which contract produced the row: 1 for verdicts
    backfilled from the pre-AO era (file-level findings only), 2 for
    AO-grounded verdicts. Backfilled rows are labelled honestly rather than
    being dressed up as something they are not.
    """
    __tablename__ = "evidence_assessment_versions"
    __table_args__ = (
        # Also the concurrency guard for the write protocol: two workers
        # racing to append version N both compute current+1, and the loser
        # gets an integrity error instead of a duplicate history entry.
        UniqueConstraint(
            'assessment_id', 'version_number',
            name='uq_evidence_assessment_versions_assessment_version',
        ),
        Index('ix_evidence_assessment_versions_org_file', 'organization_id', 'evidence_file_id'),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    assessment_id = Column(UUID(as_uuid=True), ForeignKey("evidence_assessments.id", ondelete="CASCADE"), nullable=False)
    # Denormalized so history can be listed for a file without joining the parent.
    evidence_file_id = Column(UUID(as_uuid=True), ForeignKey("evidence_files.id", ondelete="CASCADE"), nullable=False)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    evidence_id = Column(String(50), nullable=False)  # ERL evidence ID

    version_number = Column(Integer, nullable=False)  # 1-based, monotonic per assessment_id
    schema_version = Column(Integer, nullable=False, default=2, server_default="2")  # 1 = legacy backfill, 2 = AO-grounded

    # Verdict snapshot
    status = Column(String(20), nullable=False)  # sufficient, partial, insufficient, unassessable, error
    relevance_score = Column(Numeric(5, 2), nullable=True)
    summary = Column(Text, nullable=True)
    findings = Column(JSONB, nullable=False, default=list, server_default="[]")  # file-level findings
    ao_findings = Column(JSONB, nullable=False, default=list, server_default="[]")  # [{ao_id, suggested_designation, rationale, suggestion}]
    gap_count = Column(SmallInteger, nullable=False, default=0, server_default="0")
    cannot_assess_count = Column(SmallInteger, nullable=False, default=0, server_default="0")

    # AI-extracted currency of the evidence CONTENT. Never written back to
    # EvidenceFile.effective_period_start/end — those are preparer assertions.
    evidence_effective_date = Column(Date, nullable=True)
    effective_date_source = Column(Text, nullable=True)
    age_exceeds_12_months = Column(Boolean, nullable=True)  # server-computed; NULL when no date

    truncated = Column(Boolean, nullable=False, default=False, server_default="false")
    unassessable_reason = Column(Text, nullable=True)

    # Frozen provenance — the inference chain, as it stood when this verdict
    # was reached. Nothing here is recomputed on read.
    model_id = Column(String(100), nullable=True)
    prompt_hash = Column(String(64), nullable=True)
    prompt_version = Column(String(16), nullable=True)
    control_context_hash = Column(String(64), nullable=True)
    framework_version = Column(String(50), nullable=True)
    input_token_count = Column(Integer, nullable=True)
    output_token_count = Column(Integer, nullable=True)
    cost_cents = Column(Numeric(8, 4), nullable=True)
    processing_time_ms = Column(Integer, nullable=True)
    assessed_file_sha256 = Column(String(64), nullable=True)  # the bytes this verdict was computed over

    assessment_source = Column(String(30), nullable=False, default="on_demand", server_default="on_demand")  # on_demand, auto, bulk, ingest, review_revision
    requested_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    assessed_at = Column(DateTime(timezone=False), nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now(), nullable=False)

    # Review block — the ONLY mutable part of this row, and only once.
    review_decision = Column(String(16), nullable=True)  # confirmed, overridden
    review_reason = Column(Text, nullable=True)
    reviewed_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    reviewed_at = Column(DateTime(timezone=False), nullable=True)
    # [{ao_id, ai_designation, human_designation, note}]. ai_designation is
    # snapshotted by the server from this row's ao_findings, never accepted
    # from the client — otherwise the record of what the AI said is written by
    # the person disagreeing with it.
    ao_overrides = Column(JSONB, nullable=True)

    # Relationships (one-way: the counterpart classes are not modified here)
    assessment = relationship("EvidenceAssessment", foreign_keys=[assessment_id])
    organization = relationship("Organization")
    requested_by = relationship("User", foreign_keys=[requested_by_user_id])
    reviewed_by = relationship("User", foreign_keys=[reviewed_by_user_id])

    def __repr__(self):
        return (
            f"<EvidenceAssessmentVersion(file={self.evidence_file_id}, "
            f"v={self.version_number}, status={self.status})>"
        )


class EvidenceAssessmentShadowVerdict(Base):
    """What a second engine said about a file the primary engine had already judged.

    An organisation on the ``jev_shadow`` evidence-assessment engine gets the
    LLM verdict exactly as before — it is what the reviewer sees and what the
    composites roll up. Afterwards the same file, context and objectives are
    put to Jev (TypeSafe System One), and Jev's answer lands HERE, next to the
    version it shadows, together with an objective-by-objective comparison.

    A separate table rather than a column on the version row for two reasons.
    The version table is append-only by trigger and is the audit trail of what
    the platform asserted; a shadow verdict asserts nothing, so it does not
    belong in that record. And a shadow run that fails must still leave a row
    (``error`` set, ``status`` NULL) — the point of shadow mode is to find out
    whether the second engine can be trusted, and "it fell over on 8% of files"
    is part of that answer.

    Rows are never updated. A re-assessment of the file produces a new version
    and a new shadow row against it.
    """
    __tablename__ = "evidence_assessment_shadow_verdicts"
    __table_args__ = (
        Index('ix_evidence_assessment_shadow_verdicts_org_created', 'organization_id', 'created_at'),
        Index('ix_evidence_assessment_shadow_verdicts_file', 'evidence_file_id'),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    assessment_id = Column(UUID(as_uuid=True), ForeignKey("evidence_assessments.id", ondelete="CASCADE"), nullable=False)
    # The frozen primary verdict this row shadows. NULL when the primary
    # verdict could not be stored (no assessment row at write time).
    version_id = Column(UUID(as_uuid=True), ForeignKey("evidence_assessment_versions.id", ondelete="CASCADE"), nullable=True)
    evidence_file_id = Column(UUID(as_uuid=True), ForeignKey("evidence_files.id", ondelete="CASCADE"), nullable=False)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    evidence_id = Column(String(50), nullable=False)  # ERL evidence ID

    engine = Column(String(20), nullable=False, default="jev", server_default="jev")
    model_id = Column(String(100), nullable=True)
    question_set_version = Column(String(16), nullable=True)

    # The shadow verdict. All NULL/empty when `error` is set.
    status = Column(String(20), nullable=True)  # sufficient, partial, insufficient, unassessable
    relevance_score = Column(Numeric(5, 2), nullable=True)
    ao_findings = Column(JSONB, nullable=False, default=list, server_default="[]")  # [{ao_id, suggested_designation, confidence, probabilities}]
    gap_count = Column(SmallInteger, nullable=False, default=0, server_default="0")
    cannot_assess_count = Column(SmallInteger, nullable=False, default=0, server_default="0")
    low_confidence_count = Column(SmallInteger, nullable=False, default=0, server_default="0")
    confidence_cutoff = Column(Numeric(4, 3), nullable=True)

    # Objective-by-objective agreement with the primary verdict; see
    # services.jev_assessment.compare for the shape. NULL on error.
    comparison = Column(JSONB, nullable=True)

    state_truncated = Column(Boolean, nullable=False, default=False, server_default="false")
    input_token_count = Column(Integer, nullable=True)
    output_token_count = Column(Integer, nullable=True)
    cost_cents = Column(Numeric(8, 4), nullable=True)
    processing_time_ms = Column(Integer, nullable=True)

    # Set when the shadow run did not produce a verdict. The primary verdict is
    # unaffected either way.
    error = Column(Text, nullable=True)

    created_at = Column(DateTime(timezone=False), server_default=func.now(), nullable=False)

    assessment = relationship("EvidenceAssessment", foreign_keys=[assessment_id])
    version = relationship("EvidenceAssessmentVersion", foreign_keys=[version_id])
    organization = relationship("Organization")

    def __repr__(self):
        return (
            f"<EvidenceAssessmentShadowVerdict(file={self.evidence_file_id}, "
            f"engine={self.engine}, status={self.status}, error={bool(self.error)})>"
        )


class EvidenceWindowAssessment(Base):
    """Windowed multi-file AI assessment of evidence.

    Scores an evidence object over a time window (derived from
    EvidenceTracking.frequency via STALENESS_THRESHOLDS) as a portfolio of
    files, rather than scoring each file in isolation. Complements per-file
    EvidenceAssessment which remains as a diagnostic layer.

    One row per (organization_id, evidence_id, window_start, window_end).
    The window_hash field fingerprints the file set inside the window so
    repeat assessments with unchanged content can cache-hit.
    """
    __tablename__ = "evidence_window_assessments"
    __table_args__ = (
        UniqueConstraint(
            'organization_id', 'evidence_id', 'window_start', 'window_end',
            name='uq_evidence_window_assessments_org_ev_window',
        ),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    evidence_id = Column(String(50), nullable=False)

    # Window definition
    window_start = Column(DateTime(timezone=False), nullable=False)
    window_end = Column(DateTime(timezone=False), nullable=False)
    frequency_used = Column(String(20), nullable=False)

    # File + source + artifact-type portfolio snapshot
    file_ids = Column(JSONB, nullable=False, default=list, server_default="[]")
    source_coverage = Column(JSONB, nullable=False, default=dict, server_default="{}")
    artifact_type_coverage = Column(JSONB, nullable=False, default=dict, server_default="{}")
    expected_artifact_types = Column(JSONB, nullable=False, default=list, server_default="[]")

    # Assessment result
    # status values: pending, processing, sufficient, partial, insufficient,
    # insufficient_sample, unassessable, error
    status = Column(String(30), default="pending", server_default="pending", nullable=False)
    relevance_score = Column(Numeric(5, 2), nullable=True)
    findings = Column(JSONB, nullable=False, default=list, server_default="[]")
    summary = Column(Text, nullable=True)

    # Window verdict v2 (parity with EvidenceAssessment, #881 contract).
    # schema_version says which contract the verdict columns follow: 1 for
    # rows written before objectives reached the window prompt (backfilled by
    # the migration), 2 from WINDOW_SCHEMA_VERSION onward. ao_findings holds
    # one advisory entry per assessment objective, each naming the file ids
    # it relied on; the two counts are denormalised from it for the review
    # queue's ordering. unassessable_reason is set when the derived status is
    # 'unassessable'. file_effective_dates carries the model's per-file
    # extraction of each document's own effective date — never the preparer's
    # asserted period, which is human-asserted and lives on EvidenceFile.
    schema_version = Column(Integer, nullable=False, default=2, server_default="1")
    ao_findings = Column(JSONB, nullable=False, default=list, server_default="[]")
    gap_count = Column(Integer, nullable=False, default=0, server_default="0")
    cannot_assess_count = Column(Integer, nullable=False, default=0, server_default="0")
    unassessable_reason = Column(Text, nullable=True)
    file_effective_dates = Column(JSONB, nullable=False, default=list, server_default="[]")
    # Why each file in file_ids is in this window and how it was used:
    # {file_id: {rule, uploaded_at, effective_period_start/end, in_prompt,
    # represented_by, omitted_reason, truncated}}. Sibling to file_ids rather
    # than a replacement for it — file_ids stays the flat snapshot every
    # existing consumer reads.
    file_membership = Column(JSONB, nullable=False, default=dict, server_default="{}")

    # Audit trail (frozen inference chain)
    model_id = Column(String(100), nullable=True)
    prompt_hash = Column(String(64), nullable=True)
    # See EvidenceAssessment.prompt_version — same rationale, same nullability.
    # Window rows carry WINDOW_PROMPT_VERSION; a value of 2.0.0 or lower
    # predates that constant and marks a schema_version 1 verdict.
    prompt_version = Column(String(16), nullable=True)
    control_context_hash = Column(String(64), nullable=True)
    framework_version = Column(String(50), nullable=True)
    window_hash = Column(String(64), nullable=True)
    input_token_count = Column(Integer, nullable=True)
    output_token_count = Column(Integer, nullable=True)
    cost_cents = Column(Numeric(8, 4), nullable=True)
    processing_time_ms = Column(Integer, nullable=True)

    # Source tracking
    assessment_source = Column(String(30), nullable=False, default="on_demand", server_default="on_demand")
    requested_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)

    # Lifecycle
    assessed_at = Column(DateTime(timezone=False), nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now(), nullable=False)

    # Per-window review workflow (M4 PR 1, #574). Mirrors the legacy
    # EvidenceFile.review_status fields. Coexists with them — no dual-write.
    # Cutover gated by ENABLE_PER_WINDOW_REVIEW (introduced in M4 PR 2).
    review_status = Column(
        String(20),
        default="not_reviewed",
        server_default="not_reviewed",
        nullable=False,
    )
    reviewed_by_user_id = Column(
        UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    reviewed_at = Column(DateTime(timezone=False), nullable=True)
    review_notes = Column(Text, nullable=True)

    # Version pointer (parity with EvidenceAssessment). The row above is a
    # mutable read cache; the immutable record of every verdict this window
    # has received lives in evidence_window_assessment_versions. use_alter
    # defers the constraint because the two tables reference each other.
    current_version_id = Column(
        UUID(as_uuid=True),
        ForeignKey(
            "evidence_window_assessment_versions.id",
            ondelete="SET NULL",
            use_alter=True,
            name="fk_evidence_window_assessments_current_version",
        ),
        nullable=True,
    )
    version_number = Column(Integer, nullable=False, default=0, server_default="0")  # 0 = never assessed

    # Human confirmation of the AI VERDICT, denormalised from the current
    # version so the review queue and the KSI SQL need no join. NULL is the
    # definition of "awaiting a decision". Distinct from review_status above:
    # that is the organisation's acceptance verb for the evidence
    # (approved / rejected / needs_revision); this is whether a person has
    # stood behind the AI's reading of it (confirmed / overridden). The
    # verdict_reviewed_* names exist because reviewed_by_user_id and
    # reviewed_at are already taken by the acceptance workflow.
    review_decision = Column(String(16), nullable=True)  # confirmed, overridden
    review_reason = Column(Text, nullable=True)
    verdict_reviewed_by_user_id = Column(
        UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    verdict_reviewed_at = Column(DateTime(timezone=False), nullable=True)

    # Relationships
    organization = relationship("Organization")
    requested_by = relationship("User", foreign_keys=[requested_by_user_id])
    reviewed_by = relationship("User", foreign_keys=[reviewed_by_user_id])
    verdict_reviewed_by = relationship("User", foreign_keys=[verdict_reviewed_by_user_id])
    current_version = relationship(
        "EvidenceWindowAssessmentVersion",
        foreign_keys=[current_version_id],
        post_update=True,
    )

    def __repr__(self):
        return (
            f"<EvidenceWindowAssessment(org={self.organization_id}, "
            f"evidence={self.evidence_id}, status={self.status})>"
        )


class EvidenceWindowAssessmentVersion(Base):
    """One frozen AI verdict for an evidence window, plus its provenance.

    ``evidence_window_assessments`` is unique per (org, evidence, window) and
    is rewritten in place on every re-run, so before this table each re-run
    destroyed the previous verdict and the inference chain that produced it.
    Mirrors ``EvidenceAssessmentVersion``: rows are append-only under
    database triggers (revision ``winasver1``), with exactly one permitted
    mutation — the review block, written once, NULL -> set. A corrected
    verdict is a new version, not an edit.

    ``schema_version`` says which contract produced the row: 1 for verdicts
    from the pre-objective window prompt (portfolio findings only), 2 for
    AO-grounded verdicts with per-file attribution.
    """
    __tablename__ = "evidence_window_assessment_versions"
    __table_args__ = (
        # Also the concurrency guard: two workers racing to append version N
        # both compute current+1, and the loser gets an integrity error
        # instead of a duplicate history entry.
        UniqueConstraint(
            'window_assessment_id', 'version_number',
            name='uq_evidence_window_assessment_versions_assessment_version',
        ),
        Index('ix_evidence_window_assessment_versions_org_evidence', 'organization_id', 'evidence_id'),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    window_assessment_id = Column(
        UUID(as_uuid=True),
        ForeignKey("evidence_window_assessments.id", ondelete="CASCADE"),
        nullable=False,
    )
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    evidence_id = Column(String(50), nullable=False)

    version_number = Column(Integer, nullable=False)  # 1-based, monotonic per window_assessment_id
    schema_version = Column(Integer, nullable=False, default=2, server_default="2")

    # The window this verdict was reached over, frozen with it.
    window_start = Column(DateTime(timezone=False), nullable=False)
    window_end = Column(DateTime(timezone=False), nullable=False)
    frequency_used = Column(String(20), nullable=False)
    file_ids = Column(JSONB, nullable=False, default=list, server_default="[]")
    file_membership = Column(JSONB, nullable=False, default=dict, server_default="{}")

    # Verdict snapshot
    status = Column(String(30), nullable=False)
    relevance_score = Column(Numeric(5, 2), nullable=True)
    summary = Column(Text, nullable=True)
    findings = Column(JSONB, nullable=False, default=list, server_default="[]")
    ao_findings = Column(JSONB, nullable=False, default=list, server_default="[]")
    gap_count = Column(Integer, nullable=False, default=0, server_default="0")
    cannot_assess_count = Column(Integer, nullable=False, default=0, server_default="0")
    file_effective_dates = Column(JSONB, nullable=False, default=list, server_default="[]")
    unassessable_reason = Column(Text, nullable=True)

    # Frozen provenance — nothing here is recomputed on read.
    model_id = Column(String(100), nullable=True)
    prompt_hash = Column(String(64), nullable=True)
    prompt_version = Column(String(16), nullable=True)
    control_context_hash = Column(String(64), nullable=True)
    framework_version = Column(String(50), nullable=True)
    window_hash = Column(String(64), nullable=True)
    input_token_count = Column(Integer, nullable=True)
    output_token_count = Column(Integer, nullable=True)
    cost_cents = Column(Numeric(8, 4), nullable=True)
    processing_time_ms = Column(Integer, nullable=True)

    assessment_source = Column(String(30), nullable=False, default="on_demand", server_default="on_demand")
    requested_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    assessed_at = Column(DateTime(timezone=False), nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now(), nullable=False)

    # Review block — the ONLY mutable part of this row, and only once.
    review_decision = Column(String(16), nullable=True)  # confirmed, overridden
    review_reason = Column(Text, nullable=True)
    reviewed_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    reviewed_at = Column(DateTime(timezone=False), nullable=True)
    # [{ao_id, ai_designation, human_designation, note}]. ai_designation is
    # snapshotted by the server from this row's ao_findings, never accepted
    # from the client.
    ao_overrides = Column(JSONB, nullable=True)

    window_assessment = relationship("EvidenceWindowAssessment", foreign_keys=[window_assessment_id])
    organization = relationship("Organization")
    requested_by = relationship("User", foreign_keys=[requested_by_user_id])
    reviewed_by = relationship("User", foreign_keys=[reviewed_by_user_id])

    def __repr__(self):
        return (
            f"<EvidenceWindowAssessmentVersion(window={self.window_assessment_id}, "
            f"v={self.version_number}, status={self.status})>"
        )


class ControlAssessmentComposite(Base):
    """Per-control rollup of EvidenceWindowAssessment rows.

    One row per (organization_id, scf_id). Computed asynchronously in Celery
    when EvidenceWindowAssessment rows transition to a terminal status.
    Materialised projection — never edited in place; always recomputed.

    See M3 design spec (#575) ISC-1..6 for the data-model contract and
    ISC-7..11 for the rollup algorithm encoded in
    ``services.composite_service``.
    """
    __tablename__ = "control_assessment_composites"
    __table_args__ = (
        UniqueConstraint(
            'organization_id', 'scf_id',
            name='uq_control_assessment_composites_org_scf',
        ),
        Index(
            'ix_control_assessment_composites_org_status',
            'organization_id', 'composite_status',
        ),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(
        UUID(as_uuid=True),
        ForeignKey("organizations.id", ondelete="CASCADE"),
        nullable=False,
    )
    # scf_id matches SCFCatalogControl.scf_id (natural key, not FK because
    # catalog tables are read-only reference data).
    scf_id = Column(String(20), nullable=False)

    # composite_status enum values per ISC-4:
    #   sufficient, partial, insufficient, insufficient_sample,
    #   pending, no_evidence
    composite_status = Column(String(30), nullable=False)
    # 0.00-100.00; NULL when status in {pending, no_evidence,
    # insufficient_sample}.
    composite_score = Column(Numeric(5, 2), nullable=True)

    # Provenance — references back to the EvidenceWindowAssessment rows folded
    # into this composite. Stored as JSONB arrays rather than relationships
    # because the composite is a materialised projection.
    included_window_ids = Column(
        JSONB, nullable=False, default=list, server_default="[]",
    )
    included_evidence_ids = Column(
        JSONB, nullable=False, default=list, server_default="[]",
    )
    # Each entry is a dict with at least {evidence_id, reason}; may also carry
    # artifact_type when the gap is a missing mandatory artifact type.
    mandatory_gaps = Column(
        JSONB, nullable=False, default=list, server_default="[]",
    )

    # Bumped in code (composite_service.CURRENT_COMPUTATION_VERSION) when the
    # rollup algorithm changes. Older rows become eligible for unconditional
    # recompute on the next trigger.
    computation_version = Column(Integer, nullable=False, default=1)
    computed_at = Column(DateTime(timezone=False), nullable=False)
    created_at = Column(
        DateTime(timezone=False), server_default=func.now(), nullable=False,
    )
    updated_at = Column(
        DateTime(timezone=False),
        server_default=func.now(),
        onupdate=func.now(),
        nullable=False,
    )

    organization = relationship("Organization")

    def __repr__(self):
        return (
            f"<ControlAssessmentComposite(org={self.organization_id}, "
            f"scf_id={self.scf_id}, status={self.composite_status})>"
        )


class UserScopePreferences(Base):
    """Per-user, per-org audit scope preferences (persistent framework filter)."""
    __tablename__ = 'user_scope_preferences'

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    user_id = Column(UUID(as_uuid=True), ForeignKey('users.id', ondelete='CASCADE'), nullable=False)
    org_id = Column(UUID(as_uuid=True), ForeignKey('organizations.id', ondelete='CASCADE'), nullable=False)
    active_frameworks = Column(ARRAY(String), nullable=False, server_default='{}')
    audit_mode_locked = Column(Boolean, nullable=False, default=False)
    audit_label = Column(String, nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False)

    __table_args__ = (
        UniqueConstraint('user_id', 'org_id', name='uq_user_scope_preferences'),
    )


# =============================================================================
# Organisational Journey — the staged path an organisation walks
# =============================================================================


class JourneyStageState(str, Enum):
    """
    Where one stage of an organisation's journey stands.

    The progression is LOCKED -> ACTIVE -> AWAITING_ATTESTATION -> PASSED.

    AWAITING_ATTESTATION exists because a stage never advances on computed
    evidence alone. The platform can see that the mechanical preconditions are
    met; it cannot see whether the control owners could explain their controls
    with nobody helping them. That judgement is a named person's signature,
    recorded in `attested_by_user_id`, and nothing in this codebase may write
    PASSED without one.

    PASSED_CONDITIONAL is a stage signed off with named items still outstanding
    — typically something that needs calendar time rather than effort. It
    carries a `target_date` by which those items are expected to land.
    """
    LOCKED = "locked"
    ACTIVE = "active"
    AWAITING_ATTESTATION = "awaiting_attestation"
    PASSED = "passed"
    PASSED_CONDITIONAL = "passed_conditional"

    @classmethod
    def values(cls) -> List[str]:
        return [s.value for s in cls]


class OrgJourney(Base):
    """
    One organisation's journey: an ordered path of stages it is walking.

    The platform ships the *engine*, never the journey. A journey's stages are
    per-organisation data, imported from a template by whoever holds the
    practitioner relationship. A rival consultancy imports their own template;
    nothing about the stages is compiled into the product.

    `activated_at` is the difference between a road and a map. Until it is set,
    the organisation can see the shape of the journey — every stage, in order,
    with what each one will ask of them — but no stage is in progress. That is
    deliberate: an organisation without a practitioner still gets to see where
    it is going.
    """
    __tablename__ = 'org_journeys'

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey('organizations.id', ondelete='CASCADE'), nullable=False)
    name = Column(String(255), nullable=False)
    description = Column(Text)
    # Which template this journey was imported from, so a later template
    # revision can be reconciled against a journey already in flight.
    template_key = Column(String(100))
    template_version = Column(String(50))
    # The organisation acting as practitioner. NULL means nobody is engaged and
    # the journey renders as an unlit map.
    practitioner_organization_id = Column(UUID(as_uuid=True), ForeignKey('organizations.id', ondelete='SET NULL'), nullable=True)
    practitioner_name = Column(String(255))
    activated_at = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False)

    stages = relationship(
        'JourneyStage',
        back_populates='journey',
        cascade='all, delete-orphan',
        order_by='JourneyStage.ordinal',
    )

    __table_args__ = (
        # One journey per organisation for now. Multiple concurrent journeys
        # (a certification alongside a regulatory programme) is a later problem
        # and deliberately not modelled here.
        UniqueConstraint('organization_id', name='uq_org_journey_organization'),
    )


class JourneyStage(Base):
    """
    One stone on the path.

    `precondition_spec` is a declarative list of checks evaluated against data
    the platform already holds — control statuses, tracked evidence, approved
    documents. It is data, not code, so a practitioner's template defines what
    a stage requires without anyone touching the product.

    The preconditions are advisory by design. They turn green; they do not
    advance the stage.
    """
    __tablename__ = 'journey_stages'

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    journey_id = Column(UUID(as_uuid=True), ForeignKey('org_journeys.id', ondelete='CASCADE'), nullable=False)
    ordinal = Column(Integer, nullable=False)
    key = Column(String(100), nullable=False)
    title = Column(String(255), nullable=False)
    # What this stage asks of the organisation, in the practitioner's words.
    summary = Column(Text)
    # What the organisation should expect when this stage opens — shown on a
    # locked stone so a future stage is legible rather than mysterious.
    expect_next = Column(Text)
    precondition_spec = Column(JSON)

    state = Column(String(50), nullable=False, default=JourneyStageState.LOCKED.value)
    started_at = Column(DateTime(timezone=True), nullable=True)
    attested_by_user_id = Column(UUID(as_uuid=True), ForeignKey('users.id', ondelete='SET NULL'), nullable=True)
    attested_at = Column(DateTime(timezone=True), nullable=True)
    attestation_note = Column(Text)
    # Set when a stage passes conditionally: the date the outstanding items are
    # due. Deliberately the same shape as ScopedControl.target_date.
    target_date = Column(Date, nullable=True)

    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False)

    journey = relationship('OrgJourney', back_populates='stages')

    __table_args__ = (
        UniqueConstraint('journey_id', 'ordinal', name='uq_journey_stage_ordinal'),
        UniqueConstraint('journey_id', 'key', name='uq_journey_stage_key'),
    )


# =============================================================================
# Catalog Upgrade & Per-Org Reconciliation
# =============================================================================

class OrganizationCatalogState(Base):
    """Which catalog version an organisation is reconciled to.

    A dedicated table, NOT Organization.settings JSON — generic settings
    writes must not be able to corrupt upgrade eligibility. One row per
    organisation, backfilled at migration time (catupg003).
    """
    __tablename__ = "organization_catalog_state"

    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), primary_key=True)
    reconciled_catalog_version = Column(String(20), nullable=False)
    last_reconciled_at = Column(DateTime(timezone=False), nullable=True)
    last_reconciliation_run_id = Column(UUID(as_uuid=True), ForeignKey("organization_reconciliation_runs.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())

    organization = relationship("Organization")
    last_reconciliation_run = relationship("OrganizationReconciliationRun", foreign_keys=[last_reconciliation_run_id])

    def __repr__(self):
        return f"<OrganizationCatalogState(org={self.organization_id}, version={self.reconciled_catalog_version})>"


class OrganizationFrameworkSelection(Base):
    """Structured record of a framework an organisation scoped.

    Replaces free-text selection_reason parsing as the source of truth for
    which frameworks drive scope re-materialisation at reconciliation.
    Forward-written by the bulk-scope endpoint; deactivated by bulk-unscope.
    Backfill rows (source='backfill') are heuristic and require explicit
    admin confirmation at the org's first reconciliation preview.
    """
    __tablename__ = "organization_framework_selections"
    __table_args__ = (
        CheckConstraint("source IN ('bulk_scope', 'backfill', 'reconciliation')", name='ck_org_framework_selections_source'),
        CheckConstraint("basis IS NULL OR basis IN ('mcr', 'dsr')", name='ck_org_framework_selections_basis'),
        CheckConstraint(
            "obligation_type IS NULL OR obligation_type IN "
            "('statutory', 'regulatory', 'contractual', 'discretionary')",
            name='ck_org_framework_selections_obligation_type',
        ),
        UniqueConstraint('organization_id', 'framework_id', name='uq_org_framework_selections_org_framework'),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, index=True)
    framework_id = Column(String(100), nullable=False)
    selected_at = Column(DateTime(timezone=False), server_default=func.now())
    selected_by = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    source = Column(String(20), nullable=False)  # bulk_scope | backfill | reconciliation
    active = Column(Boolean, nullable=False, default=True)
    # Obligation basis (PIG R2): why this framework is in scope. NULL means
    # nobody has said, and is reported as unclassified rather than guessed.
    basis = Column(String(10), nullable=True)  # mcr | dsr
    obligation_type = Column(String(20), nullable=True)  # statutory | regulatory | contractual | discretionary
    obligation_source = Column(Text, nullable=True)

    organization = relationship("Organization")
    selected_by_user = relationship("User", foreign_keys=[selected_by])

    def __repr__(self):
        return f"<OrganizationFrameworkSelection(org={self.organization_id}, framework={self.framework_id}, active={self.active})>"


class CatalogImportRun(Base):
    """Platform-level catalog import run ledger.

    Records every platform catalog upgrade attempt. The diff detail (stored
    in object storage under diff_detail_object_key) holds old AND new values
    per changed field — the diff IS the platform revert anchor. The latest
    'applied' run's to_version is the canonical catalog version authority.
    A partial unique index (migration catupg004) enforces at most one
    in-flight run (staging|staged|applying).
    """
    __tablename__ = "catalog_import_runs"
    __table_args__ = (
        CheckConstraint(
            "status IN ('staging', 'staged', 'blocked', 'applying', 'applied', 'failed', 'cancelled', 'reverted')",
            name='ck_catalog_import_runs_status',
        ),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    from_version = Column(String(20), nullable=True)
    to_version = Column(String(20), nullable=False)
    status = Column(String(20), nullable=False, default='staging')
    workbook_object_key = Column(String(512), nullable=True)
    diff_detail_object_key = Column(String(512), nullable=True)
    diff_summary = Column(JSONB, nullable=True)
    sanity_report = Column(JSONB, nullable=True)
    superseded_pairings = Column(JSONB, nullable=True)
    started_by = Column(UUID(as_uuid=True), nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())
    completed_at = Column(DateTime(timezone=False), nullable=True)

    def __repr__(self):
        return f"<CatalogImportRun(id={self.id}, to={self.to_version}, status={self.status})>"


class OrganizationReconciliationRun(Base):
    """Per-org reconciliation run ledger + rollback anchor.

    org_snapshot holds pre-images of every row the run touches — the rollback
    authority (snapshot restore, not inverse operations). catalog_import_run_id
    is the staleness guard against a newer platform apply landing between
    preview and apply. A partial unique index (migration catupg005) enforces
    one active run per org (previewed|applying|rolling_back).
    """
    __tablename__ = "organization_reconciliation_runs"
    __table_args__ = (
        CheckConstraint(
            "status IN ('previewed', 'applying', 'applied', 'failed', 'rolling_back', 'rolled_back', 'cancelled')",
            name='ck_org_reconciliation_runs_status',
        ),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, index=True)
    from_version = Column(String(20), nullable=False)
    to_version = Column(String(20), nullable=False)
    catalog_import_run_id = Column(UUID(as_uuid=True), ForeignKey("catalog_import_runs.id"), nullable=False)
    status = Column(String(20), nullable=False, default='previewed')
    diff_summary = Column(JSONB, nullable=True)
    planned_actions = Column(JSONB, nullable=True)
    org_snapshot = Column(JSONB, nullable=True)
    actions_log = Column(JSONB, nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())
    completed_at = Column(DateTime(timezone=False), nullable=True)

    organization = relationship("Organization")
    catalog_import_run = relationship("CatalogImportRun")

    def __repr__(self):
        return f"<OrganizationReconciliationRun(id={self.id}, org={self.organization_id}, status={self.status})>"


# =============================================================================
# Document Generation (ported from scf-doc-gen)
# =============================================================================

class GeneratedDocument(Base):
    """A generated ISMS document -- the operative, merged copy.

    One row per (organisation, generator, scope). ``merged_content`` is the
    three-layer merge output: generated content with human section edits
    applied. The pure generated layer lives in ``document_versions``; the human
    layer lives in ``document_sections.edited_content``.

    ``domain_id`` is an empty string (not NULL) for generators that are not
    domain-scoped, so the unique constraint actually constrains -- Postgres
    treats NULLs as distinct in a unique index.
    """
    __tablename__ = "generated_documents"
    __table_args__ = (
        UniqueConstraint("organization_id", "generator_name", "domain_id",
                         name="uq_generated_documents_org_generator_domain"),
        Index("ix_generated_documents_org", "organization_id"),
        Index("ix_generated_documents_org_status", "organization_id", "lifecycle_status"),
        CheckConstraint(
            "lifecycle_status IN ('draft', 'in_review', 'approved', 'published')",
            name="ck_generated_documents_lifecycle_status",
        ),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)

    generator_name = Column(String(64), nullable=False)
    document_type = Column(String(32), nullable=False)
    # The document's scope key: an SCF domain identifier ("IAC"), a bundle or
    # topic key ("B-ACCESS", "T-INCIDENT"; services/doc_gen/scopes.py), or ''
    # for organisation-level documents.
    domain_id = Column(String(64), nullable=False, server_default="", default="")
    #: Domains the document covered when generated. Provenance: bundles.yaml
    #: can change after the fact.
    scope_domains = Column(JSONB, nullable=False, server_default="[]", default=list)
    #: Bundled documents only: {domain: {"prompt_hash", "content", "model_id"}}
    #: per chapter, so regeneration rewrites only chapters whose inputs moved.
    chapter_cache = Column(JSONB, nullable=False, server_default="{}", default=dict)
    title = Column(String(500), nullable=False)
    filename = Column(String(255), nullable=False)

    merged_content = Column(Text, nullable=False, server_default="", default="")

    input_fingerprint = Column(String(64), nullable=True)
    input_components = Column(JSONB, nullable=False, server_default="{}", default=dict)
    catalog_version = Column(String(20), nullable=True)

    generator_version = Column(String(40), nullable=True)
    model_id = Column(String(100), nullable=True)
    generation_version = Column(Integer, nullable=False, server_default="0", default=0)
    tier = Column(SmallInteger, nullable=False, server_default="1", default=1)
    is_derivative = Column(Boolean, nullable=False, server_default="false", default=False)

    # Distinguishes a platform-generated document from a customer-authored one.
    # Added so an ingest pipeline could refuse to treat a generated policy as
    # evidence of the very control it was written from; kept as a property of
    # the document itself.
    origin = Column(String(32), nullable=False, server_default="platform_generated", default="platform_generated")

    lifecycle_status = Column(String(20), nullable=False, server_default="draft", default="draft")

    created_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())

    organization = relationship("Organization")
    created_by = relationship("User", foreign_keys=[created_by_user_id])
    versions = relationship(
        "DocumentVersion", back_populates="document",
        cascade="all, delete-orphan", order_by="DocumentVersion.version",
    )
    sections = relationship(
        "DocumentSection", back_populates="document",
        cascade="all, delete-orphan", order_by="DocumentSection.ordinal",
    )
    transitions = relationship(
        "DocumentTransition", back_populates="document",
        cascade="all, delete-orphan", order_by="DocumentTransition.created_at",
    )

    def __repr__(self):
        return f"<GeneratedDocument(id={self.id}, generator={self.generator_name}, domain={self.domain_id!r})>"


class DocumentVersion(Base):
    """An immutable snapshot of the pure generated layer.

    Never updated after insert. The section-diff UI reads these to show what
    the generator produced alongside what the human kept, which is why a
    conflict does not need to store the rejected alternative separately.

    Content over roughly 64KB is written to ``storage_service`` and the row
    keeps ``blob_key`` instead of ``content``.
    """
    __tablename__ = "document_versions"
    __table_args__ = (
        UniqueConstraint("document_id", "version", name="uq_document_versions_doc_version"),
        Index("ix_document_versions_doc", "document_id"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    document_id = Column(UUID(as_uuid=True), ForeignKey("generated_documents.id", ondelete="CASCADE"), nullable=False)
    version = Column(Integer, nullable=False)
    content = Column(Text, nullable=True)
    blob_key = Column(String(500), nullable=True)
    input_fingerprint = Column(String(64), nullable=True)
    model_id = Column(String(100), nullable=True)
    generator_version = Column(String(40), nullable=True)
    #: What this generation changed, from the merge that produced it:
    #: ``{"counts": {...}, "control_count": N, "initial": bool}``. NULL means
    #: "not recorded" -- every row predating the column -- which is a different
    #: claim from "nothing changed" and must not be rendered as one.
    change_summary = Column(JSONB, nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now())

    document = relationship("GeneratedDocument", back_populates="versions")

    def __repr__(self):
        return f"<DocumentVersion(document_id={self.document_id}, version={self.version})>"


class DocumentSection(Base):
    """One section of a generated document -- a node in the merge graph.

    ``last_generated_hash`` tracks the *generated* layer; ``content_hash``
    tracks what is actually in the operative document. When they diverge, a
    human has edited the section. ``status`` carries the three-way merge
    outcome from the last regeneration.
    """
    __tablename__ = "document_sections"
    __table_args__ = (
        UniqueConstraint("document_id", "section_id", name="uq_document_sections_doc_section"),
        Index("ix_document_sections_doc", "document_id", "ordinal"),
        CheckConstraint(
            "status IN ('unchanged', 'updated', 'human_preserved', 'conflict', "
            "'new', 'pending_retirement')",
            name="ck_document_sections_status",
        ),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    document_id = Column(UUID(as_uuid=True), ForeignKey("generated_documents.id", ondelete="CASCADE"), nullable=False)

    section_id = Column(String(500), nullable=False)
    heading_text = Column(Text, nullable=False, server_default="", default="")
    heading_level = Column(SmallInteger, nullable=False, server_default="2", default=2)
    ordinal = Column(Integer, nullable=False, server_default="0", default=0)

    content_hash = Column(String(64), nullable=False, server_default="", default="")
    last_generated_hash = Column(String(64), nullable=False, server_default="", default="")
    human_edited = Column(Boolean, nullable=False, server_default="false", default=False)
    edited_content = Column(Text, nullable=True)

    status = Column(String(24), nullable=False, server_default="new", default="new")
    control_ids = Column(JSONB, nullable=False, server_default="[]", default=list)
    edited_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    edited_at = Column(DateTime(timezone=False), nullable=True)

    document = relationship("GeneratedDocument", back_populates="sections")
    edited_by = relationship("User", foreign_keys=[edited_by_user_id])

    def __repr__(self):
        return f"<DocumentSection(section_id={self.section_id!r}, status={self.status})>"


class DocumentTransition(Base):
    """Append-only lifecycle transition log.

    Never updated, never deleted. Mirrored into ``AuditLog`` so document
    approvals surface on the existing Audit Log page with no new UI.
    """
    __tablename__ = "document_transitions"
    __table_args__ = (
        Index("ix_document_transitions_doc", "document_id", "created_at"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    document_id = Column(UUID(as_uuid=True), ForeignKey("generated_documents.id", ondelete="CASCADE"), nullable=False)
    from_status = Column(String(20), nullable=True)
    to_status = Column(String(20), nullable=False)
    actor_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    actor_email = Column(String(255), nullable=True)
    reason = Column(Text, nullable=True)
    trigger = Column(String(20), nullable=False, server_default="manual", default="manual")
    created_at = Column(DateTime(timezone=False), server_default=func.now())

    # Sign-off (#1405). Set on the ``in_review -> approved`` row only: the
    # approval *is* this transition, so the signature lives on it rather than in
    # a second table that could disagree with the log.
    approval_request_id = Column(
        UUID(as_uuid=True),
        ForeignKey("document_approval_requests.id", ondelete="SET NULL"),
        nullable=True,
    )
    actor_role = Column(String(20), nullable=True)
    attestation = Column(Boolean, nullable=True)
    signature_name = Column(String(255), nullable=True)
    #: sha256 of the exact ``merged_content`` the approver signed.
    content_sha256 = Column(String(64), nullable=True)
    self_approved = Column(Boolean, nullable=False, server_default="false", default=False)

    document = relationship("GeneratedDocument", back_populates="transitions")
    actor = relationship("User", foreign_keys=[actor_user_id])

    def __repr__(self):
        return f"<DocumentTransition({self.from_status} -> {self.to_status})>"


#: Approval request states. ``open`` is the only one that locks the document.
APPROVAL_REQUEST_STATUSES = ("open", "approved", "changes_requested", "withdrawn")


class DocumentApprovalRequest(Base):
    """A request for named admins to approve and sign a document (#1405).

    At most one ``open`` request per document (partial unique index). While it
    is open the document is ``in_review`` and refuses edits; it closes as
    ``approved``, ``changes_requested`` or ``withdrawn``.
    """
    __tablename__ = "document_approval_requests"
    __table_args__ = (
        CheckConstraint(
            "status IN ('open', 'approved', 'changes_requested', 'withdrawn')",
            name="ck_document_approval_requests_status",
        ),
        Index("ix_document_approval_requests_doc", "organization_id", "document_id", "created_at"),
        Index("uq_document_approval_requests_one_open", "document_id", unique=True,
              postgresql_where=text("status = 'open'")),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    document_id = Column(UUID(as_uuid=True), ForeignKey("generated_documents.id", ondelete="CASCADE"), nullable=False)
    requested_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    requested_by_email = Column(String(255), nullable=True)
    #: User ids (as strings) of the admins asked to approve.
    approver_user_ids = Column(JSONB, nullable=False, server_default="[]", default=list)
    note = Column(Text, nullable=True)
    status = Column(String(24), nullable=False, server_default="open", default="open")
    resolution_reason = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now(), nullable=False)
    resolved_at = Column(DateTime(timezone=False), nullable=True)
    resolved_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    resolved_by_email = Column(String(255), nullable=True)

    def __repr__(self):
        return f"<DocumentApprovalRequest(document={self.document_id}, status={self.status})>"


class DocumentPublication(Base):
    """The exact text of a document at each publish (#1404).

    The live publication (``superseded_at IS NULL``, one per document) is what
    viewers, exports and auditors get while a new draft of the same document is
    worked on. Publishing again supersedes it. Never edited after insert apart
    from ``superseded_at``.
    """
    __tablename__ = "document_publications"
    __table_args__ = (
        UniqueConstraint("document_id", "publication_number",
                         name="uq_document_publications_doc_number"),
        Index("ix_document_publications_doc", "organization_id", "document_id"),
        Index("uq_document_publications_one_live", "document_id", unique=True,
              postgresql_where=text("superseded_at IS NULL")),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    document_id = Column(UUID(as_uuid=True), ForeignKey("generated_documents.id", ondelete="CASCADE"), nullable=False)
    publication_number = Column(Integer, nullable=False)
    version_label = Column(String(20), nullable=False)
    generation_version = Column(Integer, nullable=False, server_default="0", default=0)
    title = Column(String(500), nullable=False)
    merged_content = Column(Text, nullable=False)
    content_sha256 = Column(String(64), nullable=False)
    published_at = Column(DateTime(timezone=False), nullable=False)
    published_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    published_by_email = Column(String(255), nullable=True)
    approved_at = Column(DateTime(timezone=False), nullable=True)
    approved_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    approved_by_email = Column(String(255), nullable=True)
    signature_name = Column(String(255), nullable=True)
    self_approved = Column(Boolean, nullable=False, server_default="false", default=False)
    prepared_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    prepared_by_email = Column(String(255), nullable=True)
    superseded_at = Column(DateTime(timezone=False), nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now(), nullable=False)

    def __repr__(self):
        return f"<DocumentPublication(document={self.document_id}, v{self.version_label})>"


#: How a document came to be linked to an evidence item.
EVIDENCE_DOCUMENT_LINK_SOURCES = ("manual", "suggested", "migrated")


class EvidenceDocumentLink(Base):
    """A generated document linked to a tracked evidence item.

    Many-to-many: an evidence item links to any number of documents, of any
    type and in any lifecycle status, and a document to any number of
    evidence items. The document's status is never stored here; every read
    joins ``generated_documents.lifecycle_status`` so it is always current.

    ``(organization_id, evidence_tracking_id)`` reaches ``evidence_tracking``
    through its ``uq_evidence_tracking_org_id`` key, so a link cannot name
    another tenant's evidence item. The document's organisation is checked by
    the service.
    """
    __tablename__ = "evidence_document_links"
    __table_args__ = (
        ForeignKeyConstraint(
            ['organization_id', 'evidence_tracking_id'],
            ['evidence_tracking.organization_id', 'evidence_tracking.id'],
            name='fk_evidence_document_links_evidence_org', ondelete='CASCADE',
        ),
        UniqueConstraint(
            'evidence_tracking_id', 'document_id',
            name='uq_evidence_document_links_evidence_document',
        ),
        CheckConstraint(
            "source IN ('manual', 'suggested', 'migrated')",
            name='ck_evidence_document_links_source',
        ),
        Index('ix_evidence_document_links_document_id', 'document_id'),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    evidence_tracking_id = Column(UUID(as_uuid=True), nullable=False)
    document_id = Column(UUID(as_uuid=True), ForeignKey("generated_documents.id", ondelete="CASCADE"), nullable=False)
    source = Column(String(16), nullable=False, server_default="manual", default="manual")
    created_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now(), nullable=False)


class DocGenSettings(Base):
    """Per-organisation document generation settings.

    Generation is on by default: an organisation with no row is enabled, and a
    new row is created enabled. An administrator can switch it off; the
    operator's ``DOC_GEN_DISABLED`` kill switch stops it platform-wide.

    ``derivative_generators_enabled`` and the ``licence_acknowledged_*``
    columns are kept as records of the removed AI-written generators and the
    acknowledgement they once required. Nothing reads them to decide whether
    generation may run.
    """
    __tablename__ = "doc_gen_settings"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(
        UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"),
        nullable=False, unique=True,
    )

    enabled = Column(Boolean, nullable=False, server_default="true", default=True)
    derivative_generators_enabled = Column(Boolean, nullable=False, server_default="false", default=False)
    #: A profile name from services/doc_gen/templates/bundles.yaml.
    document_profile = Column(String(32), nullable=False, server_default="granular", default="granular")

    licence_acknowledged_at = Column(DateTime(timezone=False), nullable=True)
    licence_acknowledged_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    licence_acknowledged_by_email = Column(String(255), nullable=True)
    licence_text_version = Column(String(20), nullable=True)
    acknowledged_ip = Column(String(64), nullable=True)

    enabled_at = Column(DateTime(timezone=False), nullable=True)
    enabled_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    disabled_at = Column(DateTime(timezone=False), nullable=True)

    daily_generation_limit = Column(Integer, nullable=False, server_default="25", default=25)
    #: #1405: may the person who prepared a document approve and publish it?
    #: Off by default; for organisations with one admin. Changes are audited.
    allow_self_approval = Column(Boolean, nullable=False, server_default="false", default=False)
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())

    organization = relationship("Organization")
    acknowledged_by = relationship("User", foreign_keys=[licence_acknowledged_by_user_id])

    @property
    def licence_acknowledged(self) -> bool:
        return self.licence_acknowledged_at is not None

    def __repr__(self):
        return f"<DocGenSettings(org={self.organization_id}, enabled={self.enabled})>"


class OrganizationAssurancePolicy(Base):
    """Per-organisation assurance rules (#787, #803).

    Two rules share this record because they are two halves of one question:
    *does a human stand behind this evidence, and is that human independent of
    the person who produced it?* An attestation gate without independence is a
    rubber stamp; independence without a gate is a rule about a signature nobody
    is required to give.

    **Both default to off, and an absent row reads as both-off.** That is
    deliberate, not timidity: self-review is entirely legitimate in a two-person
    company and disqualifying in a regulated one (#803), so this cannot be a
    hard rule without making the product unusable at one end or useless as
    assurance at the other. It is a policy, and the customer sets it.

    The absent-row default also means shipping this table moves no existing
    organisation's KSI score, without a backfill that could miss a tenant.
    """

    __tablename__ = "organization_assurance_policies"

    organization_id = Column(
        UUID(as_uuid=True),
        ForeignKey("organizations.id", ondelete="CASCADE"),
        primary_key=True,
    )

    #: When true, an AI verdict counts toward evidence posture only once a named
    #: human has dispositioned it. Unattested verdicts are not deleted from the
    #: picture — the evidence still exists and still counts as evidence — they
    #: simply stop contributing a *quality* signal they have not earned.
    require_evidence_attestation = Column(
        Boolean, nullable=False, default=False, server_default="false",
    )

    #: When true, the sole uploader of a window's files may not be the person
    #: who reviews it. Enforced per item at the review endpoint, because
    #: ``require_org_role`` takes an organisation and a role and by construction
    #: never sees the entity being acted on.
    require_reviewer_independence = Column(
        Boolean, nullable=False, default=False, server_default="false",
    )

    created_at = Column(DateTime(timezone=False), server_default=func.now(), nullable=False)
    updated_at = Column(
        DateTime(timezone=False), server_default=func.now(), onupdate=func.now(), nullable=False,
    )

    organization = relationship("Organization")

    def __repr__(self):
        return (
            f"<OrganizationAssurancePolicy(org={self.organization_id}, "
            f"attestation={self.require_evidence_attestation}, "
            f"independence={self.require_reviewer_independence})>"
        )


# =============================================================================
# Functions, Teams and Team Membership (#822 phase 1)
# =============================================================================

team_functions = Table(
    "team_functions",
    Base.metadata,
    Column("team_id", UUID(as_uuid=True), ForeignKey("teams.id", ondelete="CASCADE"), primary_key=True),
    Column("function_id", UUID(as_uuid=True), ForeignKey("functions.id", ondelete="RESTRICT"), primary_key=True),
)

class Function(Base):
    """Platform-static business function a team can be aligned to.

    Fourteen seeded rows, identical in every deployment — the ids are fixed
    literals in migration ``teamsfunctions1``, not generated, so a mapping
    written against a function in one environment means the same thing in the
    next. Tenants do not create these; they point their own teams at them.
    """

    __tablename__ = "functions"
    __table_args__ = (
        UniqueConstraint('key', name='uq_functions_key'),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4,
                server_default=text('gen_random_uuid()'))
    key = Column(String(50), nullable=False)
    name = Column(String(100), nullable=False)
    description = Column(Text, nullable=True)
    display_order = Column(Integer, nullable=True)
    is_active = Column(Boolean, nullable=False, default=True,
                       server_default=text('true'))

    primary_teams = relationship("Team", back_populates="function")
    teams = relationship("Team", secondary=team_functions, back_populates="functions")

    def __repr__(self):
        return f"<Function(key={self.key}, name={self.name}, active={self.is_active})>"


class Team(Base):
    """Organisation-scoped team serving one or more platform functions.

    ``function_id`` remains the required primary function for compatibility
    and gives the database a simple at-least-one guarantee. ``functions`` is
    the complete set and is stored in ``team_functions``.

    ``uq_teams_org_id`` looks redundant beside the primary key and is not: it
    is the foreign-key target that lets :class:`TeamMember` prove its
    denormalised ``organization_id`` agrees with its team's.
    """

    __tablename__ = "teams"
    __table_args__ = (
        UniqueConstraint('organization_id', 'name', name='uq_teams_org_name'),
        UniqueConstraint('organization_id', 'id', name='uq_teams_org_id'),
        Index('ix_teams_function_id', 'function_id'),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4,
                server_default=text('gen_random_uuid()'))
    organization_id = Column(UUID(as_uuid=True),
                             ForeignKey("organizations.id", ondelete="CASCADE"),
                             nullable=False)
    #: RESTRICT, not CASCADE — removing a platform function must not silently
    #: delete the tenant teams standing behind it.
    function_id = Column(UUID(as_uuid=True),
                         ForeignKey("functions.id", ondelete="RESTRICT"),
                         nullable=False)
    name = Column(String(255), nullable=False)
    description = Column(Text, nullable=True)
    is_active = Column(Boolean, nullable=False, default=True,
                       server_default=text('true'))

    created_at = Column(DateTime(timezone=False), server_default=func.now(), nullable=False)
    updated_at = Column(DateTime(timezone=False), server_default=func.now(),
                        onupdate=func.now(), nullable=False)
    created_by_user_id = Column(UUID(as_uuid=True),
                                ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    updated_by_user_id = Column(UUID(as_uuid=True),
                                ForeignKey("users.id", ondelete="SET NULL"), nullable=True)

    organization = relationship("Organization")
    function = relationship("Function", back_populates="primary_teams")
    functions = relationship("Function", secondary=team_functions, back_populates="teams")
    created_by = relationship("User", foreign_keys=[created_by_user_id])
    updated_by = relationship("User", foreign_keys=[updated_by_user_id])
    #: Explicit foreign_keys/primaryjoin: TeamMember reaches this table by two
    #: separate foreign keys (team_id, and the composite organization_id +
    #: team_id), which SQLAlchemy cannot choose between on its own.
    #: passive_deletes mirrors the database's ON DELETE CASCADE rather than
    #: having the ORM issue its own DELETEs for rows Postgres removes anyway.
    members = relationship(
        "TeamMember",
        primaryjoin="Team.id == TeamMember.team_id",
        foreign_keys="[TeamMember.team_id]",
        back_populates="team",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )

    def __repr__(self):
        return f"<Team(id={self.id}, org={self.organization_id}, name={self.name})>"


class TeamMember(Base):
    """A person's place on a team, with tenant isolation enforced by the database.

    ``organization_id`` is denormalised beside ``team_id`` and ``user_id`` so
    that two composite foreign keys can force all three to agree:

    * ``fk_team_members_org_member`` — the user is a member of this
      organisation. Its ``ON DELETE CASCADE`` also means revoking somebody's
      organisation membership removes them from its teams in the same
      statement, with no application code involved.
    * ``fk_team_members_team_org`` — the team belongs to that same
      organisation. Without it the first constraint is a half-open door: a row
      could name another tenant's ``team_id`` while setting
      ``organization_id`` to the caller's own org, and the membership check
      would pass.

    ``uq_team_primary`` and ``uq_team_delegate`` are partial unique indexes
    allowing **at most** one primary and at most one delegate per team. At
    most, not exactly one — a team is legal with no members at all, which is
    the state every team is in the moment it is created.
    """

    __tablename__ = "team_members"
    __table_args__ = (
        ForeignKeyConstraint(
            ['team_id'], ['teams.id'],
            name='fk_team_members_team', ondelete='CASCADE',
        ),
        ForeignKeyConstraint(
            ['organization_id', 'user_id'],
            ['organization_members.organization_id', 'organization_members.user_id'],
            name='fk_team_members_org_member', ondelete='CASCADE',
        ),
        ForeignKeyConstraint(
            ['organization_id', 'team_id'],
            ['teams.organization_id', 'teams.id'],
            name='fk_team_members_team_org', ondelete='CASCADE',
        ),
        UniqueConstraint('team_id', 'user_id', name='uq_team_members_team_user'),
        CheckConstraint(
            "membership_role IN ('primary', 'delegate', 'member')",
            name='ck_team_members_membership_role',
        ),
        Index('uq_team_primary', 'team_id', unique=True,
              postgresql_where=text("membership_role = 'primary'")),
        Index('uq_team_delegate', 'team_id', unique=True,
              postgresql_where=text("membership_role = 'delegate'")),
        Index('ix_team_members_user_id', 'user_id'),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4,
                server_default=text('gen_random_uuid()'))
    team_id = Column(UUID(as_uuid=True), nullable=False)
    organization_id = Column(UUID(as_uuid=True), nullable=False)
    #: No direct ForeignKey to users.id. Reaching users only through
    #: organization_members is what makes the membership check unavoidable.
    user_id = Column(UUID(as_uuid=True), nullable=False)
    membership_role = Column(String(20), nullable=False)
    added_at = Column(DateTime(timezone=False), server_default=func.now(), nullable=False)
    added_by_user_id = Column(UUID(as_uuid=True),
                              ForeignKey("users.id", ondelete="SET NULL"), nullable=True)

    team = relationship(
        "Team",
        primaryjoin="TeamMember.team_id == Team.id",
        foreign_keys="[TeamMember.team_id]",
        back_populates="members",
    )
    #: viewonly: ``user_id`` has no ForeignKey of its own, so the ORM has no
    #: business writing it from this attribute. Set ``user_id`` (and
    #: ``organization_id``) explicitly; this is for reading the person back.
    user = relationship(
        "User",
        primaryjoin="TeamMember.user_id == User.id",
        foreign_keys="[TeamMember.user_id]",
        viewonly=True,
    )
    added_by = relationship("User", foreign_keys=[added_by_user_id])

    def __repr__(self):
        return (
            f"<TeamMember(team={self.team_id}, user={self.user_id}, "
            f"role={self.membership_role})>"
        )


class ControlTeamAssignment(Base):
    """A team's assignment to a scoped control, with tenant isolation in the database.

    ``organization_id`` is denormalised beside ``scoped_control_id`` and
    ``team_id`` so that two composite foreign keys can force all three to
    agree:

    * ``fk_control_team_assignments_control_org`` — the control belongs to this
      organisation.
    * ``fk_control_team_assignments_team_org`` — and so does the team. Without
      it the first constraint is a half-open door: a row could name another
      tenant's ``scoped_control_id`` while setting ``organization_id`` to the
      caller's own org, and the control check would pass.

    ``uq_control_accountable_team`` is a partial unique index allowing **at
    most** one accountable team per control. At most, not exactly one — a
    control with no accountable team is legal, which is the state every control
    is in until somebody assigns one.

    Deliberately not polymorphic. Unlike :class:`Assignment`, whose
    ``assignable_id`` has no foreign key behind it, this table names its target
    and lets Postgres enforce that the target exists.
    """

    __tablename__ = "control_team_assignments"
    __table_args__ = (
        #: The directly readable "this belongs to a control" edge. The tenant
        #: check is the composite below; this one says what the row is about.
        ForeignKeyConstraint(
            ['scoped_control_id'], ['scoped_controls.id'],
            name='fk_control_team_assignments_control', ondelete='CASCADE',
        ),
        ForeignKeyConstraint(
            ['organization_id', 'scoped_control_id'],
            ['scoped_controls.organization_id', 'scoped_controls.id'],
            name='fk_control_team_assignments_control_org', ondelete='CASCADE',
        ),
        ForeignKeyConstraint(
            ['organization_id', 'team_id'],
            ['teams.organization_id', 'teams.id'],
            name='fk_control_team_assignments_team_org', ondelete='CASCADE',
        ),
        UniqueConstraint('scoped_control_id', 'team_id',
                         name='uq_control_team_assignments_control_team'),
        Index('uq_control_accountable_team', 'scoped_control_id', unique=True,
              postgresql_where=text('is_accountable')),
        Index('ix_control_team_assignments_team_id', 'team_id'),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4,
                server_default=text('gen_random_uuid()'))
    scoped_control_id = Column(UUID(as_uuid=True), nullable=False)
    team_id = Column(UUID(as_uuid=True), nullable=False)
    #: Denormalised on purpose — it is the column the composite foreign keys
    #: join through. Set it explicitly on every insert; it is not derived.
    organization_id = Column(UUID(as_uuid=True), nullable=False)
    is_accountable = Column(Boolean, nullable=False, default=False,
                            server_default=text('false'))
    assigned_at = Column(DateTime(timezone=False), server_default=func.now(), nullable=False)
    assigned_by_user_id = Column(UUID(as_uuid=True),
                                 ForeignKey("users.id", ondelete="SET NULL"), nullable=True)

    #: Explicit foreign_keys/primaryjoin: this table reaches scoped_controls by
    #: two separate foreign keys (scoped_control_id, and the composite
    #: organization_id + scoped_control_id), which SQLAlchemy cannot choose
    #: between on its own.
    scoped_control = relationship(
        "ScopedControl",
        primaryjoin="ControlTeamAssignment.scoped_control_id == ScopedControl.id",
        foreign_keys="[ControlTeamAssignment.scoped_control_id]",
    )
    #: viewonly: ``team_id`` has no ForeignKey of its own — it is reachable only
    #: through the composite — so the ORM has no business writing it from this
    #: attribute. Set ``team_id`` (and ``organization_id``) explicitly; this is
    #: for reading the team back.
    team = relationship(
        "Team",
        primaryjoin="ControlTeamAssignment.team_id == Team.id",
        foreign_keys="[ControlTeamAssignment.team_id]",
        viewonly=True,
    )
    assigned_by = relationship("User", foreign_keys=[assigned_by_user_id])

    def __repr__(self):
        return (
            f"<ControlTeamAssignment(control={self.scoped_control_id}, "
            f"team={self.team_id}, accountable={self.is_accountable})>"
        )


class EvidenceTeamAssignment(Base):
    """A team's assignment to an evidence tracking record, isolated by the database.

    The same shape as :class:`ControlTeamAssignment` and for the same reasons:
    a denormalised ``organization_id`` joined through by two composite foreign
    keys, so that the evidence record and the team must belong to the same
    organisation, and a partial unique index allowing at most one accountable
    team per evidence item.

    Nothing here reads ``EvidenceTracking.owner``. That column holds free-text
    team labels that were never validated against anything, and turning them
    into rows automatically would write junk into every tenant at once.
    """

    __tablename__ = "evidence_team_assignments"
    __table_args__ = (
        ForeignKeyConstraint(
            ['evidence_tracking_id'], ['evidence_tracking.id'],
            name='fk_evidence_team_assignments_evidence', ondelete='CASCADE',
        ),
        ForeignKeyConstraint(
            ['organization_id', 'evidence_tracking_id'],
            ['evidence_tracking.organization_id', 'evidence_tracking.id'],
            name='fk_evidence_team_assignments_evidence_org', ondelete='CASCADE',
        ),
        ForeignKeyConstraint(
            ['organization_id', 'team_id'],
            ['teams.organization_id', 'teams.id'],
            name='fk_evidence_team_assignments_team_org', ondelete='CASCADE',
        ),
        UniqueConstraint('evidence_tracking_id', 'team_id',
                         name='uq_evidence_team_assignments_evidence_team'),
        Index('uq_evidence_accountable_team', 'evidence_tracking_id', unique=True,
              postgresql_where=text('is_accountable')),
        Index('ix_evidence_team_assignments_team_id', 'team_id'),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4,
                server_default=text('gen_random_uuid()'))
    evidence_tracking_id = Column(UUID(as_uuid=True), nullable=False)
    team_id = Column(UUID(as_uuid=True), nullable=False)
    #: Denormalised on purpose — the column the composite foreign keys join
    #: through. Set it explicitly on every insert.
    organization_id = Column(UUID(as_uuid=True), nullable=False)
    is_accountable = Column(Boolean, nullable=False, default=False,
                            server_default=text('false'))
    assigned_at = Column(DateTime(timezone=False), server_default=func.now(), nullable=False)
    assigned_by_user_id = Column(UUID(as_uuid=True),
                                 ForeignKey("users.id", ondelete="SET NULL"), nullable=True)

    evidence_tracking = relationship(
        "EvidenceTracking",
        primaryjoin="EvidenceTeamAssignment.evidence_tracking_id == EvidenceTracking.id",
        foreign_keys="[EvidenceTeamAssignment.evidence_tracking_id]",
    )
    #: viewonly, for the same reason as ControlTeamAssignment.team.
    team = relationship(
        "Team",
        primaryjoin="EvidenceTeamAssignment.team_id == Team.id",
        foreign_keys="[EvidenceTeamAssignment.team_id]",
        viewonly=True,
    )
    assigned_by = relationship("User", foreign_keys=[assigned_by_user_id])

    def __repr__(self):
        return (
            f"<EvidenceTeamAssignment(evidence={self.evidence_tracking_id}, "
            f"team={self.team_id}, accountable={self.is_accountable})>"
        )


# =============================================================================
# Zero-touch credential provisioning (Issue #947)
# =============================================================================

class IntegrationSecret(Base):
    """Operator-settable tier-3 credential, encrypted at rest.

    Only the six names in `services.integration_secrets.LABELS` may appear
    here. Tier-1 and tier-2 credentials are structurally unreachable from this
    table: `services.secrets.get_secret` consults the database provider only
    for names in `TIER3_NAMES`.

    The row holds ciphertext, never plaintext, and no endpoint ever returns
    the value back out.
    """
    __tablename__ = "integration_secrets"

    name = Column(String(64), primary_key=True)
    value_ciphertext = Column(Text, nullable=False)
    #: Which key in the SCF_SECRET_KEY list the row was last encrypted under.
    #: Bumped by `cli.admin rotate-secret-key`.
    key_version = Column(SmallInteger, nullable=False, server_default="1", default=1)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())
    updated_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    #: Free-text actor label, kept when there is no user row (master API key).
    updated_by_label = Column(String(200), nullable=True)

    def __repr__(self):
        return f"<IntegrationSecret(name={self.name}, updated_at={self.updated_at})>"


class PlatformAuditLog(Base):
    """Audit trail for platform-level actions that belong to no organisation.

    `audit_log` requires a non-null organization_id, which credential changes
    do not have. This table deliberately carries no old_value/new_value
    columns, so it cannot record a credential even by mistake.
    """
    __tablename__ = "platform_audit_log"
    __table_args__ = (
        Index("ix_platform_audit_log_entity_created", "entity_type", "created_at"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    entity_type = Column(String(50), nullable=False)
    entity_id = Column(String(200), nullable=False)
    action = Column(String(40), nullable=False)
    #: User email, or "api_key:master" for master-API-key authentication.
    actor = Column(String(200), nullable=False)
    actor_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    ip_address = Column(String(45), nullable=True)
    user_agent = Column(Text, nullable=True)
    action_source = Column(String(20), nullable=True)  # ui, api_key, mcp, system
    request_id = Column(UUID(as_uuid=True), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())

    def __repr__(self):
        return (
            f"<PlatformAuditLog(action={self.action}, entity={self.entity_type}:"
            f"{self.entity_id}, actor={self.actor})>"
        )


# =============================================================================
# Bring-your-own evidence storage (ISA 20260912-0930, Phase 1)
# =============================================================================

#: Provider presets. Mirrors `services.storage_config.PROVIDER_*`; the constants
#: are duplicated rather than imported because `services.storage_config` is a
#: leaf module and importing models from it would make every storage operation
#: pull in the ORM.
EVIDENCE_STORAGE_PROVIDERS = ("minio", "aws_s3", "gcs", "s3_compatible")

#: Lifecycle. `draft` is a config being filled in and tested; `active` is the
#: one the resolver returns; `retired` is kept because evidence files still
#: point at it (see `EvidenceFile.storage_config_id`) and deleting it would
#: orphan the record of where those bytes live.
EVIDENCE_STORAGE_STATUSES = ("draft", "active", "retired")


class EvidenceStorageConfig(Base):
    """One evidence object store, owned by an organisation or by the platform.

    `organization_id` is **nullable, and that is load-bearing**: a null row is
    the platform-scope store. The catalogue workbook, catalogue-upgrade diffs
    and reconciliation detail blobs belong to the platform rather than to any
    tenant, so forcing an organisation onto every config would leave those
    artefacts with nowhere to resolve (ISA §6).

    Resolution order is org row, then platform row, then the configuration
    synthesised from the process environment, and lives in
    `services/storage_config.py`. The environment fallback is what keeps an
    operator who has never opened the Settings screen working unchanged.

    The secret is held as ciphertext and encrypted with the same
    `services.crypto` MultiFernet helper as `IntegrationSecret`. `access_key_id`
    is deliberately plaintext: it is an identifier, not a credential, and the
    Settings screen has to be able to show it back.
    """
    __tablename__ = "evidence_storage_configs"
    __table_args__ = (
        Index("ix_evidence_storage_configs_org", "organization_id"),
        # The two partial unique indexes that enforce "one active config per
        # scope" are created in the migration, not here: the platform one is an
        # expression index over `(organization_id IS NULL)`, which SQLAlchemy's
        # Index() cannot express as a column reference. See
        # alembic/versions/20260912_090000_evidence_storage_configs.py.
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    #: NULL means platform scope. Not a defaulted column — see the docstring.
    organization_id = Column(
        UUID(as_uuid=True),
        ForeignKey("organizations.id", ondelete="CASCADE"),
        nullable=True,
    )

    provider = Column(String(32), nullable=False)
    bucket = Column(String(255), nullable=False)
    region = Column(String(64), nullable=True)
    #: Empty or NULL means "AWS S3's own endpoint". Any other value is an
    #: S3-compatible store, and is the server-side request forgery surface that
    #: `services.storage_config.assert_endpoint_allowed` guards (ISA §7).
    endpoint_url = Column(String(500), nullable=True)
    #: Externally reachable endpoint, used only when signing browser-facing
    #: URLs. The bundled MinIO is reachable as `minio:9000` inside the compose
    #: network and as `localhost:9000` from a browser, so the two differ.
    public_endpoint = Column(String(500), nullable=True)
    path_style = Column(Boolean, nullable=False, server_default=text("false"), default=False)
    #: "none" or "AES256". `none` is not an absence of configuration — it is the
    #: correct answer for MinIO, which rejects SSE-S3 without a KMS.
    sse_mode = Column(String(20), nullable=False, server_default="none", default="none")

    #: An identifier, not a secret. NULL means "let boto3 resolve credentials
    #: from its ambient chain", which is how an IAM instance role still works.
    access_key_id = Column(String(255), nullable=True)
    secret_ciphertext = Column(Text, nullable=True)
    #: Which key in the SCF_SECRET_KEY list the row was last encrypted under,
    #: and the value a rotation bumps. It is part of the boto3 client cache key,
    #: so bumping it alone is enough to force every process to rebuild.
    key_version = Column(SmallInteger, nullable=False, server_default="1", default=1)

    status = Column(String(16), nullable=False, server_default="draft", default="draft")
    #: True for the store the installer provisioned. Drives the "installed by
    #: the installer" state in the Settings screen, and is what marks an
    #: endpoint as operator-supplied rather than tenant-typed.
    is_bundled = Column(Boolean, nullable=False, server_default=text("false"), default=False)

    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())
    updated_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    #: Free-text actor label, kept when there is no user row (master API key).
    updated_by_label = Column(String(200), nullable=True)

    organization = relationship("Organization", foreign_keys=[organization_id])

    def __repr__(self):
        scope = self.organization_id or "platform"
        return (
            f"<EvidenceStorageConfig(id={self.id}, scope={scope}, "
            f"provider={self.provider}, status={self.status})>"
        )


class IsmsProfile(Base):
    """The organisation's ISMS facts that no catalogue or register holds.

    ISO/IEC 27001 clause documents -- the scope statement, context of the
    organisation, interested parties, objectives, communication plan, audit
    programme -- are written from facts only the organisation knows. A model
    asked to write them without those facts invents them, and an auditor finds
    the invention in the first interview. These registers are where the facts
    live; the clause generators render them, and an empty register renders as a
    visible "to be completed" marker rather than as plausible prose.

    One row per organisation. Each register is a JSON list validated by the API
    schemas (api/isms_profile.py); they hold tens of rows, are edited as a
    whole, and every save is written to the audit log.
    """
    __tablename__ = "isms_profiles"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id = Column(
        UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"),
        nullable=False, unique=True,
    )
    #: Clause 4.3: boundaries, locations, services, exclusions, interfaces.
    scope = Column(JSONB, nullable=False, server_default="{}", default=dict)
    #: Clause 4.1: internal and external issues.
    context_issues = Column(JSONB, nullable=False, server_default="[]", default=list)
    #: Clause 4.2: interested parties and their requirements.
    interested_parties = Column(JSONB, nullable=False, server_default="[]", default=list)
    #: Clause 6.2: information security objectives.
    objectives = Column(JSONB, nullable=False, server_default="[]", default=list)
    #: Clause 7.4: what, when, with whom, who and how.
    communication_plan = Column(JSONB, nullable=False, server_default="[]", default=list)
    #: Clause 9.2: the internal audit programme.
    audit_programme = Column(JSONB, nullable=False, server_default="[]", default=list)
    updated_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=False), server_default=func.now())
    updated_at = Column(DateTime(timezone=False), server_default=func.now(), onupdate=func.now())


# =============================================================================
# Security objectives and ISMS metrics (ISO/IEC 27001 clause 6.2 and 9.1)
# =============================================================================

OBJECTIVE_TYPES = ("maintain", "achieve")
OBJECTIVE_LIFECYCLES = ("proposed", "active", "achieved", "missed")
METRIC_KINDS = ("live", "logged", "milestone", "unset")
METRIC_UNITS = ("percent", "count")
METRIC_DIRECTIONS = ("at_least", "at_most")
METRIC_FREQUENCIES = ("nightly", "monthly", "quarterly", "annually")
METRIC_RESULT_SOURCES = ("computed", "logged")
#: Copy of ``services.isms_metrics.status.STATUSES`` (models cannot import the
#: service package). ``tests/test_isms_objectives_migration.py`` pins the two,
#: and the migration's copy, together.
METRIC_RESULT_STATUSES = (
    "on_track", "at_risk", "off_track", "in_progress", "proposed",
    "insufficient_data", "first_measurement_due", "measurement_overdue", "not_measured",
)
#: Every source the code writes. A new source needs a migration, and that
#: migration then meets ismsobj001's downgrade guard.
OBJECTIVE_SOURCE_CHECK = "source IN ('custom', 'migrated') OR source LIKE 'starter:%'"


def _sql_list(values) -> str:
    return ", ".join(f"'{v}'" for v in values)


class SecurityObjective(Base):
    """One information security objective (clause 6.2), a row of its own.

    Replaces the free-form ``isms_profiles.objectives`` JSON list. An
    objective is archived, never deleted. Starters are seeded ``proposed``:
    nothing is judged until an admin confirms the team and the target. The
    measure and target live in ``objective_metrics`` so a change opens a new
    version instead of rewriting history.
    """
    __tablename__ = "security_objectives"
    __table_args__ = (
        UniqueConstraint("organization_id", "ref", name="uq_security_objectives_org_ref"),
        UniqueConstraint("organization_id", "id", name="uq_security_objectives_org_id"),
        CheckConstraint(f"objective_type IN ({_sql_list(OBJECTIVE_TYPES)})", name="ck_security_objectives_type"),
        CheckConstraint(
            f"lifecycle_status IN ({_sql_list(OBJECTIVE_LIFECYCLES)})", name="ck_security_objectives_lifecycle"
        ),
        CheckConstraint(OBJECTIVE_SOURCE_CHECK, name="ck_security_objectives_source"),
        #: The team belongs to the objective's organisation. The live constraint
        #: carries ``ON DELETE SET NULL (owning_team_id)`` (the PostgreSQL 15
        #: column list), so deleting a team clears only the team and never the
        #: NOT NULL ``organization_id``. SQLAlchemy rejects that column list, so
        #: the migration emits it as raw DDL and this declaration, without the
        #: action, exists for the ORM, as on ``evidence_collection_tasks``.
        ForeignKeyConstraint(
            ["organization_id", "owning_team_id"],
            ["teams.organization_id", "teams.id"],
            name="fk_security_objectives_team_org",
        ),
        Index("ix_security_objectives_organization_id", "organization_id"),
        Index("ix_security_objectives_owning_team_id", "owning_team_id"),
        Index(
            "uq_security_objectives_org_starter", "organization_id", "source", unique=True,
            postgresql_where=text("source LIKE 'starter:%'"),
        ),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    #: ``OBJ-01``; handed out one at a time under an advisory lock.
    ref = Column(String(16), nullable=False)
    #: The 12-hex id of the row in the old JSON list, kept for documents.
    legacy_row_id = Column(String(64), nullable=True)
    name = Column(Text, nullable=False)
    #: "What will be done".
    planned_actions = Column(Text, nullable=False, default="", server_default="")
    resources = Column(Text, nullable=False, default="", server_default="")
    #: "How results are evaluated".
    evaluation_method = Column(Text, nullable=False, default="", server_default="")
    objective_type = Column(String(16), nullable=False, default="maintain", server_default="maintain")
    #: Constrained by fk_security_objectives_team_org above (same organisation),
    #: not by a single-column key.
    owning_team_id = Column(UUID(as_uuid=True), nullable=True)
    owner_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    #: The old free-text owner, kept until a team is chosen.
    owner_text = Column(Text, nullable=True)
    due_date = Column(Date, nullable=True)
    review_date = Column(Date, nullable=True)
    lifecycle_status = Column(String(16), nullable=False, default="proposed", server_default="proposed")
    iso_clauses = Column(ARRAY(String), nullable=False, default=list, server_default="{}")
    #: ``starter:<key>``, ``custom`` or ``migrated``.
    source = Column(String(80), nullable=False, default="custom", server_default="custom")
    last_evaluated_at = Column(DateTime(timezone=False), nullable=True)
    last_evaluated_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    last_evaluation_note = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=False), nullable=False, server_default=func.now())
    #: Deliberately no ``onupdate``: the service sets it from the same Python
    #: clock as ``created_at``, and ismsobj001's downgrade guard reads
    #: ``updated_at > created_at`` as "edited since creation". A database-clock
    #: ``onupdate=func.now()`` would put two clocks on one comparison.
    updated_at = Column(DateTime(timezone=False), nullable=False, server_default=func.now())
    created_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    updated_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    #: Archive, never delete.
    archived_at = Column(DateTime(timezone=False), nullable=True)

    def __repr__(self):
        return f"<SecurityObjective(org={self.organization_id}, ref={self.ref})>"


class ObjectiveMetric(Base):
    """The measure and target in force for an objective, versioned.

    A change closes the active row (``active_to``) and opens a new one, so a
    stored result always points at the measure and target it was judged
    against. At most one row per objective is active. ``kind = 'unset'``
    carries the old list's measure and target text until a measure is chosen.
    """
    __tablename__ = "objective_metrics"
    __table_args__ = (
        ForeignKeyConstraint(
            ["organization_id", "objective_id"],
            ["security_objectives.organization_id", "security_objectives.id"],
            name="fk_objective_metrics_objective_org", ondelete="CASCADE",
        ),
        UniqueConstraint("organization_id", "id", name="uq_objective_metrics_org_id"),
        CheckConstraint(f"kind IN ({_sql_list(METRIC_KINDS)})", name="ck_objective_metrics_kind"),
        CheckConstraint("kind <> 'live' OR measure_key IS NOT NULL", name="ck_objective_metrics_live_measure"),
        CheckConstraint(f"unit IS NULL OR unit IN ({_sql_list(METRIC_UNITS)})", name="ck_objective_metrics_unit"),
        CheckConstraint(
            f"direction IS NULL OR direction IN ({_sql_list(METRIC_DIRECTIONS)})",
            name="ck_objective_metrics_direction",
        ),
        CheckConstraint(
            f"frequency IS NULL OR frequency IN ({_sql_list(METRIC_FREQUENCIES)})",
            name="ck_objective_metrics_frequency",
        ),
        Index("uq_objective_metrics_one_active", "objective_id", unique=True, postgresql_where=text("active_to IS NULL")),
        #: Every version of an objective (closed rows too): the version join
        #: and the metric detail. The partial index above covers active rows only.
        Index("ix_objective_metrics_objective_id", "objective_id"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), nullable=False)
    objective_id = Column(UUID(as_uuid=True), nullable=False)
    kind = Column(String(16), nullable=False)
    measure_key = Column(String(64), nullable=True)
    params = Column(JSONB, nullable=False, default=dict, server_default="{}")
    #: "Supporting ISMS metric" title.
    name = Column(Text, nullable=False, default="", server_default="")
    #: For ``unset`` rows: the old ``measure`` text.
    description = Column(Text, nullable=False, default="", server_default="")
    unit = Column(String(16), nullable=True)
    direction = Column(String(16), nullable=True)
    target_value = Column(Numeric(12, 2), nullable=True)
    warn_value = Column(Numeric(12, 2), nullable=True)
    #: Target in words; for ``unset`` rows: the old ``target`` text.
    target_text = Column(Text, nullable=False, default="", server_default="")
    min_population = Column(Integer, nullable=True)
    frequency = Column(String(16), nullable=True)
    target_set_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    target_set_at = Column(DateTime(timezone=False), nullable=True)
    active_from = Column(DateTime(timezone=False), nullable=False, server_default=func.now())
    active_to = Column(DateTime(timezone=False), nullable=True)
    created_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)

    def __repr__(self):
        return f"<ObjectiveMetric(objective={self.objective_id}, kind={self.kind})>"


class IsmsMetricResult(Base):
    """One reading of a metric: computed nightly, or logged by the team.

    Never updated, never deleted. A logged correction is a new row for the
    same period; the newest row for a period is the one that counts. At most
    one computed row per metric per day.
    """
    __tablename__ = "isms_metric_results"
    __table_args__ = (
        ForeignKeyConstraint(
            ["organization_id", "objective_metric_id"],
            ["objective_metrics.organization_id", "objective_metrics.id"],
            name="fk_isms_metric_results_metric_org", ondelete="CASCADE",
        ),
        CheckConstraint(f"source IN ({_sql_list(METRIC_RESULT_SOURCES)})", name="ck_isms_metric_results_source"),
        CheckConstraint(f"status IN ({_sql_list(METRIC_RESULT_STATUSES)})", name="ck_isms_metric_results_status"),
        Index(
            "uq_isms_metric_results_computed_day", "objective_metric_id", "measured_on", unique=True,
            postgresql_where=text("source = 'computed'"),
        ),
        Index("ix_isms_metric_results_metric_period", "objective_metric_id", "period_start"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), nullable=False)
    objective_metric_id = Column(UUID(as_uuid=True), nullable=False)
    #: The day the row was written.
    measured_on = Column(Date, nullable=False)
    #: Logged rows only: first day of the period the entry is for.
    period_start = Column(Date, nullable=True)
    value = Column(Numeric(14, 4), nullable=True)
    numerator = Column(Integer, nullable=True)
    denominator = Column(Integer, nullable=True)
    #: Performance status at the time.
    status = Column(String(32), nullable=False)
    #: ``{"population": "...", "segments": [...]}``.
    detail = Column(JSONB, nullable=False, default=dict, server_default="{}")
    source = Column(String(16), nullable=False)
    entered_by_user_id = Column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    note = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=False), nullable=False, server_default=func.now())

    def __repr__(self):
        return f"<IsmsMetricResult(metric={self.objective_metric_id}, on={self.measured_on})>"


class LibraryView(Base):
    """A saved view of the Control Library canvas.

    The canvas lets a person choose which rows (controls or evidence items),
    filters, grouping and columns they look at. A saved view is that choice
    with a name, so it can be opened again and, when shared, opened by
    everybody in the organisation.

    ``config`` is the view's settings as the canvas reads them (rows, mode,
    filters, grouping, columns, sort). It is validated on the way in by
    ``api/library_canvas.py``; nothing in it is executed or used to build SQL.
    It never holds data, only the choice of what to show.

    ``owner_user_id`` is SET NULL, not CASCADE: a shared view should outlive
    the account of the person who made it. A private view whose owner is gone
    is unreachable, which is the correct outcome for something that was only
    ever theirs.
    """

    __tablename__ = "library_views"
    __table_args__ = (
        Index('ix_library_views_org_owner', 'organization_id', 'owner_user_id'),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4,
                server_default=text('gen_random_uuid()'))
    organization_id = Column(UUID(as_uuid=True),
                             ForeignKey("organizations.id", ondelete="CASCADE"),
                             nullable=False)
    owner_user_id = Column(UUID(as_uuid=True),
                           ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    name = Column(String(120), nullable=False)
    is_shared = Column(Boolean, nullable=False, default=False,
                       server_default=text('false'))
    config = Column(JSONB, nullable=False)
    created_at = Column(DateTime(timezone=False), server_default=func.now(), nullable=False)
    updated_at = Column(DateTime(timezone=False), server_default=func.now(),
                        onupdate=func.now(), nullable=False)

    def __repr__(self):
        return f"<LibraryView(id={self.id}, name={self.name!r}, shared={self.is_shared})>"
