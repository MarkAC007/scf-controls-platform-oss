# SPDX-License-Identifier: AGPL-3.0-only
"""The person doing a task, and what happens to their tasks when they go.

A task is owned by a team and may name the person doing it. The named person
is tier 1 of the owner-resolution chain: while a task names somebody it is
theirs alone, in "My Tasks" and in notifications. That is right while they are
here, and it is the fault #822 was raised for once they are not: a task left
on somebody who has gone waits for nobody.

So when a member is removed from an organisation, the open tasks that name
them there are released. Each falls back to its team, and each carries a line
in its history saying who released it. Closed tasks are left as they are:
they are the record of who did the work.
"""
from typing import Optional
from uuid import UUID

from sqlalchemy import and_, select
from sqlalchemy.ext.asyncio import AsyncSession

from models import CLOSED_TASK_STATUSES, EvidenceCollectionTask
from services.audit_service import EVIDENCE_TASK_AUDIT_ENTITY_TYPE, log_entity_changes

_ASSIGNEE_ONLY = frozenset({'assigned_user_id'})


async def release_open_tasks(
    db: AsyncSession,
    organization_id: UUID,
    user_id: UUID,
    changed_by_user_id: Optional[UUID] = None,
    action_source: Optional[str] = None,
    request_id: Optional[UUID] = None,
) -> int:
    """Clear ``user_id`` from every open task in the organisation that names them.

    Adds to the caller's transaction and does not commit, so the release and
    whatever caused it (the removal of the member) land together or not at
    all. Returns how many tasks were released.
    """
    tasks = (await db.execute(
        select(EvidenceCollectionTask).where(
            and_(
                EvidenceCollectionTask.organization_id == organization_id,
                EvidenceCollectionTask.assigned_user_id == user_id,
                EvidenceCollectionTask.status.notin_(CLOSED_TASK_STATUSES),
            )
        )
    )).scalars().all()

    for task in tasks:
        task.assigned_user_id = None
        await log_entity_changes(
            db=db,
            organization_id=organization_id,
            entity_type=EVIDENCE_TASK_AUDIT_ENTITY_TYPE,
            entity_id=task.id,
            action='update',
            changed_by_user_id=changed_by_user_id,
            old_values={'assigned_user_id': user_id},
            new_values={'assigned_user_id': None},
            tracked_fields=_ASSIGNEE_ONLY,
            action_source=action_source,
            request_id=request_id,
        )
    return len(tasks)
