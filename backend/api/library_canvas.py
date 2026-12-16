# SPDX-License-Identifier: AGPL-3.0-only
"""
Control Library canvas API.

The canvas is a second way of looking at the Control Library: a grid whose
rows are controls or evidence items, narrowed by filters a person ticks, and
saved as a named view.

Two things live here.

``GET /organizations/{org_id}/library-canvas``
    The organisation's side of the canvas in one read: for every listed
    control its scope, implementation status, maturity, priority, obligation
    basis, materiality and teams; for every evidence record its collection
    details and teams; the organisation's teams; and the caller's own teams.

    Catalogue text (names, descriptions, PPTDF, CSF function, SCRM tiers,
    weighting, evidence requests) is deliberately NOT repeated here. The
    browser already holds it from ``/catalog/bulk/controls`` and
    ``/catalog/bulk/evidence``, and joins on ``scf_id`` / ``evidence_id``.

    Scope, obligation basis and materiality use the same expressions as
    ``scoped-controls-paginated``. They are imported, not copied, so the list
    and the canvas cannot disagree about what is in scope or what is material.

    Evidence freshness is not computed here either: the canvas reads it from
    ``/organizations/{org_id}/evidence-health``, which owns that rule.

``/organizations/{org_id}/library-views``
    Saved views. A view is private to the person who saved it unless it is
    shared, in which case every member of the organisation can open it.
    Any member may save a private view; sharing needs the editor role; a view
    is changed or deleted by its owner, and a shared one also by an admin.
"""
import json
import logging
import re
import unicodedata
from datetime import date, datetime
from typing import Dict, List, Literal, Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy import and_, false, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from auth import OrgMembership, require_org_role
from catalog_models import SCFCatalogControl
from database import get_db
from models import (
    ControlTeamAssignment,
    EvidenceTeamAssignment,
    EvidenceTracking,
    LibraryView,
    ScopedControl,
    System,
    Team,
    User,
)
from rate_limiting import rate_limit_read, rate_limit_write
from schemas import SuccessResponse
from services.audit_service import (
    LIBRARY_VIEW_TRACKED_FIELDS,
    detect_action_source,
    get_request_id,
    log_entity_changes,
)
from services.materiality import MATERIAL_WEIGHTING
from services.obligation_basis import effective_basis_expr
from services.team_assignments import resolve_caller_team_ids

logger = logging.getLogger(__name__)

router = APIRouter(tags=["library-canvas"])


# ---------------------------------------------------------------------------
# Canvas data
# ---------------------------------------------------------------------------

class CanvasControlRow(BaseModel):
    """One control's organisation-side record. Catalogue fields are not repeated."""
    scf_id: str
    scoped_control_id: Optional[UUID] = None
    selected: bool = False
    implementation_status: Optional[str] = None
    maturity_level: Optional[str] = None
    priority: Optional[str] = None
    obligation_basis: Optional[str] = None
    material: bool = False
    accountable_team_id: Optional[UUID] = None
    #: Every team assigned to the control, accountable or supporting. This is
    #: what "My teams" matches on, the same as the list's ``my_teams`` filter.
    team_ids: List[UUID] = Field(default_factory=list)


class CanvasEvidenceRow(BaseModel):
    """One evidence tracking record. The evidence request's text is in the catalogue."""
    evidence_id: str
    tracking_id: UUID
    is_tracked: bool = False
    frequency: Optional[str] = None
    #: The linked system's name, else the free-text collecting system.
    system_name: Optional[str] = None
    method_of_collection: Optional[str] = None
    next_collection_date: Optional[date] = None
    last_collection_date: Optional[date] = None
    accountable_team_id: Optional[UUID] = None
    team_ids: List[UUID] = Field(default_factory=list)


class CanvasTeam(BaseModel):
    id: UUID
    name: str
    #: False for an archived team. Archiving keeps a team's assignments, so a
    #: row can still name one; the screen needs its name to say so.
    is_active: bool = True


class LibraryCanvasResponse(BaseModel):
    controls: List[CanvasControlRow]
    evidence: List[CanvasEvidenceRow]
    teams: List[CanvasTeam]
    my_team_ids: List[UUID]


def _plain(value):
    """An enum's value, or the value itself. Status and priority may be either."""
    return getattr(value, "value", value)


def _caller_id(membership: OrgMembership) -> Optional[UUID]:
    """The caller's user id, or None for a caller with no user record behind it."""
    db_id = getattr(membership.user, "db_id", None) if membership.user else None
    return UUID(str(db_id)) if db_id else None


