# SPDX-License-Identifier: AGPL-3.0-only
"""A task's history is written to the audit log, so the task page can show it.

Until now the audit log knew two things about a task: a change of owning team
or assignee, and a delete. A status change, a new due date, a new priority and
a rename wrote nothing, and neither did creation, so "who closed this, and
when?" had no answer anywhere.

What is recorded now, all under one entity type so a single filter finds it:

* ``PATCH`` writes one row per changed field among status, due date, priority
  and title (and, as before, owning team and assignee). A field sent with the
  value it already has writes nothing, and fields outside that list (the
  description, the notes) are still not audited.
* ``POST /api/evidence-tasks`` writes one ``create`` row naming who made the
  task. The task itself has no created-by column, so this row is the only
  record of that.
* ``POST …/complete`` writes the status row a ``PATCH`` to completed would.
* ``DELETE`` writes its row under the same entity type as the rest. It used to
  be filed under ``evidence_task``, which no filter for the task would find.
  That one is asserted in ``tests/test_evidence_task_delete_and_wont_do.py``.

Tasks made by the nightly generator write no row: nobody made them, and the
task already says it was generated and when.

Mock-based, following ``tests/test_evidence_task_patch_completed_date.py``.
"""
import json
import os
import sys
from datetime import date, datetime, timezone
from unittest.mock import MagicMock, patch
from uuid import UUID, uuid4

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import catalog_models  # noqa: E402,F401 — registers mappers referenced by models.System
from models import AuditLog, EvidenceCollectionTask  # noqa: E402
from schemas import (  # noqa: E402
    EvidenceCollectionTaskCreate,
    EvidenceCollectionTaskUpdate,
)
from services.audit_service import (  # noqa: E402
    EVIDENCE_TASK_HISTORY_TRACKED_FIELDS,
    EVIDENCE_TASK_OWNERSHIP_TRACKED_FIELDS,
)
from tests.test_evidence_tasks_tenancy import (  # noqa: E402
    FakeSession,
    membership_gate,
)

TASK_ENTITY = "evidence_collection_task"


@pytest.fixture
def org_id():
    return uuid4()


@pytest.fixture
def caller():
    user = MagicMock()
    user.db_id = str(uuid4())
    user.email = "editor@example.invalid"
    user.auth_method = "oidc"
    return user


@pytest.fixture
def task(org_id):
    task = MagicMock()
    task.task_number = 142
    task.id = uuid4()
    task.evidence_tracking_id = uuid4()
    task.organization_id = org_id
    task.owning_team_id = None
    task.assigned_user_id = None
    task.task_type = "documentation"
    task.title = "Write the access review procedure"
    task.description = None
    task.priority = "medium"
    task.due_date = date(2026, 1, 1)
    task.status = "not_started"
    task.completed_date = None
    task.completion_notes = None
    task.dependencies = []
    task.attachments = []
    task.auto_generated = False
    task.created_at = None
    return task


def _audit_rows(db):
    return [row for row in db.added if isinstance(row, AuditLog)]


def _changes(db) -> dict:
    """``{field_name: (old, new)}`` for the update rows written, values decoded."""
    return {
        row.field_name: (json.loads(row.old_value), json.loads(row.new_value))
        for row in _audit_rows(db)
        if row.action == "update"
    }


async def _patch(task, update, caller, org_id):
    """Call the endpoint as a same-org editor, with a scripted session."""
    from api.evidence_tasks import update_evidence_task

    db = FakeSession([(task, org_id)])
    with patch("api.evidence_tasks.verify_org_membership", membership_gate(org_id)):
        await update_evidence_task(
            task_id=task.id,
            task_update=update,
            db=db,
            current_user=caller,
        )
    return db


class TestTheTrackedFields:

    def test_history_covers_what_was_agreed_and_keeps_ownership(self):
        assert EVIDENCE_TASK_HISTORY_TRACKED_FIELDS == {
            "status", "due_date", "priority", "title",
            "owning_team_id", "assigned_user_id",
        }
        assert EVIDENCE_TASK_OWNERSHIP_TRACKED_FIELDS <= EVIDENCE_TASK_HISTORY_TRACKED_FIELDS


