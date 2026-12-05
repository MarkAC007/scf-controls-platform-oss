# SPDX-License-Identifier: AGPL-3.0-only
"""
Evidence Collection Tasks API endpoints - manage evidence collection tasks and dashboard.
"""
import json
import logging

from fastapi import APIRouter, Depends, HTTPException, Request, status, Query
from fastapi.responses import Response
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, and_, or_, text, delete, func
from sqlalchemy.orm import selectinload
from typing import List, Optional
from uuid import UUID, uuid4
from datetime import date, datetime, timezone

from database import get_db
from user_display import user_label as _user_label
from auth import ROLE_HIERARCHY, require_auth, get_accessible_org_ids, verify_org_membership, User, _mask_email
from models import (
    CLOSED_TASK_STATUSES, TASK_CHECKLIST_LIMIT, Comment, EvidenceCollectionTask,
    EvidenceTaskChecklistItem, EvidenceTracking, Notification,
    OrganizationMember, Team, User as DBUser,
)
from services.audit_service import (
    EVIDENCE_TASK_AUDIT_ENTITY_TYPE,
    EVIDENCE_TASK_CHECKLIST_AUDIT_ENTITY_TYPE,
    EVIDENCE_TASK_CHECKLIST_TRACKED_FIELDS,
    EVIDENCE_TASK_HISTORY_TRACKED_FIELDS,
    create_audit_entry,
    detect_action_source,
    get_request_id,
    log_entity_changes,
)
from services.collection_date import advance_last_collection_date
from services.notifications import create_assignment_notification
from services.responsibility import my_task_filter
from services.task_numbers import next_task_number, task_display_id
from schemas import (
    EvidenceCollectionTaskCreate,
    EvidenceCollectionTaskUpdate,
    EvidenceCollectionTaskResponse,
    EvidenceTaskChecklistItemCreate,
    EvidenceTaskChecklistItemResponse,
    EvidenceTaskChecklistItemUpdate,
    SuccessResponse
)

logger = logging.getLogger(__name__)

router = APIRouter(
    tags=["evidence_tasks"],
    dependencies=[Depends(require_auth)]
)


# ---------------------------------------------------------------------------
# Tenancy helpers
#
# Evidence collection tasks carry `organization_id` since #822 phase 4, but it
# is denormalised from the parent EvidenceTracking row and the composite
# foreign key is what keeps the two in step. These helpers still authorise
# against the parent, so the authorisation decision reads the column the
# constraint is anchored on rather than a copy of it.
# ---------------------------------------------------------------------------

async def _resolve_task_access(
    task_id: UUID,
    current_user: User,
    db: AsyncSession,
    min_role: str = "viewer"
) -> EvidenceCollectionTask:
    """Load a task only if the caller may act on its owning organisation.

    A caller without viewer access gets the same 404 as a caller asking for a
    task that does not exist, so task IDs cannot be probed across tenants. A
    caller who *is* a member but lacks the required role gets a 403 — they can
    already see the task, so there is nothing left to leak.
    """
    result = await db.execute(
        select(EvidenceCollectionTask, EvidenceTracking.organization_id)
        .join(EvidenceTracking, EvidenceCollectionTask.evidence_tracking_id == EvidenceTracking.id)
        .where(EvidenceCollectionTask.id == task_id)
    )
    row = result.first()
    if row is None:
        raise HTTPException(status_code=404, detail="Task not found")

    task, organization_id = row

    try:
        membership = await verify_org_membership(organization_id, current_user, db, "viewer")
    except HTTPException:
        raise HTTPException(status_code=404, detail="Task not found")

    if not membership.has_role(min_role):
        raise HTTPException(
            status_code=403,
            detail=f"Access denied: requires '{min_role}' role on this organisation"
        )

    return task


async def _resolve_evidence_access(
    evidence_tracking_id: UUID,
    current_user: User,
    db: AsyncSession,
    min_role: str = "viewer"
) -> EvidenceTracking:
    """Load an evidence tracking record the caller may act on, else 404/403."""
    result = await db.execute(
        select(EvidenceTracking).where(EvidenceTracking.id == evidence_tracking_id)
    )
    evidence = result.scalar_one_or_none()
    if not evidence:
        raise HTTPException(status_code=404, detail="Evidence tracking record not found")

    try:
        membership = await verify_org_membership(evidence.organization_id, current_user, db, "viewer")
    except HTTPException:
        raise HTTPException(status_code=404, detail="Evidence tracking record not found")

    if not membership.has_role(min_role):
        raise HTTPException(
            status_code=403,
            detail=f"Access denied: requires '{min_role}' role on this organisation"
        )

    return evidence


async def _serialize_task_with_evidence(
    task: EvidenceCollectionTask,
    db: AsyncSession,
) -> dict:
    """Build the enriched task row the list and detail endpoints both return.

    Shared rather than inlined per endpoint so the two cannot drift: the detail
    page renders from the shape the list handed it, so a field present in one
    has to be present in the other.
    """
    user = None
    if task.assigned_user_id:
        user_result = await db.execute(
            select(DBUser).where(DBUser.id == task.assigned_user_id)
        )
        user = user_result.scalar_one_or_none()

    # Get evidence details
    evidence_result = await db.execute(
        # owner_user is a relationship; a lazy load here raises
        # MissingGreenlet under async SQLAlchemy (#781).
        select(EvidenceTracking)
        .options(selectinload(EvidenceTracking.owner_user))
        .where(EvidenceTracking.id == task.evidence_tracking_id)
    )
    evidence = evidence_result.scalar_one_or_none()

    return {
        "id": task.id,
        # The number people quote, and the same number ready to print.
        "task_number": task.task_number,
        "display_id": task_display_id(task.task_number),
        "evidence_tracking_id": task.evidence_tracking_id,
        # Lets a caller reading the multi-org union (no organization_id
        # param) tell which org each row belongs to.
        "organization_id": task.organization_id,
        "evidence_id": evidence.evidence_id if evidence else None,
        "task_type": task.task_type,
        "title": task.title,
        "description": task.description,
        "priority": task.priority,
        "due_date": task.due_date,
        "status": task.status,
        "assigned_user_id": task.assigned_user_id,
        # NULL means "inherit the evidence item's accountable team", which
        # is not the same as "no team" -- the UI has to be able to tell
        # them apart to render the inherited badge.
        "owning_team_id": task.owning_team_id,
        "completed_date": task.completed_date,
        "completion_notes": task.completion_notes,
        "dependencies": task.dependencies,
        "attachments": task.attachments,
        "auto_generated": task.auto_generated,
        "created_at": task.created_at,
        "frequency": evidence.frequency if evidence else None,
        "collecting_system": evidence.collecting_system if evidence else None,
        "method_of_collection": evidence.method_of_collection if evidence else None,
        # Resolved accountable owner, not the old free-text label (#781).
        # The key name is kept so TaskDashboard keeps rendering; what it
        # carries is now a person, which is the point of the change.
        "owner": _user_label(evidence.owner_user) if evidence else None,
        "assigned_user": {
            "id": user.id,
            "email": user.email,
            "display_name": user.display_name
        } if user else None
    }