async def _teams_by_item(db: AsyncSession, model, item_column, org_id: UUID):
    """Assigned teams for every item of one kind: ``{item_id: (accountable, [all])}``."""
    result = await db.execute(
        select(item_column, model.team_id, model.is_accountable)
        .where(model.organization_id == org_id)
    )
    by_item: Dict[UUID, list] = {}
    for item_id, team_id, is_accountable in result.all():
        entry = by_item.setdefault(item_id, [None, []])
        entry[1].append(team_id)
        if is_accountable:
            entry[0] = team_id
    return by_item


@router.get(
    "/organizations/{org_id}/library-canvas",
    response_model=LibraryCanvasResponse,
    response_model_exclude_none=True,
)
@rate_limit_read
async def get_library_canvas(
    request: Request,
    response: Response,
    org_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """
    The organisation's side of the Control Library canvas, in one read.
    Requires: viewer role or higher.
    """
    basis_expr = effective_basis_expr(
        SCFCatalogControl.scf_id, org_id, ScopedControl.basis_override
    )
    material_col = func.coalesce(
        ScopedControl.material_override,
        SCFCatalogControl.control_weighting >= MATERIAL_WEIGHTING,
        false(),
    )

    # The same row set as scoped-controls-paginated with scope_status=all:
    # every active catalogue control, plus retired ones the organisation still
    # holds a record against.
    control_rows = (
        await db.execute(
            select(
                SCFCatalogControl.scf_id,
                ScopedControl.id,
                ScopedControl.selected,
                ScopedControl.implementation_status,
                ScopedControl.maturity_level,
                ScopedControl.priority,
                basis_expr.label("obligation_basis"),
                material_col.label("material"),
            )
            .outerjoin(
                ScopedControl,
                and_(
                    SCFCatalogControl.scf_id == ScopedControl.scf_id,
                    ScopedControl.organization_id == org_id,
                ),
            )
            .where(
                or_(
                    SCFCatalogControl.status == 'active',
                    ScopedControl.id.isnot(None),
                )
            )
            .order_by(SCFCatalogControl.scf_id)
        )
    ).all()

    control_teams = await _teams_by_item(
        db, ControlTeamAssignment, ControlTeamAssignment.scoped_control_id, org_id,
    )
    evidence_teams = await _teams_by_item(
        db, EvidenceTeamAssignment, EvidenceTeamAssignment.evidence_tracking_id, org_id,
    )

    controls = []
    for scf_id, scoped_id, selected, status, maturity, priority, basis, material in control_rows:
        accountable, team_ids = control_teams.get(scoped_id, (None, [])) if scoped_id else (None, [])
        controls.append(CanvasControlRow(
            scf_id=scf_id,
            scoped_control_id=scoped_id,
            selected=bool(selected),
            implementation_status=_plain(status),
            maturity_level=_plain(maturity),
            priority=_plain(priority),
            obligation_basis=basis,
            material=bool(material),
            accountable_team_id=accountable,
            team_ids=team_ids,
        ))

    evidence_rows = (
        await db.execute(
            select(
                EvidenceTracking.id,
                EvidenceTracking.evidence_id,
                EvidenceTracking.is_tracked,
                EvidenceTracking.frequency,
                EvidenceTracking.collecting_system,
                EvidenceTracking.method_of_collection,
                EvidenceTracking.next_collection_date,
                EvidenceTracking.last_collection_date,
                System.name,
            )
            .outerjoin(
                System,
                and_(
                    System.id == EvidenceTracking.system_id,
                    System.organization_id == org_id,
                ),
            )
            .where(EvidenceTracking.organization_id == org_id)
            .order_by(EvidenceTracking.evidence_id)
        )
    ).all()

    evidence = []
    for (tracking_id, evidence_id, is_tracked, frequency, collecting_system,
         method, next_date, last_date, system_name) in evidence_rows:
        accountable, team_ids = evidence_teams.get(tracking_id, (None, []))
        evidence.append(CanvasEvidenceRow(
            evidence_id=evidence_id,
            tracking_id=tracking_id,
            is_tracked=bool(is_tracked),
            frequency=frequency,
            system_name=system_name or (collecting_system or None),
            method_of_collection=method,
            next_collection_date=next_date,
            last_collection_date=last_date,
            accountable_team_id=accountable,
            team_ids=team_ids,
        ))

    teams = (
        await db.execute(
            select(Team.id, Team.name, Team.is_active)
            .where(Team.organization_id == org_id)
            .order_by(Team.is_active.desc(), Team.name)
        )
    ).all()

    caller_id = _caller_id(membership)
    my_team_ids = (
        await resolve_caller_team_ids(db, organization_id=org_id, user_id=caller_id)
        if caller_id else []
    )

    return LibraryCanvasResponse(
        controls=controls,
        evidence=evidence,
        teams=[
            CanvasTeam(id=team_id, name=name, is_active=bool(is_active))
            for team_id, name, is_active in teams
        ],
        my_team_ids=list(my_team_ids),
    )


# ---------------------------------------------------------------------------
# Saved views
# ---------------------------------------------------------------------------

#: The filters the canvas knows. A view naming any other key is refused, so a
#: stored view can never carry something the screen does not understand.
VIEW_FILTER_KEYS = frozenset({
    "owner", "pptdf", "csf", "scrm", "impl", "system", "fresh",
    "domain", "framework", "basis", "scope",
})
MAX_FILTER_VALUES = 80
MAX_VALUE_LENGTH = 160
MAX_COLUMNS = 30
#: The whole config, as compact JSON, in bytes. The per-item limits above
#: multiply to far more than any real view holds (ids, short names, a search
#: phrase); this is the bound that counts, and it also bounds the audit row
#: written when a shared view changes.
MAX_CONFIG_BYTES = 16 * 1024
#: Column, grouping and sort names are the canvas's own identifiers. The
#: server never uses them, but a shared view is opened by everybody, so they
#: are held to a plain identifier and cannot be an object-property name the
#: browser would trip over.
_VIEW_KEY = re.compile(r"^[a-z][a-z0-9_]{0,39}$")


def _require_view_key(value: str, what: str) -> str:
    if not _VIEW_KEY.match(value):
        raise ValueError(f"{what} is not a known name")
    return value
#: Per person, per organisation. A ceiling, so the tab strip cannot be filled
#: without limit; nobody needs this many.
MAX_VIEWS_PER_OWNER = 50


class LibraryViewSort(BaseModel):
    model_config = ConfigDict(extra="forbid")
    key: str = Field(..., min_length=1, max_length=40)
    dir: Literal["asc", "desc"] = "asc"

    @field_validator("key")
    @classmethod
    def _plain_key(cls, value: str) -> str:
        return _require_view_key(value, "The sort column")


class LibraryViewConfig(BaseModel):
    """The settings of one view, exactly as the canvas reads them."""
    model_config = ConfigDict(extra="forbid")

    rows: Literal["controls", "evidence"] = "controls"
    mode: Literal["in-scope", "full-library"] = "in-scope"
    filters: Dict[str, List[str]] = Field(default_factory=dict)
    weight_min: int = Field(1, ge=1, le=10)
    material_only: bool = False
    search: str = Field("", max_length=200)
    group_by: Optional[str] = Field(None, max_length=40)
    columns: List[str] = Field(default_factory=list, max_length=MAX_COLUMNS)
    sort: Optional[LibraryViewSort] = None

    @field_validator("filters")
    @classmethod
    def _known_bounded_filters(cls, value: Dict[str, List[str]]) -> Dict[str, List[str]]:
        unknown = sorted(set(value) - VIEW_FILTER_KEYS)
        if unknown:
            raise ValueError(f"Unknown filter: {', '.join(unknown)}")
        for key, values in value.items():
            if len(values) > MAX_FILTER_VALUES:
                raise ValueError(f"Too many values for filter '{key}'")
            if any(len(item) > MAX_VALUE_LENGTH for item in values):
                raise ValueError(f"A value for filter '{key}' is too long")
        return value

    @field_validator("columns")
    @classmethod
    def _plain_columns(cls, value: List[str]) -> List[str]:
        return [_require_view_key(item, "A column") for item in value]

    @field_validator("group_by")
    @classmethod
    def _plain_group(cls, value: Optional[str]) -> Optional[str]:
        return None if value is None else _require_view_key(value, "The grouping")

    @model_validator(mode="after")
    def _bounded_whole(self) -> "LibraryViewConfig":
        # Postgres refuses NUL in jsonb; refuse it here as a 422, not a 500.
        texts = [self.search, *(value for values in self.filters.values() for value in values)]
        if any("\x00" in value for value in texts):
            raise ValueError("The view holds a character that cannot be stored")
        encoded = json.dumps(self.model_dump(mode="json"), separators=(",", ":"))
        if len(encoded.encode("utf-8")) > MAX_CONFIG_BYTES:
            raise ValueError("The view holds too much to save; remove some filter values")
        return self


def _clean_name(value: str) -> str:
    # Control and format characters (NUL, zero-width, direction overrides) are
    # dropped: a name in a shared tab strip should read as what it is.
    visible = "".join(ch for ch in value if unicodedata.category(ch) not in ("Cc", "Cf") or ch.isspace())
    cleaned = " ".join(visible.split())
    if not cleaned:
        raise ValueError("A view needs a name")
    return cleaned


class LibraryViewCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(..., min_length=1, max_length=120)
    is_shared: bool = False
    config: LibraryViewConfig

    _name = field_validator("name")(_clean_name)


class LibraryViewUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: Optional[str] = Field(None, min_length=1, max_length=120)
    is_shared: Optional[bool] = None
    config: Optional[LibraryViewConfig] = None

    @field_validator("name")
    @classmethod
    def _name(cls, value: Optional[str]) -> Optional[str]:
        return None if value is None else _clean_name(value)


class LibraryViewResponse(BaseModel):
    id: UUID
    name: str
    is_shared: bool
    is_mine: bool
    owner_name: Optional[str] = None
    config: LibraryViewConfig
    updated_at: datetime


def _audit_snapshot(view: LibraryView) -> dict:
    """What the audit log records about a view.

    The audit log is readable by every member of the organisation. A private
    view is its owner's alone, so only the fact of it is recorded: its name
    and settings are written while it is shared, which includes the moment it
    becomes shared and the moment it stops.
    """
    if not view.is_shared:
        return {"is_shared": False}
    return {"name": view.name, "is_shared": True, "config": view.config}


def _to_response(view: LibraryView, owner_name: Optional[str], caller_id: Optional[UUID]) -> LibraryViewResponse:
    """One stored view as the screen reads it. Raises ``ValueError`` for a row
    whose settings no longer pass the current rules; the list skips such a row
    so that one stale view cannot take the whole tab strip down with it."""
    return LibraryViewResponse(
        id=view.id,
        name=view.name,
        is_shared=view.is_shared,
        is_mine=caller_id is not None and view.owner_user_id == caller_id,
        owner_name=owner_name,
        config=LibraryViewConfig.model_validate(view.config),
        updated_at=view.updated_at,
    )


def _require_caller(membership: OrgMembership) -> UUID:
    caller_id = _caller_id(membership)
    if caller_id is None:
        raise HTTPException(status_code=403, detail="Saved views need a signed-in user")
    return caller_id


async def _load_view(db: AsyncSession, org_id: UUID, view_id: UUID, caller_id: UUID) -> LibraryView:
    """A view the caller is allowed to see, or 404.

    Another person's private view answers 404, not 403: whether it exists is
    not the caller's business.
    """
    view = (
        await db.execute(
            select(LibraryView).where(
                LibraryView.id == view_id,
                LibraryView.organization_id == org_id,
            )
        )
    ).scalar_one_or_none()
    if view is None or not (view.is_shared or view.owner_user_id == caller_id):
        raise HTTPException(status_code=404, detail="View not found")
    return view


def _require_can_change(view: LibraryView, membership: OrgMembership, caller_id: UUID) -> None:
    if view.owner_user_id == caller_id:
        return
    if view.is_shared and membership.is_admin:
        return
    raise HTTPException(
        status_code=403,
        detail="Only the person who saved this view, or an organisation admin, can change it",
    )


async def _owner_name(db: AsyncSession, user_id: Optional[UUID]) -> Optional[str]:
    if user_id is None:
        return None
    row = (
        await db.execute(select(User.display_name, User.email).where(User.id == user_id))
    ).one_or_none()
    return (row[0] or row[1]) if row else None


@router.get(
    "/organizations/{org_id}/library-views",
    response_model=List[LibraryViewResponse],
)
async def list_library_views(
    org_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """The caller's own saved views and the organisation's shared ones."""
    caller_id = _caller_id(membership)
    visible = LibraryView.is_shared.is_(True)
    if caller_id is not None:
        visible = or_(visible, LibraryView.owner_user_id == caller_id)
    rows = (
        await db.execute(
            select(LibraryView, User.display_name, User.email)
            .outerjoin(User, User.id == LibraryView.owner_user_id)
            .where(LibraryView.organization_id == org_id, visible)
            .order_by(LibraryView.is_shared, func.lower(LibraryView.name))
        )
    ).all()
    views = []
    for view, display_name, email in rows:
        try:
            views.append(_to_response(view, display_name or email, caller_id))
        except ValueError:
            logger.warning("Saved library view %s has settings this version cannot read; left out of the list", view.id)
    return views


@router.post(
    "/organizations/{org_id}/library-views",
    response_model=LibraryViewResponse,
    status_code=201,
)
@rate_limit_write
async def create_library_view(
    request: Request,
    response: Response,
    org_id: UUID,
    body: LibraryViewCreate,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """Save a view. Any member may; sharing it needs the editor role."""
    caller_id = _require_caller(membership)
    if body.is_shared and not membership.is_editor:
        raise HTTPException(status_code=403, detail="Sharing a view needs the editor role")

    owned = (
        await db.execute(
            select(func.count()).select_from(LibraryView).where(
                LibraryView.organization_id == org_id,
                LibraryView.owner_user_id == caller_id,
            )
        )
    ).scalar_one()
    if owned >= MAX_VIEWS_PER_OWNER:
        raise HTTPException(
            status_code=409,
            detail=f"You have {MAX_VIEWS_PER_OWNER} saved views already; delete one first",
        )

    view = LibraryView(
        organization_id=org_id,
        owner_user_id=caller_id,
        name=body.name,
        is_shared=body.is_shared,
        config=body.config.model_dump(mode="json"),
    )
    db.add(view)
    await db.flush()
    await db.refresh(view)

    await log_entity_changes(
        db=db, organization_id=org_id, entity_type="library_view",
        entity_id=view.id, action="create", changed_by_user_id=caller_id,
        old_values={}, new_values=_audit_snapshot(view),
        tracked_fields=LIBRARY_VIEW_TRACKED_FIELDS,
        action_source=detect_action_source(request),
        request_id=get_request_id(request),
    )
    await db.commit()
    return _to_response(view, await _owner_name(db, caller_id), caller_id)


@router.patch(
    "/organizations/{org_id}/library-views/{view_id}",
    response_model=LibraryViewResponse,
)
@rate_limit_write
async def update_library_view(
    request: Request,
    response: Response,
    org_id: UUID,
    view_id: UUID,
    body: LibraryViewUpdate,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """Rename a view, share or unshare it, or replace its settings."""
    caller_id = _require_caller(membership)
    view = await _load_view(db, org_id, view_id, caller_id)
    _require_can_change(view, membership, caller_id)
    if body.is_shared and not view.is_shared and not membership.is_editor:
        raise HTTPException(status_code=403, detail="Sharing a view needs the editor role")
    stays_shared = view.is_shared and body.is_shared is not False
    if stays_shared and (body.name is not None or body.config is not None) and not membership.is_editor:
        # Changing a shared view changes what everybody opens, which is what
        # the editor rule on sharing is there to gate. Its owner can still
        # make it private again or delete it.
        raise HTTPException(status_code=403, detail="Changing a shared view needs the editor role")
    if body.is_shared is False and view.is_shared and view.owner_user_id != caller_id:
        # Made private by somebody else, a view would vanish from everyone but
        # its owner, and from everyone at all if the owner has left.
        raise HTTPException(
            status_code=403,
            detail="Only the person who saved this view can make it private; an admin can delete it",
        )

    old_values = _audit_snapshot(view)
    if body.name is not None:
        view.name = body.name
    if body.is_shared is not None:
        view.is_shared = body.is_shared
    if body.config is not None:
        view.config = body.config.model_dump(mode="json")
    await db.flush()
    await db.refresh(view)

    await log_entity_changes(
        db=db, organization_id=org_id, entity_type="library_view",
        entity_id=view.id, action="update", changed_by_user_id=caller_id,
        old_values=old_values, new_values=_audit_snapshot(view),
        tracked_fields=LIBRARY_VIEW_TRACKED_FIELDS,
        action_source=detect_action_source(request),
        request_id=get_request_id(request),
    )
    await db.commit()
    return _to_response(view, await _owner_name(db, view.owner_user_id), caller_id)


@router.delete(
    "/organizations/{org_id}/library-views/{view_id}",
    response_model=SuccessResponse,
)
@rate_limit_write
async def delete_library_view(
    request: Request,
    response: Response,
    org_id: UUID,
    view_id: UUID,
    membership: OrgMembership = Depends(require_org_role("viewer")),
    db: AsyncSession = Depends(get_db),
):
    """Delete a saved view. The controls and evidence it showed are untouched."""
    caller_id = _require_caller(membership)
    view = await _load_view(db, org_id, view_id, caller_id)
    _require_can_change(view, membership, caller_id)

    name = view.name
    await log_entity_changes(
        db=db, organization_id=org_id, entity_type="library_view",
        entity_id=view.id, action="delete", changed_by_user_id=caller_id,
        old_values=_audit_snapshot(view), new_values={},
        tracked_fields=LIBRARY_VIEW_TRACKED_FIELDS,
        action_source=detect_action_source(request),
        request_id=get_request_id(request),
    )
    await db.delete(view)
    await db.commit()
    return SuccessResponse(message=f"View '{name}' deleted")
