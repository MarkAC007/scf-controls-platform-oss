# SPDX-License-Identifier: AGPL-3.0-only
"""Controls and evidence are assigned to teams only; a task may name its doer.

Three write paths could name a person. Each is pinned here:

1. ``POST /api/assignments`` — the polymorphic per-user table. **410 Gone.**
   Not a silent no-op: a caller that posted here and got a 201 would believe it
   had assigned somebody, and nothing downstream would have changed hands.
2. ``EvidenceCollectionTaskCreate.assigned_user_id`` — **accepted again**
   (decided 2026-12-04). A task may name the person doing it. The team stays
   the owner, and the person must be an editor or an administrator of the
   task's organisation.
3. ``EvidenceCollectionTaskUpdate.assigned_user_id`` — **an id assigns, an
   explicit ``null`` clears, an absent key leaves it alone.** The clear must
   work whoever is stored: a stored assignee is tier 1 of the owner-resolution
   chain, so a task held by someone who has left would notify that account for
   good if there were no way to blank it. Clearing falls back to the team.

Who may be named is one rule with one answer: anyone who is not an editor or an
administrator of the task's organisation is refused with the same 422 and the
same words, whether they are a viewer here, a member of another organisation
or nobody at all.

Mock-based, no database, following tests/test_evidence_assignment.py. Nothing
here opens a connection, so nothing here can leave a row behind.
"""
import os
import sys
from datetime import datetime, timezone
from unittest.mock import MagicMock, patch
from uuid import UUID, uuid4

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from fastapi import HTTPException  # noqa: E402
from sqlalchemy.dialects import postgresql  # noqa: E402

import catalog_models  # noqa: E402,F401 — registers mappers referenced by models.System
from schemas import (  # noqa: E402
    AssignmentCreate,
    BatchScopedControlOperation,
    EvidenceCollectionTaskCreate,
    EvidenceCollectionTaskResponse,
    EvidenceCollectionTaskUpdate,
    ScopedControlResponse,
    ScopedControlUpdate,
)


class FakeSession:
    """Async session stub. Records whether anything was written."""

    def __init__(self, results=None):
        self._results = list(results or [])
        self.added = []
        self.committed = False

    async def execute(self, statement, params=None):
        value = self._results.pop(0) if self._results else None

        class _Result:
            def scalar_one_or_none(self_inner):
                return value

            def scalar_one(self_inner):
                return value

        return _Result()

    def add(self, obj):
        self.added.append(obj)

    async def commit(self):
        self.committed = True

    async def flush(self):
        pass

    async def refresh(self, obj):
        pass


@pytest.fixture
def caller():
    user = MagicMock()
    user.db_id = str(uuid4())
    user.email = "editor@example.test"
    user.auth_method = "oidc"
    return user


# ---------------------------------------------------------------------------
# 1. POST /api/assignments
# ---------------------------------------------------------------------------

class TestAssignmentCreateIsGone:

    @pytest.mark.asyncio
    async def test_create_assignment_returns_410(self, caller):
        from api.assignments import create_assignment

        with pytest.raises(HTTPException) as exc:
            await create_assignment(
                assignment_data=AssignmentCreate(
                    assignable_type="control",
                    assignable_id=uuid4(),
                    user_id=uuid4(),
                ),
                current_user=caller,
            )

        assert exc.value.status_code == 410

    @pytest.mark.asyncio
    async def test_the_410_names_the_replacement(self, caller):
        """A bare 410 tells an integrator they are wrong, not what to do instead."""
        from api.assignments import create_assignment

        with pytest.raises(HTTPException) as exc:
            await create_assignment(
                assignment_data=AssignmentCreate(
                    assignable_type="evidence",
                    assignable_id=uuid4(),
                    user_id=uuid4(),
                ),
                current_user=caller,
            )

        assert "team-assignments" in exc.value.detail

    @pytest.mark.asyncio
    async def test_it_refuses_before_touching_the_database(self, caller):
        """The refusal is unconditional, not the tail of a validation path.

        If any lookup ran first, a request could be refused for the wrong reason
        -- 404 on an id the caller mistyped -- and the withdrawal would read as
        an intermittent bug rather than a decision.
        """
        from api.assignments import create_assignment
        import inspect

        params = inspect.signature(create_assignment).parameters
        assert "db" not in params

    def test_read_and_delete_survive(self):
        """The rows stay reachable, and that is deliberate.

        They are the only record of who held what before the cutover, and the
        DELETE is how an organisation clears an inherited individual assignment
        on purpose rather than having it vanish underneath them.
        """
        import api.assignments as assignments_api

        assert hasattr(assignments_api, "list_assignments")
        assert hasattr(assignments_api, "get_my_assignments")
        assert hasattr(assignments_api, "delete_assignment")


