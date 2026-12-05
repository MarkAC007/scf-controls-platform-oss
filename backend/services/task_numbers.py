# SPDX-License-Identifier: AGPL-3.0-only
"""Task numbers: the short id a person reads (TSK-0142).

A task's key is its UUID. Its number is for people: unique inside an
organisation, counted from 1, never changed and never given to another task.

* ``next_task_number`` hands out the next number for an organisation. Every
  insert of a task calls it, in the transaction that inserts the task.
* ``number_restored_tasks`` prepares the task rows of a backup for a restore,
  which may predate numbering or carry numbers this database already uses.
"""
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from models import EvidenceCollectionTask, EvidenceTaskCounter, Organization

TASK_ID_PREFIX = "TSK-"
#: Padded so a short list lines up; a number past 9999 is simply longer.
TASK_ID_MIN_DIGITS = 4


def task_display_id(task_number: Optional[int]) -> Optional[str]:
    """``142`` -> ``TSK-0142``. ``None`` stays ``None``."""
    if task_number is None:
        return None
    return f"{TASK_ID_PREFIX}{task_number:0{TASK_ID_MIN_DIGITS}d}"


async def next_task_number(db: AsyncSession, organization_id: UUID) -> int:
    """Take the next task number in an organisation.

    One statement: the organisation's first task inserts the counter at 1, any
    later one adds 1 to it. Either way the counter row stays locked until the
    caller's transaction ends, so a second create waits and takes the number
    after, and a create that rolls back gives its number back.
    """
    statement = (
        pg_insert(EvidenceTaskCounter)
        .values(organization_id=organization_id, last_number=1)
        .on_conflict_do_update(
            index_elements=[EvidenceTaskCounter.organization_id],
            set_={"last_number": EvidenceTaskCounter.last_number + 1},
        )
        .returning(EvidenceTaskCounter.last_number)
    )
    return (await db.execute(statement)).scalar_one()


def _as_uuid(value: Any) -> Optional[UUID]:
    if isinstance(value, UUID):
        return value
    try:
        return UUID(str(value))
    except (ValueError, TypeError, AttributeError):
        return None


#: The column is a 32-bit integer.
_MAX_TASK_NUMBER = 2_147_483_647