async def _task_response(
    task: EvidenceCollectionTask,
    db: AsyncSession,
) -> dict:
    """Build the body the write endpoints (create, update, complete) return.

    One builder, carrying every field of `EvidenceCollectionTaskResponse`, so
    no field can be left out and reported as its schema default: the three
    endpoints each used to build their own dict without the type, priority,
    title and description, and answered `priority: "medium"`, `title: null`
    whatever was stored (#1283).
    """
    user = None
    if task.assigned_user_id:
        user_result = await db.execute(
            select(DBUser).where(DBUser.id == task.assigned_user_id)
        )
        user = user_result.scalar_one_or_none()

    return {
        "id": task.id,
        "task_number": task.task_number,
        "display_id": task_display_id(task.task_number),
        "evidence_tracking_id": task.evidence_tracking_id,
        "task_type": task.task_type,
        "title": task.title,
        "description": task.description,
        "priority": task.priority,
        "due_date": task.due_date,
        "status": task.status,
        "assigned_user_id": task.assigned_user_id,
        "owning_team_id": task.owning_team_id,
        "completed_date": task.completed_date,
        "completion_notes": task.completion_notes,
        "dependencies": task.dependencies,
        "attachments": task.attachments,
        "auto_generated": task.auto_generated,
        "created_at": task.created_at,
        "assigned_user": {
            "id": user.id,
            "email": user.email,
            "display_name": user.display_name
        } if user else None
    }


#: Task ids per counting query. An IN list binds one parameter per id, and the
#: driver allows 32,767; a large organisation's whole list stays well inside
#: that and is still counted in one query, rarely two.
_CHECKLIST_COUNT_BATCH = 5000


async def _attach_checklist_counts(db: AsyncSession, rows: List[dict]) -> List[dict]:
    """Add ``checklist_total`` and ``checklist_done`` to serialised task rows.

    One grouped query for all the rows, not one per task. A task with no steps
    reads 0 and 0. Nothing is asked when there are no rows.
    """
    for row in rows:
        row["checklist_total"] = 0
        row["checklist_done"] = 0
    if not rows:
        return rows

    by_id = {row["id"]: row for row in rows}
    ids = list(by_id)
    for start in range(0, len(ids), _CHECKLIST_COUNT_BATCH):
        batch = ids[start:start + _CHECKLIST_COUNT_BATCH]
        result = await db.execute(
            select(
                EvidenceTaskChecklistItem.task_id,
                func.count(EvidenceTaskChecklistItem.id),
                func.count(EvidenceTaskChecklistItem.id).filter(EvidenceTaskChecklistItem.done.is_(True)),
            )
            .where(EvidenceTaskChecklistItem.task_id.in_(batch))
            .group_by(EvidenceTaskChecklistItem.task_id)
        )
        for task_id, total, done in result.fetchall():
            row = by_id.get(task_id)
            if row is not None:
                row["checklist_total"] = int(total or 0)
                row["checklist_done"] = int(done or 0)
    return rows


