# SPDX-License-Identifier: AGPL-3.0-only
"""The registers that can be exported to, and imported from, a spreadsheet.

Each :class:`Register` names its columns, exports its records, plans what an
imported file would do, and carries that plan out. Planning reads and never
writes; it is what the preview shows, and the confirm plans again in its own
transaction and writes that. To add a register, subclass, and add it to
:data:`REGISTERS`.

An import never deletes: a record the file leaves out is not touched. It writes
the same tables, applies the same rules and records the same audit entries as
the register's own create and edit routes.

Only the organisation's own fields appear. A catalogue control or a catalogue
risk is its identifier and nothing else, here as in every message below.
"""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any, Optional, Sequence
from uuid import UUID, uuid4

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from auth import OrgMembership, is_user_in_org
from catalog_models import SCFCatalogRisk
from models import (
    ControlTeamAssignment,
    CustomRiskDefinition,
    RiskAssessment,
    ScopedControl,
    Team,
    User,
    Vendor,
)
from schemas import (
    TREATMENT_STATUSES,
    VENDOR_CRITICALITIES,
    VENDOR_DATA_CLASSIFICATIONS,
    VENDOR_STATUSES,
    CustomRiskDefinitionCreate,
    CustomRiskDefinitionUpdate,
    RiskAssessmentUpdate,
    VendorCreate,
    VendorUpdate,
)
from services.audit_service import (
    CUSTOM_RISK_TRACKED_FIELDS,
    RISK_ASSESSMENT_TRACKED_FIELDS,
    VENDOR_TRACKED_FIELDS,
    log_entity_changes,
)
from services.notifications import create_bulk_team_assignment_notifications
from services.register_files import (
    CHANGED,
    MAX_CELL_TEXT,
    NEW,
    REFUSED,
    UNCHANGED,
    Change,
    Column,
    PlannedRow,
    SheetRow,
    clean_text,
    parse_value,
    refused,
    shown,
)
from services.risk_acceptance import ACCEPTED, after_ordinary_write, approval_in_force
from services.team_assignments import CONTROL_ASSIGNMENT_SPEC
from services.vendor import check_vendor_limit


@dataclass(frozen=True)
class Actor:
    """Who is importing, and where the request came from, for the audit log."""

    membership: OrgMembership
    action_source: Optional[str] = None
    request_id: Optional[UUID] = None

    @property
    def user_id(self) -> Optional[UUID]:
        user = self.membership.user
        return UUID(user.db_id) if user and user.db_id else None


class Register:
    """One register. Subclasses say what a row of it means."""

    key: str
    title: str
    #: The role its own create and edit routes require.
    import_role: str
    columns: tuple

    async def records(self, db: AsyncSession, org_id: UUID) -> list:
        """Every record, as a dict of values by column field, for the export."""
        raise NotImplementedError

    async def plan(
        self, db: AsyncSession, actor: Actor, org_id: UUID, rows: Sequence[SheetRow], *, lock: bool = False,
    ) -> list:
        """What importing ``rows`` would do. ``lock`` holds the records until commit."""
        raise NotImplementedError

    async def apply(self, db: AsyncSession, actor: Actor, org_id: UUID, plan: Sequence[PlannedRow]) -> None:
        """Write the new and changed rows of ``plan``. The caller commits."""
        raise NotImplementedError

    async def after_commit(self, db: AsyncSession, actor: Actor, org_id: UUID, plan: Sequence[PlannedRow]) -> None:
        """Anything the hand edit does once its change is saved."""


# ---------------------------------------------------------------------------
# Shared by the registers
# ---------------------------------------------------------------------------

def _locked(query, lock: bool):
    return query.with_for_update() if lock else query


