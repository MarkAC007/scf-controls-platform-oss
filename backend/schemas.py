# SPDX-License-Identifier: AGPL-3.0-only
"""
Pydantic schemas for request/response validation.
These define the API contract and handle data validation.
"""
from enum import Enum
from pydantic import (
    BaseModel,
    Field,
    ConfigDict,
    PlainSerializer,
    computed_field,
    field_validator,
    model_validator,
)
from typing import Annotated, Optional, Any, List, Dict, Literal, Union
from datetime import date, datetime as _datetime, timedelta, timezone
from uuid import UUID


# =============================================================================
# UTC wire contract for datetime fields
# =============================================================================
# Most datetime columns in models.py are ``DateTime(timezone=False)`` holding
# naive UTC instants (written with ``datetime.utcnow()``). Pydantic renders a
# naive datetime with no offset designator, and ECMAScript parses an
# offset-less date-time as *local* time -- so any client outside UTC reads
# those instants shifted by its own offset.
#
# ``UtcDateTime`` stamps a naive value as UTC at serialisation time and emits
# RFC 3339 with an explicit ``+00:00`` offset. Values that are already
# timezone-aware (the ``DateTime(timezone=True)`` columns) pass through
# unshifted -- they are only normalised to the ``+00:00`` spelling, because
# Pydantic's own aware-datetime output uses ``Z``, which
# ``datetime.fromisoformat()`` cannot parse before Python 3.11 and which some
# downstream consumers therefore cannot read.
#
# This only annotates; it never converts. The stored instants are already UTC.
#
# ``when_used="json"`` confines the change to the wire: ``model_dump()`` in
# Python mode still yields real ``datetime`` objects for in-process callers,
# while the FastAPI response path (JSON mode) gets the designated string.
UtcDateTime = Annotated[
    _datetime,
    PlainSerializer(
        lambda v: (v.replace(tzinfo=timezone.utc) if v.tzinfo is None else v).isoformat(),
        return_type=str,
        when_used="json",
    ),
]

# Deliberate module-level rebinding: every ``x: datetime`` annotation in this
# file resolves to UtcDateTime, so the contract covers all existing schemas and
# cannot be forgotten when a new one is added. ``datetime`` is never used as a
# value in this module; code needing the class itself should use ``_datetime``.
datetime = UtcDateTime


# System type and status constants for validation
from services.system_catalog_validation import SYSTEM_TYPE_LIST
from services.frequency_vocabulary import (
    UI_OPTIONS as FREQUENCY_UI_OPTIONS,
    normalize as normalize_frequency,
)
from services.team_assignments import TEAM_ASSIGNMENT_TYPE_KEYS
from services.org_utils import MEMBER_TYPES
from services.vendor_assessment_engine import is_sample_report

SYSTEM_TYPES = "|".join(SYSTEM_TYPE_LIST)
SYSTEM_STATUSES = "active|inactive|deprecated"
# PIG R4: the same vocabularies the vendor record already uses, so a system and
# the vendor behind it are rated on one scale.
SYSTEM_CRITICALITIES = "low|medium|high|critical"
SYSTEM_DATA_CLASSIFICATIONS = "public|internal|confidential|restricted"
#: Business size, keyed like the catalogue's business_size_guidance.
BusinessSize = Literal["micro_small", "small", "medium", "large", "enterprise"]
#: CMM maturity levels an organisation can set as a target (PIG R5).
MaturityLevel = Literal["L0", "L1", "L2", "L3", "L4", "L5"]
#: Rendered into every member_type Pydantic pattern (#822 phase 2), the same
#: way SYSTEM_TYPES and TEAM_ASSIGNMENT_TYPES_PATTERN are, so the accepted
#: values cannot drift from the vocabulary the endpoints validate against or
#: from the CHECK constraints on organization_members and organization_invites.
MEMBER_TYPES_PATTERN = "|".join(sorted(MEMBER_TYPES))


# =============================================================================
# Implementation Status Constants and Validation
# =============================================================================