@router.get("/api/evidence-tasks", response_model=List[dict])
async def list_evidence_tasks(
    status_filter: Optional[str] = Query(None, pattern="^(not_started|in_progress|completed|wont_do)$"),
    assigned_user_id: Optional[UUID] = None,
    overdue_only: bool = False,
    frameworks: Optional[List[str]] = Query(None, description="Filter by SCF framework mapping keys (OR logic)"),
    evidence_tracking_id: Optional[UUID] = Query(
        None, description="Only tasks belonging to this evidence tracking row"
    ),
    organization_id: Optional[UUID] = Query(
        None,
        description=(
            "Only tasks belonging to this organization. An organization the "
            "caller cannot access yields an empty list, indistinguishable "
            "from an org with no tasks."
        ),
    ),
    task_type: Optional[str] = Query(
        None,
        pattern="^(feasibility|setup|collection|review|documentation|issue)$",
        description="Only tasks of this type",
    ),
    assigned_to_me: bool = Query(
        False, description="Only tasks assigned to the caller"
    ),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_auth)
):
    """List evidence collection tasks with optional filters and evidence details.

    Every filter is applied in SQL. Callers must not fetch the unfiltered list
    and narrow it in the client: the response is unpaginated, so that pattern
    grows with the whole organisation's task count rather than with what is
    displayed.
    """
    # Tasks inherit tenancy from their parent EvidenceTracking row
    accessible_org_ids = await get_accessible_org_ids(current_user, db)
    if not accessible_org_ids:
        return []

    # Org-scoped callers (the Tasks page) must not see other orgs' tasks
    # commingled: a consultant on N client orgs viewing org A's Tasks page
    # gets org A's tasks only. Cross-org aggregation remains available by
    # omitting the parameter (personal "my work" style consumers).
    if organization_id is not None:
        if organization_id not in accessible_org_ids:
            # The UI always sends an org the caller can access, so this is
            # either a probe or a stale client. The response stays an empty
            # list (indistinguishable from an org with no tasks); the log line
            # is what lets support tell "no tasks" from "access refused".
            logger.warning(
                "SECURITY: user %s requested evidence tasks for inaccessible org %s",
                current_user.db_id or _mask_email(current_user.email),
                organization_id,
            )
            return []
        org_scope = [organization_id]
    else:
        org_scope = accessible_org_ids

    query = (
        select(EvidenceCollectionTask)
        .join(EvidenceTracking, EvidenceCollectionTask.evidence_tracking_id == EvidenceTracking.id)
        .where(EvidenceTracking.organization_id.in_(org_scope))
    )

    # Framework filter: 2-step JSONB pre-query
    # Step 1: find scf_ids for controls in the requested frameworks
    # Step 2: find ERL IDs that appear in those controls' evidence_requests arrays
    # Then filter tasks whose EvidenceTracking.evidence_id is in that ERL set
    if frameworks:
        framework_conditions = " OR ".join(
            f"framework_mappings ? :fw_{i}" for i in range(len(frameworks))
        )
        params = {f"fw_{i}": fw for i, fw in enumerate(frameworks)}
        scf_result = await db.execute(
            text(f"SELECT scf_id FROM scf_catalog_controls WHERE {framework_conditions}"),
            params
        )
        framework_scf_ids = [row[0] for row in scf_result.fetchall()]

        if not framework_scf_ids:
            return []

        erl_result = await db.execute(
            text("""
                SELECT DISTINCT ev_id
                FROM scf_catalog_controls,
                     jsonb_array_elements_text(evidence_requests) AS ev_id
                WHERE scf_id = ANY(:scf_ids)
            """),
            {"scf_ids": framework_scf_ids}
        )
        framework_erl_ids = [row[0] for row in erl_result.fetchall()]

        if not framework_erl_ids:
            return []

        query = query.where(EvidenceTracking.evidence_id.in_(framework_erl_ids))

    filters = []
    if status_filter:
        filters.append(EvidenceCollectionTask.status == status_filter)
    if assigned_user_id:
        filters.append(EvidenceCollectionTask.assigned_user_id == assigned_user_id)
    # Both of these were filtered client-side after fetching every task in the
    # org (#788): the evidence panel pulled the whole list to show one row's
    # tasks, and the tasks page pulled it again to filter by type in JS.
    if evidence_tracking_id:
        filters.append(EvidenceCollectionTask.evidence_tracking_id == evidence_tracking_id)
    if task_type:
        filters.append(EvidenceCollectionTask.task_type == task_type)
    # Server-resolved rather than an `assigned_user_id` the client supplies:
    # the frontend's auth context carries placeholder ids ('google_user') before
    # the profile fetch lands, and "my tasks" must never be one stale render away
    # from showing somebody else's queue (#788).
    if assigned_to_me:
        if not current_user.db_id:
            # Authenticated but not persisted (API-key service identity): no
            # task can be assigned to a row that does not exist.
            return []
        # Not `assigned_user_id == me` any more (#822 phase 4). A task whose
        # owner resolves only through a team must appear in that team's
        # people's queue -- otherwise `owning_team_id` is a column written and
        # never read, which is the defect #822 exists to fix. `my_task_filter`
        # is the notification resolution chain as SQL, tier 1 exclusivity
        # included: a task assigned to somebody stays theirs alone.
        filters.append(my_task_filter(UUID(current_user.db_id)))
    if overdue_only:
        filters.append(
            and_(
                EvidenceCollectionTask.due_date < date.today(),
                EvidenceCollectionTask.status.notin_(CLOSED_TASK_STATUSES)
            )
        )

    if filters:
        query = query.where(and_(*filters))

    query = query.order_by(EvidenceCollectionTask.due_date.asc())

    result = await db.execute(query)
    tasks = result.scalars().all()

    # Eagerly load user data and evidence details
    task_list = [await _serialize_task_with_evidence(task, db) for task in tasks]

    # How many steps each task has and how many are ticked, for the row's
    # "2/5": one query for the page, after the rows are built.
    return await _attach_checklist_counts(db, task_list)



#: What the API answers when the named assignee cannot take the task. One
#: sentence for every reason, so the answer does not tell a caller whether an
#: id belongs to somebody in another organisation or to nobody at all.
ASSIGNEE_REFUSED = (
    "The assignee must be a member of this organisation who can change tasks "
    "(an editor or an administrator)."
)


async def _require_assignable_member(db: AsyncSession, organization_id: UUID, user_id: UUID) -> None:
    """Refuse an assignee who could not do the task.

    A task may name the person doing it (the team stays its owner). That
    person has to be a member of the task's organisation, and an editor or an
    administrator there: a viewer would find the task in "My Tasks" with
    nothing they are allowed to do to it.

    The refusal is the same 422 and the same words whether the id is a viewer
    here, a member of another organisation, or nobody, so it cannot be used to
    learn who exists elsewhere.
    """
    role = (await db.execute(
        select(OrganizationMember.role).where(
            and_(
                OrganizationMember.organization_id == organization_id,
                OrganizationMember.user_id == user_id,
            )
        )
    )).scalar_one_or_none()
    if role is None or ROLE_HIERARCHY.get(role, 0) < ROLE_HIERARCHY["editor"]:
        raise HTTPException(status_code=422, detail=ASSIGNEE_REFUSED)


async def _notify_new_assignee(
    db: AsyncSession, task: EvidenceCollectionTask, actor_id: Optional[UUID]
) -> None:
    """Tell the person a task has just been given to.

    Called after the commit, so a notification that cannot be written never
    undoes the assignment. Nobody is told they assigned a task to themselves.
    """
    if task.assigned_user_id is None or task.assigned_user_id == actor_id:
        return
    await create_assignment_notification(
        db, task.assigned_user_id, 'task', task.id, actor_id
    )