# ---------------------------------------------------------------------------
# 2. A new task may name the person doing it
# ---------------------------------------------------------------------------

class ScriptedSession(FakeSession):
    """FakeSession that also keeps the statements it was asked to run."""

    def __init__(self, results=None):
        super().__init__(results)
        self.statements = []

    async def execute(self, statement, params=None):
        self.statements.append(statement)
        return await super().execute(statement, params)

    async def refresh(self, obj):
        if getattr(obj, "created_at", None) is None:
            obj.created_at = datetime(2026, 12, 4, 9, 0, tzinfo=timezone.utc)


def _bound(statement):
    """Every value bound into a statement, as strings."""
    compiled = statement.compile(dialect=postgresql.dialect())
    return {str(value) for value in compiled.params.values()}


class _Notified:
    """Stands in for the notification, and records who it was sent to."""

    def __init__(self):
        self.calls = []

    async def __call__(self, db, user_id, assignable_type, assignable_id, assigned_by_user_id=None):
        self.calls.append((user_id, assignable_type, assignable_id, assigned_by_user_id))


async def _create(caller, db, **fields):
    from api.evidence_tasks import create_evidence_task

    evidence = MagicMock()
    evidence.id = uuid4()
    evidence.organization_id = uuid4()
    evidence.evidence_id = "E-TEST"
    evidence.owning_team_id = None

    async def _resolve(evidence_id, current_user, db_, min_role="viewer"):
        return evidence

    notified = _Notified()
    payload = EvidenceCollectionTaskCreate(
        evidence_tracking_id=evidence.id, due_date="2030-01-01",
        title="Collect something", **fields,
    )
    with patch("api.evidence_tasks._resolve_evidence_access", new=_resolve), \
            patch("api.evidence_tasks.create_assignment_notification", new=notified):
        await create_evidence_task(task_data=payload, db=db, current_user=caller)
    return evidence, notified


def _stored_task(db):
    from models import EvidenceCollectionTask

    return next((row for row in db.added if isinstance(row, EvidenceCollectionTask)), None)


class TestTaskCreateMayNameAPerson:

    def test_the_create_schema_takes_an_assignee_and_defaults_to_none(self):
        assert "assigned_user_id" in EvidenceCollectionTaskCreate.model_fields
        bare = EvidenceCollectionTaskCreate(evidence_tracking_id=uuid4(), due_date="2030-01-01")
        assert bare.assigned_user_id is None
        person = uuid4()
        named = EvidenceCollectionTaskCreate(
            evidence_tracking_id=uuid4(), due_date="2030-01-01", assigned_user_id=str(person),
        )
        assert named.assigned_user_id == person

    def test_the_owning_team_is_still_how_a_new_task_gets_an_owner(self):
        team = uuid4()
        payload = EvidenceCollectionTaskCreate(
            evidence_tracking_id=uuid4(),
            due_date="2030-01-01",
            owning_team_id=team,
        )
        assert payload.owning_team_id == team

    @pytest.mark.asyncio
    @pytest.mark.parametrize("role", ["editor", "admin"])
    async def test_an_editor_or_administrator_can_be_named(self, caller, role):
        person = uuid4()
        db = ScriptedSession([role, 7])  # their role here, then the next task number
        evidence, notified = await _create(caller, db, assigned_user_id=person)

        task = _stored_task(db)
        assert task is not None and task.assigned_user_id == person
        assert db.committed is True
        # The lookup asked about THIS person in THIS task's organisation.
        assert {str(person), str(evidence.organization_id)} <= _bound(db.statements[0])
        # And they were told, by the caller's name.
        assert notified.calls == [(person, "task", task.id, UUID(caller.db_id))]

    @pytest.mark.asyncio
    @pytest.mark.parametrize("role", ["viewer", None, "auditor"])
    async def test_anyone_else_is_refused_with_one_answer(self, caller, role):
        """A viewer here, a stranger and an unknown role all read the same."""
        from api.evidence_tasks import ASSIGNEE_REFUSED

        db = ScriptedSession([role, 7])
        with pytest.raises(HTTPException) as exc:
            await _create(caller, db, assigned_user_id=uuid4())

        assert exc.value.status_code == 422
        assert exc.value.detail == ASSIGNEE_REFUSED
        assert _stored_task(db) is None
        assert db.committed is False

    @pytest.mark.asyncio
    async def test_a_task_with_nobody_named_asks_nothing_and_tells_nobody(self, caller):
        db = ScriptedSession([7])
        _, notified = await _create(caller, db)

        assert _stored_task(db).assigned_user_id is None
        assert len(db.statements) == 1  # the task number only: no membership lookup
        assert notified.calls == []

    @pytest.mark.asyncio
    async def test_nobody_is_told_they_gave_a_task_to_themselves(self, caller):
        db = ScriptedSession(["editor", 7])
        _, notified = await _create(caller, db, assigned_user_id=UUID(caller.db_id))

        assert _stored_task(db).assigned_user_id == UUID(caller.db_id)
        assert notified.calls == []