def _differences(columns: Sequence[Column], row: SheetRow, current: dict) -> tuple:
    """``(values, reasons)``: the fields this row would change, and why it cannot.

    A cell that says what the export would write for the stored value is
    unchanged, whatever the value is, so an export imported without edits
    changes nothing.
    """
    values, reasons = {}, list(row.problems)
    if reasons:
        return values, reasons
    for column in columns:
        if column.field not in row.cells:
            continue
        text, old = row.cells[column.field], current.get(column.field)
        if text == shown(old) or (not text and column.blank_keeps):
            continue
        if isinstance(old, str) and len(clean_text(old)) > MAX_CELL_TEXT:
            reasons.append(
                f"{column.heading} is too long to edit in a spreadsheet cell. Change it on the record itself."
            )
            continue
        try:
            value = parse_value(column, text)
        except ValueError as exc:
            reasons.append(str(exc))
            continue
        if value != old:
            values[column.field] = value
    return values, reasons


def _schema_reasons(schema: type, values: dict, columns: Sequence[Column]) -> list:
    """What the register's own request body would refuse, in plain words."""
    try:
        schema(**values)
        return []
    except ValidationError as exc:
        headings = {column.field: column.heading for column in columns}
        return [_plain(headings.get(str(e["loc"][0]), str(e["loc"][0])), e) for e in exc.errors()]


def _schema_defaults(schema: type) -> dict:
    """The values a request body fills in for a caller who leaves them out."""
    return {
        name: field.default for name, field in schema.model_fields.items()
        if not field.is_required() and field.default is not None
    }


def _plain(heading: str, error: dict) -> str:
    limits, kind = error.get("ctx") or {}, error["type"]
    if kind == "string_too_long":
        return f"{heading} is longer than {limits['max_length']} characters."
    if kind in ("missing", "string_too_short"):
        return f"{heading} is needed."
    if kind == "greater_than_equal":
        return f"{heading} must be {limits['ge']:g} or more."
    if kind == "less_than_equal":
        return f"{heading} must be {limits['le']:g} or less."
    return f"{heading}: {error['msg']}."


def _changes(columns: Sequence[Column], current: dict, values: dict) -> list:
    return [
        Change(column.heading, shown(current.get(column.field)), shown(values[column.field]))
        for column in columns if column.field in values
    ]


class _Seen:
    """Refuses the second row that names the same record."""

    def __init__(self):
        self._first = {}

    def reason(self, identity: Any, row: SheetRow) -> Optional[str]:
        first = self._first.setdefault(identity, row.number)
        return None if first == row.number else f"Row {first} already names this record."


async def _audit(
    db: AsyncSession, actor: Actor, org_id: UUID, entity_type: str, entity_id: UUID, action: str,
    old_values: dict, new_values: dict, tracked_fields,
) -> None:
    await log_entity_changes(
        db=db, organization_id=org_id, entity_type=entity_type, entity_id=entity_id, action=action,
        changed_by_user_id=actor.user_id, old_values=old_values, new_values=new_values,
        tracked_fields=tracked_fields, action_source=actor.action_source, request_id=actor.request_id,
    )


def _snapshot(record: Any, fields) -> dict:
    return {f: getattr(record, f) for f in sorted(fields)}


# ---------------------------------------------------------------------------
# Vendors
# ---------------------------------------------------------------------------