@router.post("/api/evidence-tasks", response_model=EvidenceCollectionTaskResponse, status_code=status.HTTP_201_CREATED)
async def create_evidence_task(
    task_data: EvidenceCollectionTaskCreate,
    # Defaulted for the reason given on the PATCH route below: served requests
    # always carry it, and direct callers are not broken by a new argument.
    request: Request = None,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_auth)
):
    """Create a manual evidence collection task.

    Writes one ``create`` row to the audit log in the same transaction. The
    task has no created-by column, so that row is the only record of who made
    it, and it is where the task page's history starts.
    """
    # Verify evidence tracking exists and the caller may write to its organisation
    evidence = await _resolve_evidence_access(
        task_data.evidence_tracking_id, current_user, db, "editor"
    )

    # A new task may name the person doing it. The team is still the owner:
    # it comes from `owning_team_id` below, or is inherited from the parent
    # evidence item's accountable team, and it is who the task falls back to
    # when the person is cleared.
    if task_data.assigned_user_id is not None:
        await _require_assignable_member(
            db, evidence.organization_id, task_data.assigned_user_id
        )

    # Create task with enhanced fields
    # #822 phase 4. The create schema accepts an owning team, so the create
    # path has to write it -- a field the API accepts and silently drops is
    # the same defect as a column nothing reads, just one layer up. Validated
    # exactly as the PATCH path validates it, and for the same reason: the
    # composite foreign key `fk_evidence_collection_tasks_team_org` already
    # makes a cross-tenant team unrepresentable, so this lookup buys a 400 the
    # caller can act on instead of a 500 from a constraint violation.
    if task_data.owning_team_id is not None:
        owning_team = (await db.execute(
            select(Team).where(
                and_(
                    Team.id == task_data.owning_team_id,
                    Team.organization_id == evidence.organization_id,
                )
            )
        )).scalar_one_or_none()
        if owning_team is None:
            raise HTTPException(
                status_code=400,
                detail="Owning team not found in this organisation",
            )
        if not owning_team.is_active:
            raise HTTPException(
                status_code=400,
                detail="Owning team is archived and cannot take new work",
            )

    # The next number in this organisation, taken last, once nothing can still
    # refuse the request: the counter row stays locked until the commit below.
    task_number = await next_task_number(db, evidence.organization_id)

    task = EvidenceCollectionTask(
        evidence_tracking_id=task_data.evidence_tracking_id,
        # Denormalised from the parent, never from the caller (#822 §6). The
        # composite foreign key checks the two agree, so a request that named
        # another tenant's evidence item could not smuggle its own org in here
        # — but taking it from the request would still be asking the client a
        # question the parent already answers.
        organization_id=evidence.organization_id,
        due_date=task_data.due_date,
        status=task_data.status,
        # `None` means inherit the parent evidence item's accountable team.
        owning_team_id=task_data.owning_team_id,
        # The person doing it, when one is named. `None` leaves it to the team.
        assigned_user_id=task_data.assigned_user_id,
        task_type=task_data.task_type,
        title=task_data.title,
        description=task_data.description,
        priority=task_data.priority,
        completion_notes=task_data.completion_notes,
        dependencies=task_data.dependencies or [],
        attachments=task_data.attachments or [],
        auto_generated=False,
        # Minted here rather than left to the column default, which is only
        # applied when the row is flushed: the creation row below has to name
        # the task, and both are added before the one commit.
        id=uuid4(),
        task_number=task_number,
    )
    db.add(task)

    # One row for the creation, not one per field: the history wants "created
    # by", and what the task started as travels in the row's new value. A
    # caller with no user record (the platform key) still gets the row, with
    # nobody named.
    await create_audit_entry(
        db=db,
        organization_id=task.organization_id,
        entity_type=EVIDENCE_TASK_AUDIT_ENTITY_TYPE,
        entity_id=task.id,
        action='create',
        changed_by_user_id=UUID(current_user.db_id) if current_user.db_id else None,
        new_value=json.dumps({
            "title": task.title,
            "status": task.status,
            "due_date": task.due_date.isoformat() if task.due_date else None,
            "priority": task.priority,
            "task_type": task.task_type,
            "evidence_tracking_id": str(task.evidence_tracking_id),
            # Who it was made for, when a person was named: the history says
            # so on the creation line rather than as a separate change.
            "assigned_user_id": str(task.assigned_user_id) if task.assigned_user_id else None,
        }),
        action_source=detect_action_source(request) if request else None,
        request_id=get_request_id(request) if request else None,
    )

    await db.commit()
    await db.refresh(task)

    response = await _task_response(task, db)
    await _notify_new_assignee(
        db, task, UUID(current_user.db_id) if current_user.db_id else None
    )
    return response


@router.get("/api/evidence-tasks/{task_id}", response_model=dict)
async def get_evidence_task(
    task_id: UUID,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_auth)
):
    """Fetch one evidence collection task, enriched exactly as the list rows are.

    `TaskDetailPage` reads this. Without it the request matched the PATCH
    route's path with the wrong method, and the detail view rendered the
    literal string "Method Not Allowed" instead of a task.

    Authorisation goes through `_resolve_task_access` at viewer, so a task in
    an organisation the caller cannot reach is reported as not found rather
    than as forbidden: an indistinguishable 404 is what stops task ids being
    probed across tenants (#748).
    """
    task = await _resolve_task_access(task_id, current_user, db, "viewer")

    row = await _serialize_task_with_evidence(task, db)
    # The same step counts the list rows carry, so the page reads one shape.
    await _attach_checklist_counts(db, [row])
    return row