# ---------------------------------------------------------------------------
# 3. Task update: an id assigns, null clears, an absent key leaves it alone
# ---------------------------------------------------------------------------

def _task_with_assignee(assignee):
    task = MagicMock()
    task.task_number = 142
    task.id = uuid4()
    task.evidence_tracking_id = uuid4()
    task.assigned_user_id = assignee
    task.owning_team_id = None
    task.organization_id = uuid4()
    return task


async def _update(task, caller, db, **fields):
    from api.evidence_tasks import update_evidence_task

    async def _resolve(task_id, current_user, db_, min_role="viewer"):
        return task

    async def _noop(*args, **kwargs):
        return None

    notified = _Notified()
    with patch("api.evidence_tasks._resolve_task_access", new=_resolve), \
            patch("api.evidence_tasks.log_entity_changes", new=_noop), \
            patch("api.evidence_tasks.create_assignment_notification", new=notified):
        await update_evidence_task(
            task_id=task.id,
            task_update=EvidenceCollectionTaskUpdate(**fields),
            db=db,
            current_user=caller,
        )
    return notified


class TestTaskUpdateAssignee:

    @pytest.mark.asyncio
    @pytest.mark.parametrize("role", ["editor", "admin"])
    async def test_naming_an_editor_or_administrator_assigns_the_task(self, caller, role):
        person = uuid4()
        task = _task_with_assignee(None)
        db = ScriptedSession([role])

        notified = await _update(task, caller, db, assigned_user_id=person)

        assert task.assigned_user_id == person
        assert db.committed is True
        assert {str(person), str(task.organization_id)} <= _bound(db.statements[0])
        assert notified.calls == [(person, "task", task.id, UUID(caller.db_id))]

    @pytest.mark.asyncio
    @pytest.mark.parametrize("role", ["viewer", None, "auditor"])
    async def test_anyone_else_is_refused_with_one_answer(self, caller, role):
        """The refusal must not say whether the id is a viewer here or a stranger."""
        from api.evidence_tasks import ASSIGNEE_REFUSED

        task = _task_with_assignee(None)
        db = ScriptedSession([role])

        with pytest.raises(HTTPException) as exc:
            await _update(task, caller, db, assigned_user_id=uuid4())

        assert exc.value.status_code == 422
        assert exc.value.detail == ASSIGNEE_REFUSED
        assert task.assigned_user_id is None
        assert db.committed is False

    @pytest.mark.asyncio
    async def test_a_task_can_be_handed_from_one_person_to_another(self, caller):
        first, second = uuid4(), uuid4()
        task = _task_with_assignee(first)
        db = ScriptedSession(["editor"])

        notified = await _update(task, caller, db, assigned_user_id=second)

        assert task.assigned_user_id == second
        assert [call[0] for call in notified.calls] == [second]

    @pytest.mark.asyncio
    async def test_a_refused_handover_leaves_the_stored_person_in_place(self, caller):
        first = uuid4()
        task = _task_with_assignee(first)
        db = ScriptedSession(["viewer"])

        with pytest.raises(HTTPException) as exc:
            await _update(task, caller, db, assigned_user_id=uuid4())

        assert exc.value.status_code == 422
        assert task.assigned_user_id == first
        assert db.committed is False

    @pytest.mark.asyncio
    async def test_re_sending_the_stored_assignee_is_not_an_assignment(self, caller):
        """An echo is allowed, unchecked and silent.

        A client that PATCHes an object it fetched re-sends the fields it read.
        The stored person may since have become a viewer or left: checking the
        echo would make that task uneditable until its assignee was cleared, to
        change a due date. So an unchanged value asks no membership question
        (the session below would answer "not a member"), writes nothing to the
        field and tells nobody.
        """
        departed = uuid4()
        task = _task_with_assignee(departed)
        db = ScriptedSession([])

        notified = await _update(task, caller, db, title="renamed", assigned_user_id=departed)

        assert task.title == "renamed"
        assert task.assigned_user_id == departed
        assert db.committed is True
        assert notified.calls == []

    @pytest.mark.asyncio
    async def test_an_explicit_null_clears_the_assignee_whoever_it_was(self, caller):
        """The clear asks no membership question: it has to work for a leaver."""
        departed = uuid4()
        task = _task_with_assignee(departed)
        db = ScriptedSession([])

        notified = await _update(task, caller, db, assigned_user_id=None)

        assert task.assigned_user_id is None
        assert db.committed is True
        assert notified.calls == []

    @pytest.mark.asyncio
    async def test_omitting_the_key_leaves_an_existing_assignee_alone(self, caller):
        """An edit to an unrelated field must not silently un-assign the task."""
        departed = uuid4()
        task = _task_with_assignee(departed)
        db = ScriptedSession([])

        notified = await _update(task, caller, db, title="renamed")

        assert task.title == "renamed"
        assert task.assigned_user_id == departed
        assert notified.calls == []

    @pytest.mark.asyncio
    async def test_nobody_is_told_they_took_a_task_themselves(self, caller):
        task = _task_with_assignee(None)
        db = ScriptedSession(["editor"])

        notified = await _update(task, caller, db, assigned_user_id=UUID(caller.db_id))

        assert task.assigned_user_id == UUID(caller.db_id)
        assert notified.calls == []