class VendorRegister(Register):
    """``vendors``, matched on the vendor's name without case.

    The risk score and level (set only by an assessment) and the next review
    date (set by the review cycle) are not columns: the vendor form does not
    edit them either.
    """

    key = "vendors"
    title = "Vendors"
    import_role = "editor"
    columns = (
        Column("Vendor name", "name", required=True),
        Column("Description", "description"),
        Column("Website", "website"),
        Column("Category", "category"),
        Column("Status", "status", kind="choice", choices=tuple(VENDOR_STATUSES.split("|")), blank_keeps=True),
        Column("Criticality", "criticality", kind="choice",
               choices=tuple(VENDOR_CRITICALITIES.split("|")), blank_keeps=True),
        Column("Data classification", "data_classification", kind="choice",
               choices=tuple(VENDOR_DATA_CLASSIFICATIONS.split("|"))),
        Column("Contact name", "contact_name"),
        Column("Contact email", "contact_email"),
        Column("Contact phone", "contact_phone"),
        Column("Contract start date", "contract_start_date", kind="date"),
        Column("Contract end date", "contract_end_date", kind="date"),
        Column("Contract value", "contract_value", kind="amount"),
        Column("Data location", "data_location"),
        Column("Flow-down requirements", "flow_down_requirements"),
        Column("Shared responsibility", "shared_responsibility_note"),
        Column("Listed publicly as a subprocessor", "is_subprocessor", kind="yes_no", blank_keeps=True),
        Column("Public purpose", "subprocessor_purpose"),
        Column("Public processing location", "subprocessor_location"),
    )
    #: Everything after the name, which is the key and so is never changed.
    _editable = columns[1:]
    #: What a new vendor is given where the file says nothing. Planned like
    #: any other value, so the preview shows them.
    _defaults = _schema_defaults(VendorCreate)
    #: The vendor form audits a subset of these columns. An import can change
    #: hundreds of records at once, so it records every column it writes.
    _audited = frozenset(VENDOR_TRACKED_FIELDS) | {c.field for c in columns}

    async def _vendors(self, db: AsyncSession, org_id: UUID, lock: bool = False) -> list:
        query = select(Vendor).where(Vendor.organization_id == org_id).order_by(func.lower(Vendor.name), Vendor.id)
        return list((await db.execute(_locked(query, lock))).scalars())

    async def records(self, db, org_id):
        return [_snapshot(v, [c.field for c in self.columns]) for v in await self._vendors(db, org_id)]

    async def plan(self, db, actor, org_id, rows, *, lock=False):
        from api.vendors import _PUBLISHING_STATE_FIELDS, _refuse_key_publishing

        by_name = defaultdict(list)
        for vendor in await self._vendors(db, org_id, lock):
            by_name[clean_text(vendor.name).lower()].append(vendor)

        plan, seen = [], _Seen()
        for row in rows:
            name = row.cells["name"]
            if not name:
                plan.append(refused(row, "", "Vendor name is needed."))
                continue
            matches = by_name.get(name.lower(), [])
            if len(matches) > 1:
                plan.append(refused(row, name, "More than one vendor has this name. Rename one, then import."))
                continue
            repeat = seen.reason(name.lower(), row)
            if repeat:
                plan.append(refused(row, name, repeat))
                continue

            vendor = matches[0] if matches else None
            current = _snapshot(vendor, [c.field for c in self.columns]) if vendor else {}
            values, reasons = _differences(self._editable, row, current)
            if not reasons and vendor is None:
                values = {**self._defaults, "name": name, **values}
            if not reasons:
                reasons = _schema_reasons(VendorUpdate if vendor else VendorCreate, values, self.columns)
            if not reasons:
                try:
                    _refuse_key_publishing(
                        actor.membership.user, values,
                        {f: current.get(f) for f in _PUBLISHING_STATE_FIELDS},
                    )
                except HTTPException as exc:
                    reasons = [str(exc.detail)]
            if reasons:
                plan.append(refused(row, name, *reasons))
                continue
            plan.append(PlannedRow(
                row.number, vendor.name if vendor else name,
                (CHANGED if values else UNCHANGED) if vendor else NEW,
                changes=_changes(self.columns, current, values), record=vendor, values=values,
            ))

        adding = sum(1 for p in plan if p.outcome == NEW)
        if adding and not await check_vendor_limit(org_id, db, adding=adding):
            reason = "Vendor limit reached for your subscription tier. Please upgrade to add more vendors."
            plan = [
                PlannedRow(p.number, p.key, REFUSED, reason=reason) if p.outcome == NEW else p for p in plan
            ]
        return plan

    async def apply(self, db, actor, org_id, plan):
        written = []
        for p in plan:
            if p.outcome == NEW:
                vendor = Vendor(
                    id=uuid4(), organization_id=org_id, created_by_user_id=actor.user_id,
                    **VendorCreate(**p.values).model_dump(),
                )
                vendor.contract_value = p.values.get("contract_value")
                db.add(vendor)
                filled = {name for name, value in p.values.items() if value is not None}
                written.append((vendor, "create", {}, filled | VENDOR_TRACKED_FIELDS))
            elif p.outcome == CHANGED:
                before = _snapshot(p.record, self._audited)
                for name, value in p.values.items():
                    setattr(p.record, name, value)
                if actor.user_id:
                    p.record.updated_by_user_id = actor.user_id
                written.append((p.record, "update", before, self._audited))
        await db.flush()
        for vendor, action, before, fields in written:
            await _audit(db, actor, org_id, "vendor", vendor.id, action,
                         before, _snapshot(vendor, fields), fields)