@router.patch("/api/evidence-tasks/{task_id}", response_model=EvidenceCollectionTaskResponse)
async def update_evidence_task(
    task_id: UUID,
    task_update: EvidenceCollectionTaskUpdate,
    # Defaulted rather than required. FastAPI injects this from the annotation
    # and ignores the default, so served requests always carry provenance; the
    # default exists because this endpoint is also called directly, and adding
    # a required positional argument would have been a breaking change to a
    # signature #822 says to extend additively.
    request: Request = None,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_auth)
):
    """Update an evidence collection task.

    #822 phase 4 extends this with ``owning_team_id`` — the task's team
    override. **Additive**: every existing field keeps the contract it had, and
    a caller that does not send ``owning_team_id`` leaves it exactly as it was.

    ``owning_team_id`` needs care that no other field on this model needs,
    because ``null`` is a *meaningful value* rather than an absence:

    * **omitted** — leave the override as it stands.
    * **null** — clear the override, so the task inherits its parent evidence
      item's accountable team. This is the common case and the default state.
    * **a team id** — override, for the setup / collection / review split,
      which on one evidence item is routinely three different functions.

    The ``if x is not None`` idiom the rest of this function uses cannot
    express that, so this one field is read from ``model_fields_set``. Doing it
    the other way round — a sentinel default — would change the OpenAPI schema
    every existing client is generated from.

    **Requires editor**, as it already did, which is #822's permission for
    assigning items to teams. Team membership is not consulted in the
    authorisation decision anywhere in this function: a team is an ownership
    label, and being somebody's primary must not grant a capability their org
    role denies.
    """
    task = await _resolve_task_access(task_id, current_user, db, "editor")
    actor_id = UUID(current_user.db_id) if current_user.db_id else None
    old_tracked = {
        f: getattr(task, f) for f in EVIDENCE_TASK_HISTORY_TRACKED_FIELDS
    }

    # The assignee is the person doing the task; the team stays its owner.
    # Three things can arrive, and `model_fields_set` is what tells them apart,
    # because the `is not None` idiom used by every other field below reads an
    # explicit `null` and an absent key identically:
    #
    #   - the key is absent: the assignee is left as it is;
    #   - `null`: the assignee is cleared and the task falls back to its team.
    #     This must always work, whoever the stored person is: a stored
    #     assignee is tier 1 of the owner-resolution chain, so a task held by
    #     someone who has left would notify that account for good otherwise;
    #   - an id: the task is given to that person, who must be able to do it.
    assignee_supplied = 'assigned_user_id' in task_update.model_fields_set
    # Echoing the stored value back is not an assignment. A client that PATCHes
    # an object it fetched re-sends the fields it read, and the stored person
    # may since have become a viewer or left the organisation; refusing the
    # echo would make such a task uneditable until its assignee was cleared.
    # Only a value that DIFFERS from the stored one is checked.
    assignee_unchanged = (
        assignee_supplied
        and task.assigned_user_id is not None
        and str(task_update.assigned_user_id) == str(task.assigned_user_id)
    )
    if assignee_supplied and task_update.assigned_user_id is not None and not assignee_unchanged:
        await _require_assignable_member(
            db, task.organization_id, task_update.assigned_user_id
        )

    # `model_fields_set` distinguishes an omitted field from an explicit null;
    # see the docstring. Everything below this block keeps the `is not None`
    # contract it has always had.
    owning_team_supplied = 'owning_team_id' in task_update.model_fields_set
    if owning_team_supplied and task_update.owning_team_id is not None:
        # The composite foreign key `fk_evidence_collection_tasks_team_org`
        # already makes a cross-tenant team unrepresentable, so this lookup is
        # not the isolation control — it is the difference between a 400 the
        # caller can act on and a 500 from a constraint violation. A team from
        # another organisation is reported as not found rather than as
        # forbidden: its existence is not this caller's to learn.
        team = (await db.execute(
            select(Team).where(
                and_(
                    Team.id == task_update.owning_team_id,
                    Team.organization_id == task.organization_id,
                )
            )
        )).scalar_one_or_none()
        if team is None:
            raise HTTPException(
                status_code=400,
                detail="Owning team not found in this organisation",
            )
        if not team.is_active:
            # Archived teams keep their historical assignments (that is the
            # point of archiving rather than deleting) but must not collect
            # new ones, or an org tidying up its structure would silently
            # route fresh work to a team it has stood down.
            raise HTTPException(
                status_code=400,
                detail="Owning team is archived and cannot take new work",
            )

    # Update fields
    previous_status = task.status
    if owning_team_supplied:
        task.owning_team_id = task_update.owning_team_id
    if task_update.due_date is not None:
        task.due_date = task_update.due_date
    if task_update.status is not None:
        task.status = task_update.status
    if task_update.task_type is not None:
        task.task_type = task_update.task_type
    if task_update.priority is not None:
        task.priority = task_update.priority
    if task_update.title is not None:
        task.title = task_update.title
    if task_update.description is not None:
        task.description = task_update.description
    if task_update.completion_notes is not None:
        task.completion_notes = task_update.completion_notes
    if task_update.completed_date is not None:
        task.completed_date = task_update.completed_date
    elif task.status != previous_status:
        # The completion date follows the status when the caller does not name
        # one (#1268): "Mark completed" on the task page patches the status and
        # nothing else, and used to leave a completed task with no date. A task
        # moved out of completed loses its date, as a reopened deficiency does;
        # completing it again stamps a fresh one. Unlike POST .../complete this
        # does not move the evidence item's last collection date.
        if task.status == 'completed':
            task.completed_date = date.today()
        elif previous_status == 'completed':
            task.completed_date = None
    if assignee_supplied and not assignee_unchanged:
        # A clear (`null`) or a new person, checked above. An echo of the
        # stored value is not written, so it leaves no audit row for a change
        # that did not happen.
        task.assigned_user_id = task_update.assigned_user_id
    if task_update.dependencies is not None:
        task.dependencies = task_update.dependencies
    if task_update.attachments is not None:
        task.attachments = task_update.attachments

    # Every assignment mutation is auditable (#822). Team membership is
    # mutable and unversioned, so without this the question "who owned this
    # task in March?" has no answer -- today's membership silently overwrites
    # March's. The same call records the task's history: a change of status,
    # due date, priority or title, which the task page reads back.
    # `log_entity_changes` emits nothing for a field whose value did not
    # change, so a PATCH that only edits the description writes no rows, and
    # a client that sends a whole fetched object back writes none either.
    await log_entity_changes(
        db=db,
        organization_id=task.organization_id,
        entity_type=EVIDENCE_TASK_AUDIT_ENTITY_TYPE,
        entity_id=task.id,
        action='update',
        changed_by_user_id=actor_id,
        old_values=old_tracked,
        new_values={
            f: getattr(task, f) for f in EVIDENCE_TASK_HISTORY_TRACKED_FIELDS
        },
        tracked_fields=EVIDENCE_TASK_HISTORY_TRACKED_FIELDS,
        action_source=detect_action_source(request) if request else None,
        request_id=get_request_id(request) if request else None,
    )

    await db.commit()
    await db.refresh(task)

    response = await _task_response(task, db)
    if task.assigned_user_id != old_tracked['assigned_user_id']:
        await _notify_new_assignee(db, task, actor_id)
    return response