def _as_number(value: Any) -> Optional[int]:
    """A usable task number from a backup row, or None.

    Only a whole number the column can hold counts. Anything else (a fraction,
    text that is not digits, ``true``, a number out of range) is treated as no
    number, and the row is given the next one.
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, str) and value.isascii() and value.isdigit():
        value = int(value)
    if not isinstance(value, int):
        return None
    return value if 1 <= value <= _MAX_TASK_NUMBER else None


def plan_restored_task_numbers(
    rows: List[Dict[str, Any]],
    existing: Dict[UUID, Tuple[UUID, int]],
    taken: Dict[UUID, Set[int]],
    last: Dict[UUID, int],
) -> Tuple[List[Dict[str, Any]], Dict[UUID, int]]:
    """Decide the number each restored task row is written with.

    ``existing`` holds, for each row already in the database, the organisation
    and number it has there; ``taken`` the numbers in use in each organisation;
    ``last`` each organisation's counter. Returns the rows to restore and the
    least each counter must then be.

    * A task already in the database keeps the number it has, whatever the
      backup says: the row is written with the stored number. (It cannot be
      written with none: PostgreSQL checks the row it would insert before it
      finds the row already there.)
    * A task being put back keeps the number the backup gives it when that
      number is free, so TSK-0142 comes back as TSK-0142.
    * A task with no number (a backup from before numbering), or whose number
      another task now has, takes the next number after everything in use, in
      the order the tasks were created.

    A row whose organisation has no counter in ``last`` (it names none, or one
    this database does not hold) is passed through untouched: the restore
    refuses or drops it on its own grounds.
    """
    out: List[Dict[str, Any]] = []
    used: Dict[UUID, Set[int]] = {org: set(taken.get(org, ())) for org in last}
    unnumbered: Dict[UUID, List[Dict[str, Any]]] = {}

    for row in rows:
        copy = dict(row)
        out.append(copy)
        row_id = _as_uuid(copy.get("id"))
        org = _as_uuid(copy.get("organization_id"))
        if row_id is not None and row_id in existing:
            stored_org, stored_number = existing[row_id]
            if org is None or org == stored_org:
                copy["task_number"] = stored_number
                continue
            # The backup files the task under another organisation: there it is
            # numbered like any task being put back.
        if org is None or org not in last:
            continue
        number = _as_number(copy.get("task_number"))
        if number is not None and number not in used[org]:
            used[org].add(number)
            copy["task_number"] = number
        else:
            unnumbered.setdefault(org, []).append(copy)

    for org, pending in unnumbered.items():
        next_number = max([last[org], *used[org]]) + 1
        pending.sort(key=lambda r: (str(r.get("created_at") or ""), str(r.get("id") or "")))
        for copy in pending:
            copy["task_number"] = next_number
            used[org].add(next_number)
            next_number += 1

    floors = {org: max([last[org], *used[org]]) for org in last}
    return out, floors


async def _lock_counters(db: AsyncSession, organization_ids: Iterable[UUID]) -> Dict[UUID, int]:
    """Lock each organisation's counter, creating it at 0 if it has none, and read it.

    Held until the restore's transaction ends, so a task created meanwhile
    waits rather than taking a number the restore is about to write.
    """
    last: Dict[UUID, int] = {}
    for org in sorted(organization_ids, key=str):
        statement = (
            pg_insert(EvidenceTaskCounter)
            .values(organization_id=org, last_number=0)
            .on_conflict_do_update(
                index_elements=[EvidenceTaskCounter.organization_id],
                set_={"last_number": EvidenceTaskCounter.last_number},
            )
            .returning(EvidenceTaskCounter.last_number)
        )
        last[org] = (await db.execute(statement)).scalar_one()
    return last


async def number_restored_tasks(
    db: AsyncSession, rows: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """Give the task rows of a backup the numbers they are restored with.

    Call it before the rows are upserted, in the restore's transaction, after
    the organisations they name have been restored. See
    ``plan_restored_task_numbers`` for the rule. The counters are raised so the
    next task created takes a number above every restored one.
    """
    if not rows:
        return rows

    ids = {row_id for row_id in (_as_uuid(row.get("id")) for row in rows) if row_id is not None}
    existing: Dict[UUID, Tuple[UUID, int]] = {}
    if ids:
        result = await db.execute(
            select(
                EvidenceCollectionTask.id,
                EvidenceCollectionTask.organization_id,
                EvidenceCollectionTask.task_number,
            ).where(EvidenceCollectionTask.id.in_(ids))
        )
        existing = {row[0]: (row[1], row[2]) for row in result.fetchall()}

    def _stays_put(row: Dict[str, Any]) -> bool:
        stored = existing.get(_as_uuid(row.get("id")))
        org = _as_uuid(row.get("organization_id"))
        return stored is not None and (org is None or org == stored[0])

    wanted = {
        org for org in (
            _as_uuid(row.get("organization_id")) for row in rows if not _stays_put(row)
        ) if org is not None
    }
    # A counter row needs its organisation. One the database does not hold
    # cannot be numbered; its rows are refused by the restore's own checks.
    orgs: Set[UUID] = set()
    if wanted:
        present = await db.execute(select(Organization.id).where(Organization.id.in_(wanted)))
        orgs = {row[0] for row in present.fetchall()}

    last = await _lock_counters(db, orgs)
    taken: Dict[UUID, Set[int]] = {org: set() for org in orgs}
    if orgs:
        result = await db.execute(
            select(EvidenceCollectionTask.organization_id, EvidenceCollectionTask.task_number)
            .where(EvidenceCollectionTask.organization_id.in_(orgs))
        )
        for org, number in result.fetchall():
            taken[org].add(number)

    planned, floors = plan_restored_task_numbers(rows, existing, taken, last)

    for org, floor in floors.items():
        if floor > last[org]:
            await db.execute(
                pg_insert(EvidenceTaskCounter)
                .values(organization_id=org, last_number=floor)
                .on_conflict_do_update(
                    index_elements=[EvidenceTaskCounter.organization_id],
                    set_={"last_number": func.greatest(EvidenceTaskCounter.last_number, floor)},
                )
            )
    return planned