# ---------------------------------------------------------------------------
# Risks
# ---------------------------------------------------------------------------

class RiskRegister(Register):
    """The organisation's own risks, and its assessment of every risk it holds.

    A row is matched on its reference. A row with no reference is one of the
    organisation's own risks, matched on its title without case, or a new one:
    that is what lets the same file be imported twice.

    An own risk is ``custom_risk_definitions`` (title, description, category)
    and ``risk_assessments`` (the rest). A catalogue risk is only the second,
    and appears by reference alone: its title and description belong to the
    catalogue. Recorded acceptances are not columns. An admin makes one, and
    ``risk_acceptance`` decides here, as in the risk routes, what an ordinary
    write does to it.
    """

    key = "risks"
    title = "Risks"
    import_role = "editor"
    columns = (
        Column("Risk reference", "risk_code", required=True),
        Column("Title", "title", required=True, blank_keeps=True),
        Column("Description", "description", blank_keeps=True),
        Column("Category", "category_name", blank_keeps=True),
        Column("Likelihood", "likelihood", kind="whole"),
        Column("Impact", "impact", kind="whole"),
        Column("Residual likelihood", "residual_likelihood", kind="whole"),
        Column("Residual impact", "residual_impact", kind="whole"),
        Column("Treatment status", "treatment_status", kind="choice",
               choices=tuple(TREATMENT_STATUSES.split("|")), blank_keeps=True),
        Column("Treatment plan", "treatment_plan"),
        Column("Treatment due date", "treatment_due_date", kind="date"),
        Column("Risk owner email", "owner_email"),
        Column("Next review date", "next_review_date", kind="date"),
        Column("Notes", "notes"),
    )
    _own = columns[1:4]
    _assessed = columns[4:]
    _own_fields = tuple(c.field for c in _own)
    #: What a new risk, and a first assessment, are given where the file says
    #: nothing. Planned like any other value, so the preview shows them.
    _own_defaults = _schema_defaults(CustomRiskDefinitionCreate)
    _assessed_defaults = {"treatment_status": "identified"}
    _assessed_fields = tuple(c.field for c in _assessed if c.field != "owner_email")

    async def _load(self, db: AsyncSession, org_id: UUID, lock: bool = False) -> tuple:
        definitions = (await db.execute(_locked(
            select(CustomRiskDefinition).where(CustomRiskDefinition.organization_id == org_id), lock,
        ))).scalars()
        assessments = (await db.execute(_locked(
            select(RiskAssessment).where(RiskAssessment.organization_id == org_id)
            .options(selectinload(RiskAssessment.owner)), lock,
        ))).scalars()
        return {d.risk_code: d for d in definitions}, {a.risk_code: a for a in assessments}

    def _values(self, code: str, definition, assessment) -> dict:
        return {
            "risk_code": code,
            **(_snapshot(definition, self._own_fields) if definition else {}),
            **(_snapshot(assessment, self._assessed_fields) if assessment else {}),
            "owner_email": assessment.owner.email if assessment and assessment.owner else None,
        }

    async def records(self, db, org_id):
        definitions, assessments = await self._load(db, org_id)

        def order(code: str) -> tuple:
            stem, _, number = code.rpartition("-")
            return (code not in definitions, stem, int(number) if number.isdigit() else 0, code)

        return [
            self._values(code, definitions.get(code), assessments.get(code))
            for code in sorted({*definitions, *assessments}, key=order)
        ]

    async def _members(self, db: AsyncSession, org_id: UUID, rows: Sequence[SheetRow]) -> dict:
        """User id by lower-case email, for the people named who may be given work here."""
        emails = {row.cells.get("owner_email", "").lower() for row in rows} - {""}
        if not emails:
            return {}
        users = (await db.execute(select(User.id, User.email).where(func.lower(User.email).in_(emails)))).all()
        return {email.lower(): id_ for id_, email in users if await is_user_in_org(id_, org_id, db)}

    async def plan(self, db, actor, org_id, rows, *, lock=False):
        definitions, assessments = await self._load(db, org_id, lock)
        catalogue = set((await db.execute(
            select(SCFCatalogRisk.code).where(SCFCatalogRisk.status == "active")
        )).scalars())
        members = await self._members(db, org_id, rows)
        by_title = defaultdict(list)
        for definition in definitions.values():
            by_title[clean_text(definition.title).lower()].append(definition)

        plan, seen = [], _Seen()
        for row in rows:
            code, title = row.cells["risk_code"].upper(), row.cells["title"]
            if code:
                if not (code in definitions or code in assessments or code in catalogue):
                    plan.append(refused(
                        row, code, "No risk has this reference. To add a risk, leave the reference blank."))
                    continue
            elif not title:
                plan.append(refused(row, "", "A risk needs its reference, or a title if it is new."))
                continue
            else:
                matches = by_title.get(title.lower(), [])
                if len(matches) > 1:
                    plan.append(refused(row, title, "More than one risk has this title. Give the reference."))
                    continue
                code = matches[0].risk_code if matches else ""
            repeat = seen.reason(code or title.lower(), row)
            plan.append(
                refused(row, code or title, repeat) if repeat
                else self._plan_row(row, code, definitions.get(code), assessments.get(code), members, actor)
            )
        return plan

    def _plan_row(self, row, code, definition, assessment, members, actor) -> PlannedRow:
        name = code or row.cells["title"]
        current = self._values(code, definition, assessment)
        is_catalogue = bool(code) and definition is None
        if is_catalogue and any(row.cells.get(f) for f in self._own_fields):
            return refused(
                row, name, "This is a catalogue risk. Leave its title, description and category blank."
            )
        values, reasons = _differences(self.columns[1:], row, current)
        if "owner_email" in values:
            email = values["owner_email"]
            owner = members.get(email.lower()) if email else None
            if email and owner is None:
                reasons.append(f"{email} is not a member of this organisation.")
            elif owner == (assessment.owner_user_id if assessment else None):
                del values["owner_email"]
        if reasons:
            return refused(row, name, *reasons)
        if not code:
            values = {**self._own_defaults, **values}
        if assessment is None and (not code or any(c.field in values for c in self._assessed)):
            values = {**self._assessed_defaults, **values}

        own = {f: v for f, v in values.items() if f in CustomRiskDefinitionCreate.model_fields}
        assessed = {f: v for f, v in values.items() if f in self._assessed_fields}
        if not is_catalogue:
            schema = CustomRiskDefinitionUpdate if definition else CustomRiskDefinitionCreate
            reasons += _schema_reasons(schema, own, self.columns)
        reasons += _schema_reasons(RiskAssessmentUpdate, assessed, self.columns)

        changes = _changes(self.columns, current, values)
        if "category_color" in own:
            changes.append(Change("Category colour", "", own["category_color"]))
        if assessment is not None and not reasons:
            before = _snapshot(assessment, RISK_ASSESSMENT_TRACKED_FIELDS)
            after = SimpleNamespace(**{**before, **assessed})
            leaving = before["treatment_status"] == ACCEPTED and after.treatment_status != ACCEPTED
            may_withdraw = actor.membership.is_admin
            if leaving and not may_withdraw and approval_in_force(assessment):
                reasons.append("This risk's acceptance is approved, so only an admin can change its treatment status.")
            after_ordinary_write(after, before, may_withdraw)
            if before["accepted_at"] is not None and after.accepted_at is None:
                changes.append(Change("Recorded acceptance", "On record", "Withdrawn"))
        if reasons:
            return refused(row, name, *reasons)

        if "owner_email" in values:
            email = values.pop("owner_email")
            values["owner_user_id"] = members[email.lower()] if email else None
        exists = definition is not None or assessment is not None
        return PlannedRow(
            row.number, name, (CHANGED if exists else NEW) if values else UNCHANGED,
            changes=changes, record=(code, definition, assessment), values=values,
        )

    async def apply(self, db, actor, org_id, plan):
        from api.custom_risks import _next_risk_number

        next_number = _next_risk_number((await db.execute(
            select(CustomRiskDefinition.risk_code).where(CustomRiskDefinition.organization_id == org_id)
        )).scalars().all())
        written = []
        for p in plan:
            if p.outcome not in (NEW, CHANGED):
                continue
            code, definition, assessment = p.record
            own = {f: v for f, v in p.values.items() if f in CustomRiskDefinitionCreate.model_fields}
            assessed = {f: v for f, v in p.values.items() if f not in own}
            if not code:
                code = f"R-ORG-{next_number}"
                next_number += 1
                definition = CustomRiskDefinition(
                    id=uuid4(), organization_id=org_id, risk_code=code, created_by_user_id=actor.user_id,
                    **own,
                )
                db.add(definition)
                written.append((definition, "custom_risk_definition", "create", {}, CUSTOM_RISK_TRACKED_FIELDS))
            elif own:
                before = _snapshot(definition, CUSTOM_RISK_TRACKED_FIELDS)
                for name, value in own.items():
                    setattr(definition, name, value)
                written.append((definition, "custom_risk_definition", "update", before, CUSTOM_RISK_TRACKED_FIELDS))

            if assessment is not None and assessed:
                before = _snapshot(assessment, RISK_ASSESSMENT_TRACKED_FIELDS)
                for name, value in assessed.items():
                    setattr(assessment, name, value)
                after_ordinary_write(assessment, before, actor.membership.is_admin)
                if actor.user_id:
                    assessment.updated_by_user_id = actor.user_id
                written.append((assessment, "risk_assessment", "update", before, RISK_ASSESSMENT_TRACKED_FIELDS))
            elif assessment is None and assessed:
                assessment = RiskAssessment(
                    id=uuid4(), organization_id=org_id, risk_code=code, created_by_user_id=actor.user_id,
                    **assessed,
                )
                db.add(assessment)
                written.append((assessment, "risk_assessment", "create", {}, RISK_ASSESSMENT_TRACKED_FIELDS))
        await db.flush()
        for record, entity_type, action, before, fields in written:
            await _audit(db, actor, org_id, entity_type, record.id, action,
                         before, _snapshot(record, fields), fields)