@router.delete("/api/evidence-tasks/{task_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_evidence_task(
    task_id: UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_auth)
):
    """Permanently delete an evidence collection task.

    Admin-only on the task's organisation: a task is a scheduling record, so
    removing one is an administrative correction (a duplicate, a task minted
    against a mistaken frequency), not day-to-day editing. Editors close tasks
    with `completed` or `wont_do` instead — those keep the history.

    Comments are polymorphic (`commentable_type`/`commentable_id`, no foreign
    key), so nothing cascades them: the thread is removed here, in the same
    transaction, or it would sit orphaned under a task id nothing resolves.
    Notifications that point at the task (`reference_type='task'`) go the same
    way, for the same reason. The audit entry is written in that transaction
    too, so the trail can never show a task vanishing without saying who
    removed it — which is why a caller with no user record (the platform
    master key) is refused rather than crashing on the audit write.
    """
    if not current_user.db_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Deleting a task requires a signed-in user; the platform API key cannot be audited as a person.",
        )
    task = await _resolve_task_access(task_id, current_user, db, "admin")

    # The thread goes with the task, and the trail says whose words went:
    # a deleted set of other people's comments must not be invisible.
    removed = await db.execute(
        delete(Comment)
        .where(
            and_(
                Comment.commentable_type == 'task',
                Comment.commentable_id == task.id,
            )
        )
        .returning(Comment.id)
    )
    comment_ids = [str(row[0]) for row in (removed.all() or [])]

    notifications_removed = await db.execute(
        delete(Notification)
        .where(
            and_(
                Notification.organization_id == task.organization_id,
                Notification.reference_type == 'task',
                Notification.reference_id == task.id,
            )
        )
        .returning(Notification.id)
    )
    notifications_deleted = len(notifications_removed.all() or [])

    await create_audit_entry(
        db=db,
        organization_id=task.organization_id,
        # Filed with the rest of the task's history. It used to be written
        # as 'evidence_task', which a filter on the task's own entity type
        # did not find.
        entity_type=EVIDENCE_TASK_AUDIT_ENTITY_TYPE,
        entity_id=task.id,
        action='delete',
        changed_by_user_id=UUID(current_user.db_id),
        old_value=json.dumps({
            "title": task.title,
            "status": task.status,
            "due_date": task.due_date.isoformat() if task.due_date else None,
            "evidence_tracking_id": str(task.evidence_tracking_id),
            "auto_generated": task.auto_generated,
            "comments_deleted": len(comment_ids),
            "comment_ids": comment_ids,
            "notifications_deleted": notifications_deleted,
        }),
        action_source=detect_action_source(request),
        request_id=get_request_id(request),
    )
    await db.delete(task)
    await db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/api/evidence-tasks/{task_id}/complete", response_model=EvidenceCollectionTaskResponse)
async def complete_evidence_task(
    task_id: UUID,
    completion_notes: Optional[str] = None,
    # Defaulted for the reason given on the PATCH route above.
    request: Request = None,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_auth)
):
    """Mark an evidence collection task as completed."""
    task = await _resolve_task_access(task_id, current_user, db, "editor")
    previous_status = task.status

    # Update task
    task.status = 'completed'
    task.completed_date = date.today()
    if completion_notes:
        task.completion_notes = completion_notes

    # Update evidence tracking last_collection_date ONLY for 'collection' type tasks
    # Other task types (feasibility, setup, review, documentation, issue) should not
    # update the actual evidence collection date
    if task.task_type == 'collection':
        result = await db.execute(
            select(EvidenceTracking).where(EvidenceTracking.id == task.evidence_tracking_id)
        )
        evidence = result.scalar_one_or_none()
        # Today, because completing a collection task IS a person saying they
        # collected it today — unlike an upload, which may be carrying old
        # paperwork. Routed through the shared helper for the monotonic guard
        # only: closing a task must never walk the column backwards behind a
        # more recent collection (#57).
        advance_last_collection_date(evidence, date.today())

    # The same history row a PATCH to completed writes, so a task closed
    # through this route is not a gap in its own history. Nothing is written
    # when the task was already completed.
    await log_entity_changes(
        db=db,
        organization_id=task.organization_id,
        entity_type=EVIDENCE_TASK_AUDIT_ENTITY_TYPE,
        entity_id=task.id,
        action='update',
        changed_by_user_id=UUID(current_user.db_id) if current_user.db_id else None,
        old_values={'status': previous_status},
        new_values={'status': task.status},
        tracked_fields=EVIDENCE_TASK_HISTORY_TRACKED_FIELDS,
        action_source=detect_action_source(request) if request else None,
        request_id=get_request_id(request) if request else None,
    )

    await db.commit()
    await db.refresh(task)

    return await _task_response(task, db)


# ---------------------------------------------------------------------------
# Checklist steps
#
# A task's steps, each ticked or not. Who may do what is the task's own rule:
# a viewer of the task's organisation reads them, an editor or an
# administrator changes them, and a task in an organisation the caller cannot
# reach answers 404 exactly as the task does. A task can be completed with
# steps unticked (decided 2026-12-04); nothing here or on the task's own
# routes refuses that.
#
# Every write is audited under the step's own entity type, never the task's,
# so a tick does not appear in the task's Activity feed.
# ---------------------------------------------------------------------------

#: What the API answers when a task already has the most steps it may have.
CHECKLIST_LIMIT_REACHED = (
    f"A task can have at most {TASK_CHECKLIST_LIMIT} steps. "
    "Remove one before adding another."
)