class ImplementationStatusEnum(str, Enum):
    """
    Control implementation status values aligned with SCFConnect workflow.

    Workflow Progression:
        NOT_STARTED -> IN_PROGRESS -> IMPLEMENTED -> READY_FOR_REVIEW -> MONITORED

    Special States (can be set at any time):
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


# Regex pattern for status validation (for use in Field patterns)
IMPLEMENTATION_STATUSES = "|".join([status.value for status in ImplementationStatusEnum])
# Result: "not_started|in_progress|implemented|ready_for_review|monitored|not_applicable|at_risk|deferred"


# Organization Schemas
class OrganizationBase(BaseModel):
    name: str = Field(..., min_length=1, max_length=255)
    slug: str = Field(..., min_length=1, max_length=100)


class OrganizationCreate(OrganizationBase):
    pass


class OrganizationResponse(OrganizationBase):
    id: UUID
    created_at: datetime
    updated_at: datetime

    model_config = ConfigDict(from_attributes=True)


# NIST CSF 2.0 functions for validation
NIST_CSF_FUNCTIONS = "Identify|Protect|Detect|Respond|Recover|Govern"


# PPTDF Applicability Schema
class PPTDFApplicability(BaseModel):
    """People, Process, Technology, Data, Facility applicability flags."""
    people: bool = False
    process: bool = False
    technology: bool = False
    data: bool = False
    facility: bool = False


# Scoped Control Schemas
class ScopedControlBase(BaseModel):
    """Base schema for SCF controls.

    Note: Migrated from CCF to SCF in v4.0.0. The scf_id field replaces ccf_id.

    Implementation Status Workflow (SCFConnect-aligned):
        NOT_STARTED -> IN_PROGRESS -> IMPLEMENTED -> READY_FOR_REVIEW -> MONITORED

    Special states (can be set at any time):
        - NOT_APPLICABLE: Control does not apply to this organisation
        - AT_RISK: Control implementation is at risk
        - DEFERRED: Control implementation has been deferred
    """
    scf_id: str = Field(..., min_length=1, max_length=50, description="SCF control ID (e.g., AST-01)")
    selected: Optional[bool] = False
    selection_reason: Optional[str] = None
    out_of_scope_justification: Optional[str] = None
    implementation_status: Optional[str] = Field(
        None,
        pattern=f"^({IMPLEMENTATION_STATUSES})$",
        description="Implementation status. Valid values: not_started, in_progress, implemented, ready_for_review, monitored, not_applicable, at_risk, deferred"
    )
    priority: Optional[str] = None
    owner: Optional[str] = None
    assigned_to: Optional[str] = None
    maturity_level: Optional[str] = None
    target_date: Optional[date] = None
    completion_date: Optional[date] = None
    implementation_notes: Optional[str] = None
    related_documentation: Optional[Any] = None  # Can be dict or list
    custom_fields: Optional[Any] = None  # Can be dict or list

    # SCF-specific fields (added in v4.0.0)
    control_weighting: Optional[int] = Field(None, ge=1, le=10, description="Priority weighting 1-10")
    validation_cadence: Optional[str] = Field(None, description="Review frequency (e.g., Annual, Quarterly)")
    nist_csf_function: Optional[str] = Field(
        None,
        pattern=f"^({NIST_CSF_FUNCTIONS})$",
        description="NIST CSF 2.0 function"
    )
    control_question: Optional[str] = Field(None, description="Assessment question for this control")
    pptdf_applicability: Optional[PPTDFApplicability] = Field(
        None,
        description="PPTDF applicability flags"
    )


class ScopedControlCreate(ScopedControlBase):
    pass


class ScopedControlUpdate(BaseModel):
    """Partial update - all fields optional.

    Implementation Status Workflow (SCFConnect-aligned):
        NOT_STARTED -> IN_PROGRESS -> IMPLEMENTED -> READY_FOR_REVIEW -> MONITORED

    Special states (can be set at any time):
        - NOT_APPLICABLE: Control does not apply to this organisation
        - AT_RISK: Control implementation is at risk
        - DEFERRED: Control implementation has been deferred
    """
    selected: Optional[bool] = None
    selection_reason: Optional[str] = None
    out_of_scope_justification: Optional[str] = None
    implementation_status: Optional[str] = Field(
        None,
        pattern=f"^({IMPLEMENTATION_STATUSES})$",
        description="Implementation status. Valid values: not_started, in_progress, implemented, ready_for_review, monitored, not_applicable, at_risk, deferred"
    )
    priority: Optional[str] = None
    #: Free-text ``owner`` and ``assigned_to`` are NOT accepted here.
    #: Controls are assignable to teams only, through ControlTeamAssignment,
    #: and an unstructured second answer to "who owns this" is what let the
    #: first one go stale unnoticed. The COLUMNS stay and are still returned
    #: on the read schema: they carry pre-cutover ownership that other
    #: readers still count, and blanking them would destroy history that no
    #: team row replaces.
    maturity_level: Optional[str] = None
    target_date: Optional[date] = None
    completion_date: Optional[date] = None
    implementation_notes: Optional[str] = None
    related_documentation: Optional[Any] = None  # Can be dict or list
    custom_fields: Optional[Any] = None  # Can be dict or list

    # SCF-specific fields (added in v4.0.0)
    control_weighting: Optional[int] = Field(None, ge=1, le=10)
    validation_cadence: Optional[str] = None
    nist_csf_function: Optional[str] = Field(None, pattern=f"^({NIST_CSF_FUNCTIONS})$")
    control_question: Optional[str] = None
    pptdf_applicability: Optional[PPTDFApplicability] = None


class ScopedControlResponse(ScopedControlBase):
    id: UUID
    organization_id: UUID
    created_at: datetime
    updated_at: datetime
    scope_override: Optional[Literal["include", "exclude"]] = None
    scope_override_reason: Optional[str] = None
    scope_override_set_at: Optional[datetime] = None
    scope_override_set_by: Optional[UUID] = None
    # Admin who approved excluding an MCR control (PIG R2).
    scope_override_approved_by: Optional[UUID] = None
    # Per-control obligation basis override (PIG R2); NULL derives the basis
    # from the org's classified framework selections.
    basis_override: Optional[Literal["mcr", "dsr"]] = None
    basis_override_reason: Optional[str] = None
    basis_override_set_at: Optional[datetime] = None
    basis_override_set_by: Optional[UUID] = None
    # Per-control target maturity override (PIG R5); NULL inherits the target
    # for the control's domain from the organisation settings.
    target_maturity_override: Optional[MaturityLevel] = None
    target_maturity_reason: Optional[str] = None
    target_maturity_set_at: Optional[datetime] = None
    target_maturity_set_by: Optional[UUID] = None
    # Materiality (PIG R6): the raw per-control override; the effective flag,
    # which falls back to the catalogue weighting, is on the paginated list.
    material_override: Optional[bool] = None
    material_reason: Optional[str] = None
    material_set_at: Optional[datetime] = None
    material_set_by: Optional[UUID] = None
    # Re-scope staleness: status/maturity recorded before the control was
    # restored to scope. Values are kept on un-scope by design; this says
    # whether they pre-date the latest return to scope.
    scope_restored_at: Optional[datetime] = None
    assessment_recorded_at: Optional[datetime] = None
    assessment_stale: bool = False

    # Include PPTDF fields from database (flattened in DB, nested in response)
    pptdf_people: Optional[bool] = False
    pptdf_process: Optional[bool] = False
    pptdf_technology: Optional[bool] = False
    pptdf_data: Optional[bool] = False
    pptdf_facility: Optional[bool] = False

    model_config = ConfigDict(from_attributes=True)


class CMMMaturityGuidance(BaseModel):
    """SCF catalogue's *recommended* CMM level descriptions, L0 through L5.

    Catalogue guidance, NOT the organisation's own setting — that is
    ``maturity_level`` on the scoped control. The two are distinct: writing
    one where the other is meant corrupts data while appearing to work.
    """
    level_0: Optional[str] = None
    level_1: Optional[str] = None
    level_2: Optional[str] = None
    level_3: Optional[str] = None
    level_4: Optional[str] = None
    level_5: Optional[str] = None


class BusinessSizeGuidance(BaseModel):
    """Catalogue guidance keyed by organisation size."""
    micro_small: Optional[str] = None
    small: Optional[str] = None
    medium: Optional[str] = None
    large: Optional[str] = None
    enterprise: Optional[str] = None


class SCRMFocus(BaseModel):
    """Supply-chain risk-management tier flags from the catalogue."""
    tier1_strategic: Optional[Any] = None
    tier2_operational: Optional[Any] = None
    tier3_tactical: Optional[Any] = None


class RiskThreatMapping(BaseModel):
    """Catalogue risk/threat code mappings.

    ``risk_ratings`` / ``threat_ratings`` carry the publisher's per-code rating
    (``likely`` | ``possible``) on catalogues extracted from a 2026.3+ workbook;
    None on older extractions, where every code in ``risk_codes`` is a summary
    mapping with no rating.
    """
    risk_codes: List[str] = Field(default_factory=list)
    threat_codes: List[str] = Field(default_factory=list)
    risk_ratings: Optional[Dict[str, str]] = None
    threat_ratings: Optional[Dict[str, str]] = None


class ScopedControlListItem(BaseModel):
    """One row of the paginated Control Scoping listing.

    Catalogue data LEFT JOINed with the organisation's scoping row. The
    endpoint hand-builds these dicts; declaring them here is what stops a
    field being silently dropped from the payload. Every key the serializer
    emits must appear below — a response model deletes what it does not
    declare.
    """
    # Catalogue
    scf_id: str
    scf_domain: Optional[str] = None
    control_name: Optional[str] = None
    control_description: Optional[str] = None
    control_question: Optional[str] = None
    validation_cadence: Optional[str] = None
    control_weighting: Optional[int] = None
    nist_csf_function: Optional[str] = None
    evidence_requests: List[Any] = Field(default_factory=list)
    framework_mappings: Dict[str, Any] = Field(default_factory=dict)

    # Catalogue lifecycle badge
    catalog_status: Optional[str] = None
    retired_in_version: Optional[str] = None
    superseded_by: Optional[str] = None

    # Scoping status (the org's own data)
    is_scoped: bool = False
    selected: bool = False
    implementation_status: Optional[str] = None
    selection_reason: Optional[str] = None
    out_of_scope_justification: Optional[str] = None
    scoped_control_id: Optional[UUID] = None
    priority: Optional[str] = None
    scope_override: Optional[Literal["include", "exclude"]] = None
    scope_override_reason: Optional[str] = None
    scope_override_set_at: Optional[datetime] = None
    # Obligation basis (PIG R2): mcr | dsr | None (unclassified), and whether a
    # per-control override or a classified framework selection decided it.
    obligation_basis: Optional[Literal["mcr", "dsr"]] = None
    basis_source: Optional[Literal["override", "framework"]] = None
    basis_override_reason: Optional[str] = None
    # The ORG's own CMM level for this control. Distinct from ``cmm_maturity``
    # below, which is the catalogue's recommendation.
    maturity_level: Optional[str] = None
    # Target maturity (PIG R5): the level this control is meant to reach, and
    # whether a per-control override or the domain target set it.
    target_maturity: Optional[MaturityLevel] = None
    target_source: Optional[Literal["control", "domain"]] = None
    target_maturity_reason: Optional[str] = None
    # Materiality (PIG R6): whether the control is material, and whether a
    # per-control override or the catalogue weighting (10 = material) decided it.
    material: bool = False
    material_source: Optional[Literal["control", "weighting"]] = None
    material_reason: Optional[str] = None
    # Re-scope staleness (see ScopedControlResponse)
    scope_restored_at: Optional[datetime] = None
    assessment_recorded_at: Optional[datetime] = None
    assessment_stale: bool = False

    # Extended catalogue data for the detail view
    pptdf_applicability: PPTDFApplicability = Field(default_factory=PPTDFApplicability)
    cmm_maturity: CMMMaturityGuidance = Field(default_factory=CMMMaturityGuidance)
    business_size_guidance: BusinessSizeGuidance = Field(default_factory=BusinessSizeGuidance)
    scrm_focus: SCRMFocus = Field(default_factory=SCRMFocus)
    risk_threat_mapping: RiskThreatMapping = Field(default_factory=RiskThreatMapping)


class ScopedControlsPaginatedResponse(BaseModel):
    """Envelope for the paginated scoped-controls listing."""
    total: int
    limit: int
    offset: int
    controls: List[ScopedControlListItem] = Field(default_factory=list)


class ScopedControlStats(BaseModel):
    """Server-side aggregated stats for the Control Scoping stats bar.

    **These figures are always organisation-wide, and deliberately so (#1052).**
    When the Controls list is narrowed to the caller's teams, this endpoint is
    NOT narrowed with it. Compliance posture is an organisation fact: a
    silently team-scoped "30 of 42 implemented" is a number somebody repeats in
    a meeting as the organisation's position, which is a GRC failure rather
    than a UX one. The narrowing is communicated by the row's label
    ("Organisation totals") and by the list's own count chip instead.

    ``scope`` says so on the wire rather than leaving the client to assume it,
    because the alternative failure mode — an endpoint that accepts a filter
    and quietly ignores it — is worse than one that states its scope. Genuinely
    team-scoped figures are the per-team scorecard, which is a separate issue.
    """
    #: Always ``"organization"``. Present so a client can assert the scope it
    #: is displaying rather than inferring it from the absence of a parameter.
    scope: Literal["organization"] = "organization"
    total_controls: int = 0
    in_scope: int = 0
    implemented: int = 0
    not_started: int = 0
    in_progress: int = 0
    not_applicable: int = 0
    at_risk: int = 0
    deferred: int = 0
    ready_for_review: int = 0
    monitored: int = 0


# Organization Settings Schemas
class OrganizationSettingsResponse(BaseModel):
    """Organization-level configurable settings."""
    owner_teams: List[str] = []
    is_trust_portal_enabled: bool = False
    trust_portal_description: Optional[str] = None
    # Organisation metadata surfaced in generated document headers. `name` is
    # NOT stored in the settings JSON — it lives on Organization.name, the single
    # source of truth every other consumer already reads. It is echoed here so a
    # settings form can round-trip both fields through one endpoint.
    name: Optional[str] = None
    industry: Optional[str] = None
    # Which engine judges uploaded evidence: `llm` (Claude, the default),
    # `jev_shadow` (Claude decides; Jev runs alongside and is compared) or
    # `jev` (Jev decides). See services.jev_assessment.
    evidence_assessment_engine: Literal["llm", "jev_shadow", "jev"] = "llm"
    # Whether the platform mints collection tasks on its own — the nightly
    # sweep and the tracking write paths both honour it. Off means only tasks
    # a person creates by hand exist. Absent from the JSON means on.
    auto_task_generation_enabled: bool = True
    # PIG R4: the organisation profile. Business size picks the matching row
    # of each control's right-sizing guidance.
    business_size: Optional[BusinessSize] = None
    mission_statement: Optional[str] = None
    # PIG R5: target maturity per SCF domain, keyed by domain code. A control
    # inherits its domain's target unless it carries its own override.
    maturity_targets: Dict[str, MaturityLevel] = Field(default_factory=dict)
    # When the owner of an objective with a logged metric is reminded that the
    # period's value is still to be entered: once at most this many days of the
    # period remain. 366 means from the first day of every period.
    isms_measurement_reminder_days: int = 14

    model_config = ConfigDict(from_attributes=True)


class OrganizationSettingsUpdate(BaseModel):
    """Update organization settings (partial)."""
    owner_teams: Optional[List[str]] = None
    is_trust_portal_enabled: Optional[bool] = None
    trust_portal_description: Optional[str] = None
    evidence_assessment_engine: Optional[Literal["llm", "jev_shadow", "jev"]] = None
    auto_task_generation_enabled: Optional[bool] = None
    # See OrganizationSettingsResponse: `name` is routed to Organization.name,
    # `industry` into the settings JSON. Blank/whitespace names are rejected
    # rather than persisted — an empty org name breaks every document header.
    name: Optional[str] = Field(default=None, min_length=1, max_length=255)
    industry: Optional[str] = Field(default=None, max_length=255)
    business_size: Optional[BusinessSize] = None
    mission_statement: Optional[str] = Field(default=None, max_length=4000)
    # Replaces the whole map when present; ``{}`` clears every domain target.
    # Each key must be a domain code in the SCF catalogue (checked in the API).
    maturity_targets: Optional[Dict[str, MaturityLevel]] = None
    # See OrganizationSettingsResponse. A whole number of days, 1 to 366.
    isms_measurement_reminder_days: Optional[int] = Field(default=None, ge=1, le=366, strict=True)

    @field_validator("name")
    @classmethod
    def _name_not_blank(cls, v: Optional[str]) -> Optional[str]:
        if v is not None and not v.strip():
            raise ValueError("Organisation name cannot be blank")
        return v.strip() if v is not None else None

    @field_validator("mission_statement")
    @classmethod
    def _blank_mission_clears(cls, v: Optional[str]) -> Optional[str]:
        # A blank statement clears the field rather than storing whitespace.
        return v.strip() or None if v is not None else None

    @field_validator("maturity_targets")
    @classmethod
    def _one_target_per_domain(
        cls, v: Optional[Dict[str, str]]
    ) -> Optional[Dict[str, str]]:
        # Domain codes are case-insensitive, so "GOV" and "gov" in one request
        # name the same domain twice; refuse rather than keep whichever came last.
        if v is not None:
            seen: Dict[str, str] = {}
            for key in v:
                code = key.strip().upper()
                if code in seen:
                    raise ValueError(f"Domain {code} is given more than once ({seen[code]!r}, {key!r})")
                seen[code] = key
        return v


class AssurancePolicyResponse(BaseModel):
    """What the organisation requires before it trusts a review of evidence.

    An organisation that has never set its policy reads as both off.
    """
    # An AI assessment counts towards evidence quality only once a person has
    # approved the evidence it is about.
    require_evidence_attestation: bool = False
    # The only person who uploaded the evidence may not approve it, or decide
    # on its AI assessment.
    require_reviewer_independence: bool = False

    model_config = ConfigDict(from_attributes=True)


class AssurancePolicyUpdate(BaseModel):
    """Update the assurance policy (partial). A flag left out keeps its value.

    An unknown key is refused: a misspelt flag must not read as a rule switched on.
    """
    model_config = ConfigDict(extra="forbid")

    require_evidence_attestation: Optional[bool] = None
    require_reviewer_independence: Optional[bool] = None


class OrganizationLogoResponse(BaseModel):
    """Metadata for an organization's uploaded logo."""
    filename: Optional[str] = None
    content_type: Optional[str] = None
    size_bytes: int = 0
    updated_at: Optional[datetime] = None


# =============================================================================
# Collection frequency validation (#783)
# =============================================================================
# `evidence_tracking.frequency` is a bare String(50) with no constraint, written
# by three separate schemas. Before #783 the wizard wrote 'annually' while the
# freshness engine only knew 'annual', so annual controls were judged against a
# 30-day threshold. This validator is the write-path half of the fix: it accepts
# every historical spelling, stores exactly one canonical value, and rejects
# anything it does not recognise instead of letting it through to fail silently
# downstream.
#
# A DB CHECK constraint was considered and rejected: existing rows already hold
# arbitrary free text, so the constraint would fail the migration on real data.
# The Alembic data migration normalises what is there; this stops new junk.


def _validate_collection_frequency(value: Optional[str]) -> Optional[str]:
    """Normalise a collection frequency, passing an unrecognised value through.

    Deliberately lenient, and the reason matters. This field was a free-text box
    until #783, so the column already holds strings no alias table can resolve
    ("Monthly on the 1st", "Every 6 weeks"). Rejecting them here would be worse
    than the bug being fixed: `updateEvidenceTracking` re-sends the whole
    tracking object on EVERY field edit, so a 422 on `frequency` would make a
    row with legacy free text permanently un-editable — the user could not even
    correct the offending value, because saving the correction would resend it.
    In batch, one such row would fail all of them in a single transaction.

    Loudness lives on the read path instead, where it can't brick a write:
    `staleness_days()` returns None for an unrecognised value rather than the
    plausible-looking 30-day default that hid #783, and the task generator logs
    a warning naming the record. New junk is prevented at the source — every UI
    writer is now a closed dropdown.
    """
    if value is None or not value.strip():
        return None
    return normalize_frequency(value) or value.strip()


# Evidence Tracking Schemas
# =============================================================================
# Evidence assignment (#781)
# =============================================================================
# "Who is responsible for this evidence" had THREE representations, and neither
# of the two the UI wrote was the one anything downstream read:
#
#   1. evidence_tracking.owner              free text, written by the UI text box
#   2. evidence_tracking.assigned_user_id   FK, read by the task generator, the
#      evidence_tracking.owner_user_id      due-date notifier and the work queue,
#                                           written ONLY by the bulk-import path
#   3. the polymorphic `assignments` table  written by a per-user picker on the
#                                           control workspace, read by nothing
#                                           downstream
#
# So every auto-generated task was created with assigned_user_id=None, the
# notifier skipped it at notifications.py:296, and ?assigned_to_me=true matched
# nothing, permanently.
#
# assigned_user_id is now the canonical assignee and is writable here.
# owner_user_id is the accountable owner; the generator falls back to it.
#
# Free-text `owner` is GONE from this schema — read and write. An earlier
# revision kept it as a team/external label; that was overruled, and rightly:
# leaving a second, unstructured way to answer "who owns this" is what made the
# original defect survivable in the first place. Two answers means the one
# nothing reads can look filled in. There is now exactly one representation of a
# person, and it is a foreign key.
#
# EvidenceTrackingResponse inherits from this class, so the field disappears
# from the API surface in both directions. The COLUMN is deliberately left in
# place (see models.py) — dropping it would destroy team labels that never
# resolve to a user, and that deletion is not reversible.
#
# The `assignments` table was kept here as a multi-user COLLABORATOR list — a
# different concept, shared with controls, not a duplicate of this field. That
# carve-out has since been withdrawn, and the reason is worth recording: the
# rationale did not survive contact with the screen. The control that wrote the
# table was headed `Assigned To`, its button said `+ Assign User`, and every row
# it created carried `role: 'primary'`. Whatever the table was designed to be,
# what shipped was a direct-assignment screen sitting above the team picker.
#
# `POST /api/assignments` now returns 410 Gone. The TABLE and its rows stay, and
# both reads and the DELETE stay with them: those rows are the only record of who
# held what before the cutover, and deleting one is how an org clears an
# inherited individual assignment deliberately. If a genuine collaborator
# concept is wanted later it comes back as its own feature, with no
# `role: 'primary'` and no `Assigned To` heading — not by reviving this one.
#
# Both FK fields are guarded by assert_user_in_org at every write site: a user id
# arriving in a request body must belong to the target organisation, or an editor
# could assign work to another tenant's account and leak evidence IDs into their
# notifications.
#
# SIBLING, AND NOW DELIBERATE (#1052): ScopedControlUpdate has the same shape
# — free-text `owner`/`assigned_to` with no way to write
# ScopedControl.owner_user_id / assigned_user_id, which dashboard.py:157-158
# filters the *controls* half of the same work queue on. That was recorded here
# as an unfixed defect. It is not one. #1052 settles that controls and evidence
# are assignable to TEAMS ONLY — through ControlTeamAssignment and
# EvidenceTeamAssignment — and that no individual assignment of either is
# being added. A control with no writable per-user owner is therefore the
# intended state, not a gap, and dashboard.py's filter on those two always-NULL
# columns is the thing that needs revisiting, not the schema.
#
# THAT SWEEP IS NOW FINISHED, and it had stopped two doors short. Free-text
# `owner`/`assigned_to` are gone from ScopedControlUpdate and from the batch
# operation schema, the polymorphic `assignments` create is 410, and a new
# evidence collection task can no longer name a person at all. The COLUMNS are
# all still there and still read: removing a schema field withdraws a
# capability, whereas blanking a column destroys the only record of who held
# the work before the rule changed. Only the first of those is reversible.
#
# TEAM-ONLY ASSIGNMENT, AND WHY THESE TWO FIELDS SURVIVE IT (#1052).
# The two user foreign keys below stay writable on EvidenceTrackingBase, which
# looks like a contradiction of "team only". It is a deliberate override, kept
# for one reason: they are tier 1 of the owner-resolution chain
# (services/owner_resolution.py), so clearing one is the ONLY way to stop
# notifications routing to a named individual. Removing the field from the
# schema would take that escape hatch away and strand every legacy row on a
# person who may have left. The evidence detail page no longer offers the
# field (webclient/src/styles.css §34400), EvidenceReview.tsx only round-trips
# what is already stored, and the MCP server does not expose it — nothing
# reaches it by accident. A direct API call with an editor token still can, and
# that is the override, stated here rather than left to be rediscovered.

class EvidenceTrackingBase(BaseModel):
    evidence_id: str = Field(..., min_length=1, max_length=50)
    is_tracked: Optional[bool] = False
    method_of_collection: Optional[str] = None
    collecting_system: Optional[str] = None
    assigned_user_id: Optional[UUID] = Field(
        None,
        description=(
            "User responsible for collecting this evidence. Becomes the assignee "
            "on every task the generator creates for it. Must belong to the owning "
            "organisation. Send null to unassign."
        ),
    )
    owner_user_id: Optional[UUID] = Field(
        None,
        description=(
            "User accountable for this evidence. Used as the task assignee when "
            "assigned_user_id is not set. Must belong to the owning organisation. "
            "Send null to clear."
        ),
    )
    frequency: Optional[str] = None
    comments: Optional[str] = None
    maturity_level: Optional[str] = Field(None, pattern=r"^L[0-5]$", description="Evidence collection maturity level (L0-L5)")

    @field_validator("frequency")
    @classmethod
    def _normalise_frequency(cls, v: Optional[str]) -> Optional[str]:
        return _validate_collection_frequency(v)


class EvidenceTrackingCreate(EvidenceTrackingBase):
    system_id: Optional[UUID] = Field(None, description="Reference to the System that collects this evidence")


class EvidenceTrackingUpdate(BaseModel):
    """Partial update - all fields optional"""
    is_tracked: Optional[bool] = None
    method_of_collection: Optional[str] = None
    collecting_system: Optional[str] = None
    assigned_user_id: Optional[UUID] = Field(
        None,
        description=(
            "User responsible for collecting this evidence. Becomes the assignee "
            "on every task the generator creates for it. Must belong to the owning "
            "organisation. Send null to unassign."
        ),
    )
    owner_user_id: Optional[UUID] = Field(
        None,
        description=(
            "User accountable for this evidence. Used as the task assignee when "
            "assigned_user_id is not set. Must belong to the owning organisation. "
            "Send null to clear."
        ),
    )
    frequency: Optional[str] = None
    comments: Optional[str] = None
    maturity_level: Optional[str] = Field(None, pattern=r"^L[0-5]$", description="Evidence collection maturity level (L0-L5)")
    system_id: Optional[UUID] = Field(None, description="Reference to the System that collects this evidence")

    @field_validator("frequency")
    @classmethod
    def _normalise_frequency(cls, v: Optional[str]) -> Optional[str]:
        return _validate_collection_frequency(v)


class BatchEvidenceTrackingOperation(BaseModel):
    """Single operation in a batch evidence tracking request."""
    evidence_id: str = Field(..., min_length=1, max_length=50, description="Catalog evidence ID (e.g., 'E-IAM-01')")
    is_tracked: Optional[bool] = None
    method_of_collection: Optional[str] = None
    collecting_system: Optional[str] = None
    assigned_user_id: Optional[UUID] = Field(
        None,
        description=(
            "User responsible for collecting this evidence. Becomes the assignee "
            "on every task the generator creates for it. Must belong to the owning "
            "organisation. Send null to unassign."
        ),
    )
    owner_user_id: Optional[UUID] = Field(
        None,
        description=(
            "User accountable for this evidence. Used as the task assignee when "
            "assigned_user_id is not set. Must belong to the owning organisation. "
            "Send null to clear."
        ),
    )
    frequency: Optional[str] = None
    comments: Optional[str] = None
    maturity_level: Optional[str] = Field(None, pattern=r"^L[0-5]$", description="Evidence collection maturity level (L0-L5)")
    system_id: Optional[UUID] = Field(None, description="Reference to the System that collects this evidence")

    @field_validator("frequency")
    @classmethod
    def _normalise_frequency(cls, v: Optional[str]) -> Optional[str]:
        return _validate_collection_frequency(v)


class BatchEvidenceTrackingRequest(BaseModel):
    """Request for batch evidence tracking operations."""
    operations: List[BatchEvidenceTrackingOperation] = Field(
        ...,
        min_length=1,
        max_length=500,
        description="List of operations to apply (max 500)"
    )


class BatchEvidenceTrackingResponse(BaseModel):
    """Response for batch evidence tracking operations."""
    updated: int = Field(description="Number of evidence items successfully updated")
    created: int = Field(default=0, description="Number of evidence items newly created")
    failed: int = Field(default=0, description="Number of operations that failed")
    errors: List[str] = Field(default_factory=list, description="Error messages for failed operations")
    evidence: List["EvidenceTrackingResponse"] = Field(
        default_factory=list,
        description="Full evidence objects for cache update"
    )


class EvidenceTrackingResponse(EvidenceTrackingBase):
    id: UUID
    organization_id: UUID
    created_at: datetime
    updated_at: datetime
    system_id: Optional[UUID] = None
    system: Optional["SystemSimple"] = None  # Forward reference
    file_count: int = Field(0, description="Number of non-deleted evidence files for this evidence item")
    assigned_user: Optional["UserSimple"] = Field(
        None,
        description=(
            "Resolved assignee. Present so the UI can render a name without a "
            "second round-trip per row — the evidence list is long, and the "
            "picker needs a label, not a bare UUID."
        ),
    )
    owner_user: Optional["UserSimple"] = Field(
        None, description="Resolved accountable owner."
    )

    model_config = ConfigDict(from_attributes=True)


class EvidenceRequiringControl(BaseModel):
    """One in-scope control that requires an evidence item."""
    scf_id: str
    control_name: Optional[str] = None
    implementation_status: Optional[str] = None
    maturity_level: Optional[str] = None
    scope_override: Optional[Literal["include", "exclude"]] = None


EVIDENCE_SCOPE_RULE = (
    "A control requires this evidence when the organisation's scoped-control "
    "row for it is selected (in scope), whatever its implementation status: "
    "not_applicable and deferred controls are listed with that status rather "
    "than dropped. catalog_control_mappings is the SCF's global mapping and is "
    "not scope."
)


class EvidenceRequiringControlsResponse(BaseModel):
    """Which in-scope controls require one evidence item, next to the catalogue mapping.

    The catalogue's ``control_mappings`` on an evidence row is the SCF's global
    mapping and knows nothing about the organisation. The requirement comes
    from ``services.scoping_service.in_scope_evidence_requests`` (the one
    definition of "evidence this organisation must collect"), so this view,
    the evidence-gaps view and the task generator cannot disagree. The
    catalogue list is returned alongside, labelled, with the mapped controls
    that are not in scope split out, so a reader sees the difference instead
    of mistaking the global mapping for scope.
    """
    evidence_id: str
    artifact_title: Optional[str] = None
    artifact_description: Optional[str] = None
    area_of_focus: Optional[str] = None
    catalog_status: Optional[str] = None
    scope_rule: str = Field(EVIDENCE_SCOPE_RULE, description="How membership of required_by_in_scope_controls is decided")
    required_by_scope: bool = Field(..., description="True when at least one in-scope control requires this evidence")
    required_by_in_scope_controls: List[EvidenceRequiringControl] = Field(
        default_factory=list,
        description="In-scope controls whose catalogue evidence_requests name this evidence, scf_id order",
    )
    catalog_control_mappings: List[str] = Field(
        default_factory=list,
        description="The SCF catalogue's global control_mappings for this evidence — not the organisation's scope",
    )
    catalog_mappings_not_in_scope: List[str] = Field(
        default_factory=list,
        description="catalog_control_mappings entries that no in-scope control turns into a requirement",
    )


# User Schemas
class UserBase(BaseModel):
    email: str
    display_name: Optional[str] = None


class UserCreate(UserBase):
    google_sub: str


class UserSubscriptionInfo(BaseModel):
    """Subscription summary embedded in UserResponse.

    A lightweight subset of SubscriptionResponse for use in /api/users/me.
    Omits Stripe fields and timestamps to keep the response focused.
    """
    tier: str = Field(..., description="Subscription tier (free, professional, enterprise)")
    max_organisations: int = Field(..., ge=1, description="Maximum organisations allowed")
    max_team_members: int = Field(..., ge=1, description="Maximum team members per organisation")
    is_active: bool = Field(..., description="Whether subscription is currently active")

    model_config = ConfigDict(from_attributes=True)


class UserResponse(UserBase):
    id: UUID
    google_sub: str
    created_at: datetime
    last_login_at: Optional[datetime] = None
    email_notifications_enabled: bool
    notification_frequency: str
    is_platform_admin: bool = False
    subscription: Optional[UserSubscriptionInfo] = None

    model_config = ConfigDict(from_attributes=True)


class UserSimple(BaseModel):
    """Simplified user info for nested responses"""
    id: UUID
    email: str
    display_name: Optional[str] = None

    model_config = ConfigDict(from_attributes=True)


# Organization Member Schemas
class OrganizationMemberBase(BaseModel):
    role: str = Field(..., pattern="^(admin|editor|viewer)$")


class OrganizationMemberCreate(OrganizationMemberBase):
    user_id: UUID


class OrganizationMemberResponse(OrganizationMemberBase):
    id: UUID
    organization_id: UUID
    user_id: UUID
    #: #822 phase 2. Declared on the response rather than on
    #: OrganizationMemberBase on purpose: Base is also the parent of
    #: OrganizationMemberCreate, and a required field there would reject every
    #: existing POST body. Read path only, and purely additive.
    member_type: str = Field(..., pattern=f"^({MEMBER_TYPES_PATTERN})$")
    joined_at: datetime
    user: Optional[UserSimple] = None

    model_config = ConfigDict(from_attributes=True)


# Assignment Schemas
class AssignmentBase(BaseModel):
    assignable_type: str = Field(..., pattern="^(control|evidence|task)$")
    assignable_id: UUID
    role: str = Field(default="primary", pattern="^(primary|collaborator)$")


class AssignmentCreate(AssignmentBase):
    user_id: UUID


class AssignmentResponse(AssignmentBase):
    id: UUID
    user_id: UUID
    assigned_at: datetime
    assigned_by_user_id: Optional[UUID] = None
    user: Optional[UserSimple] = None

    model_config = ConfigDict(from_attributes=True)


# Comment Schemas
class CommentBase(BaseModel):
    content: str = Field(..., min_length=1)
    mentions: Optional[List[UUID]] = []
    parent_comment_id: Optional[UUID] = None


class CommentCreate(CommentBase):
    commentable_type: str = Field(..., pattern="^(control|evidence|task|deficiency)$")
    commentable_id: UUID


class CommentUpdate(BaseModel):
    content: str = Field(..., min_length=1)
    mentions: Optional[List[UUID]] = None


class CommentResponse(CommentBase):
    id: UUID
    commentable_type: str
    commentable_id: UUID
    user_id: UUID
    parent_comment_id: Optional[UUID] = None
    is_edited: bool
    edited_at: Optional[datetime] = None
    is_deleted: bool
    deleted_at: Optional[datetime] = None
    created_at: datetime
    user: Optional[UserSimple] = None

    model_config = ConfigDict(from_attributes=True)


# Evidence Collection Task Schemas
class EvidenceCollectionTaskBase(BaseModel):
    due_date: date
    status: str = Field(default="not_started", pattern="^(not_started|in_progress|completed|wont_do)$")
    task_type: str = Field(default="collection", pattern="^(feasibility|setup|collection|review|documentation|issue)$")
    priority: str = Field(default="medium", pattern="^(low|medium|high|critical)$")
    title: Optional[str] = Field(None, max_length=255)
    description: Optional[str] = None
    completion_notes: Optional[str] = None
    dependencies: Optional[List[UUID]] = []
    attachments: Optional[List[Dict[str, str]]] = []


class EvidenceCollectionTaskCreate(EvidenceCollectionTaskBase):
    evidence_tracking_id: UUID
    #: The person doing the task, or ``None`` to leave it to the team. The
    #: team is still the owner (``owning_team_id`` below, or inherited), and
    #: it is who the task falls back to when the person is cleared. The person
    #: must be an editor or an administrator of the task's organisation; the
    #: endpoint checks. Controls and evidence items are still assigned to
    #: teams only (#822): this is the one place a person is named.
    assigned_user_id: Optional[UUID] = None
    #: The team that owns the task, or ``None`` to inherit the accountable team
    #: from the parent evidence item (#822 §6). ``None`` is the right default
    #: and the common case: a task created without a team is not unowned, it is
    #: inheriting. ``organization_id`` is NOT accepted alongside it -- it is
    #: denormalised from the parent, and the composite foreign key checks the
    #: team belongs to that same organisation.
    owning_team_id: Optional[UUID] = None


class EvidenceCollectionTaskUpdate(BaseModel):
    due_date: Optional[date] = None
    status: Optional[str] = Field(None, pattern="^(not_started|in_progress|completed|wont_do)$")
    task_type: Optional[str] = Field(None, pattern="^(feasibility|setup|collection|review|documentation|issue)$")
    priority: Optional[str] = Field(None, pattern="^(low|medium|high|critical)$")
    title: Optional[str] = Field(None, max_length=255)
    description: Optional[str] = None
    completion_notes: Optional[str] = None
    completed_date: Optional[date] = None
    #: The person doing the task. An id gives the task to that person, who
    #: must be an editor or an administrator of the task's organisation; an
    #: explicit ``null`` clears the person and the task falls back to its team;
    #: omitting the key leaves the assignee exactly as it was.
    #:
    #: Like ``owning_team_id`` below, this consults ``model_fields_set`` rather
    #: than the ``if x is not None`` house style, because that idiom cannot tell
    #: an explicit ``null`` from an absent key -- and here the difference between
    #: those two is the difference between clearing and doing nothing.
    assigned_user_id: Optional[UUID] = None
    dependencies: Optional[List[UUID]] = None
    attachments: Optional[List[Dict[str, str]]] = None
    #: The team that owns the task, or ``None`` to clear an override and go
    #: back to inheriting the parent evidence item's accountable team.
    #:
    #: ``None`` here is LOAD-BEARING and is not the same as omitting the field.
    #: Every other optional above uses the ``if x is not None`` idiom, which
    #: reads as the house style -- but that idiom cannot express "clear it",
    #: because it treats an explicit ``null`` and an absent key identically.
    #: An override would then be a one-way door: settable, never removable.
    #: The endpoint therefore consults ``model_fields_set`` for THIS field
    #: only. Do not "tidy" it into the surrounding pattern.
    owning_team_id: Optional[UUID] = None


class EvidenceCollectionTaskResponse(EvidenceCollectionTaskBase):
    id: UUID
    #: The task's number inside its organisation, and the same number as people
    #: read it (``TSK-0142``). ``id`` stays the key for every call; these two
    #: are for showing and quoting.
    task_number: int
    display_id: str
    evidence_tracking_id: UUID
    assigned_user_id: Optional[UUID] = None
    #: ``None`` means the task inherits its evidence item's accountable team,
    #: which is the common case and is not the same as "no team".
    #: Returned on every task read so a client can tell an override from an
    #: inheritance -- without it the two are indistinguishable on screen, and
    #: the column is written but never read.
    owning_team_id: Optional[UUID] = None
    completed_date: Optional[date] = None
    auto_generated: bool
    created_at: datetime
    assigned_user: Optional[UserSimple] = None

    model_config = ConfigDict(from_attributes=True)


# Task checklist steps
class EvidenceTaskChecklistItemCreate(BaseModel):
    #: The step as people read it. Up to 255 characters; a longer one is
    #: refused, never cut, so nobody loses the end of what they typed.
    text: str = Field(..., min_length=1, max_length=255)

    @field_validator('text')
    @classmethod
    def _not_blank(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("A step needs some text.")
        return value


class EvidenceTaskChecklistItemUpdate(BaseModel):
    #: New wording, or omitted to leave it. ``null`` is not a value here.
    text: Optional[str] = Field(None, min_length=1, max_length=255)
    #: Tick (``true``) or untick (``false``), or omitted to leave it.
    done: Optional[bool] = None

    @field_validator('text')
    @classmethod
    def _not_blank(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return value
        value = value.strip()
        if not value:
            raise ValueError("A step needs some text.")
        return value


class EvidenceTaskChecklistItemResponse(BaseModel):
    id: UUID
    task_id: UUID
    position: int
    text: str
    done: bool
    #: Who ticked it and when; both ``None`` while it is unticked. The name is
    #: the display name, else the email, as everywhere else a person is named.
    done_by_user_id: Optional[UUID] = None
    done_by_name: Optional[str] = None
    done_at: Optional[datetime] = None
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


# Notification Schemas
class NotificationBase(BaseModel):
    # Keep these patterns in lockstep with the writers in
    # services/notifications.py. They were stale for a while (#852 review):
    # PATCH /{id}/read serializes through NotificationResponse, so any type
    # missing here made marking that notification read 500.
    type: str = Field(..., pattern=(
        "^(assignment|mention|task_due|task_overdue|task_assigned"
        "|evidence_rejected|control_ready_for_review|composite_insufficient"
        "|engagement_query_raised|catalog_reconciliation_applied"
        "|catalog_reconciliation_rolled_back|team_assignment"
        "|risk_acceptance_expired|control_validation_due"
        "|objective_measurement_due|objective_due|objective_review_due)$"
    ))
    reference_type: str = Field(
        ...,
        pattern="^(control|evidence|comment|task|engagement_query|catalog|team|risk|security_objective)$",
    )
    reference_id: UUID
    message: str


class NotificationCreate(NotificationBase):
    user_id: UUID


class NotificationResponse(NotificationBase):
    id: UUID
    user_id: UUID
    # Org boundary (#852): every notification belongs to exactly one tenant.
    organization_id: UUID
    is_read: bool
    read_at: Optional[datetime] = None
    created_at: datetime
    # Human-readable key for the referenced item (an evidence id such as
    # "E-HRS-16", or a control's SCF id such as "AST-14"), resolved on read from
    # the row reference_id points at. Not a stored column -- see
    # services/notification_targets.py. None when the reference has no navigable
    # key or the referenced row has since been deleted.
    reference_key: Optional[str] = None

    model_config = ConfigDict(from_attributes=True)


class NotificationSettings(BaseModel):
    email_notifications_enabled: bool
    notification_frequency: str = Field(..., pattern="^(immediate|daily_digest|weekly_digest)$")


# System Schemas
class SystemBase(BaseModel):
    """Base schema for System - shared fields for create and response."""
    name: str = Field(..., min_length=1, max_length=255, description="Display name for the system")
    system_type: str = Field(
        ...,
        pattern=f"^({SYSTEM_TYPES})$",
        description="Type of system (cloud_provider, identity_provider, ticketing, logging, security_tool, code_repository, document_management, endpoint_management, vulnerability_management, email_security, security_awareness, password_manager, communication, hr_system, custom)"
    )
    category: Optional[str] = Field(None, max_length=100, description="Optional grouping category")
    description: Optional[str] = Field(None, description="Detailed description of the system")
    vendor: Optional[str] = Field(None, max_length=255, description="Vendor name (e.g., 'Amazon Web Services')")
    status: str = Field(
        default="active",
        pattern=f"^({SYSTEM_STATUSES})$",
        description="System status (active, inactive, deprecated)"
    )
    connection_config: Optional[Dict[str, Any]] = Field(
        default={},
        description="Configuration for API connections (endpoints, auth hints)"
    )
    catalog_template_id: Optional[int] = Field(
        None,
        description="System catalog template this system was created from (drives recipe resolution)"
    )
    vendor_id: Optional[UUID] = Field(
        None,
        description="FK to the rich TPRM Vendor entity (distinct from the legacy free-text 'vendor' field)"
    )
    # PIG R4: boundary and recovery record. All optional; None means not recorded.
    in_scope: Optional[bool] = Field(
        None, description="Inside the assessment boundary (true), outside (false), or not decided (null)"
    )
    criticality: Optional[str] = Field(
        None, pattern=f"^({SYSTEM_CRITICALITIES})$", description="Business criticality"
    )
    rto_hours: Optional[float] = Field(
        None, ge=0, allow_inf_nan=False, description="Recovery time objective, in hours"
    )
    rpo_hours: Optional[float] = Field(
        None, ge=0, allow_inf_nan=False, description="Recovery point objective, in hours"
    )
    data_classification: Optional[str] = Field(
        None, pattern=f"^({SYSTEM_DATA_CLASSIFICATIONS})$", description="Highest classification of data held"
    )
    hosting_location: Optional[str] = Field(
        None, max_length=255, description="Where the system runs, e.g. a cloud region or data centre"
    )


class SystemCreate(SystemBase):
    """Schema for creating a new system."""
    pass


class SystemUpdate(BaseModel):
    """Schema for partial system updates - all fields optional."""
    name: Optional[str] = Field(None, min_length=1, max_length=255)
    system_type: Optional[str] = Field(None, pattern=f"^({SYSTEM_TYPES})$")
    category: Optional[str] = Field(None, max_length=100)
    description: Optional[str] = None
    vendor: Optional[str] = Field(None, max_length=255)
    status: Optional[str] = Field(None, pattern=f"^({SYSTEM_STATUSES})$")
    connection_config: Optional[Dict[str, Any]] = None
    catalog_template_id: Optional[int] = None
    vendor_id: Optional[UUID] = None
    in_scope: Optional[bool] = None
    criticality: Optional[str] = Field(None, pattern=f"^({SYSTEM_CRITICALITIES})$")
    rto_hours: Optional[float] = Field(None, ge=0, allow_inf_nan=False)
    rpo_hours: Optional[float] = Field(None, ge=0, allow_inf_nan=False)
    data_classification: Optional[str] = Field(None, pattern=f"^({SYSTEM_DATA_CLASSIFICATIONS})$")
    hosting_location: Optional[str] = Field(None, max_length=255)


class SystemResponse(SystemBase):
    """Schema for system responses - includes server-generated fields."""
    id: UUID
    organization_id: UUID
    created_at: datetime
    updated_at: datetime
    created_by_user_id: Optional[UUID] = None
    updated_by_user_id: Optional[UUID] = None
    created_by: Optional[UserSimple] = None
    updated_by: Optional[UserSimple] = None
    # Nested rich vendor. Named `linked_vendor` (not `vendor`) because the base
    # already exposes the legacy free-text `vendor` string. Forward ref: the
    # VendorSimple class is defined below and resolved via model_rebuild().
    linked_vendor: Optional["VendorSimple"] = None

    model_config = ConfigDict(from_attributes=True)


class SystemListResponse(BaseModel):
    """Schema for listing systems with optional filtering metadata."""
    systems: List[SystemResponse]
    total: int

    model_config = ConfigDict(from_attributes=True)


class SystemSimple(BaseModel):
    """Simplified system info for nested responses (e.g., in EvidenceTracking)."""
    id: UUID
    name: str
    system_type: str
    vendor: Optional[str] = None
    status: str = "active"

    model_config = ConfigDict(from_attributes=True)


class VendorSimple(BaseModel):
    """Simplified vendor info for nested responses (e.g., System.linked_vendor)."""
    id: UUID
    name: str
    website: Optional[str] = None
    category: Optional[str] = None
    status: Optional[str] = None

    model_config = ConfigDict(from_attributes=True)


# System Evidence Capability constants
CAPABILITY_STATUSES = "potential|configured|active"
CONFIDENCE_LEVELS = "high|medium|low"
COLLECTION_METHODS = "api|export|manual|webhook|scheduled|integration"


class SystemEvidenceCapabilityBase(BaseModel):
    """Base schema for SystemEvidenceCapability - shared fields."""
    evidence_id: str = Field(..., min_length=1, max_length=50, description="ERL evidence ID")
    capability_status: str = Field(
        default="potential",
        pattern=f"^({CAPABILITY_STATUSES})$",
        description="Status of capability (potential, configured, active)"
    )
    collection_method: Optional[str] = Field(
        None,
        pattern=f"^({COLLECTION_METHODS})$",
        description="How evidence is collected"
    )
    confidence_level: str = Field(
        default="medium",
        pattern=f"^({CONFIDENCE_LEVELS})$",
        description="Confidence in evidence quality"
    )
    data_format: Optional[str] = Field(None, max_length=50, description="Format of collected data")
    notes: Optional[str] = Field(None, description="Implementation notes")


class SystemEvidenceCapabilityCreate(SystemEvidenceCapabilityBase):
    """Schema for creating a new capability mapping."""
    pass


class SystemEvidenceCapabilityUpdate(BaseModel):
    """Schema for partial capability updates - all fields optional."""
    capability_status: Optional[str] = Field(None, pattern=f"^({CAPABILITY_STATUSES})$")
    collection_method: Optional[str] = Field(None, pattern=f"^({COLLECTION_METHODS})$")
    confidence_level: Optional[str] = Field(None, pattern=f"^({CONFIDENCE_LEVELS})$")
    data_format: Optional[str] = Field(None, max_length=50)
    notes: Optional[str] = None


class SystemEvidenceCapabilityResponse(SystemEvidenceCapabilityBase):
    """Schema for capability responses - includes server-generated fields."""
    id: UUID
    system_id: UUID
    created_at: datetime
    updated_at: datetime
    created_by_user_id: Optional[UUID] = None
    updated_by_user_id: Optional[UUID] = None
    created_by: Optional[UserSimple] = None
    updated_by: Optional[UserSimple] = None
    system: Optional[SystemSimple] = None  # Include when querying by evidence_id

    model_config = ConfigDict(from_attributes=True)


# Generic response wrappers
class SuccessResponse(BaseModel):
    success: bool = True
    message: str


class ErrorResponse(BaseModel):
    success: bool = False
    error: str
    detail: Optional[str] = None


# Database Backup/Restore Schemas
class DatabaseBackupMetadata(BaseModel):
    """Metadata included in database backup files."""
    version: str
    created_at: str
    created_by: Optional[str] = None
    table_counts: Dict[str, int]


class DatabaseBackupResponse(BaseModel):
    """Response schema for database backup endpoint."""
    metadata: DatabaseBackupMetadata
    data: Dict[str, List[Dict[str, Any]]]


class DatabaseRestoreRequest(BaseModel):
    """Request schema for database restore endpoint."""
    backup_data: Dict[str, Any]
    confirm_clear: bool = False  # Must be true to actually perform restore


class DatabaseRestoreResponse(BaseModel):
    """Response schema for database restore endpoint."""
    status: str
    message: str
    restored_by: Optional[str] = None
    restored_at: Optional[str] = None
    original_backup_created_at: Optional[str] = None
    original_backup_created_by: Optional[str] = None
    restored_counts: Optional[Dict[str, int]] = None


# User Invitation Schemas
class InviteUserRequest(BaseModel):
    """Request schema for inviting a user to the organization."""
    email: str = Field(..., min_length=5, max_length=255)
    message: Optional[str] = Field(None, max_length=500)


class InviteUserResponse(BaseModel):
    """Response schema for user invitation."""
    success: bool
    message: str
    email: str
    invited_by: Optional[str] = None


# Organisation Member Invitation Schemas
class OrgInviteCreate(BaseModel):
    """Request schema for creating an organisation member invitation."""
    email: str = Field(..., min_length=5, max_length=255, description="Invitee email address")
    role: str = Field(default="viewer", description="Role to assign: admin, editor, or viewer")
    #: #822 phase 2. Defaulted rather than required, matching how `role` defaults
    #: to "viewer" on this schema: an invite that says nothing means internal, so
    #: every existing caller keeps working and gets the same answer the column
    #: default would have given it.
    member_type: str = Field(
        default="internal",
        pattern=f"^({MEMBER_TYPES_PATTERN})$",
        description="Employment type to assign on acceptance",
    )
    message: Optional[str] = Field(None, max_length=1000, description="Optional personal message")


class OrgInviteResponse(BaseModel):
    """Response schema for an organisation invitation."""
    id: UUID
    organization_id: UUID
    organization_name: str
    email: str
    role: str
    #: What acceptance will actually grant. Visible on the pending invite so an
    #: admin reviewing the list does not have to accept one to find out.
    member_type: str = Field(..., pattern=f"^({MEMBER_TYPES_PATTERN})$")
    status: str
    invite_token: Optional[str] = Field(None, description="Token for acceptance (only shown on creation)")
    #: The one-time Keycloak password minted for a *newly created* identity
    #: (#984). Returned by the create endpoint and by nothing else: it is never
    #: stored, so the list endpoint has nothing to return even if it tried.
    #: Optional because the common cases have no password — an external IdP, or
    #: an invitee who already had an account.
    idp_temporary_password: Optional[str] = Field(
        None,
        description=(
            "Temporary IdP password — only on creation, never stored"
        ),
    )
    #: Whether an account exists for this address in the identity provider:
    #: `provisioned`, `not_in_idp`, or `external` when the customer's own IdP
    #: owns the directory. Drives the wording the admin sees, so a BYO-OIDC
    #: install is told the invite is all the platform can do.
    idp_status: Optional[str] = Field(
        None,
        pattern="^(provisioned|not_in_idp|external)$",
        description="Identity-provider state for this invite",
    )
    expires_at: datetime
    created_at: datetime

    model_config = ConfigDict(from_attributes=True)


class OrgInvitePreviewResponse(BaseModel):
    """Public response for viewing invite details before accepting."""
    organization_name: str = Field(..., description="Organisation name")
    inviter_name: Optional[str] = Field(None, description="Who sent the invitation")
    inviter_email: Optional[str] = Field(None, description="Inviter's email")
    role: str = Field(..., description="Role being offered")
    expires_at: datetime = Field(..., description="When the invitation expires")
    is_expired: bool = Field(default=False, description="Whether the invite has expired")
    status: str = Field(..., description="Invite status")


class AcceptOrgInviteResponse(BaseModel):
    """Response after accepting an organisation invitation."""
    success: bool = True
    message: str
    organization: OrganizationResponse


class OrgInviteListResponse(BaseModel):
    """List of organisation invitations."""
    invites: List["OrgInviteResponse"]
    total: int


# ============================================================================
# Evidence Collection Suggestions Schemas
# ============================================================================

class CapableSystemInfo(BaseModel):
    """Information about a system capable of providing evidence."""
    system_id: UUID
    name: str
    system_type: str
    vendor: Optional[str] = None
    capability_status: str  # potential, configured, active
    collection_method: Optional[str] = None
    confidence_level: str  # high, medium, low
    notes: Optional[str] = None

    model_config = ConfigDict(from_attributes=True)


class EvidenceRecommendation(BaseModel):
    """Recommendation for which system to use for evidence collection."""
    system_id: UUID
    system_name: str
    reason: str


# ============================================================================
# Collection Recipe Schemas
# ============================================================================

class RecipeStepSchema(BaseModel):
    """A single step in a collection recipe."""
    step: int
    action: str
    permissions_required: Optional[str] = None
    security_note: Optional[str] = None
    audit_note: Optional[str] = None
    vendor_docs_url: Optional[str] = None


class CollectionRecipeSchema(BaseModel):
    """A complete collection recipe for a specific maturity level."""
    title: str
    estimated_time: Optional[str] = None
    frequency: Optional[str] = None
    steps: List[RecipeStepSchema] = []
    source: str = "curated"  # curated | ai_generated


class CollectionGuidanceSchema(BaseModel):
    """Guidance for collecting evidence from a specific system."""
    system_id: UUID
    system_name: str
    system_type: str
    vendor: Optional[str] = None
    current_maturity: str
    recipe: Optional[CollectionRecipeSchema] = None
    recipe_confidence: str  # system_specific, vendor_generic, type_generic
    matched_via: Optional[str] = None  # template | alias | fallback | none
    maturity_appropriate_methods: List[Dict[str, str]] = []
    next_level_preview: Optional[CollectionRecipeSchema] = None
    alternatives_count: int = 0


# ============================================================================
# System Catalog Schemas (systems knowledge catalog — template picker)
# ============================================================================

class SystemCatalogTemplateSummary(BaseModel):
    """Catalog template summary for the add-system template picker."""
    id: int
    slug: str
    name: str
    vendor: str
    system_type: str
    category: Optional[str] = None
    description: Optional[str] = None
    website: Optional[str] = None
    logo_hint: Optional[str] = None
    is_fallback: bool = False
    recipe_levels: List[str] = []  # e.g. ["L1", "L2", "L3", "L4"]

    model_config = ConfigDict(from_attributes=True)


class SystemCatalogRecipeResponse(BaseModel):
    """A catalog recipe at a specific maturity level."""
    maturity_level: str
    title: str
    estimated_time: Optional[str] = None
    frequency: Optional[str] = None
    steps: List[RecipeStepSchema] = []
    source: str = "curated"

    model_config = ConfigDict(from_attributes=True)


class SystemCatalogTemplateDetail(SystemCatalogTemplateSummary):
    """Catalog template with aliases and full recipes."""
    aliases: List[str] = []
    recipes: List[SystemCatalogRecipeResponse] = []


class SystemRecipesResponse(BaseModel):
    """Resolved collection recipes for an organization's system."""
    system_id: UUID
    matched_via: str  # template | alias | fallback | none
    template: Optional[SystemCatalogTemplateSummary] = None
    recipes: List[SystemCatalogRecipeResponse] = []


class EvidenceSuggestionsResponse(BaseModel):
    """Response for evidence collection suggestions endpoint."""
    evidence_id: str
    currently_tracking: Optional[str] = None  # Name of system currently collecting
    current_system_id: Optional[UUID] = None  # ID of system currently collecting
    capable_systems: List[CapableSystemInfo] = []
    recommendation: Optional[EvidenceRecommendation] = None
    has_suggestions: bool = False  # Quick check if any suggestions exist
    collection_guidance: Optional[CollectionGuidanceSchema] = None  # Populated when system_id provided


# ============================================================================
# Recipe Feedback Schemas
# ============================================================================

class RecipeFeedbackCreate(BaseModel):
    """Request schema for submitting recipe feedback."""
    system_type: str
    vendor: Optional[str] = None
    feedback_type: str  # "helpful" or "not_matching"
    maturity_level: str  # L0-L5

    @field_validator("feedback_type")
    @classmethod
    def validate_feedback_type(cls, v: str) -> str:
        if v not in ("helpful", "not_matching"):
            raise ValueError("feedback_type must be 'helpful' or 'not_matching'")
        return v

    @field_validator("maturity_level")
    @classmethod
    def validate_maturity_level(cls, v: str) -> str:
        if v not in ("L0", "L1", "L2", "L3", "L4", "L5"):
            raise ValueError("maturity_level must be L0-L5")
        return v


class RecipeFeedbackResponse(BaseModel):
    """Response schema for recipe feedback submission."""
    id: UUID
    feedback_type: str
    maturity_level: str
    created_at: datetime

    model_config = ConfigDict(from_attributes=True)


# ============================================================================
# Evidence Gap Analysis Schemas
# ============================================================================

class EvidenceGapItem(BaseModel):
    """A single evidence item that has a collection gap."""
    evidence_id: str
    evidence_title: Optional[str] = None
    required_by_controls: List[str] = []
    capable_systems: List[str] = []  # System names that can provide this evidence
    capable_system_ids: List[UUID] = []  # System IDs for quick selection
    recommended_action: Optional[str] = None


class EvidenceGapsResponse(BaseModel):
    """Response for evidence gap analysis endpoint.

    Scope-aware: the universe is the evidence at least one in-scope control
    requests. A gap is required evidence that is not tracked, so
    total_tracked + total_gaps == total_evidence; coverage is tracked-required
    over required. Evidence that is tracked but no in-scope control asks for
    is listed separately — it is work nobody needs, not coverage. Required
    evidence that is tracked but names no collecting system is tracked, and
    is listed separately too.
    """
    total_gaps: int
    total_tracked: int
    total_evidence: int = Field(description="Evidence ids required by in-scope controls")
    coverage_percentage: float  # 0-100
    gaps: List[EvidenceGapItem] = []
    tracked_not_required: List[str] = Field(
        default_factory=list,
        description="Tracked evidence ids that no in-scope control requests",
    )
    tracked_without_system: List[str] = Field(
        default_factory=list,
        description="Required, tracked evidence ids with no collecting system named",
    )


# ============================================================================
# Framework Readiness Schemas
# ============================================================================

class FrameworkReadinessRequest(BaseModel):
    """Request schema for framework readiness calculation.

    The frontend sends framework-control-evidence mappings from the catalog,
    and the backend calculates readiness using database state.
    """
    frameworks: Dict[str, "FrameworkMappingInput"] = Field(
        ...,
        description="Mapping of framework name to its controls and evidence"
    )


class FrameworkMappingInput(BaseModel):
    """Input mapping for a single framework."""
    controls: List[str] = Field(
        default=[],
        description="List of SCF control IDs that belong to this framework"
    )
    evidence: List[str] = Field(
        default=[],
        description="List of evidence IDs required by this framework's controls"
    )


class FrameworkReadinessItem(BaseModel):
    """Readiness breakdown for a single framework."""
    framework_name: str
    total_controls: int
    selected_controls: int
    implemented_controls: int
    in_progress_controls: int
    at_risk_controls: int
    not_started_controls: int
    total_evidence: int
    tracked_evidence: int
    implementation_score: float = Field(
        description="Percentage of selected controls that are implemented (0-100)"
    )
    evidence_score: float = Field(
        description="Percentage of required evidence that is tracked (0-100)"
    )
    readiness_score: float = Field(
        description="Combined readiness: (40% × implementation) + (60% × evidence)"
    )
    readiness_grade: str = Field(
        description="Grade based on readiness score: 'excellent' (90+), 'good' (70-89), 'fair' (50-69), 'needs-work' (<50)"
    )


class FrameworkReadinessResponse(BaseModel):
    """Response for framework readiness calculation."""
    organization_id: UUID
    calculation_weights: Dict[str, float] = Field(
        default={"implementation": 0.4, "evidence": 0.6},
        description="Weights used in readiness calculation"
    )
    frameworks: List[FrameworkReadinessItem] = []


# ============================================================================
# Framework Bulk Scoping Schemas
# ============================================================================

class BulkScopeFrameworkRequest(BaseModel):
    """Request schema for bulk scoping controls by framework.

    When a framework like ISO 27001 is selected, all controls mapped to that
    framework are automatically added to scope. This is additive only -
    existing scoped controls are never modified.
    """
    frameworks: List[str] = Field(
        ...,
        min_length=1,
        description="List of framework IDs to scope controls from (e.g., ['iso_27001_2022', 'nist_csf_2_0'])"
    )
    selection_reason: Optional[str] = Field(
        None,
        max_length=500,
        description="Reason for selecting these controls (e.g., 'Required by ISO 27001:2022 certification')"
    )


class BulkScopeFrameworkResponse(BaseModel):
    """Response schema for bulk scoping operation."""
    success: bool = True
    added: int = Field(
        description="Number of new controls added to scope"
    )
    updated: int = Field(
        default=0,
        description="Number of existing controls updated to selected=True"
    )
    skipped: int = Field(
        description="Number of controls already in scope (not modified)"
    )
    total: int = Field(
        description="Total controls found matching the frameworks"
    )
    frameworks_processed: List[str] = Field(
        description="Frameworks that were processed"
    )
    message: str = Field(
        description="Human-readable summary of the operation"
    )


class BulkUnscopeFrameworkRequest(BaseModel):
    """Request schema for bulk un-scoping controls by framework.

    Removes controls mapped to the specified frameworks from scope, but ONLY
    if they have no overlap with other frameworks that are currently in scope.
    Controls shared with other active frameworks are protected.
    """
    frameworks: List[str] = Field(
        ...,
        min_length=1,
        description="List of framework IDs to remove from scope (e.g., ['iso_27017_2015'])"
    )
    removal_reason: Optional[str] = Field(
        None,
        max_length=500,
        description="Reason for removing these controls (e.g., 'No longer pursuing ISO 27017 certification')"
    )
    orphan_evidence_action: Literal["keep", "untrack"] = Field(
        "keep",
        description=(
            "What to do with tracked evidence whose only in-scope requirers are the "
            "controls being removed. 'keep' (default) leaves it tracked and reports it; "
            "'untrack' switches tracking off and closes its open tasks as won't-do. "
            "Files and history are never touched. Preview the impact first with "
            "POST /organizations/{org_id}/framework-scoping/preview."
        ),
    )


class BulkUnscopeFrameworkResponse(BaseModel):
    """Response schema for bulk un-scoping operation with overlap protection."""
    success: bool = True
    removed: int = Field(
        description="Number of controls removed from scope (no overlap)"
    )
    protected: int = Field(
        description="Number of controls protected by overlap with other in-scope frameworks"
    )
    already_out_of_scope: int = Field(
        description="Number of controls that were already out of scope"
    )
    total: int = Field(
        description="Total controls found matching the frameworks"
    )
    protected_by: dict = Field(
        default_factory=dict,
        description="Map of framework ID → count of controls protected by that framework"
    )
    frameworks_processed: List[str] = Field(
        description="Frameworks that were processed"
    )
    message: str = Field(
        description="Human-readable summary of the operation"
    )
    orphaned_evidence: List[str] = Field(
        default_factory=list,
        description="Tracked evidence ids left with no in-scope control requiring them by this call"
    )
    open_tasks_affected: int = Field(
        0, description="Open tasks on that evidence at the time of the call"
    )
    orphan_evidence_action: Literal["keep", "untrack"] = "keep"
    untracked_evidence: int = Field(0, description="Evidence items untracked (action='untrack')")
    tasks_closed: int = Field(0, description="Open tasks closed as won't-do (action='untrack')")


class ResetScopeResponse(BaseModel):
    """Response schema for resetting all controls out of scope."""
    success: bool = True
    removed: int = Field(
        description="Number of controls removed from scope"
    )
    message: str = Field(
        description="Human-readable summary of the operation"
    )


class FrameworkInfo(BaseModel):
    """Information about a compliance framework from the catalog."""
    id: str = Field(description="Framework identifier (e.g., 'iso_27001_2022')")
    name: str = Field(description="Display name (e.g., 'ISO 27001:2022')")
    control_count: int = Field(description="Number of controls mapped to this framework")


class FrameworkListResponse(BaseModel):
    """Response schema for listing available frameworks."""
    total: int = Field(description="Total number of frameworks available")
    frameworks: List[FrameworkInfo] = Field(default_factory=list)


class ScopeOverrideRequest(BaseModel):
    """Set or clear a durable individual exception to framework scope."""

    action: Literal["include", "exclude", "inherit"]
    reason: Optional[str] = Field(None, max_length=2000)

    @model_validator(mode="after")
    def exclusion_requires_reason(self):
        if self.action == "exclude" and not (self.reason or "").strip():
            raise ValueError("An exclusion rationale is required")
        return self


class FrameworkScopeSummaryItem(BaseModel):
    id: str
    name: str
    family: str
    mapped_control_count: int
    in_scope_count: int
    missing_count: int
    coverage_percentage: float
    expected_additions: int
    active: bool = False
    partial: bool = False
    source: Optional[str] = None
    selected_at: Optional[datetime] = None
    selected_by: Optional[UUID] = None
    basis: Optional[Literal["mcr", "dsr"]] = None
    obligation_type: Optional[Literal["statutory", "regulatory", "contractual", "discretionary"]] = None
    obligation_source: Optional[str] = None


class FrameworkScopeSummaryResponse(BaseModel):
    total: int
    selected_count: int
    basis_counts: Dict[str, int] = Field(
        default_factory=lambda: {"mcr": 0, "dsr": 0, "unclassified": 0},
        description="In-scope controls by obligation basis",
    )
    frameworks: List[FrameworkScopeSummaryItem] = Field(default_factory=list)


class FrameworkBasisRequest(BaseModel):
    """Why a scoped framework is in scope (PIG R2). Replaces all three fields."""
    basis: Optional[Literal["mcr", "dsr"]] = None
    obligation_type: Optional[Literal["statutory", "regulatory", "contractual", "discretionary"]] = None
    obligation_source: Optional[str] = Field(None, max_length=2000)


class ControlBasisOverrideRequest(BaseModel):
    """Override one control's derived obligation basis; ``basis: null`` clears it."""
    basis: Optional[Literal["mcr", "dsr"]] = None
    reason: Optional[str] = Field(None, max_length=2000)

    @model_validator(mode="after")
    def override_requires_reason(self):
        if self.basis is not None and not (self.reason or "").strip():
            raise ValueError("A basis override needs a reason")
        return self


class ControlTargetMaturityRequest(BaseModel):
    """Override one control's inherited target maturity; ``level: null`` clears it."""
    level: Optional[MaturityLevel] = None
    reason: Optional[str] = Field(None, max_length=2000)

    @model_validator(mode="after")
    def override_requires_reason(self):
        if self.level is not None and not (self.reason or "").strip():
            raise ValueError("A target maturity override needs a reason")
        return self


class ControlMaterialityRequest(BaseModel):
    """Override whether one control is material; ``material: null`` returns it
    to its catalogue default (material at weighting 10). A clear that makes the
    control not material needs a reason too; the service checks that, since it
    depends on the catalogue weighting."""
    material: Optional[bool] = None
    reason: Optional[str] = Field(None, max_length=2000)

    @model_validator(mode="after")
    def override_requires_reason(self):
        if self.material is not None and not (self.reason or "").strip():
            raise ValueError("Changing whether a control is material needs a reason")
        return self


class BasisDowngrade(BaseModel):
    scf_id: str
    from_basis: Optional[Literal["mcr", "dsr"]] = None
    to_basis: Optional[Literal["mcr", "dsr"]] = None


class FrameworkScopePreviewRequest(BaseModel):
    operation: Literal["add", "remove"]
    frameworks: List[str] = Field(..., min_length=1)


class FrameworkScopePreviewResponse(BaseModel):
    operation: Literal["add", "remove"]
    frameworks: List[str]
    mapped_controls: List[str] = Field(default_factory=list)
    new_controls: List[str] = Field(default_factory=list)
    already_covered: List[str] = Field(default_factory=list)
    shared_with_active_frameworks: List[str] = Field(default_factory=list)
    individual_inclusions: List[str] = Field(default_factory=list)
    explicitly_excluded: List[str] = Field(default_factory=list)
    controls_leaving_scope: List[str] = Field(default_factory=list)
    orphaned_evidence: List[str] = Field(
        default_factory=list,
        description="Remove only: tracked evidence that would be left with no in-scope control requiring it",
    )
    open_tasks_affected: int = Field(
        0, description="Remove only: open tasks on that evidence"
    )
    basis_downgrades: List[BasisDowngrade] = Field(
        default_factory=list,
        description="Remove only: in-scope controls whose obligation basis this change weakens; to_basis null means unclassified or leaving scope",
    )


# ============================================================================
# Evidence Maturity Advisory Schemas
# ============================================================================

class MaturityFactorDetail(BaseModel):
    """Detail about a factor contributing to maturity score."""
    value: Optional[str] = None
    base_level: Optional[int] = None
    modifier: Optional[int] = None
    days_since_collection: Optional[int] = None
    reason: Optional[str] = None


class EvidenceMaturityResponse(BaseModel):
    """Response for single evidence maturity calculation."""
    evidence_id: str = Field(description="ERL evidence ID")
    level: int = Field(ge=0, le=5, description="Maturity level (0-5)")
    level_name: str = Field(description="Human-readable level name (e.g., 'Managed')")
    level_description: str = Field(description="Description of what this level means")
    score: int = Field(ge=0, le=5, description="Numeric maturity score")
    factors: Dict[str, Any] = Field(
        default={},
        description="Contributing factors to the maturity score"
    )
    upgrade_potential: Optional[int] = Field(
        None,
        ge=0,
        le=5,
        description="Next achievable maturity level, if any"
    )
    # Include tracking context
    is_tracked: bool = Field(description="Whether evidence is being tracked")
    collection_method: Optional[str] = Field(None, description="Current collection method")
    frequency: Optional[str] = Field(None, description="Collection frequency")
    system_name: Optional[str] = Field(None, description="Name of collecting system if linked")


class UpgradeRecommendationResponse(BaseModel):
    """A single recommendation for improving maturity level."""
    current_level: int = Field(ge=0, le=5)
    target_level: int = Field(ge=0, le=5)
    title: str
    description: str
    effort: str = Field(description="Effort required: 'low', 'medium', 'high'")
    impact: str = Field(description="Expected impact: 'low', 'medium', 'high'")
    steps: List[str] = Field(description="Ordered steps to implement this recommendation")


class EvidenceUpgradeRecommendationsResponse(BaseModel):
    """Response for evidence upgrade recommendations endpoint."""
    evidence_id: str
    current_level: int
    current_level_name: str
    recommendations: List[UpgradeRecommendationResponse] = []


class MaturityLevelSummary(BaseModel):
    """Summary of evidence at a specific maturity level."""
    level: int
    name: str
    count: int
    percentage: float = Field(description="Percentage of total evidence at this level")


class OrganisationMaturitySummaryResponse(BaseModel):
    """Response for organisation-wide maturity summary."""
    organisation_id: UUID
    total_evidence: int = Field(description="Total number of evidence items considered")
    tracked_evidence: int = Field(description="Number of evidence items being tracked")
    average_maturity_score: float = Field(
        ge=0,
        le=5,
        description="Weighted average maturity score across all evidence"
    )
    automation_percentage: float = Field(
        ge=0,
        le=100,
        description="Percentage of evidence at L3+ (semi-automated or better)"
    )
    distribution: List[MaturityLevelSummary] = Field(
        description="Distribution of evidence across maturity levels"
    )
    # Quick insights
    lowest_maturity_evidence: List[str] = Field(
        default=[],
        description="Evidence IDs with lowest maturity (up to 5)"
    )
    highest_maturity_evidence: List[str] = Field(
        default=[],
        description="Evidence IDs with highest maturity (up to 5)"
    )
    # Actionable summary
    improvement_opportunities: int = Field(
        description="Number of evidence items that could be upgraded with low effort"
    )


# ============================================================================
# Implementation Status Transition Schemas
# ============================================================================

class StatusTransitionInfo(BaseModel):
    """Information about a status transition."""
    from_status: Optional[str] = Field(
        None,
        description="Current status (None if new control)"
    )
    to_status: str = Field(
        ...,
        pattern=f"^({IMPLEMENTATION_STATUSES})$",
        description="Proposed new status"
    )
    is_valid: bool = Field(
        description="Whether the transition is valid"
    )
    error_message: Optional[str] = Field(
        None,
        description="Error message if transition is invalid"
    )


class StatusWorkflowInfo(BaseModel):
    """Information about the implementation status workflow."""
    workflow_states: List[str] = Field(
        default=[
            "not_started",
            "in_progress",
            "implemented",
            "ready_for_review",
            "monitored"
        ],
        description="Primary workflow states in order"
    )
    special_states: List[str] = Field(
        default=["not_applicable", "at_risk", "deferred"],
        description="Special states that can be set at any time"
    )
    all_states: List[str] = Field(
        default=[s.value for s in ImplementationStatusEnum],
        description="All valid implementation status values"
    )


class ControlStatusSummary(BaseModel):
    """Summary of control implementation statuses for an organisation."""
    total_controls: int = Field(description="Total scoped controls")
    not_started: int = Field(default=0, description="Controls not yet started")
    in_progress: int = Field(default=0, description="Controls actively being implemented")
    implemented: int = Field(default=0, description="Controls with implementation complete")
    ready_for_review: int = Field(default=0, description="Controls ready for review")
    monitored: int = Field(default=0, description="Controls in ongoing monitoring")
    not_applicable: int = Field(default=0, description="Controls marked not applicable")
    at_risk: int = Field(default=0, description="Controls at risk")
    deferred: int = Field(default=0, description="Controls deferred")
    no_status: int = Field(default=0, description="Controls with no status set")


# ============================================================================
# Consultant Portal Schemas
# ============================================================================

# Constants for consultant schemas
CONSULTANT_CLIENT_ROLES = "admin|editor|viewer"
CONSULTANT_CLIENT_STATUSES = "active|suspended|pending"
CONSULTANT_INVITE_STATUSES = "pending|accepted|expired|cancelled"


class ConsultantProfileBase(BaseModel):
    """Base schema for consultant profile."""
    company_name: Optional[str] = Field(None, max_length=255, description="Consultant's firm name")


class ConsultantProfileCreate(ConsultantProfileBase):
    """Schema for creating/updating consultant profile."""
    pass


class ConsultantProfileUpdate(BaseModel):
    """Schema for partial consultant profile updates - all fields optional."""
    company_name: Optional[str] = Field(None, max_length=255)
    is_active: Optional[bool] = None
    max_clients: Optional[int] = Field(None, ge=1, le=999)


class ConsultantProfileResponse(ConsultantProfileBase):
    """Response schema for consultant profile."""
    id: UUID
    user_id: UUID
    is_active: bool
    max_clients: int
    active_client_count: int = Field(default=0, description="Current number of active clients")
    created_at: datetime
    updated_at: datetime

    model_config = ConfigDict(from_attributes=True)


class ConsultantClientRelationshipCreate(BaseModel):
    """Schema for creating a new consultant-client relationship."""
    organization_id: UUID = Field(..., description="The client organisation ID")
    role: str = Field(
        default="editor",
        pattern=f"^({CONSULTANT_CLIENT_ROLES})$",
        description="Consultant's role for this client (admin, editor, viewer)"
    )


class ConsultantClientRelationshipUpdate(BaseModel):
    """Schema for updating a consultant-client relationship."""
    role: Optional[str] = Field(None, pattern=f"^({CONSULTANT_CLIENT_ROLES})$")
    status: Optional[str] = Field(None, pattern=f"^({CONSULTANT_CLIENT_STATUSES})$")


class ConsultantClientRelationshipResponse(BaseModel):
    """Response schema for consultant-client relationship."""
    id: UUID
    consultant_id: UUID
    organization_id: UUID
    role: str = Field(..., pattern=f"^({CONSULTANT_CLIENT_ROLES})$")
    status: str = Field(..., pattern=f"^({CONSULTANT_CLIENT_STATUSES})$")
    invited_at: datetime
    accepted_at: Optional[datetime] = None
    created_at: datetime
    updated_at: datetime
    organization: Optional[OrganizationResponse] = None

    model_config = ConfigDict(from_attributes=True)


class ClientSummaryMetrics(BaseModel):
    """Summary metrics for a single client organisation."""
    total_controls: int = Field(default=0, description="Total scoped controls")
    implemented_controls: int = Field(default=0, description="Controls fully implemented")
    in_progress_controls: int = Field(default=0, description="Controls in progress")
    at_risk_controls: int = Field(default=0, description="Controls at risk")
    total_evidence: int = Field(default=0, description="Total evidence items tracked")
    tracked_evidence: int = Field(default=0, description="Evidence being actively tracked")
    framework_readiness: float = Field(default=0.0, ge=0, le=100, description="Overall framework readiness percentage")


class ClientSummaryResponse(BaseModel):
    """Response schema for client summary in consultant dashboard."""
    id: UUID = Field(description="ConsultantClientRelationship ID")
    organization_id: UUID
    organization_name: str
    organization_slug: str
    role: str = Field(description="Consultant's role for this client")
    status: str = Field(description="Relationship status (active, suspended, pending)")
    linked_at: datetime
    metrics: ClientSummaryMetrics

    model_config = ConfigDict(from_attributes=True)


class CreateClientOrgRequest(BaseModel):
    """Request schema for consultant creating a client organisation."""
    name: str = Field(..., min_length=1, max_length=255, description="Organisation name")


class CreateClientOrgResponse(BaseModel):
    """Response after consultant creates a client organisation."""
    success: bool = True
    message: str
    organization: OrganizationResponse
    awaiting_admin: bool = True


class InviteOrgAdminRequest(BaseModel):
    """Request for inviting an admin user to a pre-created org."""
    email: str = Field(..., min_length=5, max_length=255, description="Admin user's email address")
    message: Optional[str] = Field(None, max_length=1000, description="Optional personal message")


class ConsultantInviteCreate(BaseModel):
    """Request schema for creating a client invitation (legacy)."""
    email: str = Field(..., min_length=5, max_length=255, description="Invitee email address")
    organization_name: str = Field(..., min_length=1, max_length=255, description="Proposed organisation name")
    message: Optional[str] = Field(None, max_length=1000, description="Optional personal message")


class ConsultantInviteResponse(BaseModel):
    """Response schema for consultant invitation."""
    id: UUID
    email: str
    organization_name: str
    organization_id: Optional[UUID] = Field(None, description="Pre-created organisation ID")
    status: str
    invite_token: Optional[str] = Field(None, description="Token for acceptance (only shown on creation)")
    expires_at: datetime
    created_at: datetime

    model_config = ConfigDict(from_attributes=True)


class AcceptInviteRequest(BaseModel):
    """Request schema for accepting an invitation."""
    # No body needed - token is in URL, user is authenticated


class InvitePreviewResponse(BaseModel):
    """Response schema for viewing invite details before accepting.

    This is a public endpoint - does not reveal sensitive info.
    """
    organization_name: str = Field(..., description="Proposed organisation name")
    consultant_name: Optional[str] = Field(None, description="Consultant's display name")
    consultant_email: str = Field(..., description="Consultant's email")
    expires_at: datetime = Field(..., description="When the invitation expires")
    is_expired: bool = Field(default=False, description="Whether the invite has expired")
    status: str = Field(..., description="Invite status (pending, accepted, expired, cancelled)")


class AcceptInviteResponse(BaseModel):
    """Response schema after accepting an invitation."""
    success: bool = True
    message: str
    organization: OrganizationResponse


class ConsultantDashboardMetrics(BaseModel):
    """Aggregated metrics for consultant dashboard."""
    total_clients: int = Field(default=0, description="Total number of client organisations")
    active_clients: int = Field(default=0, description="Number of active client relationships")
    pending_invites: int = Field(default=0, description="Number of pending invitations")
    total_controls_across_clients: int = Field(default=0, description="Sum of controls across all clients")
    implemented_controls_across_clients: int = Field(default=0, description="Sum of implemented controls")
    average_framework_readiness: float = Field(default=0.0, ge=0, le=100, description="Average readiness across clients")

    # Status breakdown
    controls_by_status: Dict[str, int] = Field(
        default={},
        description="Aggregated control counts by status across all clients"
    )

    # Recent activity
    recent_activity: List[Dict[str, Any]] = Field(
        default=[],
        description="Recent activity across all client organisations"
    )


class ConsultantDashboardResponse(BaseModel):
    """Response schema for consultant dashboard endpoint."""
    profile: ConsultantProfileResponse
    metrics: ConsultantDashboardMetrics
    clients: List[ClientSummaryResponse] = Field(default=[], description="Summary of all clients")


class RemoveClientRequest(BaseModel):
    """Request schema for removing a client relationship."""
    archive: bool = Field(default=True, description="If true, archive the relationship instead of hard delete")


class OrganizationDeleteRequest(BaseModel):
    """The confirmation an organisation delete must carry.

    Deleting an organisation removes every row and every stored object that
    belongs to it, with no soft-delete and no recovery. The request therefore
    has to prove the caller meant *this* organisation (``confirm_name`` must
    equal the organisation's current name, exactly) and understood the
    consequence (``acknowledge_data_loss`` must be literally true — a
    schema-level requirement, so ``false`` is a 422 rather than a 4xx that a
    client could paper over).
    """
    confirm_name: str = Field(min_length=1, max_length=255, description="Must match the organisation name exactly")
    acknowledge_data_loss: Literal[True] = Field(description="Must be true: all organisation data will be permanently deleted")


class OrganizationDeleteResponse(BaseModel):
    """What an organisation delete reports back."""
    success: bool = True
    message: str
    organization_id: UUID
    evidence_files_deleted: int = Field(description="EvidenceFile rows removed (bytes deleted best-effort)")
    storage_objects_failed: int = Field(default=0, description="Stored objects whose delete failed and were logged")


class RemoveClientResponse(BaseModel):
    """Response schema for removing a client."""
    success: bool = True
    message: str
    organization_id: UUID
    action: str = Field(description="'archived' or 'deleted'")


# ============================================================================
# Risk Assessment Schemas
# ============================================================================

# Treatment status values for validation
TREATMENT_STATUSES = "identified|analysed|treating|treated|accepted|monitoring"

# Risk level values for responses
RISK_LEVELS = "low|medium|high|critical"


class RiskAssessmentBase(BaseModel):
    """Base schema for risk assessment - shared fields."""
    risk_code: str = Field(
        ...,
        min_length=1,
        max_length=20,
        pattern=r"^R-[A-Z]{2,4}-\d+$",
        description="Risk code — SCF (e.g., 'R-AC-1') or custom (e.g., 'R-ORG-1')"
    )
    likelihood: Optional[int] = Field(
        None,
        ge=1,
        le=5,
        description="Inherent likelihood (1=Rare to 5=Almost Certain)"
    )
    impact: Optional[int] = Field(
        None,
        ge=1,
        le=5,
        description="Inherent impact (1=Insignificant to 5=Catastrophic)"
    )
    residual_likelihood: Optional[int] = Field(
        None,
        ge=1,
        le=5,
        description="Residual likelihood after controls"
    )
    residual_impact: Optional[int] = Field(
        None,
        ge=1,
        le=5,
        description="Residual impact after controls"
    )
    treatment_status: str = Field(
        default="identified",
        pattern=f"^({TREATMENT_STATUSES})$",
        description="Treatment workflow status"
    )
    treatment_plan: Optional[str] = Field(None, description="Description of treatment actions")
    treatment_due_date: Optional[date] = Field(None, description="Target date for treatment completion")
    owner_user_id: Optional[UUID] = Field(None, description="User responsible for this risk")
    next_review_date: Optional[date] = Field(None, description="Date of next scheduled review")
    notes: Optional[str] = Field(None, description="Additional notes or context")


class RiskAssessmentCreate(RiskAssessmentBase):
    """Schema for creating a new risk assessment."""
    pass


class RiskAssessmentUpdate(BaseModel):
    """Schema for partial risk assessment updates - all fields optional."""
    likelihood: Optional[int] = Field(None, ge=1, le=5)
    impact: Optional[int] = Field(None, ge=1, le=5)
    residual_likelihood: Optional[int] = Field(None, ge=1, le=5)
    residual_impact: Optional[int] = Field(None, ge=1, le=5)
    treatment_status: Optional[str] = Field(None, pattern=f"^({TREATMENT_STATUSES})$")
    treatment_plan: Optional[str] = None
    treatment_due_date: Optional[date] = None
    owner_user_id: Optional[UUID] = None
    next_review_date: Optional[date] = None
    notes: Optional[str] = None


class RiskAssessmentResponse(RiskAssessmentBase):
    """Response schema for risk assessment - includes server-generated fields."""
    id: UUID
    organization_id: UUID
    created_at: datetime
    updated_at: datetime
    created_by_user_id: Optional[UUID] = None
    updated_by_user_id: Optional[UUID] = None

    # Computed fields
    inherent_risk_score: Optional[int] = Field(None, description="Likelihood × Impact (1-25)")
    residual_risk_score: Optional[int] = Field(None, description="Residual Likelihood × Residual Impact (1-25)")
    inherent_risk_level: Optional[str] = Field(None, description="Risk level: low, medium, high, critical")
    residual_risk_level: Optional[str] = Field(None, description="Residual risk level")

    # Owner relationship
    owner: Optional[UserSimple] = None

    # Recorded acceptance (PIG R7). acceptance_state is set only for an
    # accepted risk: 'approved' (approval in force), 'expired' (its expiry
    # has passed) or 'unapproved' (accepted with no approval recorded).
    accepted_by: Optional[UUID] = None
    accepted_at: Optional[datetime] = None
    acceptance_rationale: Optional[str] = None
    acceptance_expires_on: Optional[date] = None
    acceptance_state: Optional[str] = None

    model_config = ConfigDict(from_attributes=True)


class RiskAcceptanceRequest(BaseModel):
    """Accept a risk (PIG R7). The approver is the admin making the call."""
    rationale: str = Field(..., min_length=1, description="Why the risk is accepted")
    expires_on: date = Field(..., description="When the acceptance lapses; must be after today")

    @field_validator("rationale")
    @classmethod
    def _rationale_not_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("rationale must not be blank")
        return value.strip()


class RiskMatrixCell(BaseModel):
    """A single cell in the 5x5 risk matrix."""
    likelihood: int = Field(..., ge=1, le=5)
    impact: int = Field(..., ge=1, le=5)
    score: int = Field(..., ge=1, le=25, description="Likelihood × Impact")
    level: str = Field(..., pattern=f"^({RISK_LEVELS})$")
    risk_codes: List[str] = Field(default=[], description="Risk codes in this cell")
    count: int = Field(default=0, description="Number of risks in this cell")


class RiskMatrixResponse(BaseModel):
    """Response for the 5x5 risk matrix endpoint."""
    organization_id: UUID
    matrix_type: str = Field(
        default="inherent",
        pattern="^(inherent|residual)$",
        description="Which risk scores to display"
    )
    cells: List[RiskMatrixCell] = Field(
        default=[],
        description="25 cells representing the 5x5 matrix"
    )
    # Summary statistics
    total_assessed: int = Field(default=0, description="Total risks with scores")
    total_unassessed: int = Field(default=0, description="Risks without scores")
    by_level: Dict[str, int] = Field(
        default={},
        description="Count of risks by level (low, medium, high, critical)"
    )


class RiskSummaryResponse(BaseModel):
    """Summary statistics for risk assessments."""
    organization_id: UUID
    total_risks: int = Field(default=0, description="Total risk codes available")
    assessed_risks: int = Field(default=0, description="Risks that have been assessed")
    unassessed_risks: int = Field(default=0, description="Risks not yet assessed")

    # By level (inherent)
    inherent_low: int = Field(default=0)
    inherent_medium: int = Field(default=0)
    inherent_high: int = Field(default=0)
    inherent_critical: int = Field(default=0)

    # By level (residual)
    residual_low: int = Field(default=0)
    residual_medium: int = Field(default=0)
    residual_high: int = Field(default=0)
    residual_critical: int = Field(default=0)

    # By treatment status
    by_treatment_status: Dict[str, int] = Field(default={})


class ControlRiskMapping(BaseModel):
    """Risk codes linked to a specific control."""
    scf_id: str = Field(..., description="SCF control ID")
    risk_codes: List[str] = Field(default=[], description="Risk codes this control mitigates")


# ============================================================================
# Custom Risk Definition Schemas
# ============================================================================

class CustomRiskDefinitionCreate(BaseModel):
    """Schema for creating an organization-defined custom risk."""
    title: str = Field(..., min_length=1, max_length=100, description="Risk title")
    description: str = Field(..., min_length=1, description="Risk description")
    category_name: str = Field(default="Custom", max_length=50, description="Category label")
    category_color: str = Field(default="#6b7280", pattern=r"^#[0-9a-fA-F]{6}$", description="Hex color")


class CustomRiskDefinitionUpdate(BaseModel):
    """Schema for updating a custom risk definition."""
    title: Optional[str] = Field(None, min_length=1, max_length=100)
    description: Optional[str] = Field(None, min_length=1)
    category_name: Optional[str] = Field(None, max_length=50)
    category_color: Optional[str] = Field(None, pattern=r"^#[0-9a-fA-F]{6}$")


class CustomRiskDefinitionResponse(BaseModel):
    """Response schema for a custom risk definition."""
    id: UUID
    organization_id: UUID
    risk_code: str
    title: str
    description: str
    category_name: str
    category_color: str
    created_at: datetime
    updated_at: datetime
    created_by_user_id: Optional[UUID] = None

    model_config = ConfigDict(from_attributes=True)


class CustomRiskControlMappingCreate(BaseModel):
    """Schema for linking a control to a custom risk."""
    scf_id: str = Field(..., min_length=1, max_length=50, description="SCF control ID to link")
    document_id: Optional[UUID] = Field(
        None,
        description=(
            "The organisation document that sets the standard this risk is an "
            "exception against (PIG R7). A link with a document makes the custom "
            "risk a standards exception."
        ),
    )


class CustomRiskControlMappingUpdate(BaseModel):
    """Set or clear the standard's document on an existing control link."""
    document_id: Optional[UUID] = None


# ============================================================================
# Risk Profile Schemas
# ============================================================================

RISK_PROFILE_LEVELS = "low|medium|high|critical"


class RiskProfileResponse(BaseModel):
    """Response schema for organisation risk profile."""
    id: UUID
    organization_id: UUID
    low_max: int = Field(..., ge=1, le=24, description="Max score for Low risk level")
    medium_max: int = Field(..., ge=1, le=24, description="Max score for Medium risk level")
    high_max: int = Field(..., ge=1, le=24, description="Max score for High risk level")
    acceptable_risk_level: str = Field(..., description="Acceptable risk level")
    auto_escalate_above: str = Field(..., description="Level above which the organisation's own procedure calls for escalation; the platform does not escalate anything itself")
    required_vendor_certifications: str = Field(default="[]", description="JSON array of required certifications")
    preferred_vendor_certifications: str = Field(default="[]", description="JSON array of preferred certifications")
    vendor_auto_approve_max: int = Field(..., ge=1, le=25, description="Auto-approve vendors scoring at or below this")
    vendor_auto_reject_min: int = Field(..., ge=1, le=25, description="Auto-reject vendors scoring at or above this")
    created_at: datetime
    updated_at: datetime
    updated_by_user_id: Optional[UUID] = None

    model_config = ConfigDict(from_attributes=True)


class RiskProfileUpdate(BaseModel):
    """Validation schema for updating risk profile."""
    low_max: Optional[int] = Field(None, ge=1, le=24)
    medium_max: Optional[int] = Field(None, ge=1, le=24)
    high_max: Optional[int] = Field(None, ge=1, le=24)
    acceptable_risk_level: Optional[str] = Field(None, pattern=f"^({RISK_PROFILE_LEVELS})$")
    auto_escalate_above: Optional[str] = Field(None, pattern=f"^({RISK_PROFILE_LEVELS})$")
    required_vendor_certifications: Optional[str] = None
    preferred_vendor_certifications: Optional[str] = None
    vendor_auto_approve_max: Optional[int] = Field(None, ge=1, le=25)
    vendor_auto_reject_min: Optional[int] = Field(None, ge=1, le=25)

    @field_validator('medium_max')
    @classmethod
    def medium_max_gt_low(cls, v, info):
        if v is not None and info.data.get('low_max') is not None:
            if v <= info.data['low_max']:
                raise ValueError('medium_max must be greater than low_max')
        return v

    @field_validator('high_max')
    @classmethod
    def high_max_gt_medium(cls, v, info):
        if v is not None and info.data.get('medium_max') is not None:
            if v <= info.data['medium_max']:
                raise ValueError('high_max must be greater than medium_max')
        return v

    @field_validator('vendor_auto_reject_min')
    @classmethod
    def reject_gt_approve(cls, v, info):
        if v is not None and info.data.get('vendor_auto_approve_max') is not None:
            if v <= info.data['vendor_auto_approve_max']:
                raise ValueError('vendor_auto_reject_min must be greater than vendor_auto_approve_max')
        return v


# ============================================================================
# Platform Admin Schemas
# ============================================================================

class PlatformUserResponse(BaseModel):
    """Response schema for user in platform admin context."""
    id: UUID
    email: str
    display_name: Optional[str] = None
    google_sub: str
    is_platform_admin: bool = False
    created_at: datetime
    last_login_at: Optional[datetime] = None
    email_notifications_enabled: bool = True
    notification_frequency: str = "immediate"
    # Count of organisation memberships
    organization_count: int = Field(default=0, description="Number of organisations the user belongs to")

    model_config = ConfigDict(from_attributes=True)


class PlatformUserListResponse(BaseModel):
    """Response schema for listing all platform users."""
    total: int = Field(description="Total number of users")
    users: List[PlatformUserResponse] = []


class PlatformOrganizationResponse(BaseModel):
    """Response schema for organisation in platform admin context."""
    id: UUID
    name: str
    slug: str
    created_at: datetime
    updated_at: datetime
    # Additional platform admin context
    member_count: int = Field(default=0, description="Number of members in this organisation")
    control_count: int = Field(default=0, description="Number of scoped controls")

    model_config = ConfigDict(from_attributes=True)


class PlatformOrganizationListResponse(BaseModel):
    """Response schema for listing all organisations."""
    total: int = Field(description="Total number of organisations")
    organizations: List[PlatformOrganizationResponse] = []


class GrantPlatformAdminRequest(BaseModel):
    """Request schema for granting platform admin to a user."""
    user_id: UUID = Field(..., description="User ID to grant platform admin to")


class RevokePlatformAdminRequest(BaseModel):
    """Request schema for revoking platform admin from a user."""
    user_id: UUID = Field(..., description="User ID to revoke platform admin from")


class PlatformAdminActionResponse(BaseModel):
    """Response schema for platform admin grant/revoke actions."""
    success: bool = True
    message: str
    user_id: UUID
    is_platform_admin: bool = Field(description="Current platform admin status after action")


class DeleteUserRequest(BaseModel):
    """Request schema for deleting a user."""
    user_id: UUID = Field(..., description="User ID to delete")
    confirm: bool = Field(default=False, description="Must be true to confirm deletion")


class DeleteOrganizationRequest(BaseModel):
    """Request schema for deleting an organisation."""
    organization_id: UUID = Field(..., description="Organisation ID to delete")
    confirm: bool = Field(default=False, description="Must be true to confirm deletion")


class GrantConsultantRequest(BaseModel):
    """Request schema for granting consultant access to a user."""
    company_name: Optional[str] = Field(None, max_length=255, description="Consultant's firm name")
    max_clients: int = Field(default=5, ge=1, le=999, description="Maximum number of clients")


class ConsultantAdminActionResponse(BaseModel):
    """Response schema for consultant grant/revoke admin actions."""
    success: bool = True
    message: str
    user_id: UUID
    is_consultant: bool = Field(description="Whether user has an active consultant profile")


class PlatformStatsResponse(BaseModel):
    """Response schema for platform-wide statistics."""
    total_users: int = Field(default=0, description="Total registered users")
    platform_admins: int = Field(default=0, description="Number of platform admins")
    total_organizations: int = Field(default=0, description="Total organisations")
    total_controls: int = Field(default=0, description="Total scoped controls across all orgs")
    total_evidence: int = Field(default=0, description="Total evidence items tracked")
    users_last_30_days: int = Field(default=0, description="Users who logged in last 30 days")
    orgs_last_30_days: int = Field(default=0, description="Orgs created in last 30 days")


# ============================================================================
# Subscription Schemas
# ============================================================================

# Valid subscription tiers
# Includes both platform-native tiers and website tier aliases
SUBSCRIPTION_TIERS = "free|professional|enterprise|pro|consultant|custom"


class SubscriptionResponse(BaseModel):
    """Response schema for user subscription details.

    Contains the user's current subscription tier, limits, and Stripe references.
    Used by GET /provisioning/subscription endpoint.
    """
    tier: str = Field(..., pattern=f"^({SUBSCRIPTION_TIERS})$", description="Subscription tier")
    max_organisations: int = Field(..., ge=1, description="Maximum organisations allowed")
    max_team_members: int = Field(..., ge=1, description="Maximum team members per organisation")
    is_active: bool = Field(..., description="Whether subscription is currently active")
    stripe_customer_id: Optional[str] = Field(None, description="Stripe customer ID if linked")
    stripe_subscription_id: Optional[str] = Field(None, description="Stripe subscription ID if linked")
    created_at: Optional[datetime] = Field(None, description="When subscription was created")
    updated_at: Optional[datetime] = Field(None, description="When subscription was last updated")

    model_config = ConfigDict(from_attributes=True)


class UsageLimit(BaseModel):
    """Current vs maximum usage for a resource."""
    current: int = Field(..., ge=0, description="Current usage count")
    max: int = Field(..., ge=1, description="Maximum allowed by subscription")


class UsageResponse(BaseModel):
    """Response schema for current usage vs subscription limits.

    Used by GET /provisioning/usage endpoint.
    """
    organisations: UsageLimit = Field(..., description="Organisation count vs limit")
    team_members: UsageLimit = Field(..., description="Team member count vs limit")
    tier: str = Field(..., pattern=f"^({SUBSCRIPTION_TIERS})$", description="Current subscription tier")


class SyncRequest(BaseModel):
    """Request schema for subscription sync from marketing site webhook.

    Used by POST /provisioning/sync endpoint (API key auth only).
    Supports user creation if the user doesn't exist yet (new signups from marketing site).

    Accepts both snake_case field names (native) and camelCase aliases
    (sent by the marketing site webhook).
    """
    user_email: str = Field(..., alias="email", min_length=5, max_length=255, description="Email of user to update or create")
    name: Optional[str] = Field(None, max_length=255, description="User display name (used when creating new users)")
    tier: str = Field(..., alias="planTier", pattern=f"^({SUBSCRIPTION_TIERS})$", description="New subscription tier")
    stripe_customer_id: Optional[str] = Field(None, alias="stripeCustomerId", description="Stripe customer ID")
    stripe_subscription_id: Optional[str] = Field(None, alias="stripeSubscriptionId", description="Stripe subscription ID")
    max_clients: Optional[int] = Field(None, alias="maxClients", ge=1, le=999, description="Max consultant clients (only for consultant tier)")
    status: Optional[str] = Field(None, description="Subscription status (e.g., 'canceled')")
    cancel_at_period_end: Optional[bool] = Field(None, alias="cancelAtPeriodEnd", description="Whether subscription cancels at period end")
    current_period_end: Optional[str] = Field(None, alias="currentPeriodEnd", description="ISO timestamp when current period ends")

    model_config = ConfigDict(populate_by_name=True)  # Accept both alias and field name

    @field_validator('user_email')
    @classmethod
    def validate_email(cls, v: str) -> str:
        """Basic email format validation."""
        if '@' not in v or '.' not in v.split('@')[-1]:
            raise ValueError('Invalid email format')
        return v.lower().strip()


class SyncResponse(BaseModel):
    """Response schema for subscription sync operation."""
    status: str = Field(..., description="Sync status (e.g., 'synced')")
    user_id: str = Field(..., description="UUID of updated user")
    tier: str = Field(..., pattern=f"^({SUBSCRIPTION_TIERS})$", description="New tier applied")
    message: Optional[str] = Field(None, description="Additional status message")


class AccountDeletionRequest(BaseModel):
    """Request schema for account self-deletion via marketing site."""
    email: str = Field(..., min_length=5, max_length=255, description="Email of user to delete")

    @field_validator('email')
    @classmethod
    def validate_email(cls, v: str) -> str:
        if '@' not in v or '.' not in v.split('@')[-1]:
            raise ValueError('Invalid email format')
        return v.lower().strip()


class DeletionPreviewResponse(BaseModel):
    """Response schema for account deletion preview."""
    email: str = Field(..., description="User email")
    sole_admin_orgs: list[dict] = Field(default_factory=list, description="Orgs where user is sole admin (will be deleted)")
    shared_orgs: list[dict] = Field(default_factory=list, description="Orgs where user is member but not sole admin (membership removed)")
    total_scoped_controls: int = Field(0, description="Total controls across sole-admin orgs")
    total_evidence: int = Field(0, description="Total evidence items across sole-admin orgs")
    total_systems: int = Field(0, description="Total systems across sole-admin orgs")
    total_vendors: int = Field(0, description="Total vendors across sole-admin orgs")


class DeleteUserResponse(BaseModel):
    """Response schema for account deletion."""
    status: str = Field(..., description="Deletion status")
    orgs_deleted: int = Field(0, description="Number of organisations deleted")
    memberships_removed: int = Field(0, description="Number of org memberships removed")
    message: str = Field(..., description="Status message")


# ============================================================================
# Stripe Webhook Schemas
# ============================================================================

class StripeWebhookResponse(BaseModel):
    """Response schema for Stripe webhook processing."""
    received: bool = Field(default=True, description="Whether webhook was received")
    event_type: str = Field(..., description="Stripe event type processed")
    processed: bool = Field(..., description="Whether event was successfully processed")
    message: Optional[str] = Field(None, description="Additional processing message")


# ============================================================================
# Vendor Management Schemas (TPRM)
# ============================================================================

# Vendor status and criticality constants for validation
VENDOR_STATUSES = "prospect|active|under_review|approved|suspended|offboarded"
VENDOR_CRITICALITIES = "low|medium|high|critical"
VENDOR_ASSESSMENT_TYPES = "initial|annual|adhoc|periodic|triggered|follow_up"
VENDOR_ASSESSMENT_STATUSES = "pending|running|failed|scheduled|in_progress|completed|cancelled"
# Unified AI assessment trigger types (Phase 3 API)
VENDOR_AI_ASSESSMENT_TYPES = "initial|annual|adhoc"
VENDOR_CERTIFICATION_STATUSES = "valid|expired|revoked|pending"
VENDOR_RISK_RATINGS = "low|medium|high|critical"
VENDOR_DATA_CLASSIFICATIONS = "public|internal|confidential|restricted"


class VendorBase(BaseModel):
    """Base schema for vendor - shared fields for create and response."""
    name: str = Field(..., min_length=1, max_length=255, description="Vendor name")
    description: Optional[str] = Field(None, description="Description of the vendor")
    website: Optional[str] = Field(None, max_length=500, description="Vendor website URL")
    category: Optional[str] = Field(None, max_length=100, description="Vendor category")
    status: str = Field(
        default="prospect",
        pattern=f"^({VENDOR_STATUSES})$",
        description="Vendor status"
    )
    criticality: str = Field(
        default="low",
        pattern=f"^({VENDOR_CRITICALITIES})$",
        description="Vendor criticality level"
    )
    contact_name: Optional[str] = Field(None, max_length=255, description="Primary contact name")
    contact_email: Optional[str] = Field(None, max_length=255, description="Primary contact email")
    contact_phone: Optional[str] = Field(None, max_length=50, description="Primary contact phone")
    contract_start_date: Optional[date] = Field(None, description="Contract start date")
    contract_end_date: Optional[date] = Field(None, description="Contract end date")
    contract_value: Optional[float] = Field(None, ge=0, description="Contract value")
    risk_score: Optional[int] = Field(None, ge=1, le=25, description="Risk score (1-25)")
    risk_level: Optional[str] = Field(None, pattern=f"^({VENDOR_CRITICALITIES})$", description="Risk level")
    data_classification: Optional[str] = Field(
        None,
        pattern=f"^({VENDOR_DATA_CLASSIFICATIONS})$",
        description="Data classification"
    )
    # PIG R4
    data_location: Optional[str] = Field(
        None, max_length=255, description="Where the vendor stores or processes our data"
    )
    flow_down_requirements: Optional[str] = Field(
        None, description="Requirements passed down to the vendor by contract"
    )
    shared_responsibility_note: Optional[str] = Field(
        None, description="Who is responsible for what between us and the vendor"
    )
    # #1321: the public subprocessor list. Readable by every caller; only a
    # signed-in session may change them (api/vendors.py refuses API keys).
    is_subprocessor: bool = Field(
        False, description="Listed publicly as a subprocessor on the trust portal"
    )
    subprocessor_purpose: Optional[str] = Field(
        None, max_length=255, description="Public: what the vendor does for us"
    )
    subprocessor_location: Optional[str] = Field(
        None, max_length=255, description="Public: where the vendor processes the data"
    )


class VendorCreate(VendorBase):
    """Schema for creating a new vendor."""
    pass


class VendorUpdate(BaseModel):
    """Schema for partial vendor updates - all fields optional."""
    name: Optional[str] = Field(None, min_length=1, max_length=255)
    description: Optional[str] = None
    website: Optional[str] = Field(None, max_length=500)
    category: Optional[str] = Field(None, max_length=100)
    status: Optional[str] = Field(None, pattern=f"^({VENDOR_STATUSES})$")
    criticality: Optional[str] = Field(None, pattern=f"^({VENDOR_CRITICALITIES})$")
    contact_name: Optional[str] = Field(None, max_length=255)
    contact_email: Optional[str] = Field(None, max_length=255)
    contact_phone: Optional[str] = Field(None, max_length=50)
    contract_start_date: Optional[date] = None
    contract_end_date: Optional[date] = None
    contract_value: Optional[float] = Field(None, ge=0)
    risk_score: Optional[int] = Field(None, ge=1, le=25)
    risk_level: Optional[str] = Field(None, pattern=f"^({VENDOR_CRITICALITIES})$")
    data_classification: Optional[str] = Field(None, pattern=f"^({VENDOR_DATA_CLASSIFICATIONS})$")
    data_location: Optional[str] = Field(None, max_length=255)
    flow_down_requirements: Optional[str] = None
    shared_responsibility_note: Optional[str] = None
    is_subprocessor: Optional[bool] = None
    subprocessor_purpose: Optional[str] = Field(None, max_length=255)
    subprocessor_location: Optional[str] = Field(None, max_length=255)

    @field_validator("is_subprocessor")
    @classmethod
    def _switch_not_null(cls, v: Optional[bool]) -> bool:
        # The column is NOT NULL: leave the key out to keep the value, never send null.
        if v is None:
            raise ValueError("is_subprocessor cannot be null; send true or false, or leave it out")
        return v


class VendorResponse(VendorBase):
    """Response schema for vendor - includes server-generated fields."""
    id: UUID
    organization_id: UUID
    created_at: datetime
    updated_at: datetime
    created_by_user_id: Optional[UUID] = None
    updated_by_user_id: Optional[UUID] = None
    created_by: Optional[UserSimple] = None
    updated_by: Optional[UserSimple] = None
    # Risk provenance + annual review loop
    risk_score_source: Optional[UUID] = Field(None, description="Assessment that set the current risk score")
    risk_scored_at: Optional[datetime] = Field(None, description="When the current risk score was set")
    next_review_date: Optional[date] = Field(None, description="Next annual review due date")

    model_config = ConfigDict(from_attributes=True)

    @computed_field  # type: ignore[prop-decorator]
    @property
    def review_status(self) -> Optional[str]:
        """ok | due_soon (<=30 days) | overdue; None if never assessed."""
        if not self.next_review_date:
            return None
        today = date.today()
        if self.next_review_date < today:
            return "overdue"
        if self.next_review_date <= today + timedelta(days=30):
            return "due_soon"
        return "ok"

    @computed_field  # type: ignore[prop-decorator]
    @property
    def risk_provenance(self) -> Optional[Dict[str, Any]]:
        """{assessment_id, scored_at} for the assessment that set the risk score."""
        if not self.risk_score_source:
            return None
        return {
            "assessment_id": str(self.risk_score_source),
            "scored_at": self.risk_scored_at.isoformat() if self.risk_scored_at else None,
        }


class VendorAssessmentBase(BaseModel):
    """Base schema for vendor assessment."""
    assessment_type: str = Field(
        default="initial",
        pattern=f"^({VENDOR_ASSESSMENT_TYPES})$",
        description="Type of assessment"
    )
    assessment_date: date = Field(..., description="Date of assessment")
    status: str = Field(
        default="scheduled",
        pattern=f"^({VENDOR_ASSESSMENT_STATUSES})$",
        description="Assessment status"
    )
    confidentiality_score: Optional[int] = Field(None, ge=1, le=5, description="Confidentiality score (1-5)")
    integrity_score: Optional[int] = Field(None, ge=1, le=5, description="Integrity score (1-5)")
    availability_score: Optional[int] = Field(None, ge=1, le=5, description="Availability score (1-5)")
    # Risk scoring fields (Issue #60)
    breach_score: Optional[int] = Field(None, ge=0, le=25, description="Breach history score (0-25)")
    certification_score: Optional[int] = Field(None, ge=0, le=25, description="Certification status score (0-25)")
    cve_score: Optional[int] = Field(None, ge=0, le=25, description="CVE severity score (0-25)")
    regulatory_score: Optional[int] = Field(None, ge=0, le=25, description="Regulatory actions score (0-25)")
    data_handling_score: Optional[int] = Field(None, ge=0, le=25, description="Data handling risk score (0-25)")
    likelihood: Optional[int] = Field(None, ge=1, le=5, description="Risk likelihood (1-5)")
    impact: Optional[int] = Field(None, ge=1, le=5, description="Risk impact (1-5)")
    final_risk_score: Optional[int] = Field(None, ge=1, le=25, description="Final risk score (1-25)")
    risk_level: Optional[str] = Field(None, pattern="^(low|medium|high|critical)$", description="Risk level")
    ai_analysis: Optional[str] = Field(None, description="AI-generated analysis summary")
    findings: Optional[str] = Field(None, description="Assessment findings")
    risk_rating: Optional[str] = Field(None, pattern=f"^({VENDOR_RISK_RATINGS})$", description="Risk rating")
    next_assessment_date: Optional[date] = Field(None, description="Next assessment date")
    assessor_user_id: Optional[UUID] = Field(None, description="Assessor user ID")
    # DPSIA Enhancement fields (Phase 2)
    inherent_risk_score: Optional[int] = Field(None, ge=1, le=25, description="Inherent risk score before controls")
    inherent_risk_level: Optional[str] = Field(None, pattern="^(low|medium|high|critical)$", description="Inherent risk level")
    control_effectiveness_pct: Optional[int] = Field(None, ge=0, le=100, description="Control effectiveness percentage")


class VendorAssessmentCreate(VendorAssessmentBase):
    """Schema for creating a new vendor assessment."""
    pass


class VendorAssessmentUpdate(BaseModel):
    """Schema for partial vendor assessment updates."""
    assessment_type: Optional[str] = Field(None, pattern=f"^({VENDOR_ASSESSMENT_TYPES})$")
    assessment_date: Optional[date] = None
    status: Optional[str] = Field(None, pattern=f"^({VENDOR_ASSESSMENT_STATUSES})$")
    confidentiality_score: Optional[int] = Field(None, ge=1, le=5)
    integrity_score: Optional[int] = Field(None, ge=1, le=5)
    availability_score: Optional[int] = Field(None, ge=1, le=5)
    # Risk scoring fields (Issue #60)
    breach_score: Optional[int] = Field(None, ge=0, le=25)
    certification_score: Optional[int] = Field(None, ge=0, le=25)
    cve_score: Optional[int] = Field(None, ge=0, le=25)
    regulatory_score: Optional[int] = Field(None, ge=0, le=25)
    data_handling_score: Optional[int] = Field(None, ge=0, le=25)
    likelihood: Optional[int] = Field(None, ge=1, le=5)
    impact: Optional[int] = Field(None, ge=1, le=5)
    final_risk_score: Optional[int] = Field(None, ge=1, le=25)
    risk_level: Optional[str] = Field(None, pattern="^(low|medium|high|critical)$")
    findings: Optional[str] = None
    risk_rating: Optional[str] = Field(None, pattern=f"^({VENDOR_RISK_RATINGS})$")
    next_assessment_date: Optional[date] = None
    assessor_user_id: Optional[UUID] = None
    inherent_risk_score: Optional[int] = Field(None, ge=1, le=25)
    inherent_risk_level: Optional[str] = Field(None, pattern="^(low|medium|high|critical)$")
    control_effectiveness_pct: Optional[int] = Field(None, ge=0, le=100)


class VendorAssessmentResponse(VendorAssessmentBase):
    """Response schema for vendor assessment (unified record)."""
    id: UUID
    vendor_id: UUID
    created_at: datetime
    updated_at: datetime
    created_by_user_id: Optional[UUID] = None
    updated_by_user_id: Optional[UUID] = None
    created_by: Optional[UserSimple] = None
    updated_by: Optional[UserSimple] = None
    assessor: Optional[UserSimple] = None
    # Risk scoring fields are inherited from VendorAssessmentBase
    # DPSIA Enhancement fields
    inherent_risk_score: Optional[int] = None
    inherent_risk_level: Optional[str] = None
    control_effectiveness_pct: Optional[int] = None
    # AI assessment job tracking (null for legacy/manual rows)
    job_id: Optional[str] = None
    started_at: Optional[datetime] = None
    completed_at: Optional[datetime] = None
    error_message: Optional[str] = None
    triggered_by_user_id: Optional[UUID] = None
    # Assessment inputs
    data_role: Optional[str] = None
    services_used: Optional[str] = None
    client_name: Optional[str] = None
    additional_context: Optional[str] = None
    # AI assessment outcome + report
    rag_status: Optional[str] = None
    recommendation: Optional[str] = None
    executive_summary: Optional[str] = None
    report_markdown: Optional[str] = None
    report_json: Optional[dict] = None
    research_sources: Optional[list] = None
    processing_time_ms: Optional[int] = None

    model_config = ConfigDict(from_attributes=True)

    @computed_field  # type: ignore[prop-decorator]
    @property
    def is_sample(self) -> bool:
        """True for the canned mock-mode report, which rates nothing."""
        return is_sample_report(self.report_json)


class VendorAIAssessmentTriggerRequest(BaseModel):
    """Request to trigger a unified vendor AI assessment."""
    assessment_type: str = Field(
        default="initial",
        pattern=f"^({VENDOR_AI_ASSESSMENT_TYPES})$",
        description="Type of assessment: initial, annual or adhoc.",
    )
    services_used: str = Field(
        ...,
        min_length=1,
        max_length=2000,
        description="Description of services the vendor provides.",
    )
    data_role: str = Field(
        default="Processor",
        pattern="^(Processor|Controller|Joint Controller)$",
        description="Vendor's data role.",
    )
    additional_context: Optional[str] = Field(
        None,
        max_length=5000,
        description="Additional context for the assessment.",
    )


class VendorAIAssessmentTriggerResponse(BaseModel):
    """Response after triggering a unified vendor AI assessment."""
    assessment_id: str
    job_id: str
    vendor_id: str
    status: str


class VendorAssessmentStatusResponse(BaseModel):
    """Polling response for a unified vendor assessment's progress."""
    assessment_id: str
    job_id: Optional[str] = None
    vendor_id: str
    status: str
    started_at: Optional[str] = None
    completed_at: Optional[str] = None
    created_at: Optional[str] = None
    error_message: Optional[str] = None


class VendorCertificationBase(BaseModel):
    """Base schema for vendor certification."""
    certification_name: str = Field(..., min_length=1, max_length=255, description="Certification name")
    certification_body: Optional[str] = Field(None, max_length=255, description="Issuing body")
    certificate_number: Optional[str] = Field(None, max_length=100, description="Certificate number")
    status: str = Field(
        default="valid",
        pattern=f"^({VENDOR_CERTIFICATION_STATUSES})$",
        description="Certification status"
    )
    issue_date: Optional[date] = Field(None, description="Issue date")
    expiry_date: Optional[date] = Field(None, description="Expiry date")
    scope: Optional[str] = Field(None, description="Certification scope")
    verification_url: Optional[str] = Field(None, max_length=500, description="Verification URL")


class VendorCertificationCreate(VendorCertificationBase):
    """Schema for creating a new vendor certification."""
    pass


class VendorCertificationUpdate(BaseModel):
    """Schema for partial vendor certification updates."""
    certification_name: Optional[str] = Field(None, min_length=1, max_length=255)
    certification_body: Optional[str] = Field(None, max_length=255)
    certificate_number: Optional[str] = Field(None, max_length=100)
    status: Optional[str] = Field(None, pattern=f"^({VENDOR_CERTIFICATION_STATUSES})$")
    issue_date: Optional[date] = None
    expiry_date: Optional[date] = None
    scope: Optional[str] = None
    verification_url: Optional[str] = Field(None, max_length=500)


class VendorCertificationResponse(VendorCertificationBase):
    """Response schema for vendor certification."""
    id: UUID
    vendor_id: UUID
    created_at: datetime
    updated_at: datetime
    created_by_user_id: Optional[UUID] = None
    updated_by_user_id: Optional[UUID] = None
    created_by: Optional[UserSimple] = None
    updated_by: Optional[UserSimple] = None

    model_config = ConfigDict(from_attributes=True)


# ---------------------------------------------------------------------------
# Vendor Research schemas (Issue #59)
# ---------------------------------------------------------------------------

class VendorResearchTriggerRequest(BaseModel):
    """Request to trigger AI-powered vendor research."""
    domain_override: Optional[str] = Field(
        None,
        max_length=500,
        description="Override the vendor's website domain for research lookup.",
    )


class VendorResearchTriggerResponse(BaseModel):
    """Response after triggering vendor research."""
    job_id: str
    vendor_id: str
    status: str
    domain: str


class VendorResearchStatusResponse(BaseModel):
    """Polling response for research job progress."""
    job_id: str
    vendor_id: str
    status: str
    source_statuses: dict = Field(default_factory=dict)
    errors: list = Field(default_factory=list)
    started_at: Optional[str] = None
    completed_at: Optional[str] = None
    created_at: Optional[str] = None


class VendorResearchResultResponse(BaseModel):
    """Full results for a completed research job."""
    job_id: str
    vendor_id: str
    status: str
    hibp_results: dict = Field(default_factory=dict)
    cisa_kev_results: dict = Field(default_factory=dict)
    cve_nvd_results: dict = Field(default_factory=dict)
    regulatory_results: dict = Field(default_factory=dict)
    summary: Optional[str] = None
    risk_indicators: dict = Field(default_factory=dict)
    overall_risk_signal: Optional[str] = None
    source_statuses: dict = Field(default_factory=dict)
    errors: list = Field(default_factory=list)
    researched_domain: Optional[str] = None
    started_at: Optional[str] = None
    completed_at: Optional[str] = None
    created_at: Optional[str] = None


# ============================================================================
# Vendor Action Item Schemas (DPSIA Enhancement)
# ============================================================================

ACTION_ITEM_PRIORITIES = "critical|high|medium|low"
ACTION_ITEM_STATUSES = "open|in_progress|completed|cancelled"


class VendorActionItemBase(BaseModel):
    """Base schema for vendor action item."""
    title: str = Field(..., min_length=1, max_length=255, description="Action item title")
    description: Optional[str] = Field(None, description="Detailed description")
    priority: str = Field(default="medium", pattern=f"^({ACTION_ITEM_PRIORITIES})$", description="Priority level")
    status: str = Field(default="open", pattern=f"^({ACTION_ITEM_STATUSES})$", description="Current status")
    category: Optional[str] = Field(None, max_length=100, description="Category")
    owner_name: Optional[str] = Field(None, max_length=255, description="Owner name")
    owner_user_id: Optional[UUID] = Field(None, description="Owner user ID")
    due_date: Optional[date] = Field(None, description="Due date")
    completed_date: Optional[date] = Field(None, description="Completion date")


class VendorActionItemCreate(VendorActionItemBase):
    """Schema for creating an action item."""
    pass


class VendorActionItemUpdate(BaseModel):
    """Schema for updating an action item."""
    title: Optional[str] = Field(None, min_length=1, max_length=255)
    description: Optional[str] = None
    priority: Optional[str] = Field(None, pattern=f"^({ACTION_ITEM_PRIORITIES})$")
    status: Optional[str] = Field(None, pattern=f"^({ACTION_ITEM_STATUSES})$")
    category: Optional[str] = Field(None, max_length=100)
    owner_name: Optional[str] = Field(None, max_length=255)
    owner_user_id: Optional[UUID] = None
    due_date: Optional[date] = None
    completed_date: Optional[date] = None


class VendorActionItemResponse(VendorActionItemBase):
    """Response schema for action item."""
    id: UUID
    vendor_id: UUID
    assessment_id: Optional[UUID] = None
    report_id: Optional[UUID] = None
    auto_generated: bool = False
    created_at: datetime
    updated_at: datetime

    model_config = ConfigDict(from_attributes=True)


# ============================================================================
# Control deficiency record (PIG R8)
# ============================================================================


class DeficiencyCreate(BaseModel):
    """A deficiency raised by hand, against a scoped control, a risk, or both."""
    title: str = Field(..., min_length=1, max_length=255)
    description: Optional[str] = None
    priority: str = Field(default="medium", pattern=f"^({ACTION_ITEM_PRIORITIES})$")
    owner_name: Optional[str] = Field(None, max_length=255)
    owner_user_id: Optional[UUID] = Field(None, description="Must be a member of the organisation")
    due_date: Optional[date] = None
    scf_id: Optional[str] = Field(None, max_length=50, description="A control the organisation has in scope")
    risk_code: Optional[str] = Field(None, max_length=50, description="A risk the organisation has assessed")
    root_cause: Optional[str] = Field(None, description="Why the deficiency arose")

    @field_validator("title")
    @classmethod
    def _title_not_blank(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("title cannot be blank")
        return v.strip()


class DeficiencyUpdate(BaseModel):
    """Changes to a deficiency. What it is raised against does not change."""
    title: Optional[str] = Field(None, min_length=1, max_length=255)
    description: Optional[str] = None
    priority: Optional[str] = Field(None, pattern=f"^({ACTION_ITEM_PRIORITIES})$")
    status: Optional[str] = Field(None, pattern=f"^({ACTION_ITEM_STATUSES})$")
    owner_name: Optional[str] = Field(None, max_length=255)
    owner_user_id: Optional[UUID] = None
    due_date: Optional[date] = None
    retest_note: Optional[str] = Field(
        None, description="Required to complete a deficiency: what was retested, and the result. "
        "Ignored when reopening: a reopened deficiency starts without one"
    )
    root_cause: Optional[str] = Field(None, description="Why the deficiency arose; null clears it")

    @field_validator("title")
    @classmethod
    def _title_not_blank(cls, v: Optional[str]) -> Optional[str]:
        if v is not None and not v.strip():
            raise ValueError("title cannot be blank")
        return v.strip() if v is not None else v


class DeficiencyResponse(BaseModel):
    id: UUID
    #: The deficiency's number inside its organisation, and the same number as
    #: people read it (``DEF-0031``). ``id`` stays the key for every call;
    #: these two are for showing and quoting.
    deficiency_number: int
    display_id: str
    organization_id: UUID
    title: str
    description: Optional[str] = None
    priority: str
    status: str
    owner_name: Optional[str] = None
    owner_user_id: Optional[UUID] = None
    due_date: Optional[date] = None
    completed_date: Optional[date] = None
    scoped_control_id: Optional[UUID] = None
    scf_id: Optional[str] = Field(None, description="The control's SCF id, kept if the control is deleted")
    domain: Optional[str] = Field(None, description="The control's SCF domain code")
    risk_code: Optional[str] = None
    auto_generated: bool = False
    source: Optional[str] = Field(
        None, description="control_at_risk, composite_insufficient, evidence_rejected or capability_test; "
        "null if raised by hand"
    )
    source_ref: Optional[str] = None
    retest_note: Optional[str] = None
    closed_by_user_id: Optional[UUID] = None
    capability_test_id: Optional[UUID] = Field(None, description="The capability test it was found in")
    root_cause: Optional[str] = None
    created_at: datetime
    updated_at: datetime


class DeficiencyControlCount(BaseModel):
    scf_id: str
    open_count: int
    material: bool


class DeficiencyDomainCount(BaseModel):
    domain: str
    open_count: int


class DeficiencySummary(BaseModel):
    open_total: int
    material_open_total: int
    unlinked_open: int = Field(description="Open deficiencies raised against a risk alone, with no control")
    by_control: List[DeficiencyControlCount]
    by_domain: List[DeficiencyDomainCount]


# ============================================================================
# Vendor Compensating Control Schemas (DPSIA Enhancement)
# ============================================================================

EFFECTIVENESS_RATINGS = "full|partial|minimal"


class VendorCompensatingControlBase(BaseModel):
    """Base schema for compensating control."""
    gap_description: str = Field(..., min_length=1, description="Description of the gap")
    compensating_control: str = Field(..., min_length=1, description="The compensating control")
    effectiveness_rating: str = Field(
        default="partial",
        pattern=f"^({EFFECTIVENESS_RATINGS})$",
        description="Effectiveness rating"
    )
    risk_reduction_notes: Optional[str] = Field(None, description="Notes on risk reduction")


class VendorCompensatingControlCreate(VendorCompensatingControlBase):
    """Schema for creating a compensating control."""
    pass


class VendorCompensatingControlUpdate(BaseModel):
    """Schema for updating a compensating control."""
    gap_description: Optional[str] = Field(None, min_length=1)
    compensating_control: Optional[str] = Field(None, min_length=1)
    effectiveness_rating: Optional[str] = Field(None, pattern=f"^({EFFECTIVENESS_RATINGS})$")
    risk_reduction_notes: Optional[str] = None


class VendorCompensatingControlResponse(VendorCompensatingControlBase):
    """Response schema for compensating control."""
    id: UUID
    vendor_id: UUID
    assessment_id: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime

    model_config = ConfigDict(from_attributes=True)


# ---------------------------------------------------------------------------
# Organisation compensating controls (PIG R9)
# ---------------------------------------------------------------------------

def _required_text(name: str, v: Optional[str]) -> Optional[str]:
    if v is not None and not v.strip():
        raise ValueError(f"{name} cannot be blank")
    return v.strip() if v is not None else v


class CompensatingControlCreate(BaseModel):
    """A compensating control for one of the organisation's controls."""
    model_config = ConfigDict(extra="forbid")

    scf_id: str = Field(..., min_length=1, max_length=50, description="A control the organisation has in scope")
    gap_description: str = Field(..., min_length=1, description="What the control does not meet")
    compensating_control: str = Field(..., min_length=1, description="What compensates for the gap")
    effectiveness_rating: str = Field(default="partial", pattern=f"^({EFFECTIVENESS_RATINGS})$")
    risk_reduction_notes: Optional[str] = None
    risk_code: Optional[str] = Field(
        None, max_length=50,
        description="The accepted risk that justifies compensating: a risk linked to the control "
        "(catalogue or custom) that the organisation has assessed. Required on a material control, "
        "where it must be accepted with an approval in force",
    )

    @field_validator("gap_description", "compensating_control")
    @classmethod
    def _not_blank(cls, v: str, info) -> str:
        return _required_text(info.field_name, v)


class CompensatingControlUpdate(BaseModel):
    """Changes to a compensating control. The control it is for does not change."""
    model_config = ConfigDict(extra="forbid")

    gap_description: Optional[str] = Field(None, min_length=1)
    compensating_control: Optional[str] = Field(None, min_length=1)
    effectiveness_rating: Optional[str] = Field(None, pattern=f"^({EFFECTIVENESS_RATINGS})$")
    risk_reduction_notes: Optional[str] = None
    risk_code: Optional[str] = Field(
        None, max_length=50,
        description="Re-checked as on create; null clears it, which a material control refuses",
    )

    @field_validator("gap_description", "compensating_control")
    @classmethod
    def _not_blank(cls, v: Optional[str], info) -> Optional[str]:
        return _required_text(info.field_name, v)


class CompensatingControlResponse(BaseModel):
    id: UUID
    organization_id: UUID
    scoped_control_id: Optional[UUID] = Field(None, description="Null once the control is deleted")
    scf_id: str
    domain: Optional[str] = None
    gap_description: str
    compensating_control: str
    effectiveness_rating: str
    risk_reduction_notes: Optional[str] = None
    risk_code: Optional[str] = None
    risk_acceptance_state: Optional[str] = Field(
        None, description="approved, expired or unapproved when risk_code is an accepted risk still "
        "linked to the control; null when it is not accepted, no longer linked, or there is no risk_code",
    )
    material: bool = Field(..., description="Whether the control is material now (unknown controls are)")
    justified: bool = Field(
        ..., description="False when the control is material and risk_code is not an accepted risk, "
        "linked to it, with an approval in force: an acceptance lapsed, was withdrawn or unlinked, or "
        "the control became material after the record was made",
    )
    created_at: datetime
    updated_at: datetime


# ---------------------------------------------------------------------------
# Due-care pack (PIG R10): control validation and posture snapshots
# ---------------------------------------------------------------------------

class ControlValidationRequest(BaseModel):
    """Record that a control has been validated."""
    model_config = ConfigDict(extra="forbid")

    note: str = Field(
        ..., min_length=1,
        description="What was checked and what was found: the record a reviewer reads later",
    )

    @field_validator("note")
    @classmethod
    def _not_blank(cls, v: str) -> str:
        return _required_text("note", v)


class ControlValidationResponse(BaseModel):
    """One in-scope control's validation: the last one and when the next is due."""
    scoped_control_id: UUID
    scf_id: str
    validation_cadence: Optional[str] = Field(
        None, description="The control's own cadence, else the catalogue's"
    )
    last_validated_at: Optional[datetime] = None
    last_validated_by: Optional[UUID] = None
    last_validation_note: Optional[str] = None
    next_validation_due: Optional[date] = Field(
        None, description="Last validation plus the cadence; null when never validated or the cadence is unknown"
    )
    validation_state: str = Field(
        ..., description="current | due_soon (within 30 days) | overdue | never | unknown_cadence"
    )


class ControlValidationListResponse(BaseModel):
    """The organisation's validation schedule and a count per state."""
    counts: Dict[str, int]
    controls: List[ControlValidationResponse]


class PostureSnapshotResponse(BaseModel):
    """One month's posture snapshot."""
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    organization_id: UUID
    # Sent as ``YYYY-MM``: the month, in the form ``GET …/posture-snapshots/{period}`` takes.
    period: Annotated[date, PlainSerializer(lambda v: v.strftime("%Y-%m"), return_type=str, when_used="json")] = Field(
        ..., description="The month the snapshot is for, as YYYY-MM"
    )
    taken_at: datetime
    trigger: str = Field(..., description="scheduled | manual")
    taken_by_user_id: Optional[UUID] = None
    counts: Dict[str, Any]


# ---------------------------------------------------------------------------
# Capability tests (PIG R11)
# ---------------------------------------------------------------------------

CAPABILITY_TEST_TYPES = "incident_response|continuity|other"
CAPABILITY_TEST_RESULTS = "passed|passed_with_findings|failed"


class CapabilityTestFinding(BaseModel):
    """A finding from a capability test. It is recorded as a deficiency (R8)."""
    model_config = ConfigDict(extra="forbid")

    title: str = Field(..., min_length=1, max_length=255)
    description: Optional[str] = None
    priority: str = Field(default="medium", pattern=f"^({ACTION_ITEM_PRIORITIES})$")
    owner_name: Optional[str] = Field(None, max_length=255)
    owner_user_id: Optional[UUID] = Field(None, description="Must be a member of the organisation")
    due_date: Optional[date] = None
    scf_id: Optional[str] = Field(
        None, max_length=50, description="The control the finding is against, if any: one in scope"
    )
    risk_code: Optional[str] = Field(None, max_length=50, description="A risk the organisation has assessed")
    root_cause: Optional[str] = Field(None, description="Why the finding arose")

    @field_validator("title")
    @classmethod
    def _not_blank(cls, v: str, info) -> str:
        return _required_text(info.field_name, v)


class CapabilityTestCreate(BaseModel):
    """A capability test as run: an incident response exercise, a continuity test or another."""
    model_config = ConfigDict(extra="forbid")

    test_type: str = Field(..., pattern=f"^({CAPABILITY_TEST_TYPES})$")
    title: str = Field(..., min_length=1, max_length=255)
    tested_on: date = Field(..., description="The day the test was run; not in the future")
    scenario: str = Field(..., min_length=1, description="What was tested, and how")
    result: str = Field(
        ..., pattern=f"^({CAPABILITY_TEST_RESULTS})$",
        description="passed (no findings), passed_with_findings or failed (at least one finding)",
    )
    outcome: str = Field(..., min_length=1, description="What happened, and what was learned")
    findings: List[CapabilityTestFinding] = Field(
        default_factory=list, max_length=100, description="Each is recorded as a deficiency"
    )

    @field_validator("title", "scenario", "outcome")
    @classmethod
    def _not_blank(cls, v: str, info) -> str:
        return _required_text(info.field_name, v)


class CapabilityTestUpdate(BaseModel):
    """Corrections to a capability test. Findings are added, not edited, here."""
    model_config = ConfigDict(extra="forbid")

    test_type: Optional[str] = Field(None, pattern=f"^({CAPABILITY_TEST_TYPES})$")
    title: Optional[str] = Field(None, min_length=1, max_length=255)
    tested_on: Optional[date] = None
    scenario: Optional[str] = Field(None, min_length=1)
    result: Optional[str] = Field(None, pattern=f"^({CAPABILITY_TEST_RESULTS})$")
    outcome: Optional[str] = Field(None, min_length=1)
    findings: Optional[List[CapabilityTestFinding]] = Field(
        None, max_length=100,
        description="Findings to add with this correction, e.g. when a test recorded as passed "
        "is corrected to failed",
    )

    @field_validator("title", "scenario", "outcome")
    @classmethod
    def _not_blank(cls, v: Optional[str], info) -> Optional[str]:
        return _required_text(info.field_name, v)


class CapabilityTestResponse(BaseModel):
    id: UUID
    organization_id: UUID
    test_type: str
    title: str
    tested_on: date
    scenario: str
    result: str
    outcome: str
    recorded_by_user_id: Optional[UUID] = None
    finding_count: int = Field(..., description="Findings recorded, cancelled ones excluded")
    open_finding_count: int
    findings: Optional[List[DeficiencyResponse]] = Field(
        None, description="The findings, as deficiencies; in a single test's response only"
    )
    created_at: datetime
    updated_at: datetime


# ---------------------------------------------------------------------------
# DPSIA Assessment schemas (deprecated /dpsia/* alias routes — kept one release)
# ---------------------------------------------------------------------------

class DPSIATriggerRequest(BaseModel):
    """Request to trigger a vendor AI assessment via the deprecated /dpsia alias."""
    assessment_type: str = Field(
        default="new",
        pattern="^(new|annual-review|adhoc)$",
        description="Type of assessment.",
    )
    services_used: str = Field(
        ...,
        min_length=1,
        max_length=2000,
        description="Description of services the vendor provides.",
    )
    data_role: str = Field(
        default="Processor",
        pattern="^(Processor|Controller|Joint Controller)$",
        description="Vendor's data role.",
    )
    client_name: Optional[str] = Field(
        None,
        max_length=255,
        description="Client/organisation name for the assessment.",
    )
    additional_context: Optional[str] = Field(
        None,
        max_length=5000,
        description="Additional context for the assessment.",
    )


class DPSIATriggerResponse(BaseModel):
    """Response after triggering a DPSIA assessment."""
    job_id: str
    vendor_id: str
    status: str


class DPSIAStatusResponse(BaseModel):
    """Polling response for DPSIA assessment progress."""
    job_id: str
    vendor_id: str
    status: str
    started_at: Optional[str] = None
    completed_at: Optional[str] = None
    created_at: Optional[str] = None
    error_message: Optional[str] = None


class DPSIAResultResponse(BaseModel):
    """Full results for a completed DPSIA assessment."""
    job_id: str
    vendor_id: str
    status: str
    assessment_type: Optional[str] = None
    data_role: Optional[str] = None
    rag_status: Optional[str] = None
    recommendation: Optional[str] = None
    risk_score: Optional[int] = None
    risk_level: Optional[str] = None
    executive_summary: Optional[str] = None
    report_markdown: Optional[str] = None
    report_json: Optional[dict] = None
    report_filename: Optional[str] = None
    research_sources: Optional[list] = None
    linked_assessment_id: Optional[str] = None
    linked_report_id: Optional[str] = None
    processing_time_ms: Optional[int] = None
    error_message: Optional[str] = None
    started_at: Optional[str] = None
    completed_at: Optional[str] = None
    created_at: Optional[str] = None

    @computed_field  # type: ignore[prop-decorator]
    @property
    def is_sample(self) -> bool:
        """True for the canned mock-mode report, which rates nothing."""
        return is_sample_report(self.report_json)


# ============================================================================
# API Key Schemas
# ============================================================================

API_KEY_ROLES = "admin|editor|viewer"


class ApiKeyCreate(BaseModel):
    """Schema for creating a new API key."""
    name: str = Field(..., min_length=1, max_length=255, description="Friendly name for the API key")
    expires_at: Optional[datetime] = Field(None, description="Optional expiry datetime (UTC)")
    role: Optional[str] = Field(
        None,
        pattern=f"^({API_KEY_ROLES})$",
        description=(
            "Role the key acts with: admin, editor or viewer. Capped at the "
            "creator's own role in the organisation; omitted means the creator's role."
        ),
    )

    @field_validator('expires_at', mode='before')
    @classmethod
    def empty_string_to_none(cls, v: object) -> object:
        """Coerce empty strings to None so HTML date inputs don't cause 422."""
        if isinstance(v, str) and not v.strip():
            return None
        return v


class ApiKeyResponse(BaseModel):
    """Response schema for API key (never includes the plaintext key)."""
    id: UUID
    name: str
    key_prefix: str = Field(..., description="First 8 characters of the key for identification")
    role: str = Field(..., pattern=f"^({API_KEY_ROLES})$")
    is_active: bool
    expires_at: Optional[datetime] = None
    last_used_at: Optional[datetime] = None
    created_at: datetime
    user_id: UUID
    user_email: Optional[str] = None

    model_config = ConfigDict(from_attributes=True)


class ApiKeyCreatedResponse(ApiKeyResponse):
    """Response returned once at creation time — includes the plaintext key."""
    plaintext_key: str = Field(..., description="Full API key (shown once, never stored)")
    warning: str = Field(
        default="Store this key securely. It will not be shown again.",
        description="One-time warning"
    )


# Batch Scoped Controls Schemas
class BatchScopedControlOperation(BaseModel):
    """A single operation within a batch update.

    Supports the same updatable fields as the single-record PATCH endpoint.
    Only provided (non-None) fields will be applied.
    """
    scf_id: str = Field(..., min_length=1, max_length=50)
    selected: Optional[bool] = None
    implementation_status: Optional[str] = Field(
        None,
        pattern=f"^({IMPLEMENTATION_STATUSES})$",
        description="Valid values: not_started, in_progress, implemented, ready_for_review, monitored, not_applicable, at_risk, deferred"
    )
    selection_reason: Optional[str] = None
    priority: Optional[str] = None
    #: Free-text ``owner`` and ``assigned_to`` are NOT accepted here.
    #: Controls are assignable to teams only, through ControlTeamAssignment,
    #: and an unstructured second answer to "who owns this" is what let the
    #: first one go stale unnoticed. The COLUMNS stay and are still returned
    #: on the read schema: they carry pre-cutover ownership that other
    #: readers still count, and blanking them would destroy history that no
    #: team row replaces.
    maturity_level: Optional[str] = None
    target_date: Optional[date] = None
    completion_date: Optional[date] = None
    implementation_notes: Optional[str] = None


class BatchScopedControlRequest(BaseModel):
    """Request for batch scoped control operations."""
    operations: List[BatchScopedControlOperation] = Field(
        ...,
        min_length=1,
        max_length=500,
        description="List of operations to apply (max 500)"
    )


class BatchScopedControlResponse(BaseModel):
    """Response for batch scoped control operations."""
    updated: int = Field(description="Number of controls successfully updated")
    created: int = Field(default=0, description="Number of controls newly created")
    failed: int = Field(default=0, description="Number of operations that failed")
    errors: List[str] = Field(default_factory=list, description="Error messages for failed operations")
    controls: List[ScopedControlResponse] = Field(
        default_factory=list,
        description="Full control objects for cache update"
    )


# Audit Log Schemas
class AuditLogResponse(BaseModel):
    """Response for a single audit log entry."""
    id: UUID
    organization_id: UUID
    entity_type: str
    entity_id: UUID
    scf_id: Optional[str] = None
    action: str
    field_name: Optional[str] = None
    old_value: Optional[str] = None
    new_value: Optional[str] = None
    changed_by_user_id: Optional[UUID] = None
    changed_by_email: Optional[str] = None
    changed_at: datetime
    ip_address: Optional[str] = None
    action_source: Optional[str] = None
    request_id: Optional[UUID] = None
    # Resolved at read time for entity types with a detail page of their own
    # (risk code, vendor/system/task name, evidence ID). Both stay null when
    # the type has no page or the object no longer exists in this org.
    entity_label: Optional[str] = None
    entity_ref: Optional[str] = None

    model_config = ConfigDict(from_attributes=True)


class AuditLogListResponse(BaseModel):
    """Paginated response for audit log entries."""
    entries: List[AuditLogResponse]
    total: int
    offset: int
    limit: int


class ChangeCursorResponse(BaseModel):
    """Per-organisation change cursor for cheap staleness polling.

    ``cursor`` is the newest ``audit_log.changed_at`` for the organisation
    (``None`` when nothing has ever been audited) and ``count`` the number of
    audit rows. A client keeps the pair it last saw; when either differs, data
    it is displaying may be stale. Both values are opaque to the client — the
    contract is "changed or not", never "how much".
    """
    cursor: Optional[datetime] = None
    count: int


# Resolve forward references
# ========================
# Capability Themes Schemas
# ========================

class CapabilityThemePosture(BaseModel):
    """Posture breakdown by implementation status for a capability theme."""
    monitored: int = 0
    implemented: int = 0
    ready_for_review: int = 0
    in_progress: int = 0
    not_started: int = 0
    at_risk: int = 0
    not_applicable: int = 0
    deferred: int = 0


class CapabilityThemeResponse(BaseModel):
    """A single capability theme with posture scoring.

    Phase 1 (#549) added nine nullable axis fields below `posture_percentage`.
    The legacy `posture_percentage` is retained for backward compatibility and
    will be removed on 2026-05-14 (30-day deprecation window per #549 Phase 3).
    Consumers should migrate to `composite_score` + the four axis fields.
    """
    theme_code: str
    name: str
    description: str
    ksi_reference: Optional[str] = None
    icon: Optional[str] = None
    display_order: int = 0
    total_controls: int = Field(description="Total controls mapped to this theme")
    scoped_controls: int = Field(description="Controls in scope for this org")
    posture: CapabilityThemePosture
    posture_percentage: float = Field(
        description=(
            "DEPRECATED (#549 Phase 3) — scheduled for removal on 2026-05-14. "
            "Formula: (monitored + implemented) / (scoped - not_applicable) * 100. "
            "Migrate to `composite_score` + the four axis fields (implementation_coverage, "
            "maturity_score, evidence_coverage, evidence_quality)."
        ),
        json_schema_extra={"deprecated": True},
    )
    maturity_score: Optional[float] = Field(None, description="Weighted avg maturity (L0=0..L5=5)")
    # Multi-axis scoring (issue #549, Phase 1) — nullable for backward compat.
    implementation_coverage: Optional[float] = Field(
        None,
        description="IC axis: (monitored + implemented + 0.5·ready_for_review + 0.25·in_progress) / (scoped - not_applicable). 0.0–1.0.",
    )
    implementation_band: Optional[str] = Field(None, description="IC band: Strong | Moderate | Developing, or Not assessed when the axis is empty.")
    maturity_band: Optional[str] = Field(None, description="M band based on maturity_score: Strong (≥3.0) | Moderate (2.0–2.9) | Developing, or Not assessed when the axis is empty.")
    evidence_coverage: Optional[float] = Field(
        None,
        description="EC axis: controls_with_evidence / (scoped - not_applicable). 0.0–1.0.",
    )
    evidence_coverage_band: Optional[str] = Field(None, description="EC band: Strong | Moderate | Developing, or Not assessed when the axis is empty.")
    evidence_quality: Optional[float] = Field(
        None,
        description="EQ axis: weighted (sufficient/partial/insufficient) × (avg relevance / 100). 0.0–1.0.",
    )
    evidence_quality_band: Optional[str] = Field(None, description="EQ band: Strong | Moderate | Developing, or Not assessed when the axis is empty.")
    evidence_quality_warning: Optional[str] = Field(
        None,
        description="'low_ai_coverage' when more than 30% of evidence files are unassessed; null otherwise.",
    )
    composite_score: Optional[float] = Field(
        None,
        description="KPS composite: weighted (0.35·IC + 0.20·M/5 + 0.20·EC + 0.25·EQ). 0.0–1.0. Null while any axis is empty.",
    )
    composite_band: Optional[str] = Field(None, description="KPS band: Strong | Moderate | Developing, or Not assessed while any axis is empty.")


class CapabilityThemeListResponse(BaseModel):
    """Response for listing all capability themes with posture."""
    themes: List[CapabilityThemeResponse]


class CapabilityThemeControlItem(BaseModel):
    """A scoped control within a capability theme."""
    scf_id: str
    control_name: Optional[str] = None
    scf_domain: Optional[str] = None
    selected: bool = False
    implementation_status: Optional[str] = None
    maturity_level: Optional[str] = None
    relevance: str = "primary"


class CapabilityThemeControlsResponse(BaseModel):
    """Paginated list of controls for a capability theme."""
    theme_code: str
    theme_name: str
    controls: List[CapabilityThemeControlItem]
    total: int
    offset: int
    limit: int


class CapabilityThemeEvidencePosture(BaseModel):
    """Evidence assessment metrics for a single capability theme."""
    theme_code: str
    controls_with_evidence: int = Field(description="Controls in this theme with at least one evidence file")
    total_evidence_files: int = Field(description="Total evidence files linked to this theme's controls")
    sufficient_count: int = Field(description="Files assessed as sufficient")
    partial_count: int = Field(description="Files assessed as partial")
    insufficient_count: int = Field(description="Files assessed as insufficient")
    insufficient_sample_count: int = Field(
        default=0,
        description="Window assessments flagged insufficient_sample — coverage gap, not content quality (M1a)",
    )
    pending_count: int = Field(description="Files with pending/processing assessment")
    unassessed_count: int = Field(description="Files with no assessment")
    average_relevance_score: Optional[float] = Field(None, description="Avg relevance score across assessed files (0-100)")
    evidence_confidence: str = Field(
        description="Derived confidence level: strong, moderate, weak, none, or not_assessed when no file has a verdict"
    )
    accepted_files: int = Field(
        default=0,
        description="Files a person has accepted, on the file itself or through the item's current assessment window",
    )
    accepted_by_uploader: int = Field(
        default=0, description="Accepted files where the person who accepted them also uploaded them",
    )


class CapabilityThemeEvidencePostureResponse(BaseModel):
    """Evidence posture across all capability themes."""
    themes: List[CapabilityThemeEvidencePosture]


class CapabilityThemeScorecardItem(BaseModel):
    """Flat per-theme scorecard combining identity + all four axes + composite (issue #549, Phase 1)."""
    theme_code: str
    name: str
    icon: Optional[str] = None
    display_order: int = 0
    scoped_controls: int
    implementation_coverage: Optional[float] = None
    implementation_band: Optional[str] = None
    maturity_score: Optional[float] = None
    maturity_band: Optional[str] = None
    evidence_coverage: Optional[float] = None
    evidence_coverage_band: Optional[str] = None
    evidence_quality: Optional[float] = None
    evidence_quality_band: Optional[str] = None
    evidence_quality_warning: Optional[str] = None
    composite_score: Optional[float] = None
    composite_band: Optional[str] = None


class CapabilityThemeScorecardResponse(BaseModel):
    """Unified scorecard endpoint response — issue #549, Phase 1.

    Replaces the dual-call pattern of fetching `capability-themes` plus
    `evidence-posture` separately. Same data, one request.
    """
    themes: List[CapabilityThemeScorecardItem]


# =============================================================================
# Trust Portal Public Schemas
# =============================================================================

class TrustPortalThemeSummary(BaseModel):
    """Public projection of a capability theme — aggregated bands only, no raw data.

    The four `*_band` fields mirror the KSI multi-axis scoring already used in the
    authenticated scorecard endpoint. An axis with no data reads "Not assessed", and so
    does the composite while any axis is empty. They are optional so that legacy
    consumers still parse successfully.
    """
    name: str = Field(description="Theme display name, e.g. 'Identity & Access Management'")
    icon: Optional[str] = Field(None, description="UI icon identifier")
    display_order: int = Field(description="Sort order for display")
    posture_band: str = Field(description="Implementation only: Strong, Moderate, or Developing. Not an overall band; see composite_band")
    evidence_confidence: str = Field(description="Evidence confidence: strong, moderate, weak, or none")
    implementation_band: Optional[str] = Field(
        None,
        description="IC axis band (Strong/Moderate/Developing, or Not assessed) — implementation coverage of scoped controls.",
    )
    maturity_band: Optional[str] = Field(
        None,
        description="M axis band — weighted average maturity level across scoped controls.",
    )
    evidence_coverage_band: Optional[str] = Field(
        None,
        description="EC axis band — share of scoped controls that have evidence attached.",
    )
    evidence_quality_band: Optional[str] = Field(
        None,
        description="EQ axis band — AI-assessed quality of the attached evidence.",
    )
    composite_band: Optional[str] = Field(
        None,
        description="KPS composite band blending IC/M/EC/EQ, or Not assessed while any axis is empty. "
        "Band only — the raw "
        "composite_score float stays internal. Preferred driver for public headline visuals.",
    )


class TrustPortalFramework(BaseModel):
    """Public projection of a framework the organisation has selected."""
    name: str = Field(description="Framework display name, e.g. 'ISO 27001'")
    control_count: int = Field(description="Number of controls in scope for this framework")


class TrustPortalSubprocessor(BaseModel):
    """Public projection of a vendor listed as a subprocessor (#1321).

    Exactly these three fields, built explicitly from the three public columns
    (``name``, ``subprocessor_purpose``, ``subprocessor_location``), never from
    the vendor row. An empty purpose or location is null.
    """
    name: str = Field(description="Vendor name")
    purpose: Optional[str] = Field(None, description="What the subprocessor does for the organisation")
    location: Optional[str] = Field(None, description="Where the subprocessor processes the data")


class TrustPortalResponse(BaseModel):
    """Public trust portal response — safe for unauthenticated access."""
    organization_name: str
    organization_slug: str
    description: Optional[str] = Field(None, description="Org trust portal description")
    themes: List[TrustPortalThemeSummary]
    frameworks: List[TrustPortalFramework]
    last_updated: datetime = Field(description="Most recent scoped control update")
    generated_at: datetime = Field(description="Server timestamp when response was generated")
    show_axes: bool = Field(
        False,
        description="When true, consumers should render the four-axis (IC/M/EC/EQ) breakdown per theme.",
    )
    subprocessors: List[TrustPortalSubprocessor] = Field(
        default_factory=list,
        description="Vendors listed as subprocessors with a live status (active or approved), sorted by name.",
    )


# =============================================================================
# Evidence File Upload/Download Schemas (Issue #324)
# =============================================================================

class EvidenceWebhookPayload(BaseModel):
    """Advisory model for evidence-inbox webhook bodies (M2, #572).

    Parsing is advisory: the inbox falls through to the raw body when validation
    fails so that pre-M2 collectors remain compatible.
    """
    model_config = ConfigDict(extra="allow")

    collected_at: Optional[datetime] = None
    source: Optional[str] = None
    artifact_type: Optional[Union[str, List[str]]] = None
    collector_id: Optional[str] = None
    data: Optional[dict] = None


class EvidenceUploadUrlRequest(BaseModel):
    """Request for a pre-signed upload URL."""
    filename: str = Field(..., min_length=1, max_length=255, description="Original filename")
    content_type: str = Field(..., min_length=1, max_length=128, description="MIME content type")


class EvidenceUploadUrlResponse(BaseModel):
    """Response with pre-signed POST fields for browser upload."""
    url: str = Field(description="S3 endpoint URL to POST to")
    fields: Dict[str, str] = Field(description="Form fields to include in the POST")
    object_key: str = Field(description="S3 object key for the uploaded file")


class EvidenceDownloadUrlRequest(BaseModel):
    """Request for a pre-signed download URL."""
    file_key: str = Field(..., min_length=1, description="S3 object key")
    filename: Optional[str] = Field(None, max_length=255, description="Friendly filename for download")


class EvidenceDownloadUrlResponse(BaseModel):
    """Response with pre-signed GET URL for downloading."""
    url: str = Field(description="Pre-signed download URL")
    expires_in: int = Field(description="URL expiry in seconds")


class EvidenceTagRequest(BaseModel):
    """Request to tag an uploaded evidence object."""
    file_key: str = Field(..., min_length=1, description="S3 object key")
    evidence_id: Optional[str] = Field(None, description="Evidence tracking record ID")


class EvidenceTagResponse(BaseModel):
    """Response from tagging an evidence object."""
    tagged: bool = Field(description="Whether tagging succeeded")
    key: str = Field(description="S3 object key")
    tag_count: int = Field(description="Number of tags applied")


# =============================================================================
# Evidence File Record Schemas (Issue #325)
# =============================================================================

class EvidenceFileUploadUrlRequest(BaseModel):
    """Request to generate a pre-signed upload URL and create a pending file record."""
    filename: str = Field(..., min_length=1, max_length=255, description="Original filename")
    content_type: str = Field(..., min_length=1, max_length=100, description="MIME content type")
    file_size_bytes: int = Field(..., ge=1, le=50 * 1024 * 1024, description="File size in bytes (max 50MB)")


class EvidenceFileUploadUrlResponse(BaseModel):
    """Response with the pre-signed upload target and the key for confirmation.

    ``method`` is stated rather than inferred, and that is the whole point of
    it. The browser used to decide the verb by looking at whether ``fields``
    was empty — a stand-in for "this is Azure" that is only ever right by
    coincidence: a presigned POST with no extra form fields is a legal thing
    for an S3-compatible store to return, and it would have been uploaded with
    the wrong verb. The value is a closed vocabulary so that a preset which
    signs a ``PUT`` can be added without the client guessing again, and so that
    a client which does not recognise the value refuses rather than falls back.
    """
    method: Literal["POST", "PUT"] = Field(
        description=(
            "HTTP verb to upload with. POST means a presigned POST: send "
            "`fields` plus the file as multipart form data. PUT means the URL "
            "is self-contained: send the file as the raw request body."
        ),
    )
    provider: str = Field(
        description=(
            "Which storage provider signed this: one of the evidence storage "
            "presets (aws_s3, gcs, minio, s3_compatible), or azure_blob while "
            "that backend still exists. Informational — the verb is `method`, "
            "not something to re-derive from this."
        ),
    )
    url: str = Field(description="Endpoint URL to upload to")
    fields: Dict[str, str] = Field(description="Form fields to include in a POST; empty for PUT")
    s3_key: str = Field(description="S3 object key — pass this to confirm endpoint")
    expires_in: int = Field(description="URL expiry in seconds")
    upload_ticket: Optional[str] = Field(
        None,
        description=(
            "Opaque signed ticket binding this key to your organisation, evidence item "
            "and user. Pass it back verbatim to the confirm endpoint, which will refuse "
            "a key that does not arrive with a matching ticket. Null only when the "
            "deployment has no signing secret configured."
        ),
    )


class PreparerAssertionFields(BaseModel):
    """Facts only the preparer knows, asserted at upload (#786, #802).

    Shared verbatim by the confirm request and the file response so the two
    cannot drift — a field the API accepts but never gives back is a field the
    preparer has no way to check.

    Every field is optional and stays that way. `None` means **not asserted**,
    which is a true statement about most evidence in most tenants and must not
    be dressed up as a default: the columns exist to record that a person took
    responsibility for a claim, so a value nobody supplied is worse than no
    value at all. Callers rendering these must distinguish "not asserted" from
    an empty string.

    Cross-field validation lives on the request, not here — a response that
    refused to serialise historical data would turn a data problem into an
    outage on read.
    """
    effective_period_start: Optional[date] = Field(
        None,
        description=(
            "First day the evidence actually covers. Distinct from uploaded_at: "
            "a 2023 access review uploaded today covers 2023."
        ),
    )
    effective_period_end: Optional[date] = Field(
        None,
        description="Last day the evidence actually covers. Assert with the start or not at all.",
    )
    population_size: Optional[int] = Field(
        None,
        ge=0,
        description=(
            "How many items the artefact was drawn from — the denominator. "
            "Without it, a file count is not a coverage statement."
        ),
    )
    population_source: Optional[str] = Field(
        None,
        max_length=2000,
        description="Where the population came from, e.g. 'All joiners in Workday, 1 Jan – 31 Mar 2026'.",
    )
    sample_size: Optional[int] = Field(
        None,
        ge=0,
        description="How many items were actually examined — the numerator.",
    )
    sample_method: Optional[str] = Field(
        None,
        max_length=100,
        description="How the sample was selected, e.g. 'random', 'haphazard', 'judgemental', 'full population'.",
    )
    sample_basis: Optional[str] = Field(
        None,
        max_length=2000,
        description="Why that method and that size are adequate for this control.",
    )
    ipe_source_system: Optional[str] = Field(
        None,
        max_length=255,
        description="System the export was produced by, for Information Produced by the Entity.",
    )
    ipe_query_or_filter: Optional[str] = Field(
        None,
        max_length=4000,
        description="The exact query, report name or filter used, so the extract can be reproduced.",
    )
    ipe_extracted_by_user_id: Optional[UUID] = Field(
        None,
        description=(
            "Platform user who ran the export. Null when nobody was named, or when "
            "the person who ran it has no account here."
        ),
    )
    ipe_extracted_at: Optional[datetime] = Field(
        None,
        description="When the export was run — not when the file was uploaded.",
    )
    ipe_completeness_check: Optional[str] = Field(
        None,
        max_length=2000,
        description="How completeness and accuracy of the extract were established.",
    )


class EvidenceFileConfirmRequest(PreparerAssertionFields):
    """Request to confirm a successful upload and create the file record."""
    s3_key: str = Field(..., min_length=1, description="S3 object key returned by upload-url")
    sha256_hash: Optional[str] = Field(
        None,
        min_length=64,
        max_length=64,
        description=(
            "SHA-256 the client computed before upload. Recorded as the uploader's "
            "assertion, never as a verified fact — the server recomputes it from the "
            "stored object and reports the comparison in hash_verification_status."
        ),
    )
    upload_ticket: Optional[str] = Field(
        None,
        description="The upload_ticket returned by the upload-url endpoint. Required.",
    )

    # Both rules are model-level rather than field-level on purpose. A
    # `field_validator` does not run for a field the caller simply omitted, so
    # the half-asserted case these exist to catch — a start with no end — would
    # sail straight through one.

    @model_validator(mode="after")
    def period_is_whole_and_ordered(self):
        """A half-asserted period is not a window, and coverage cannot use one.

        Rejecting the half is kinder than storing it: a start with no end reads
        on the dashboard as an open-ended assertion nobody made, and an end with
        no start cannot be tested against an engagement window at all.
        """
        start, end = self.effective_period_start, self.effective_period_end
        if start is not None and end is None:
            raise ValueError(
                "effective_period_end is required when effective_period_start is asserted "
                "— a period needs both ends"
            )
        if end is not None and start is None:
            raise ValueError(
                "effective_period_start is required when effective_period_end is asserted "
                "— a period needs both ends"
            )
        if start is not None and end is not None and end < start:
            raise ValueError("effective_period_end cannot be before effective_period_start")
        return self

    @model_validator(mode="after")
    def sample_fits_its_population(self):
        """You cannot examine more items than exist to be examined."""
        if (
            self.sample_size is not None
            and self.population_size is not None
            and self.sample_size > self.population_size
        ):
            raise ValueError(
                f"sample_size ({self.sample_size}) cannot exceed "
                f"population_size ({self.population_size})"
            )
        return self


class EvidenceFileResponse(PreparerAssertionFields):
    """Complete evidence file record with download URL."""
    id: UUID
    organization_id: UUID
    evidence_id: str
    filename: str
    s3_key: str
    content_type: str
    file_size_bytes: int
    sha256_hash: Optional[str] = None
    classification: str
    scan_status: str = "pending"
    scan_details: Optional[dict] = None
    # Server-side integrity verification (#57). `sha256_hash` above is what the
    # uploader claimed; these are what the backend measured for itself.
    computed_sha256: Optional[str] = None
    hash_verification_status: str = "pending"
    hash_verified_at: Optional[datetime] = None
    hash_verification_details: Optional[dict] = None
    integrity_badge: Optional[str] = None
    uploaded_by_user_id: Optional[UUID] = None
    uploaded_at: datetime
    expires_at: Optional[datetime] = None
    is_deleted: bool
    download_url: Optional[str] = None
    uploaded_by: Optional[UserSimple] = None
    review_status: str = "not_reviewed"
    reviewed_by_user_id: Optional[UUID] = None
    reviewed_at: Optional[datetime] = None
    review_notes: Optional[str] = None
    reviewed_by: Optional[UserSimple] = None
    # Set when the platform wrote this file from a linked generated document
    # (services/evidence_document_snapshots). ``source_document_version`` is
    # the stored generation number; the app labels it as documents do.
    source_document_id: Optional[UUID] = None
    source_document_version_id: Optional[UUID] = None
    source_document_version: Optional[int] = None

    model_config = ConfigDict(from_attributes=True)


class EvidenceFileReviewRequest(BaseModel):
    """Request to review (approve/reject) an evidence file."""
    review_status: str = Field(..., description="One of: approved, rejected, needs_revision")
    review_notes: Optional[str] = Field(None, max_length=2000, description="Optional reviewer notes")


class EvidenceFileListResponse(BaseModel):
    """List of evidence files for an evidence item."""
    files: List[EvidenceFileResponse]
    total: int
    can_upload: bool = Field(
        False,
        description=(
            "Whether the caller may add a file to this item: an editor, or a "
            "viewer whose own evidence item it is."
        ),
    )


class EvidenceFileAwaitingReviewItem(BaseModel):
    """One evidence file no person has reviewed yet."""
    id: UUID
    evidence_id: str
    filename: str
    uploaded_at: datetime
    uploaded_by: Optional[UserSimple] = None

    model_config = ConfigDict(from_attributes=True)


class EvidenceFileAwaitingReviewResponse(BaseModel):
    """Evidence files awaiting review, newest first. ``total`` ignores paging."""
    files: List[EvidenceFileAwaitingReviewItem]
    total: int


# =============================================================================
# Webhook Endpoint Schemas (Issue #214 — Evidence Inbox)
# =============================================================================

class WebhookEndpointCreate(BaseModel):
    """Request to create a new webhook endpoint."""
    name: str = Field(..., min_length=1, max_length=200, description="Human label, e.g. 'Splunk SIEM'")
    description: Optional[str] = Field(None, max_length=2000, description="Optional description")
    allowed_evidence_ids: Optional[List[str]] = Field(None, description="Restrict to specific evidence IDs (null = allow any)")
    rate_limit_per_minute: Optional[int] = Field(None, ge=1, le=10000, description="Per-endpoint rate limit (null = use default)")

    model_config = ConfigDict(
        json_schema_extra={
            "example": {
                "name": "Jira Evidence Webhook",
                "description": "Receives evidence from Jira Service Management",
                "allowed_evidence_ids": ["IRO-04", "IRO-06"],
                "rate_limit_per_minute": 120
            }
        }
    )


class WebhookEndpointResponse(BaseModel):
    """Webhook endpoint details (secret never included)."""
    id: UUID
    organization_id: UUID
    name: str
    description: Optional[str] = None
    secret_prefix: str = Field(..., description="First 12 chars of secret for identification")
    is_active: bool
    allowed_evidence_ids: Optional[List[str]] = None
    created_by_user_id: Optional[UUID] = None
    last_delivery_at: Optional[datetime] = None
    delivery_count: int
    rate_limit_per_minute: Optional[int] = None
    created_at: datetime
    updated_at: datetime

    model_config = ConfigDict(from_attributes=True)


class WebhookEndpointCreatedResponse(WebhookEndpointResponse):
    """Returned once at creation — includes the plaintext secret for HMAC signing."""
    plaintext_secret: str = Field(..., description="Webhook signing secret (shown once, never retrievable)")
    warning: str = Field(
        default="Store this secret securely. It will not be shown again.",
        description="One-time warning"
    )


class WebhookDeliveryResponse(BaseModel):
    """Single webhook delivery log entry."""
    id: UUID
    webhook_endpoint_id: UUID
    organization_id: UUID
    evidence_id: str
    event_id: Optional[str] = None
    content_type: Optional[str] = None
    signature_valid: bool
    status: str
    error_message: Optional[str] = None
    evidence_file_id: Optional[UUID] = None
    ip_address: Optional[str] = None
    user_agent: Optional[str] = None
    created_at: datetime
    processed_at: Optional[datetime] = None

    model_config = ConfigDict(from_attributes=True)


class WebhookDeliveryListResponse(BaseModel):
    """Paginated list of webhook deliveries."""
    deliveries: List[WebhookDeliveryResponse]
    total: int


class WebhookIngestResponse(BaseModel):
    """Response from the evidence inbox ingest endpoint."""
    delivery_id: UUID
    status: str = Field(..., description="received, processed, rejected, or failed")
    message: str


# =============================================================================
# Evidence Validation Schemas (Issue #218 — Evidence Validation Engine)
# =============================================================================

class ValidationFindingSchema(BaseModel):
    """A single finding from a validation rule."""
    rule: str = Field(..., description="Rule name (e.g. catalog_exists, content_type_ok)")
    level: str = Field(..., description="Severity: valid, warning, partial, invalid")
    message: str
    detail: Optional[str] = None


class EvidenceValidationResultResponse(BaseModel):
    """Full validation result for one evidence file."""
    id: UUID
    evidence_file_id: UUID
    organization_id: UUID
    evidence_id: str
    status: str = Field(..., description="Overall: valid, warning, partial, invalid")
    completeness_score: Optional[float] = None
    findings: List[ValidationFindingSchema]
    validation_source: str
    validated_at: datetime

    model_config = ConfigDict(from_attributes=True)


class EvidenceValidationSummary(BaseModel):
    """Aggregate validation metrics for dashboard display."""
    total_files: int
    valid_count: int
    warning_count: int
    partial_count: int
    invalid_count: int
    pass_rate: float = Field(..., description="Fraction of files with status=valid (0.0–1.0)")


class EvidenceValidationListResponse(BaseModel):
    """Paginated list of validation results."""
    results: List[EvidenceValidationResultResponse]
    total: int


# =============================================================================
# Evidence Health Dashboard Schemas (Issue #220)
# =============================================================================

class EvidenceHealthItem(BaseModel):
    """Health status for a single evidence item."""
    evidence_id: str
    evidence_name: Optional[str] = None
    collecting_system: Optional[str] = None
    frequency: Optional[str] = None
    last_file_uploaded_at: Optional[datetime] = None
    days_since_upload: Optional[int] = None
    coverage_through: Optional[date] = Field(
        None,
        description=(
            "The latest date this evidence is claimed to cover: the newest "
            "preparer-asserted effective period end, falling back to the newest "
            "upload date where nothing was asserted. This — not the upload "
            "date — is what the traffic light is computed from."
        ),
    )
    days_since_coverage: Optional[int] = Field(
        None,
        description="Days since `coverage_through`. The staleness measure.",
    )
    staleness_basis: str = Field(
        "upload_date",
        description=(
            "`asserted_period` when at least one file carries an asserted "
            "effective period, `upload_date` when the upload proxy was used. "
            "A reader has to be able to tell a claim from a proxy."
        ),
    )
    staleness_threshold_days: Optional[int] = None
    status: str = Field(..., description="green, amber, red, or unknown")
    file_count: int = 0
    latest_validation_status: Optional[str] = None
    latest_assessment_status: Optional[str] = None
    latest_assessment_score: Optional[float] = None
    control_mappings: List[str] = Field(
        default_factory=list,
        description="SCF control IDs this evidence is mapped to (from catalog)",
    )


class EvidenceHealthSummaryStats(BaseModel):
    """Org-level summary statistics for evidence health."""
    total_tracked: int
    green_count: int
    amber_count: int
    red_count: int
    unknown_count: int
    green_pct: float = 0.0
    amber_pct: float = 0.0
    red_pct: float = 0.0


class EvidenceHealthResponse(BaseModel):
    """Complete evidence health dashboard response."""
    summary: EvidenceHealthSummaryStats
    items: List[EvidenceHealthItem]


class EvidenceHealthConfigSchema(BaseModel):
    """Per-org evidence staleness threshold configuration."""
    evidence_id: str
    staleness_warning_days: int = Field(30, ge=1)
    staleness_critical_days: int = Field(60, ge=1)

    model_config = ConfigDict(from_attributes=True)


# =============================================================================
# Evidence AI Assessment Schemas
# =============================================================================

class AssessmentFindingSchema(BaseModel):
    """Single finding from AI assessment."""
    category: str = Field(..., description="Finding category: relevance, completeness, quality, error")
    level: str = Field(..., description="Severity: sufficient, partial, insufficient, info")
    message: str = Field(..., description="Human-readable finding description")
    control_id: Optional[str] = Field(None, description="SCF control ID this finding relates to")
    suggestion: Optional[str] = Field(None, description="Suggested remediation action")
    # Declared so the truncation disclosure survives serialization. Pydantic
    # drops undeclared keys, so without these two the marker the task writes
    # into the findings JSONB would vanish on the way out and a client would
    # have no way to tell which finding is the disclosure.
    truncated: Optional[bool] = Field(
        None, description="Set on the truncation disclosure finding; absent on all others"
    )
    truncated_at_chars: Optional[int] = Field(
        None, description="Characters actually assessed, on the truncation disclosure finding"
    )


class AOFindingSchema(BaseModel):
    """The AI's advisory read of one SCF assessment objective.

    The four designations are deliberately not the CAP assessor vocabulary:
    this platform advises a preparer and must never read as though it has
    issued an assessor's determination.
    """
    ao_id: str = Field(..., description="SCF assessment objective identifier")
    suggested_designation: str = Field(
        ...,
        description=(
            "One of: appears_satisfied (the evidence shows this objective met), "
            "gap_identified (on topic but not shown, or shown only partly), "
            "not_applicable (cannot apply to this organisation or artifact), "
            "cannot_assess (this document was never going to demonstrate it). "
            "Advisory — a human reviewer confirms or overrides it."
        ),
    )
    rationale: str = Field("", description="What the evidence does or does not show")
    suggestion: str = Field("", description="Concrete next step; empty when there is nothing to add")
    # Present only on verdicts from the Jev engine, which returns a calibrated
    # confidence and a probability over the four designations instead of a
    # written rationale. Absent (None) on LLM verdicts.
    confidence: Optional[float] = Field(
        None, ge=0, le=1, description="Jev engine only: how sure the model was of this designation",
    )
    probabilities: Optional[Dict[str, float]] = Field(
        None, description="Jev engine only: probability of each designation",
    )


# ---------------------------------------------------------------------------
# Evidence assessment engine (LLM / Jev shadow / Jev)
# ---------------------------------------------------------------------------

AssessmentEngine = Literal["llm", "jev_shadow", "jev"]


class ShadowStatsSchema(BaseModel):
    """Running totals of the Jev shadow comparison for one organisation.

    Every rate is 0..1 or None while nothing has been compared — None is "no
    data", never "0% agreement".
    """
    compared_verdicts: int = 0
    failed_verdicts: int = 0
    objectives_compared: int = 0
    objectives_agreed: int = 0
    agreement_rate: Optional[float] = None
    confident_objectives: int = 0
    confident_agreed: int = 0
    confident_agreement_rate: Optional[float] = None
    status_agreement_rate: Optional[float] = None
    mean_latency_ms: Optional[float] = None
    total_cost_cents: Optional[float] = None
    last_compared_at: Optional[UtcDateTime] = None


class AssessmentEngineStatusResponse(BaseModel):
    engine: AssessmentEngine
    typesafe_key_configured: bool
    jev_model_id: str
    confidence_cutoff: float
    shadow_stats: ShadowStatsSchema


class ShadowAOFindingSchema(BaseModel):
    ao_id: str
    suggested_designation: str
    confidence: Optional[float] = None
    probabilities: Dict[str, float] = Field(default_factory=dict)


class ShadowDisagreementSchema(BaseModel):
    ao_id: str
    llm: Optional[str] = None
    jev: Optional[str] = None
    confidence: Optional[float] = None


class ShadowComparisonSchema(BaseModel):
    compared: int = 0
    agreed: int = 0
    agreement_rate: Optional[float] = None
    confident_total: int = 0
    confident_agreed: int = 0
    confident_agreement_rate: Optional[float] = None
    llm_status: Optional[str] = None
    jev_status: Optional[str] = None
    status_agrees: Optional[bool] = None
    disagreements: List[ShadowDisagreementSchema] = Field(default_factory=list)


class ShadowVerdictResponse(BaseModel):
    """Jev's verdict on one file, stored beside the LLM verdict it shadows.

    ``status`` and the findings are empty when ``error`` is set: a shadow that
    failed is still a row, because the failure rate is part of what shadow
    mode measures.
    """
    id: UUID
    evidence_file_id: UUID
    assessment_id: UUID
    version_id: Optional[UUID] = None
    engine: str
    model_id: Optional[str] = None
    question_set_version: Optional[str] = None
    status: Optional[str] = None
    relevance_score: Optional[float] = None
    ao_findings: List[ShadowAOFindingSchema] = Field(default_factory=list)
    gap_count: int = 0
    cannot_assess_count: int = 0
    low_confidence_count: int = 0
    confidence_cutoff: Optional[float] = None
    comparison: Optional[ShadowComparisonSchema] = None
    state_truncated: bool = False
    input_token_count: Optional[int] = None
    output_token_count: Optional[int] = None
    cost_cents: Optional[float] = None
    processing_time_ms: Optional[int] = None
    error: Optional[str] = None
    created_at: UtcDateTime

    @classmethod
    def from_row(cls, row) -> "ShadowVerdictResponse":
        created = row.created_at
        # The column is naive UTC (as every timestamp in this schema is); the
        # client parses a bare ISO string as local time, so say UTC explicitly.
        if created is not None and created.tzinfo is None:
            created = created.replace(tzinfo=timezone.utc)
        return cls(
            id=row.id,
            evidence_file_id=row.evidence_file_id,
            assessment_id=row.assessment_id,
            version_id=row.version_id,
            engine=row.engine,
            model_id=row.model_id,
            question_set_version=row.question_set_version,
            status=row.status,
            relevance_score=float(row.relevance_score) if row.relevance_score is not None else None,
            ao_findings=[ShadowAOFindingSchema(**f) for f in (row.ao_findings or []) if isinstance(f, dict)],
            gap_count=row.gap_count or 0,
            cannot_assess_count=row.cannot_assess_count or 0,
            low_confidence_count=row.low_confidence_count or 0,
            confidence_cutoff=float(row.confidence_cutoff) if row.confidence_cutoff is not None else None,
            comparison=ShadowComparisonSchema(**row.comparison) if isinstance(row.comparison, dict) else None,
            state_truncated=bool(row.state_truncated),
            input_token_count=row.input_token_count,
            output_token_count=row.output_token_count,
            cost_cents=float(row.cost_cents) if row.cost_cents is not None else None,
            processing_time_ms=row.processing_time_ms,
            error=row.error,
            created_at=created,
        )


class EvidenceAssessmentResponse(BaseModel):
    """Full AI assessment result for one evidence file."""
    id: UUID
    evidence_file_id: UUID
    organization_id: UUID
    evidence_id: str
    status: str = Field(
        ...,
        description=(
            "Assessment status: pending, processing, sufficient, partial, "
            "insufficient, unassessable, error. 'unassessable' means the file's "
            "text could not be extracted (image, spreadsheet, archive, damaged "
            "file) — it is not a judgement on the evidence and does not count "
            "toward the evidence quality score."
        ),
    )
    relevance_score: Optional[float] = Field(None, description="0.00-100.00 relevance to mapped controls")
    findings: List[AssessmentFindingSchema]
    summary: Optional[str] = Field(None, description="Human-readable assessment summary")

    # AO-grounded result (#881). `status` above is DERIVED from these
    # designations, not quoted from the model, so a file whose objectives all
    # show gaps cannot be recorded sufficient because the model felt positive.
    ao_findings: List[AOFindingSchema] = Field(
        default_factory=list,
        description="One entry per SCF assessment objective of the mapped controls",
    )
    gap_count: int = Field(0, description="Objectives designated gap_identified")
    cannot_assess_count: int = Field(
        0, description="Objectives this artifact could not demonstrate either way"
    )

    # Evidence currency, read out of the document by the model.
    evidence_effective_date: Optional[date] = Field(
        None,
        description=(
            "Date the evidence CONTENT is effective — approval date, report "
            "period end, capture date. Null when the document does not state "
            "one the model could rely on; it never guesses. This does not set "
            "the file's asserted effective period, which stays human-asserted."
        ),
    )
    effective_date_source: Optional[str] = Field(
        None, description="Where in the document the effective date was found"
    )
    age_exceeds_12_months: Optional[bool] = Field(
        None,
        description=(
            "Server-computed from evidence_effective_date. Null — not false — "
            "when there is no date to measure."
        ),
    )
    unassessable_reason: Optional[str] = Field(
        None, description="Why the file could not be assessed; null for every other status"
    )

    # Version pointer and review state (denormalized from the current version)
    version_number: int = Field(0, description="How many verdicts this file has received; 0 = never assessed")
    current_version_id: Optional[UUID] = Field(
        None, description="The frozen version row this result was copied from"
    )
    review_decision: Optional[str] = Field(
        None,
        description=(
            "confirmed or overridden once a human has reviewed this verdict; "
            "null means it is still awaiting review."
        ),
    )
    reviewed_by_user_id: Optional[UUID] = None
    reviewed_at: Optional[datetime] = None

    # Audit metadata
    model_id: Optional[str] = None
    prompt_hash: Optional[str] = None
    prompt_version: Optional[str] = Field(
        None, description="Release of the prompt template that produced this verdict"
    )
    control_context_hash: Optional[str] = None
    framework_version: Optional[str] = None
    input_token_count: Optional[int] = None
    output_token_count: Optional[int] = None
    cost_cents: Optional[float] = None
    processing_time_ms: Optional[int] = None

    assessment_source: str
    requested_by_user_id: Optional[UUID] = None
    assessed_at: Optional[datetime] = None
    created_at: datetime

    # Read straight off the column (#881 WS2). It used to be inferred from a
    # marker inside the findings JSONB, because there was nowhere else to put it.
    truncated: bool = Field(
        False,
        description=(
            "True when only the head of the document was assessed — the rest "
            "was cut to fit the model's context budget."
        ),
    )
    truncated_at_chars: Optional[int] = Field(
        None,
        description=(
            "Characters actually assessed when `truncated` is true; null "
            "otherwise. Use this rather than assuming the extractor's limit — "
            "it is a backend constant that can change."
        ),
    )
    cached: bool = Field(
        False,
        description=(
            "True when this result was reused rather than freshly computed: "
            "the file, its control context and the prompt version were all "
            "unchanged, so no model call was made."
        ),
    )

    model_config = ConfigDict(from_attributes=True)

    @classmethod
    def from_assessment(cls, assessment, cached: bool = False) -> "EvidenceAssessmentResponse":
        """Build the response from an EvidenceAssessment ORM row.

        `truncated` is a plain column read now. The character count still has
        to be lifted from the raw findings JSONB: it has no column, and
        AssessmentFindingSchema would have dropped it during validation if it
        were not declared there too.
        """
        from tasks_assessment import assessment_truncated_chars

        findings = getattr(assessment, "findings", None)
        response = cls.model_validate(assessment)
        response.truncated_at_chars = assessment_truncated_chars(findings)
        response.cached = cached
        return response


class EvidenceAssessmentRequest(BaseModel):
    """Request to trigger AI assessment of an evidence file."""
    assessment_source: str = Field("on_demand", description="Trigger source: on_demand, auto, bulk")
    force: bool = Field(
        False,
        description=(
            "Re-assess even when a valid cached verdict exists. Without this, "
            "a file whose content, control context and prompt version are all "
            "unchanged returns the stored result with HTTP 200 and no model call."
        ),
    )


class EvidenceAssessmentBulkRequest(BaseModel):
    """Request to trigger bulk AI assessment."""
    evidence_id: Optional[str] = Field(None, description="Assess all files for this evidence ID")
    file_ids: Optional[List[UUID]] = Field(None, description="Specific file IDs to assess")
    assess_unassessed: bool = Field(False, description="Assess all files that have no existing assessment")


class EvidenceAssessmentSummary(BaseModel):
    """Aggregate AI assessment metrics for dashboard."""
    total_assessed: int
    sufficient_count: int
    partial_count: int
    insufficient_count: int
    # Files the pipeline could not read at all. Without this bucket the five
    # others do not add up to total_assessed, and the difference — which is a
    # real and actionable population — reads as an arithmetic bug.
    unassessable_count: int = 0
    pending_count: int
    error_count: int
    unassessed_count: int = 0
    # Terminal verdicts nobody has confirmed or overridden yet. This is the
    # size of the review queue, and it is the number that says how much of the
    # quality axis is currently resting on unreviewed AI output.
    awaiting_review_count: int = 0
    average_relevance_score: Optional[float] = None
    total_cost_cents: Optional[float] = None


# ---------------------------------------------------------------------------
# Human confirmation of an AI assessment (#881 WS3)
# ---------------------------------------------------------------------------

#: What a human may designate an objective as. Identical to the vocabulary the
#: model is given: a reviewer disagreeing with the AI has to be able to say the
#: things the AI could have said, and nothing else — a wider human vocabulary
#: would make the two designations incomparable in the same column.
HUMAN_AO_DESIGNATIONS = ("appears_satisfied", "gap_identified", "not_applicable", "cannot_assess")
_HUMAN_AO_DESIGNATIONS_PATTERN = "|".join(HUMAN_AO_DESIGNATIONS)


class AOOverrideRequestItem(BaseModel):
    """One objective a reviewer is answering differently from the AI."""
    ao_id: str = Field(..., min_length=1, description="Objective being overridden; must be one the AI answered")
    human_designation: str = Field(
        ...,
        pattern=f"^({_HUMAN_AO_DESIGNATIONS_PATTERN})$",
        description=f"Reviewer's designation. One of: {', '.join(HUMAN_AO_DESIGNATIONS)}",
    )
    note: str = Field("", description="Why, for this objective specifically. Optional.")


class AOOverrideSchema(BaseModel):
    """A recorded disagreement: what the AI said, and what the human said instead."""
    ao_id: str
    ai_designation: Optional[str] = Field(
        None, description="Snapshotted by the server from the frozen version, never sent by the client"
    )
    human_designation: str
    note: str = ""


class EvidenceAssessmentReviewRequest(BaseModel):
    """Confirm or override an AI verdict.

    Confirming is a bare assertion that the AI was right, so it needs nothing
    else. Overriding replaces part of a compliance record with a human
    judgement, so it needs both a reason and the specific objectives being
    changed — an override with no stated disagreement is an unexplained edit,
    and this is exactly the record an auditor reads to find out why a verdict
    changed.
    """
    decision: str = Field(
        ...,
        pattern="^(confirmed|overridden)$",
        description="confirmed = the AI verdict stands; overridden = a human is changing it",
    )
    reason: Optional[str] = Field(
        None, description="Required when overriding. Free text; recorded on the frozen version."
    )
    ao_overrides: Optional[List[AOOverrideRequestItem]] = Field(
        None,
        description=(
            "Objectives being re-designated. Required (at least one) when overriding, "
            "forbidden when confirming. Objectives not listed keep the AI's designation."
        ),
    )

    @model_validator(mode="after")
    def _check_override_completeness(self):
        if self.decision == "overridden":
            if self.reason is None or not self.reason.strip():
                raise ValueError(
                    "reason is required when overriding an AI assessment — an "
                    "unexplained override is not a reviewable record"
                )
            if not self.ao_overrides:
                raise ValueError(
                    "ao_overrides must name at least one objective when overriding; "
                    "to accept the verdict as it stands, confirm it instead"
                )
        elif self.ao_overrides:
            raise ValueError(
                "ao_overrides cannot accompany a confirmation — confirming means "
                "the AI's designations stand unchanged"
            )
        return self


class EvidenceAssessmentVersionResponse(BaseModel):
    """One frozen verdict from a file's assessment history.

    Everything here is as it was when the verdict was reached. The review block
    is the only part written after the fact, and only once.
    """
    id: UUID
    version_number: int
    schema_version: int = Field(
        2, description="1 = pre-objective backfill (file-level findings only), 2 = AO-grounded"
    )

    status: str
    relevance_score: Optional[float] = None
    summary: Optional[str] = None
    findings: List[AssessmentFindingSchema] = Field(default_factory=list)
    ao_findings: List[AOFindingSchema] = Field(default_factory=list)
    gap_count: int = 0
    cannot_assess_count: int = 0

    evidence_effective_date: Optional[date] = None
    effective_date_source: Optional[str] = None
    age_exceeds_12_months: Optional[bool] = None
    truncated: bool = False
    unassessable_reason: Optional[str] = None

    model_id: Optional[str] = None
    prompt_version: Optional[str] = None
    assessed_at: Optional[datetime] = None
    created_at: datetime

    review_decision: Optional[str] = None
    review_reason: Optional[str] = None
    reviewed_by_user_id: Optional[UUID] = None
    reviewed_at: Optional[datetime] = None
    ao_overrides: Optional[List[AOOverrideSchema]] = None

    model_config = ConfigDict(from_attributes=True)


class AssessmentReviewQueueItem(BaseModel):
    """One AI verdict waiting for (or already carrying) a human decision.

    ``kind`` says which assessment layer the entry comes from. A ``file``
    entry carries ``file_id`` and the file columns; a ``window`` entry
    carries ``window_assessment_id`` and the window columns. The shared
    columns (status, counts, version, decision) mean the same on both.
    """
    kind: str = Field("file", description="file or window")
    file_id: Optional[UUID] = None
    evidence_id: str
    filename: Optional[str] = None
    uploaded_at: Optional[datetime] = None
    uploaded_by_user_id: Optional[UUID] = None

    window_assessment_id: Optional[UUID] = None
    window_start: Optional[datetime] = None
    window_end: Optional[datetime] = None
    frequency_used: Optional[str] = None
    file_count: Optional[int] = None

    status: str
    relevance_score: Optional[float] = None
    gap_count: int = 0
    cannot_assess_count: int = 0
    version_number: int = 0
    assessed_at: Optional[datetime] = None

    review_decision: Optional[str] = None
    reviewed_at: Optional[datetime] = None


class AssessmentReviewQueueResponse(BaseModel):
    """A page of the confirmation queue, worst first.

    ``total`` counts the whole filtered set, not the page, so the UI can say
    how much work is left rather than how much of it fitted on screen.
    """
    items: List[AssessmentReviewQueueItem]
    total: int
    limit: int
    offset: int


# ---------------------------------------------------------------------------
# Windowed Evidence Assessment (M1a)
# ---------------------------------------------------------------------------


class EvidenceWindowAssessmentResponse(BaseModel):
    """Full windowed assessment result for an evidence object over a time window."""
    id: UUID
    organization_id: UUID
    evidence_id: str

    window_start: datetime
    window_end: datetime
    frequency_used: str

    file_ids: List[str] = Field(default_factory=list)
    source_coverage: Dict[str, int] = Field(default_factory=dict)
    artifact_type_coverage: Dict[str, Any] = Field(default_factory=dict)
    expected_artifact_types: List[Dict[str, Any]] = Field(default_factory=list)

    status: str = Field(..., description="pending, processing, sufficient, partial, insufficient, insufficient_sample, unassessable, error")
    relevance_score: Optional[float] = None
    findings: List[Dict[str, Any]] = Field(default_factory=list)
    summary: Optional[str] = None

    # Window verdict v2 (parity with the per-file assessment). All optional
    # or defaulted so responses built from older rows still validate.
    schema_version: Optional[int] = Field(
        None, description="1 = pre-objective window verdict, 2 = per-objective ao_findings"
    )
    ao_findings: List[Dict[str, Any]] = Field(
        default_factory=list,
        description="One advisory entry per assessment objective, each naming the file ids it relied on",
    )
    gap_count: Optional[int] = None
    cannot_assess_count: Optional[int] = None
    unassessable_reason: Optional[str] = None
    file_effective_dates: List[Dict[str, Any]] = Field(
        default_factory=list,
        description="Model-extracted effective date per file that states one; never the preparer's asserted period",
    )
    file_membership: Dict[str, Any] = Field(
        default_factory=dict,
        description="Per file id: the rule that put it in the window and how its content was used",
    )

    model_id: Optional[str] = None
    prompt_hash: Optional[str] = None
    prompt_version: Optional[str] = Field(
        None, description="Release of the window prompt template that produced this verdict"
    )
    control_context_hash: Optional[str] = None
    framework_version: Optional[str] = None
    window_hash: Optional[str] = None
    input_token_count: Optional[int] = None
    output_token_count: Optional[int] = None
    cost_cents: Optional[float] = None
    processing_time_ms: Optional[int] = None

    assessment_source: str
    requested_by_user_id: Optional[UUID] = None
    assessed_at: Optional[datetime] = None
    created_at: datetime

    # Per-window review workflow (M4 PR 1, #574). All fields Optional with
    # default None to preserve backward compatibility with M1a serialization
    # — pre-M4 code paths constructing this response without supplying review
    # fields continue to work unchanged.
    review_status: Optional[str] = None
    reviewed_by_user_id: Optional[UUID] = None
    reviewed_at: Optional[datetime] = None
    review_notes: Optional[str] = None

    # Verdict confirmation (parity with the per-file assessment). NULL
    # review_decision means awaiting a human decision on the AI's reading;
    # independent of review_status, which is the acceptance verb above.
    current_version_id: Optional[UUID] = None
    version_number: Optional[int] = Field(None, description="0 = never assessed")
    review_decision: Optional[str] = Field(None, description="confirmed or overridden; null = awaiting")
    review_reason: Optional[str] = None
    verdict_reviewed_by_user_id: Optional[UUID] = None
    verdict_reviewed_at: Optional[datetime] = None

    model_config = ConfigDict(from_attributes=True)


class EvidenceWindowAssessmentVersionResponse(BaseModel):
    """One frozen verdict from a window's assessment history.

    Everything here is as it was when the verdict was reached. The review
    block is the only part written after the fact, and only once.
    """
    id: UUID
    window_assessment_id: UUID
    version_number: int
    schema_version: int = Field(
        2, description="1 = pre-objective window verdict, 2 = per-objective ao_findings with file attribution"
    )

    window_start: datetime
    window_end: datetime
    frequency_used: str
    file_ids: List[str] = Field(default_factory=list)
    file_membership: Dict[str, Any] = Field(default_factory=dict)

    status: str
    relevance_score: Optional[float] = None
    summary: Optional[str] = None
    findings: List[Dict[str, Any]] = Field(default_factory=list)
    ao_findings: List[Dict[str, Any]] = Field(default_factory=list)
    gap_count: int = 0
    cannot_assess_count: int = 0
    file_effective_dates: List[Dict[str, Any]] = Field(default_factory=list)
    unassessable_reason: Optional[str] = None

    model_id: Optional[str] = None
    prompt_version: Optional[str] = None
    assessment_source: Optional[str] = None
    assessed_at: Optional[datetime] = None
    created_at: datetime

    review_decision: Optional[str] = None
    review_reason: Optional[str] = None
    reviewed_by_user_id: Optional[UUID] = None
    reviewed_at: Optional[datetime] = None
    ao_overrides: Optional[List[AOOverrideSchema]] = None

    model_config = ConfigDict(from_attributes=True)


class EvidenceWindowAssessmentRequest(BaseModel):
    """Request to trigger a windowed evidence assessment."""
    assessment_source: str = Field(
        "on_demand",
        description=(
            "Trigger source: on_demand, auto, bulk. Rows the platform creates itself "
            "also carry ingest (upload or webhook) and review_revision."
        ),
    )


class EvidenceWindowAssessmentBulkRequest(BaseModel):
    """Request to trigger bulk windowed assessments."""
    evidence_ids: List[str] = Field(..., min_length=1, max_length=25)


class EvidenceWindowAssessmentSummary(BaseModel):
    """Aggregate windowed-assessment metrics for dashboard."""
    total_windows_assessed: int
    sufficient_count: int
    partial_count: int
    insufficient_count: int
    insufficient_sample_count: int
    unassessable_count: int = 0
    pending_count: int
    error_count: int
    average_relevance_score: Optional[float] = None
    total_cost_cents: Optional[float] = None


# ---------------------------------------------------------------------------
# Per-window review request (M4 PR 2, #574 — ISC-11)
# ---------------------------------------------------------------------------


class WindowAssessmentReviewRequest(BaseModel):
    """Request body for ``PUT .../window-assessments/{id}/review``.

    Valid ``review_status`` values: ``approved``, ``rejected``,
    ``needs_revision``, ``not_reviewed`` (revoke). Endpoint validates the
    value at request time and returns 422 on invalid input.
    """
    review_status: str = Field(
        ...,
        description="approved, rejected, needs_revision, or not_reviewed (revoke)",
    )
    review_notes: Optional[str] = Field(None, max_length=2000)


# ---------------------------------------------------------------------------
# Frequency Health response (M4 PR 2, #574 — ISC-18)
# ---------------------------------------------------------------------------


class FrequencyHealthItem(BaseModel):
    """Per-evidence_id cadence observation. Mirrors
    :class:`services.frequency_health_service.FrequencyObservation`
    field-for-field."""
    evidence_id: str
    declared_frequency: Optional[str] = None
    suggested_frequency: Optional[str] = None
    observed_cadence_days: Optional[float] = None
    confidence: str
    file_count: int
    misaligned: bool
    reason: str

    model_config = ConfigDict(from_attributes=True)


class FrequencyHealthResponse(BaseModel):
    """Aggregate frequency-health report for an organization (ISC-18).

    ``items`` contains only misaligned rows per ISC-19; low-confidence
    non-misaligned entries are summed in ``low_confidence_count`` for
    awareness.
    """
    organization_id: UUID
    computed_at: datetime
    evaluation_window_days: int
    total_evidence_ids_evaluated: int
    misaligned_count: int
    low_confidence_count: int
    items: List[FrequencyHealthItem] = Field(default_factory=list)

    model_config = ConfigDict(from_attributes=True)


# =============================================================================
# Audit Engagement Schemas (Issue #370 — Phase D)
# =============================================================================

class AuditEngagementCreate(BaseModel):
    name: str
    frameworks: list[str]
    start_date: Optional[date] = None
    end_date: Optional[date] = None


class AuditEngagementUpdate(BaseModel):
    name: Optional[str] = None
    frameworks: Optional[list[str]] = None
    # The values of models.AuditEngagementStatus. Leave it out to keep the status;
    # null is refused, because the column cannot hold it.
    status: Literal["draft", "active", "under_review", "closed"] = None
    start_date: Optional[date] = None
    end_date: Optional[date] = None


class AuditEngagementResponse(BaseModel):
    id: UUID
    organization_id: UUID
    name: str
    frameworks: list[str]
    status: str
    start_date: Optional[date]
    end_date: Optional[date]
    created_by_user_id: Optional[UUID]
    created_at: datetime
    updated_at: datetime
    scope_count: Optional[int] = None

    model_config = ConfigDict(from_attributes=True)


class EngagementScopeItem(BaseModel):
    id: UUID
    scoped_control_id: Optional[UUID] = None  # NULL when the control is not tracked by the org
    scf_id: Optional[str] = None
    control_name: Optional[str] = None
    scope_status: str = "in_scope"  # in_scope | excluded | not_tracked (see ScopeStatus)
    out_of_scope_justification: Optional[str] = None  # populated for excluded controls
    source_frameworks: list[str] = []  # engagement frameworks that pulled this control in
    obligation_basis: Optional[str] = None  # mcr | dsr, frozen at materialisation (PIG R2)
    added_at: datetime

    model_config = ConfigDict(from_attributes=True)


# --- Framework-native presentation (Increment 2) ---------------------------

class PresentationEvidenceItem(BaseModel):
    id: Optional[UUID] = None
    evidence_id: Optional[str] = None
    filename: Optional[str] = None
    uploaded_at: Optional[datetime] = None
    review_status: Optional[str] = None
    in_window: bool = False
    in_window_basis: str = "upload_date"
    """What the in/out ruling was based on.

    ``asserted_period`` — the preparer asserted an effective period and it
    overlaps the engagement window. ``upload_date`` — nothing was asserted, so
    the upload date stood in for the coverage period, which is a proxy and not
    a claim anybody made. An auditor relying on the flag needs to know which.
    """
    effective_period_start: Optional[date] = None
    effective_period_end: Optional[date] = None


class PresentationEvidenceObject(BaseModel):
    """A catalog evidence object mapped to a control, with its artifacts."""
    evidence_id: str
    artifact_title: Optional[str] = None
    area_of_focus: Optional[str] = None
    artifacts: list[PresentationEvidenceItem] = []
    in_window_count: int = 0


class PresentationControl(BaseModel):
    scf_id: str
    control_name: Optional[str] = None
    scope_status: str = "in_scope"
    out_of_scope_justification: Optional[str] = None
    source_frameworks: list[str] = []
    scoped_control_id: Optional[UUID] = None
    # Live fields (from the org's current ScopedControl; absent for not_tracked controls)
    implementation_status: Optional[str] = None
    maturity_level: Optional[str] = None
    owner: Optional[str] = None
    evidence: list[PresentationEvidenceItem] = []
    evidence_in_window_count: int = 0
    # The same artifacts grouped under the evidence objects the catalog maps to
    # this control; objects with no artifact yet are listed too.
    evidence_objects: list[PresentationEvidenceObject] = []
    queries: list = []  # increment 4 placeholder


class PresentationClause(BaseModel):
    clause_id: str
    controls: list[PresentationControl] = []


class FrameworkPresentation(BaseModel):
    framework: str
    start_date: Optional[date] = None
    end_date: Optional[date] = None
    clauses: list[PresentationClause] = []


# --- Engagement auditor grants (Increment 3) -------------------------------

class EngagementAuditorCreate(BaseModel):
    # Exactly one of: `auditor_id`, an entry on the organisation's external
    # auditor list (the dropdown); or `user_id`, an existing user (internal
    # auditors, and API callers that predate the auditor list).
    user_id: Optional[UUID] = None
    auditor_id: Optional[UUID] = None
    # 'external' = an outside auditor; 'internal' = an org member acting as the
    # auditor (must already be a member of the organisation).
    kind: Literal['external', 'internal'] = 'external'

    @model_validator(mode='after')
    def _one_target(self):
        if (self.user_id is None) == (self.auditor_id is None):
            raise ValueError('Provide exactly one of user_id or auditor_id')
        if self.auditor_id is not None and self.kind != 'external':
            raise ValueError('auditor_id is for external auditors only')
        return self


# --- External auditor list (organisation roster) ----------------------------

class OrgAuditorCreate(BaseModel):
    """Invite an external auditor. Not limited to the organisation's domain."""
    email: str = Field(..., min_length=5, max_length=255)
    display_name: Optional[str] = Field(None, max_length=255)
    firm: Optional[str] = Field(None, max_length=255)
    message: Optional[str] = Field(None, max_length=1000)


class OrgAuditorResponse(BaseModel):
    id: UUID
    organization_id: UUID
    user_id: UUID
    email: str
    display_name: Optional[str] = None
    firm: Optional[str] = None
    status: Literal['invited', 'active', 'disabled']
    active_engagements: int = 0
    created_at: Optional[datetime] = None
    accepted_at: Optional[datetime] = None
    disabled_at: Optional[datetime] = None


class OrgAuditorInviteResponse(OrgAuditorResponse):
    #: One-time password for a newly created bundled-Keycloak account. Returned
    #: here once and never stored.
    idp_temporary_password: Optional[str] = None
    #: How this auditor signs in, so the admin screen can say what happened:
    #: ``temporary_password`` (bundled Keycloak account created),
    #: ``link_emailed`` (a sign-in link was emailed to them),
    #: ``link_shown`` (no email went out; pass ``sign_in_link`` on yourself),
    #: ``existing_account`` (they already have a sign-in on this platform).
    #: ``link_not_sent`` (no email went out and the link cannot be shown here,
    #: because the auditor also serves another organisation).
    sign_in: Optional[Literal[
        'temporary_password', 'link_emailed', 'link_shown', 'link_not_sent', 'existing_account',
    ]] = None
    #: The one-time sign-in link. Present only when no email could be sent.
    #: Returned here once and never stored.
    sign_in_link: Optional[str] = None


class OrgAuditorSignInLinkResponse(BaseModel):
    """Result of an admin sending an auditor a fresh sign-in link."""
    emailed: bool
    #: Present only when no email could be sent. Shown once, never stored.
    sign_in_link: Optional[str] = None
    #: When the link stops working.
    expires_at: datetime


class OrgAuditorUpdate(BaseModel):
    #: Disabling revokes every engagement grant the auditor holds here.
    #: To bring a disabled auditor back, invite them again.
    status: Literal['disabled']


class EngagementAuditorResponse(BaseModel):
    id: UUID
    engagement_id: UUID
    user_id: UUID
    email: Optional[str] = None
    kind: str = 'external'
    status: str
    invited_at: Optional[datetime] = None
    accepted_at: Optional[datetime] = None
    revoked_at: Optional[datetime] = None

    model_config = ConfigDict(from_attributes=True)


# --- Structured auditor queries (Increment 4) ------------------------------

class EngagementQueryCreate(BaseModel):
    # A query is about exactly one thing: a control (scf_id) or an evidence
    # object (evidence_id, an ERL id with a review card in this engagement).
    scf_id: Optional[str] = None
    evidence_id: Optional[str] = None
    title: str
    body: str

    @model_validator(mode='after')
    def _exactly_one_target(self):
        if (self.scf_id is None) == (self.evidence_id is None):
            raise ValueError("Provide exactly one of scf_id or evidence_id.")
        return self


class EngagementQueryResponseCreate(BaseModel):
    content: str


class EngagementQueryStatusUpdate(BaseModel):
    status: str  # open | answered | closed (validated against the lifecycle)


class QueryResponseItem(BaseModel):
    id: UUID
    user_id: Optional[UUID] = None
    name: Optional[str] = None   # display name; never an email
    email: Optional[str] = None  # null for an external auditor
    content: str
    created_at: datetime

    model_config = ConfigDict(from_attributes=True)


class EngagementQueryItem(BaseModel):
    id: UUID
    engagement_id: UUID
    scf_id: Optional[str] = None
    evidence_id: Optional[str] = None
    raised_by_user_id: Optional[UUID] = None
    raised_by_name: Optional[str] = None   # display name; never an email
    raised_by_email: Optional[str] = None  # null for an external auditor
    title: str
    body: str
    status: str
    created_at: datetime
    updated_at: Optional[datetime] = None
    closed_at: Optional[datetime] = None
    response_count: int = 0
    responses: Optional[list[QueryResponseItem]] = None  # populated on the single-query view

    model_config = ConfigDict(from_attributes=True)


# =============================================================================
# Control Assessment Composite (M3, #575)
#
# Schemas defined in PR 1 but NOT yet wired to API endpoints. PR 2 will add
# the GET endpoints that serialise these. See M3 design spec ISC-15..17.
# =============================================================================


class CompositeStatusEnum(str, Enum):
    """Composite rollup status — per ISC-4."""
    SUFFICIENT = "sufficient"
    PARTIAL = "partial"
    INSUFFICIENT = "insufficient"
    INSUFFICIENT_SAMPLE = "insufficient_sample"
    PENDING = "pending"
    NO_EVIDENCE = "no_evidence"


class CompositeMandatoryGap(BaseModel):
    """Single entry in ``ControlAssessmentComposite.mandatory_gaps``.

    Records why the composite was flagged. Possible reasons:
      - ``missing_window``: mapped evidence has no window assessment row.
      - ``missing``: mandatory artifact_type is absent from the window.
      - ``stale``: window's most recent file is older than 2x cadence.
      - ``window_insufficient``: the window itself is insufficient.
      - ``window_error``: the window completed with an error status.
    """
    evidence_id: str
    reason: str
    artifact_type: Optional[str] = None


class CompositeWindowSummary(BaseModel):
    """Per-window summary returned by the GET endpoint (PR 2)."""
    evidence_id: str
    window_id: UUID
    status: str
    relevance_score: Optional[float] = None


class ControlAssessmentCompositeResponse(BaseModel):
    """Response shape for the per-control composite endpoint (PR 2).

    See ISC-15 for the field contract. ``windows`` is computed at read time
    via JOIN; not persisted on the composite row.
    """
    scf_id: str
    composite_status: CompositeStatusEnum
    composite_score: Optional[float] = None
    included_evidence_ids: List[str] = Field(default_factory=list)
    missing_evidence_ids: List[str] = Field(default_factory=list)
    mandatory_gaps: List[CompositeMandatoryGap] = Field(default_factory=list)
    computation_version: int
    computed_at: datetime
    windows: List[CompositeWindowSummary] = Field(default_factory=list)

    model_config = ConfigDict(from_attributes=True)


class ControlAssessmentCompositeListResponse(BaseModel):
    """Cursor-paginated list of composites — see ISC-16."""
    items: List[ControlAssessmentCompositeResponse]
    next_cursor: Optional[str] = None


SystemResponse.model_rebuild()
EvidenceTrackingResponse.model_rebuild()
BatchEvidenceTrackingResponse.model_rebuild()
FrameworkReadinessRequest.model_rebuild()
ConsultantClientRelationshipResponse.model_rebuild()
ConsultantDashboardResponse.model_rebuild()
AcceptInviteResponse.model_rebuild()
AcceptOrgInviteResponse.model_rebuild()
OrgInviteListResponse.model_rebuild()
CreateClientOrgResponse.model_rebuild()



# =============================================================================
# Functions, Teams and Team Membership (#822 phase 1)
# =============================================================================

#: The three membership roles ``team_members.membership_role`` accepts. Kept as
#: one literal so the Pydantic pattern and the router's promotion logic cannot
#: drift apart from the model's ``ck_team_members_membership_role`` check.
TEAM_MEMBERSHIP_ROLES = "primary|delegate|member"


class FunctionSimple(BaseModel):
    """Thin function reference for nesting inside a team."""
    id: UUID
    key: str
    name: str
    is_active: bool

    model_config = ConfigDict(from_attributes=True)


class FunctionResponse(FunctionSimple):
    """A platform-static business function.

    Read-only by design: there is deliberately no FunctionCreate/Update. The
    fourteen rows are fixed literals seeded by migration ``teamsfunctions1``,
    so a team pointed at a function means the same thing in every deployment.
    """
    description: Optional[str] = None
    display_order: Optional[int] = None

    model_config = ConfigDict(from_attributes=True)


class TeamBase(BaseModel):
    name: str = Field(..., min_length=1, max_length=255)
    description: Optional[str] = None
    function_id: UUID
    function_ids: Optional[List[UUID]] = Field(None, min_length=1)

    @model_validator(mode="after")
    def primary_function_is_served(self):
        if self.function_ids is not None and self.function_id not in self.function_ids:
            raise ValueError("function_ids must include function_id")
        return self


class TeamCreate(TeamBase):
    pass


class TeamUpdate(BaseModel):
    """Partial team update. Every field optional; unset fields are untouched."""
    name: Optional[str] = Field(None, min_length=1, max_length=255)
    description: Optional[str] = None
    function_id: Optional[UUID] = None
    function_ids: Optional[List[UUID]] = Field(None, min_length=1)
    is_active: Optional[bool] = None


class TeamMemberBase(BaseModel):
    membership_role: str = Field(..., pattern=f"^({TEAM_MEMBERSHIP_ROLES})$")


class TeamMemberCreate(TeamMemberBase):
    user_id: UUID


class TeamMemberUpdate(BaseModel):
    """Role change for an existing team member.

    Required, not optional: this endpoint exists only to change the role, and
    an empty body should be a 422 rather than a silent no-op.
    """
    membership_role: str = Field(..., pattern=f"^({TEAM_MEMBERSHIP_ROLES})$")


class TeamMemberResponse(TeamMemberBase):
    id: UUID
    team_id: UUID
    organization_id: UUID
    user_id: UUID
    added_at: datetime
    added_by_user_id: Optional[UUID] = None
    user: Optional[UserSimple] = None

    model_config = ConfigDict(from_attributes=True)


class TeamHealth(BaseModel):
    """Advisory state of a team. Never a gate.

    Every one of these conditions is legal — a team with no members and no
    primary is exactly what a team looks like the instant it is created. The
    UI renders badges from this; the API never refuses a write because of it.
    """
    has_primary: bool
    has_delegate: bool
    has_members: bool
    member_count: int
    function_is_active: bool
    warnings: List[str] = Field(default_factory=list)


class TeamResponse(TeamBase):
    id: UUID
    organization_id: UUID
    is_active: bool
    created_at: datetime
    updated_at: datetime
    created_by_user_id: Optional[UUID] = None
    updated_by_user_id: Optional[UUID] = None
    function: Optional[FunctionSimple] = None
    functions: List[FunctionSimple] = Field(default_factory=list)
    member_count: int = 0
    #: The CALLER's role on this team, populated only by ``GET .../teams?mine=true``
    #: (#1052). None on the unfiltered list, where "whose role?" has no answer.
    #: It is here rather than on a separate schema so the My-teams picker and
    #: the full team list stay one response shape.
    membership_role: Optional[str] = None

    model_config = ConfigDict(from_attributes=True)


class TeamDetailResponse(TeamResponse):
    """Single-team view: the team, its roster, and its advisory health."""
    members: List[TeamMemberResponse] = Field(default_factory=list)
    health: TeamHealth

    model_config = ConfigDict(from_attributes=True)


# =============================================================================
# Team assignment of controls and evidence (#822 phase 3)
# =============================================================================

#: The assignable types, joined into the Pydantic pattern from the dispatch
#: registry itself rather than restated here — the same trick SYSTEM_TYPES uses
#: above. When phase 5 adds ``risk`` and ``vendor`` to the registry, the
#: request schema and the OpenAPI enum follow with no edit to this file, and
#: there is no way for the accepted values to drift from what is dispatchable.
TEAM_ASSIGNMENT_TYPES_PATTERN = "|".join(TEAM_ASSIGNMENT_TYPE_KEYS)


class TeamAssignmentMemberSummary(BaseModel):
    """One accountable member of an assigned team, embedded in the badge payload.

    Present so that rendering "Security Operations (Ana Ruiz)" on a row of the
    controls list needs no follow-up request. The whole reason this endpoint is
    bulk is defeated if the client then fetches a roster per team.
    """
    user_id: UUID
    membership_role: str
    user: Optional[UserSimple] = None

    model_config = ConfigDict(from_attributes=True)


class TeamAssignmentTeamSummary(BaseModel):
    """The assigned team, with just enough to render a badge.

    Not ``TeamResponse``: that carries created/updated audit columns and a
    member count that would each cost a join, on a payload that is repeated
    once per assignment across a page of hundreds of rows.

    ``primary`` and ``delegate`` are both nullable. A team with neither is
    exactly what every team looks like the moment it is created, so this is a
    normal state and never an error.
    """
    id: UUID
    name: str
    is_active: bool
    function_id: UUID
    function: Optional[FunctionSimple] = None
    primary: Optional[TeamAssignmentMemberSummary] = None
    delegate: Optional[TeamAssignmentMemberSummary] = None

    model_config = ConfigDict(from_attributes=True)


class TeamAssignmentResponse(BaseModel):
    """One team's assignment to one control or evidence item.

    ``item_id`` is the generic name for what the underlying table calls
    ``scoped_control_id`` or ``evidence_tracking_id``. The client indexes on it
    without knowing which table the row came from, which is what lets one
    component render the badge for every assignable type.
    """
    id: UUID
    type: str
    item_id: UUID
    team_id: UUID
    organization_id: UUID
    is_accountable: bool
    assigned_at: datetime
    assigned_by_user_id: Optional[UUID] = None
    team: Optional[TeamAssignmentTeamSummary] = None

    model_config = ConfigDict(from_attributes=True)


class TeamAssignmentMapResponse(BaseModel):
    """The bulk read: assignments for a whole page, already keyed by item id.

    A map rather than a list, deliberately. The controls list renders hundreds
    of rows and the accountable-team badge sits on that hot path; fetching per
    row is an N+1 measured in seconds. Returning ``{item_id: [assignment, ...]}``
    means the client neither calls per row nor indexes the response itself — it
    looks up ``assignments[control.id]`` and renders.

    JSON object keys are strings, so the client keys on the item's UUID string.
    """
    type: str
    total: int
    accountable_only: bool
    assignments: Dict[UUID, List[TeamAssignmentResponse]] = Field(default_factory=dict)


#: Cap on one batch assignment. Matches the evidence-tracking batch endpoint,
#: which is the volume this exists to serve -- #800's bulk actions.
MAX_TEAM_ASSIGNMENT_BATCH = 500


class TeamAssignmentBatchCreate(BaseModel):
    """Assign **one team** to many items in a single transaction (#822 phase 4).

    One team, not many: "assign these fifty controls to Security Operations"
    is the operation people actually perform, and it is the one that must not
    produce fifty notifications. A many-teams-to-many-items body would be a
    generic write endpoint wearing a batch's clothes, with no aggregate message
    that could honestly summarise it.

    As with :class:`TeamAssignmentCreate`, ``organization_id`` is absent by
    design and derived from the path.
    """
    type: str = Field(
        ...,
        pattern=f"^({TEAM_ASSIGNMENT_TYPES_PATTERN})$",
        description="Which kind of item is being assigned",
    )
    team_id: UUID
    item_ids: List[UUID] = Field(
        ...,
        min_length=1,
        max_length=MAX_TEAM_ASSIGNMENT_BATCH,
        description="The items to assign to this team",
    )
    is_accountable: bool = Field(
        False,
        description=(
            "Make this team accountable for every item in the batch. Any "
            "incumbent on each item is demoted to consulted in the same "
            "transaction."
        ),
    )


class TeamAssignmentBatchResponse(BaseModel):
    """What a batch assignment did, and who heard about it.

    ``notified`` is on the response on purpose. The whole point of the batch
    endpoint is that assigning fifty items produces **one** notification per
    recipient rather than fifty, and a number a caller (and a test) can read
    is what stops that quietly regressing to per-item.
    """
    type: str
    team_id: UUID
    created: int
    updated: int
    demoted: int
    notified: int
    assignments: Dict[UUID, List[TeamAssignmentResponse]] = Field(default_factory=dict)


class TeamAssignmentCreate(BaseModel):
    """Assign a team to an item, optionally as the accountable one.

    Note what is *not* here: ``organization_id``. It is derived from the path
    and the authenticated membership, never read from the body. A caller able
    to name the organisation a row is filed under could point one tenant's team
    at another tenant's control, and the composite foreign keys would have
    nothing to disagree with.
    """
    type: str = Field(
        ...,
        pattern=f"^({TEAM_ASSIGNMENT_TYPES_PATTERN})$",
        description="Which kind of item is being assigned",
    )
    item_id: UUID = Field(
        ..., description="The scoped control or evidence tracking record id",
    )
    team_id: UUID
    is_accountable: bool = Field(
        False,
        description=(
            "Make this the accountable team. Any incumbent is demoted to "
            "consulted in the same transaction."
        ),
    )