# ---------------------------------------------------------------------------
# 4. What must NOT have been taken away
# ---------------------------------------------------------------------------

class TestHistorySurvives:
    """Every column in this change is kept. The tombstones are the fix.

    A data migration that blanked them would be the destructive option and is
    not reversible -- and one of them is still counted by a live metric.
    """

    def test_the_task_read_schema_still_returns_an_assignee(self):
        assert "assigned_user_id" in EvidenceCollectionTaskResponse.model_fields
        assert "assigned_user" in EvidenceCollectionTaskResponse.model_fields

    def test_the_task_column_and_relationship_are_untouched(self):
        from models import EvidenceCollectionTask

        assert hasattr(EvidenceCollectionTask, "assigned_user_id")

    def test_the_assignments_table_is_untouched(self):
        from models import Assignment

        assert hasattr(Assignment, "user_id")

    def test_scoped_control_write_schemas_no_longer_carry_free_text_ownership(self):
        assert "owner" not in ScopedControlUpdate.model_fields
        assert "assigned_to" not in ScopedControlUpdate.model_fields
        assert "owner" not in BatchScopedControlOperation.model_fields
        assert "assigned_to" not in BatchScopedControlOperation.model_fields

    def test_a_populated_control_owner_still_reads_back(self):
        """Load-bearing, and the reason is not sentimental about history.

        The column is counted by a live ownership metric. Removing it from the
        read schema as well would take that metric to zero for every
        organisation -- turning a wrong number into an unfixable one.
        """
        assert "owner" in ScopedControlResponse.model_fields

        control = ScopedControlResponse(
            id=uuid4(),
            organization_id=uuid4(),
            scf_id="XXX-00",
            owner="Recorded before the rule changed",
            created_at="2020-01-01T00:00:00Z",
            updated_at="2020-01-01T00:00:00Z",
        )
        assert control.owner == "Recorded before the rule changed"

    def test_the_control_column_survives(self):
        from models import ScopedControl

        assert hasattr(ScopedControl, "owner")
        assert hasattr(ScopedControl, "assigned_to")

    def test_a_control_update_can_no_longer_carry_an_owner(self):
        update = ScopedControlUpdate(owner="someone", assigned_to="someone")
        assert "owner" not in update.model_dump(exclude_unset=True)
        assert "assigned_to" not in update.model_dump(exclude_unset=True)