#: A step that is not on this task, or no step at all: one answer for both.
CHECKLIST_ITEM_NOT_FOUND = "Step not found"


def _actor_id(current_user: User) -> Optional[UUID]:
    """The caller's user id, or None for the platform key (no user record)."""
    return UUID(current_user.db_id) if current_user.db_id else None


def _checklist_item_body(item: EvidenceTaskChecklistItem, done_by: Optional[DBUser]) -> dict:
    """One step as the API returns it, with the name of whoever ticked it."""
    return {
        "id": item.id,
        "task_id": item.task_id,
        "position": item.position,
        "text": item.text,
        "done": bool(item.done),
        "done_by_user_id": item.done_by_user_id,
        "done_by_name": _user_label(done_by) if item.done_by_user_id else None,
        "done_at": item.done_at,
        "created_at": item.created_at,
        "updated_at": item.updated_at,
    }


async def _checklist_item_response(db: AsyncSession, item: EvidenceTaskChecklistItem) -> dict:
    """The body for one step, looking up the name of whoever ticked it."""
    done_by = None
    if item.done_by_user_id:
        done_by = (await db.execute(
            select(DBUser).where(DBUser.id == item.done_by_user_id)
        )).scalar_one_or_none()
    return _checklist_item_body(item, done_by)


async def _checklist_item_on_task(
    db: AsyncSession, task: EvidenceCollectionTask, item_id: UUID
) -> EvidenceTaskChecklistItem:
    """The step, only if it belongs to this task; else 404.

    Scoped by the task as well as the id, so a step id from another task (or
    another organisation) cannot be reached through a task the caller may edit.
    """
    item = (await db.execute(
        select(EvidenceTaskChecklistItem).where(
            and_(
                EvidenceTaskChecklistItem.id == item_id,
                EvidenceTaskChecklistItem.task_id == task.id,
            )
        )
    )).scalar_one_or_none()
    if item is None:
        raise HTTPException(status_code=404, detail=CHECKLIST_ITEM_NOT_FOUND)
    return item


@router.get(
    "/api/evidence-tasks/{task_id}/checklist",
    response_model=List[EvidenceTaskChecklistItemResponse],
)
async def list_task_checklist(
    task_id: UUID,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_auth),
):
    """A task's steps in order, each with who ticked it and when."""
    task = await _resolve_task_access(task_id, current_user, db, "viewer")

    result = await db.execute(
        select(EvidenceTaskChecklistItem, DBUser)
        .outerjoin(DBUser, DBUser.id == EvidenceTaskChecklistItem.done_by_user_id)
        .where(EvidenceTaskChecklistItem.task_id == task.id)
        .order_by(EvidenceTaskChecklistItem.position.asc())
    )
    return [_checklist_item_body(item, done_by) for item, done_by in result.fetchall()]


@router.post(
    "/api/evidence-tasks/{task_id}/checklist",
    response_model=EvidenceTaskChecklistItemResponse,
    status_code=status.HTTP_201_CREATED,
)
async def add_task_checklist_item(
    task_id: UUID,
    payload: EvidenceTaskChecklistItemCreate,
    request: Request = None,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_auth),
):
    """Add a step at the end of a task's checklist.

    The task row is locked before the steps are counted, so two adds at the
    same moment are taken one after the other: both land, at different
    positions, and the limit cannot be passed by racing it. The unique
    constraint on (task, position) is the database's own guarantee of the same.
    """
    task = await _resolve_task_access(task_id, current_user, db, "editor")

    await db.execute(
        select(EvidenceCollectionTask.id)
        .where(EvidenceCollectionTask.id == task.id)
        .with_for_update()
    )
    counted = (await db.execute(
        select(
            func.count(EvidenceTaskChecklistItem.id),
            func.max(EvidenceTaskChecklistItem.position),
        ).where(EvidenceTaskChecklistItem.task_id == task.id)
    )).first()
    count, last_position = counted if counted else (0, None)
    if (count or 0) >= TASK_CHECKLIST_LIMIT:
        raise HTTPException(status_code=422, detail=CHECKLIST_LIMIT_REACHED)

    actor_id = _actor_id(current_user)
    item = EvidenceTaskChecklistItem(
        # Minted here so the audit row below can name it before the flush.
        id=uuid4(),
        task_id=task.id,
        # From the task, never from the caller.
        organization_id=task.organization_id,
        position=(last_position or 0) + 1,
        text=payload.text,
        done=False,
        created_by_user_id=actor_id,
    )
    db.add(item)

    await create_audit_entry(
        db=db,
        organization_id=task.organization_id,
        entity_type=EVIDENCE_TASK_CHECKLIST_AUDIT_ENTITY_TYPE,
        entity_id=item.id,
        action='create',
        changed_by_user_id=actor_id,
        new_value=json.dumps({
            "task_id": str(task.id),
            "text": item.text,
            "position": item.position,
        }),
        action_source=detect_action_source(request) if request else None,
        request_id=get_request_id(request) if request else None,
    )

    await db.commit()
    await db.refresh(item)
    return _checklist_item_body(item, None)