class TestPatchWritesHistory:

    @pytest.mark.asyncio
    async def test_a_status_change_is_recorded_against_the_task_and_the_person(self, task, caller, org_id):
        db = await _patch(task, EvidenceCollectionTaskUpdate(status="in_progress"), caller, org_id)

        rows = _audit_rows(db)
        assert len(rows) == 1
        row = rows[0]
        assert row.entity_type == TASK_ENTITY
        assert row.entity_id == task.id
        assert row.organization_id == org_id
        assert row.action == "update"
        assert row.field_name == "status"
        assert json.loads(row.old_value) == "not_started"
        assert json.loads(row.new_value) == "in_progress"
        assert row.changed_by_user_id == UUID(caller.db_id)

    @pytest.mark.asyncio
    async def test_a_new_due_date_is_recorded_as_plain_dates(self, task, caller, org_id):
        db = await _patch(task, EvidenceCollectionTaskUpdate(due_date=date(2026, 2, 14)), caller, org_id)

        assert _changes(db) == {"due_date": ("2026-01-01", "2026-02-14")}

    @pytest.mark.asyncio
    async def test_a_new_priority_is_recorded(self, task, caller, org_id):
        db = await _patch(task, EvidenceCollectionTaskUpdate(priority="critical"), caller, org_id)

        assert _changes(db) == {"priority": ("medium", "critical")}

    @pytest.mark.asyncio
    async def test_a_rename_is_recorded(self, task, caller, org_id):
        db = await _patch(task, EvidenceCollectionTaskUpdate(title="Write the leavers procedure"), caller, org_id)

        assert _changes(db) == {
            "title": ("Write the access review procedure", "Write the leavers procedure"),
        }

    @pytest.mark.asyncio
    async def test_several_fields_in_one_save_write_one_row_each(self, task, caller, org_id):
        update = EvidenceCollectionTaskUpdate(
            status="completed", priority="high", due_date=date(2026, 3, 1),
        )
        db = await _patch(task, update, caller, org_id)

        assert _changes(db) == {
            "status": ("not_started", "completed"),
            "priority": ("medium", "high"),
            "due_date": ("2026-01-01", "2026-03-01"),
        }

    @pytest.mark.asyncio
    async def test_values_sent_unchanged_write_nothing(self, task, caller, org_id):
        """A client that patches a whole fetched object must not fill the history with noise."""
        update = EvidenceCollectionTaskUpdate(
            status="not_started", priority="medium", due_date=date(2026, 1, 1),
            title="Write the access review procedure",
        )
        db = await _patch(task, update, caller, org_id)

        assert _audit_rows(db) == []

    @pytest.mark.asyncio
    async def test_description_and_notes_are_still_not_audited(self, task, caller, org_id):
        update = EvidenceCollectionTaskUpdate(description="New wording", completion_notes="A note")
        db = await _patch(task, update, caller, org_id)

        assert task.description == "New wording"
        assert _audit_rows(db) == []

    @pytest.mark.asyncio
    async def test_the_rows_are_in_the_session_when_it_commits(self, task, caller, org_id):
        """Same transaction as the change, so neither can land without the other."""
        from api.evidence_tasks import update_evidence_task

        seen_at_commit = []

        class _Session(FakeSession):
            async def commit(self):
                seen_at_commit.extend(_audit_rows(self))
                await super().commit()

        db = _Session([(task, org_id)])
        with patch("api.evidence_tasks.verify_org_membership", membership_gate(org_id)):
            await update_evidence_task(
                task_id=task.id,
                task_update=EvidenceCollectionTaskUpdate(status="in_progress"),
                db=db,
                current_user=caller,
            )

        assert [row.field_name for row in seen_at_commit] == ["status"]