# ---------------------------------------------------------------------------
# Control owners
# ---------------------------------------------------------------------------

class ControlOwnerRegister(Register):
    """The accountable team of each control in scope: ``control_team_assignments``.

    A control is owned by a team and never by a person (#1052), so the owner
    column is a team's name. The control is matched on its identifier among
    the controls in scope, and nothing about the control itself is written.
    Consulted teams are left as they are, except that the team an import
    replaces becomes one, as when the owner is changed by hand.
    """

    key = "control-owners"
    title = "Control owners"
    import_role = "admin"
    columns = (
        Column("Control", "scf_id", required=True),
        Column("Accountable team", "team", required=True),
    )

    async def _load(self, db: AsyncSession, org_id: UUID, lock: bool = False) -> tuple:
        controls = (await db.execute(_locked(
            select(ScopedControl.id, ScopedControl.scf_id)
            .where(ScopedControl.organization_id == org_id, ScopedControl.selected.is_(True))
            .order_by(ScopedControl.scf_id), lock,
        ))).all()
        assignments = list((await db.execute(
            select(ControlTeamAssignment).where(ControlTeamAssignment.organization_id == org_id)
        )).scalars())
        teams = (await db.execute(
            select(Team.id, Team.name).where(Team.organization_id == org_id)
        )).all()
        return controls, assignments, teams

    async def records(self, db, org_id):
        controls, assignments, teams = await self._load(db, org_id)
        names = dict(teams)
        owner = {a.scoped_control_id: names[a.team_id] for a in assignments if a.is_accountable}
        return [{"scf_id": scf_id, "team": owner.get(id_)} for id_, scf_id in controls]

    async def plan(self, db, actor, org_id, rows, *, lock=False):
        controls, assignments, teams = await self._load(db, org_id, lock)
        control_ids = {scf_id.upper(): (id_, scf_id) for id_, scf_id in controls}
        names = dict(teams)
        by_name = defaultdict(list)
        for id_, name in teams:
            by_name[clean_text(name).lower()].append(id_)
        incumbent = {a.scoped_control_id: a for a in assignments if a.is_accountable}
        held = {(a.scoped_control_id, a.team_id): a for a in assignments}
        heading = self.columns[1].heading

        plan, seen = [], _Seen()
        for row in rows:
            scf_id, team = row.cells["scf_id"], row.cells["team"]
            if row.problems or not scf_id:
                plan.append(refused(row, scf_id, *(row.problems or ["A control identifier is needed."])))
                continue
            control = control_ids.get(scf_id.upper())
            if control is None:
                plan.append(refused(row, scf_id, "This control is not in scope for this organisation."))
                continue
            control_id, scf_id = control
            repeat = seen.reason(control_id, row)
            if repeat:
                plan.append(refused(row, scf_id, repeat))
                continue

            current = incumbent.get(control_id)
            old_name = names[current.team_id] if current else None
            if team == shown(old_name):
                plan.append(PlannedRow(row.number, scf_id, UNCHANGED))
                continue
            if not team:
                plan.append(refused(
                    row, scf_id,
                    "The accountable team is blank. An import does not remove an owner; do that on the control."))
                continue
            matches = [t for t in by_name.get(team.lower(), []) if shown(names[t]) == team] or by_name.get(
                team.lower(), [])
            if len(matches) != 1:
                plan.append(refused(row, scf_id, (
                    f"More than one team is called {team}." if matches
                    else f"There is no team called {team[:120]} in this organisation."
                )))
                continue
            team_id = matches[0]
            if current and current.team_id == team_id:
                plan.append(PlannedRow(row.number, scf_id, UNCHANGED))
                continue
            plan.append(PlannedRow(
                row.number, scf_id, CHANGED if current else NEW,
                changes=[Change(heading, shown(old_name), shown(names[team_id]))],
                record=(current, held.get((control_id, team_id))),
                values={"scoped_control_id": control_id, "team_id": team_id, "team_name": names[team_id]},
            ))
        return plan

    async def apply(self, db, actor, org_id, plan):
        spec = CONTROL_ASSIGNMENT_SPEC
        moves = [p for p in plan if p.outcome in (NEW, CHANGED)]
        # Demoted and flushed first: the database allows one accountable team
        # per control at the end of every statement, not only at commit.
        demoted = [p.record[0] for p in moves if p.record[0] is not None]
        for assignment in demoted:
            assignment.is_accountable = False
        await db.flush()

        written = []
        for p in moves:
            existing = p.record[1]
            if existing is not None:
                before = _snapshot(existing, spec.tracked_fields)
                existing.is_accountable = True
                written.append((existing, "update", before))
            else:
                assignment = ControlTeamAssignment(
                    id=uuid4(), organization_id=org_id, scoped_control_id=p.values["scoped_control_id"],
                    team_id=p.values["team_id"], is_accountable=True, assigned_by_user_id=actor.user_id,
                )
                db.add(assignment)
                written.append((assignment, "create", {}))
        await db.flush()

        for assignment in demoted:
            await _audit(db, actor, org_id, spec.entity_type, assignment.id, "update",
                         {"is_accountable": True}, {"is_accountable": False}, spec.tracked_fields)
        for assignment, action, before in written:
            await _audit(db, actor, org_id, spec.entity_type, assignment.id, action,
                         before, _snapshot(assignment, spec.tracked_fields), spec.tracked_fields)

    async def after_commit(self, db, actor, org_id, plan):
        """One notice per team, as for a bulk assignment on the controls list."""
        by_team = defaultdict(list)
        for p in plan:
            if p.outcome in (NEW, CHANGED):
                by_team[p.values["team_id"], p.values["team_name"]].append(p.values["scoped_control_id"])
        for (team_id, team_name), item_ids in by_team.items():
            await create_bulk_team_assignment_notifications(
                db, organization_id=org_id, team_id=team_id, team_name=team_name,
                item_type=CONTROL_ASSIGNMENT_SPEC.type_key, item_ids=item_ids, actor_user_id=actor.user_id,
            )


REGISTERS = {register.key: register for register in (RiskRegister(), VendorRegister(), ControlOwnerRegister())}