@router.patch(
    "/api/evidence-tasks/{task_id}/checklist/{item_id}",
    response_model=EvidenceTaskChecklistItemResponse,
)
async def update_task_checklist_item(
    task_id: UUID,
    item_id: UUID,
    payload: EvidenceTaskChecklistItemUpdate,
    request: Request = None,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_auth),
):
    """Change a step's wording, or tick or untick it.

    Ticking records who and when; unticking clears both. A request that
    changes nothing (the same wording, a tick on a ticked step) writes
    nothing: no update, no audit row, and the step is returned as it is.
    """
    task = await _resolve_task_access(task_id, current_user, db, "editor")
    item = await _checklist_item_on_task(db, task, item_id)

    sent = payload.model_fields_set
    old_values = {"text": item.text, "done": bool(item.done)}
    changed = False

    if "text" in sent and payload.text is not None and payload.text != item.text:
        item.text = payload.text
        changed = True
    if "done" in sent and payload.done is not None and payload.done != bool(item.done):
        item.done = payload.done
        if payload.done:
            item.done_by_user_id = _actor_id(current_user)
            # Naive UTC, as the column stores every time; the response schema
            # marks it as UTC on the way out.
            item.done_at = datetime.now(timezone.utc).replace(tzinfo=None)
        else:
            item.done_by_user_id = None
            item.done_at = None
        changed = True

    if not changed:
        return await _checklist_item_response(db, item)

    await log_entity_changes(
        db=db,
        organization_id=task.organization_id,
        entity_type=EVIDENCE_TASK_CHECKLIST_AUDIT_ENTITY_TYPE,
        entity_id=item.id,
        action='update',
        changed_by_user_id=_actor_id(current_user),
        old_values=old_values,
        new_values={"text": item.text, "done": bool(item.done)},
        tracked_fields=EVIDENCE_TASK_CHECKLIST_TRACKED_FIELDS,
        action_source=detect_action_source(request) if request else None,
        request_id=get_request_id(request) if request else None,
    )

    await db.commit()
    await db.refresh(item)
    return await _checklist_item_response(db, item)


@router.delete(
    "/api/evidence-tasks/{task_id}/checklist/{item_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def delete_task_checklist_item(
    task_id: UUID,
    item_id: UUID,
    request: Request = None,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_auth),
):
    """Remove a step. The others keep their positions."""
    task = await _resolve_task_access(task_id, current_user, db, "editor")
    item = await _checklist_item_on_task(db, task, item_id)

    await create_audit_entry(
        db=db,
        organization_id=task.organization_id,
        entity_type=EVIDENCE_TASK_CHECKLIST_AUDIT_ENTITY_TYPE,
        entity_id=item.id,
        action='delete',
        changed_by_user_id=_actor_id(current_user),
        old_value=json.dumps({
            "task_id": str(task.id),
            "text": item.text,
            "position": item.position,
            "done": bool(item.done),
        }),
        action_source=detect_action_source(request) if request else None,
        request_id=get_request_id(request) if request else None,
    )
    await db.delete(item)
    await db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/api/users/me/dashboard", response_model=dict)
async def get_my_dashboard(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_auth)
):
    """Get current user's task dashboard with counts and upcoming tasks.

    "Mine" here means the same thing it means to the notifier (#822 phase 4):
    assigned to me, or -- when nobody is assigned -- owned by a team I am the
    primary or delegate of. A person who is told about a task by email and
    then cannot find it on their own dashboard has been given a notification
    system, not an ownership model.
    """
    empty_dashboard = {
        "total_tasks": 0,
        "not_started": 0,
        "in_progress": 0,
        "completed": 0,
        "wont_do": 0,
        "overdue": 0,
        "upcoming_tasks": []
    }

    if not current_user.db_id:
        return empty_dashboard

    # Assignments can outlive membership — scope to orgs the caller can still access
    accessible_org_ids = await get_accessible_org_ids(current_user, db)
    if not accessible_org_ids:
        return empty_dashboard

    user_id = UUID(current_user.db_id)

    # Get all tasks for user
    mine = my_task_filter(user_id)

    result = await db.execute(
        select(EvidenceCollectionTask)
        .join(EvidenceTracking, EvidenceCollectionTask.evidence_tracking_id == EvidenceTracking.id)
        .where(mine)
        .where(EvidenceTracking.organization_id.in_(accessible_org_ids))
    )
    all_tasks = result.scalars().all()

    # Calculate counts
    total = len(all_tasks)
    not_started = sum(1 for t in all_tasks if t.status == 'not_started')
    in_progress = sum(1 for t in all_tasks if t.status == 'in_progress')
    completed = sum(1 for t in all_tasks if t.status == 'completed')
    wont_do = sum(1 for t in all_tasks if t.status == 'wont_do')
    overdue = sum(
        1 for t in all_tasks
        if t.due_date < date.today() and t.status not in CLOSED_TASK_STATUSES
    )

    # Get upcoming tasks (next 30 days, not completed)
    result = await db.execute(
        select(EvidenceCollectionTask)
        .join(EvidenceTracking, EvidenceCollectionTask.evidence_tracking_id == EvidenceTracking.id)
        .where(
            and_(
                mine,
                EvidenceCollectionTask.status.notin_(CLOSED_TASK_STATUSES),
                EvidenceCollectionTask.due_date >= date.today(),
                EvidenceTracking.organization_id.in_(accessible_org_ids)
            )
        )
        .order_by(EvidenceCollectionTask.due_date.asc())
        .limit(10)
    )
    upcoming = result.scalars().all()

    upcoming_list = []
    for task in upcoming:
        # Get evidence info with details
        evidence_result = await db.execute(
            # owner_user is a relationship; a lazy load here raises
            # MissingGreenlet under async SQLAlchemy (#781).
            select(EvidenceTracking)
            .options(selectinload(EvidenceTracking.owner_user))
            .where(EvidenceTracking.id == task.evidence_tracking_id)
        )
        evidence = evidence_result.scalar_one_or_none()

        upcoming_list.append({
            "id": task.id,
            "evidence_tracking_id": task.evidence_tracking_id,
            "evidence_id": evidence.evidence_id if evidence else None,
            "task_type": task.task_type,
            "title": task.title,
            "description": task.description,
            "priority": task.priority,
            "due_date": task.due_date,
            "status": task.status,
            "days_until_due": (task.due_date - date.today()).days,
            "dependencies": task.dependencies,
            "attachments": task.attachments,
            "frequency": evidence.frequency if evidence else None,
            "collecting_system": evidence.collecting_system if evidence else None,
            "method_of_collection": evidence.method_of_collection if evidence else None,
            "owner": _user_label(evidence.owner_user) if evidence else None
        })

    return {
        "total_tasks": total,
        "not_started": not_started,
        "in_progress": in_progress,
        "completed": completed,
        "wont_do": wont_do,
        "overdue": overdue,
        "upcoming_tasks": upcoming_list
    }