class TestCreateWritesHistory:

    async def _create(self, caller, org_id, **overrides):
        from api.evidence_tasks import create_evidence_task

        evidence = MagicMock()
        evidence.id = uuid4()
        evidence.organization_id = org_id
        fields = dict(
            evidence_tracking_id=evidence.id,
            due_date=date(2027, 1, 15),
            task_type="review",
            priority="high",
            title="Quarterly access review",
        )
        fields.update(overrides)

        class _Session(FakeSession):
            async def refresh(self, obj):
                obj.created_at = datetime(2026, 12, 4, 9, 0, tzinfo=timezone.utc)

        db = _Session([evidence, 12])  # the evidence item, then the next task number
        with patch("api.evidence_tasks.verify_org_membership", membership_gate(org_id)):
            await create_evidence_task(
                task_data=EvidenceCollectionTaskCreate(**fields), db=db, current_user=caller,
            )
        return db, evidence

    @pytest.mark.asyncio
    async def test_creation_writes_one_row_naming_the_task_and_who_made_it(self, caller, org_id):
        db, evidence = await self._create(caller, org_id)

        created = [row for row in db.added if isinstance(row, EvidenceCollectionTask)]
        assert len(created) == 1
        rows = _audit_rows(db)
        assert len(rows) == 1
        row = rows[0]
        assert row.entity_type == TASK_ENTITY
        assert row.action == "create"
        assert row.field_name is None
        assert row.old_value is None
        assert row.organization_id == org_id
        assert row.changed_by_user_id == UUID(caller.db_id)
        # The row must name the task that was stored, not an id of its own.
        assert created[0].id is not None
        assert row.entity_id == created[0].id

    @pytest.mark.asyncio
    async def test_the_creation_row_says_what_the_task_started_as(self, caller, org_id):
        db, evidence = await self._create(caller, org_id)

        started_as = json.loads(_audit_rows(db)[0].new_value)
        assert started_as == {
            "title": "Quarterly access review",
            "status": "not_started",
            "due_date": "2027-01-15",
            "priority": "high",
            "task_type": "review",
            "evidence_tracking_id": str(evidence.id),
            "assigned_user_id": None,
        }

    @pytest.mark.asyncio
    async def test_the_creation_row_names_the_person_the_task_was_made_for(self, caller, org_id):
        from api.evidence_tasks import create_evidence_task

        person = uuid4()
        evidence = MagicMock()
        evidence.id = uuid4()
        evidence.organization_id = org_id

        class _Session(FakeSession):
            async def refresh(self, obj):
                obj.created_at = datetime(2026, 12, 4, 9, 0, tzinfo=timezone.utc)

        async def _told(*args, **kwargs):
            return None

        # The evidence item, the person's role here, then the next task number.
        db = _Session([evidence, "editor", 12])
        with patch("api.evidence_tasks.verify_org_membership", membership_gate(org_id)), \
                patch("api.evidence_tasks.create_assignment_notification", new=_told):
            await create_evidence_task(
                task_data=EvidenceCollectionTaskCreate(
                    evidence_tracking_id=evidence.id, due_date=date(2027, 1, 15),
                    title="Quarterly access review", assigned_user_id=person,
                ),
                db=db, current_user=caller,
            )

        rows = _audit_rows(db)
        assert [row.action for row in rows] == ["create"]
        assert json.loads(rows[0].new_value)["assigned_user_id"] == str(person)

    @pytest.mark.asyncio
    async def test_the_row_is_in_the_session_when_it_commits(self, caller, org_id):
        from api.evidence_tasks import create_evidence_task

        evidence = MagicMock()
        evidence.id = uuid4()
        evidence.organization_id = org_id
        seen_at_commit = []

        class _Session(FakeSession):
            async def commit(self):
                seen_at_commit.extend(_audit_rows(self))
                await super().commit()

            async def refresh(self, obj):
                obj.created_at = datetime(2026, 12, 4, 9, 0, tzinfo=timezone.utc)

        db = _Session([evidence, 12])  # the evidence item, then the next task number
        payload = EvidenceCollectionTaskCreate(
            evidence_tracking_id=evidence.id, due_date=date(2027, 1, 15), title="A task",
        )
        with patch("api.evidence_tasks.verify_org_membership", membership_gate(org_id)):
            await create_evidence_task(task_data=payload, db=db, current_user=caller)

        assert [row.action for row in seen_at_commit] == ["create"]

    @pytest.mark.asyncio
    async def test_a_caller_with_no_user_record_still_gets_a_row_with_no_person(self, caller, org_id):
        """The platform key is not a person; the row says the task was made, by nobody named."""
        caller.db_id = None
        db, _ = await self._create(caller, org_id)

        rows = _audit_rows(db)
        assert len(rows) == 1
        assert rows[0].action == "create"
        assert rows[0].changed_by_user_id is None


class TestCompleteWritesHistory:

    async def _complete(self, task, caller, org_id):
        from api.evidence_tasks import complete_evidence_task

        evidence = MagicMock()
        evidence.last_collection_date = None
        db = FakeSession([(task, org_id), evidence, None])
        with patch("api.evidence_tasks.verify_org_membership", membership_gate(org_id)):
            await complete_evidence_task(
                task_id=task.id, completion_notes=None, db=db, current_user=caller,
            )
        return db

    @pytest.mark.asyncio
    async def test_completing_records_the_status_change(self, task, caller, org_id):
        task.status = "in_progress"
        db = await self._complete(task, caller, org_id)

        rows = _audit_rows(db)
        assert len(rows) == 1
        assert rows[0].entity_type == TASK_ENTITY
        assert rows[0].entity_id == task.id
        assert rows[0].changed_by_user_id == UUID(caller.db_id)
        assert _changes(db) == {"status": ("in_progress", "completed")}

    @pytest.mark.asyncio
    async def test_completing_a_completed_task_writes_nothing(self, task, caller, org_id):
        task.status = "completed"
        db = await self._complete(task, caller, org_id)

        assert _audit_rows(db) == []
