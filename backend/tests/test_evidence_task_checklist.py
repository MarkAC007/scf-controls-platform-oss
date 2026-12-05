# SPDX-License-Identifier: AGPL-3.0-only
"""Checklist steps on a task.

* the schema: the table, its keys and what deleting a task or a person does,
  and the migration that adds it;
* the four routes: who may read and who may change, the 50-step limit, where
  a new step goes, what a tick records, a change that changes nothing;
* where the writes are audited: under the step's own entity type, never the
  task's, so the task's Activity feed does not list ticks;
* the step counts on the task list and the task page, read in one query;
* completing a task with steps unticked is not refused;
* the tenant export and restore carry the steps.

Two adds at the same moment are serialised by a row lock and a unique
constraint, which are properties of the database: the lock is asserted here as
a statement, and the behaviour under real concurrency is for the throwaway
database proof, not this file.
"""
import inspect
import json
import os
import sys
from datetime import date
from pathlib import Path
from unittest.mock import MagicMock, patch
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import catalog_models  # noqa: E402,F401 — registers mappers referenced by models.System
from models import (  # noqa: E402
    TASK_CHECKLIST_LIMIT,
    EvidenceTaskChecklistItem,
)
from schemas import (  # noqa: E402
    EvidenceCollectionTaskUpdate,
    EvidenceTaskChecklistItemCreate,
    EvidenceTaskChecklistItemResponse,
    EvidenceTaskChecklistItemUpdate,
)
from services.audit_service import (  # noqa: E402
    EVIDENCE_TASK_AUDIT_ENTITY_TYPE,
    EVIDENCE_TASK_CHECKLIST_AUDIT_ENTITY_TYPE,
)
from tests.test_evidence_tasks_tenancy import (  # noqa: E402
    FakeSession,
    bind_values,
    membership_gate,
    sql_text,
)

MIGRATION = (
    Path(__file__).resolve().parent.parent
    / "alembic" / "versions" / "20261205_090000_evidence_task_checklist.py"
)

ORG = UUID("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")
OTHER_ORG = UUID("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb")


class Session(FakeSession):
    """The tenancy fake, plus the ORM delete the step route calls."""

    def __init__(self, results=None):
        super().__init__(results)
        self.deleted = []

    async def delete(self, obj):
        self.deleted.append(obj)


@pytest.fixture
def caller():
    user = MagicMock()
    user.db_id = str(uuid4())
    user.email = "editor@org-a.example"
    user.auth_method = "oidc"
    return user


@pytest.fixture
def task():
    task = MagicMock()
    task.id = uuid4()
    task.organization_id = ORG
    task.task_number = 142
    task.title = "Quarterly access review"
    task.status = "in_progress"
    return task


def _item(task, *, position=1, text="Export the joiners list", done=False, done_by=None):
    return EvidenceTaskChecklistItem(
        id=uuid4(),
        task_id=task.id,
        organization_id=task.organization_id,
        position=position,
        text=text,
        done=done,
        done_by_user_id=done_by,
        done_at=None,
    )


def _audit_rows(db):
    return [obj for obj in db.added if type(obj).__name__ == "AuditLog"]


def _gate(role="editor", org=ORG):
    return patch("api.evidence_tasks.verify_org_membership", membership_gate(org, role=role))


# ---------------------------------------------------------------------------
# Schema
# ---------------------------------------------------------------------------

class TestTable:

    def test_the_columns_the_steps_need(self):
        table = EvidenceTaskChecklistItem.__table__
        assert table.name == "evidence_task_checklist_items"
        assert {c.name for c in table.columns} == {
            "id", "task_id", "organization_id", "position", "text", "done",
            "done_by_user_id", "done_at", "created_by_user_id", "created_at", "updated_at",
        }
        assert table.c.text.type.length == 255
        for name in ("task_id", "organization_id", "position", "text", "done"):
            assert table.c[name].nullable is False, name

    def test_deleting_the_task_or_the_organisation_takes_the_steps(self):
        table = EvidenceTaskChecklistItem.__table__
        (task_fk,) = table.c.task_id.foreign_keys
        assert task_fk.target_fullname == "evidence_collection_tasks.id"
        assert task_fk.ondelete == "CASCADE"
        (org_fk,) = table.c.organization_id.foreign_keys
        assert org_fk.target_fullname == "organizations.id"
        assert org_fk.ondelete == "CASCADE"

    def test_deleting_a_person_keeps_the_steps_they_ticked_or_added(self):
        table = EvidenceTaskChecklistItem.__table__
        for name in ("done_by_user_id", "created_by_user_id"):
            (fk,) = table.c[name].foreign_keys
            assert fk.target_fullname == "users.id"
            assert fk.ondelete == "SET NULL", name

    def test_two_steps_cannot_share_a_place_on_a_task(self):
        unique = {
            c.name: [col.name for col in c.columns]
            for c in EvidenceTaskChecklistItem.__table__.constraints
            if c.__class__.__name__ == "UniqueConstraint"
        }
        assert unique["uq_evidence_task_checklist_items_task_position"] == ["task_id", "position"]

    def test_the_limit_is_fifty(self):
        assert TASK_CHECKLIST_LIMIT == 50


class TestMigration:

    @pytest.fixture(scope="class")
    def source(self):
        return MIGRATION.read_text()

    def test_it_follows_the_task_numbers(self, source):
        assert 'revision = "taskcheck001"' in source
        assert 'down_revision = "tasknum001"' in source

    def test_it_is_the_only_head(self):
        versions = MIGRATION.parent
        downs = set()
        for path in versions.glob("*.py"):
            text = path.read_text()
            for line in text.splitlines():
                if line.startswith("down_revision = "):
                    downs.add(line.split("=", 1)[1].strip().strip('"\''))
        assert "taskcheck001" not in downs, "a later revision already follows this one"
        assert "tasknum001" in downs

    def test_it_only_adds(self, source):
        upgrade = source.split("def upgrade()")[1].split("def downgrade()")[0]
        assert 'op.create_table(\n        "evidence_task_checklist_items"' in upgrade
        # Nothing existing is altered and nothing is backfilled.
        for forbidden in ("op.execute", "op.alter_column", "op.add_column", "op.drop_"):
            assert forbidden not in upgrade, forbidden

    def test_it_carries_the_keys_the_model_declares(self, source):
        assert 'sa.ForeignKey("evidence_collection_tasks.id", ondelete="CASCADE")' in source
        assert 'sa.ForeignKey("organizations.id", ondelete="CASCADE")' in source
        assert source.count('sa.ForeignKey("users.id", ondelete="SET NULL")') == 2
        assert 'sa.UniqueConstraint("task_id", "position", name="uq_evidence_task_checklist_items_task_position")' in source
        assert 'sa.String(length=255)' in source
        assert 'server_default=sa.text("false")' in source

    def test_the_downgrade_drops_what_the_upgrade_added_and_nothing_else(self, source):
        downgrade = source.split("def downgrade()")[1]
        assert "op.drop_index(" in downgrade
        assert 'op.drop_table("evidence_task_checklist_items")' in downgrade
        assert downgrade.count("op.drop_table(") == 1
        assert "evidence_collection_tasks" not in downgrade
        # The index goes before its table.
        assert downgrade.index("op.drop_index(") < downgrade.index("op.drop_table(")


# ---------------------------------------------------------------------------
# Request bodies
# ---------------------------------------------------------------------------

class TestBodies:

    def test_a_step_longer_than_255_is_refused_not_cut(self):
        with pytest.raises(ValidationError):
            EvidenceTaskChecklistItemCreate(text="x" * 256)
        assert EvidenceTaskChecklistItemCreate(text="x" * 255).text == "x" * 255

    def test_a_blank_step_is_refused(self):
        for blank in ("", "   "):
            with pytest.raises(ValidationError):
                EvidenceTaskChecklistItemCreate(text=blank)
            with pytest.raises(ValidationError):
                EvidenceTaskChecklistItemUpdate(text=blank)

    def test_the_text_is_trimmed(self):
        assert EvidenceTaskChecklistItemCreate(text="  Export the list  ").text == "Export the list"

    def test_a_tick_time_is_sent_as_utc(self):
        from datetime import datetime

        body = EvidenceTaskChecklistItemResponse(
            id=uuid4(), task_id=uuid4(), position=1, text="a", done=True,
            done_at=datetime(2026, 12, 5, 9, 30),
        )
        assert json.loads(body.model_dump_json())["done_at"] == "2026-12-05T09:30:00+00:00"


# ---------------------------------------------------------------------------
# GET /api/evidence-tasks/{task_id}/checklist
# ---------------------------------------------------------------------------

class TestRead:

    @pytest.mark.asyncio
    async def test_a_viewer_reads_the_steps_in_order_with_who_ticked_them(self, caller, task):
        from api.evidence_tasks import list_task_checklist

        ticker = MagicMock()
        ticker.display_name = "Priya Shah"
        ticker.email = "priya@org-a.example"
        first = _item(task, position=1, done=True, done_by=uuid4())
        second = _item(task, position=2, text="Send it to HR")
        db = Session([(task, ORG), [(first, ticker), (second, None)]])

        with _gate(role="viewer"):
            steps = await list_task_checklist(task_id=task.id, db=db, current_user=caller)

        assert [s["text"] for s in steps] == ["Export the joiners list", "Send it to HR"]
        assert steps[0]["done"] is True
        assert steps[0]["done_by_name"] == "Priya Shah"
        assert steps[1]["done_by_name"] is None
        query = sql_text(db.statements[1])
        assert "ORDER BY evidence_task_checklist_items.position ASC" in query
        assert str(task.id) in bind_values(db.statements[1])
        assert db.committed is False

    @pytest.mark.asyncio
    async def test_a_task_in_another_organisation_is_not_found(self, caller, task):
        from api.evidence_tasks import list_task_checklist

        db = Session([(task, ORG)])
        with patch("api.evidence_tasks.verify_org_membership", membership_gate(OTHER_ORG)):
            with pytest.raises(HTTPException) as exc:
                await list_task_checklist(task_id=task.id, db=db, current_user=caller)

        assert exc.value.status_code == 404
        assert exc.value.detail == "Task not found"
        assert len(db.statements) == 1


# ---------------------------------------------------------------------------
# POST /api/evidence-tasks/{task_id}/checklist
# ---------------------------------------------------------------------------

class TestAdd:

    @pytest.mark.asyncio
    async def test_a_step_goes_after_the_last_one(self, caller, task):
        from api.evidence_tasks import add_task_checklist_item

        # The task, the lock, then (count, highest position): gaps are kept.
        db = Session([(task, ORG), None, (3, 7)])
        with _gate():
            body = await add_task_checklist_item(
                task_id=task.id,
                payload=EvidenceTaskChecklistItemCreate(text="Send it to HR"),
                db=db, current_user=caller,
            )

        (item,) = [o for o in db.added if isinstance(o, EvidenceTaskChecklistItem)]
        assert item.position == 8
        assert item.task_id == task.id
        assert item.organization_id == ORG  # from the task, never the caller
        assert item.done is False
        assert item.created_by_user_id == UUID(caller.db_id)
        assert body["position"] == 8 and body["text"] == "Send it to HR"
        assert db.committed is True

    @pytest.mark.asyncio
    async def test_the_first_step_is_number_one(self, caller, task):
        from api.evidence_tasks import add_task_checklist_item

        db = Session([(task, ORG), None, (0, None)])
        with _gate():
            await add_task_checklist_item(
                task_id=task.id, payload=EvidenceTaskChecklistItemCreate(text="a"),
                db=db, current_user=caller,
            )
        (item,) = [o for o in db.added if isinstance(o, EvidenceTaskChecklistItem)]
        assert item.position == 1

    @pytest.mark.asyncio
    async def test_the_task_is_locked_before_the_steps_are_counted(self, caller, task):
        """Two adds at once are taken one after the other, so they cannot
        take the same place or pass the limit together."""
        from api.evidence_tasks import add_task_checklist_item

        db = Session([(task, ORG), None, (0, None)])
        with _gate():
            await add_task_checklist_item(
                task_id=task.id, payload=EvidenceTaskChecklistItemCreate(text="a"),
                db=db, current_user=caller,
            )

        lock, count = sql_text(db.statements[1]), sql_text(db.statements[2])
        assert "FROM evidence_collection_tasks" in lock and "FOR UPDATE" in lock
        assert str(task.id) in bind_values(db.statements[1])
        assert "count(evidence_task_checklist_items.id)" in count
        assert "max(evidence_task_checklist_items.position)" in count

    @pytest.mark.asyncio
    async def test_the_fifty_first_step_is_refused_with_a_reason(self, caller, task):
        from api.evidence_tasks import CHECKLIST_LIMIT_REACHED, add_task_checklist_item

        db = Session([(task, ORG), None, (50, 50)])
        with _gate():
            with pytest.raises(HTTPException) as exc:
                await add_task_checklist_item(
                    task_id=task.id, payload=EvidenceTaskChecklistItemCreate(text="one more"),
                    db=db, current_user=caller,
                )

        assert exc.value.status_code == 422
        assert exc.value.detail == CHECKLIST_LIMIT_REACHED
        assert "at most 50 steps" in CHECKLIST_LIMIT_REACHED
        assert db.added == []
        assert db.committed is False

    @pytest.mark.asyncio
    async def test_the_forty_ninth_still_has_room(self, caller, task):
        from api.evidence_tasks import add_task_checklist_item

        db = Session([(task, ORG), None, (49, 49)])
        with _gate():
            await add_task_checklist_item(
                task_id=task.id, payload=EvidenceTaskChecklistItemCreate(text="the fiftieth"),
                db=db, current_user=caller,
            )
        assert db.committed is True

    @pytest.mark.asyncio
    async def test_a_viewer_cannot_add(self, caller, task):
        from api.evidence_tasks import add_task_checklist_item

        db = Session([(task, ORG)])
        with _gate(role="viewer"):
            with pytest.raises(HTTPException) as exc:
                await add_task_checklist_item(
                    task_id=task.id, payload=EvidenceTaskChecklistItemCreate(text="a"),
                    db=db, current_user=caller,
                )
        assert exc.value.status_code == 403
        assert db.added == [] and db.committed is False

    @pytest.mark.asyncio
    async def test_another_organisations_task_is_not_found(self, caller, task):
        from api.evidence_tasks import add_task_checklist_item

        db = Session([(task, ORG)])
        with patch("api.evidence_tasks.verify_org_membership", membership_gate(OTHER_ORG)):
            with pytest.raises(HTTPException) as exc:
                await add_task_checklist_item(
                    task_id=task.id, payload=EvidenceTaskChecklistItemCreate(text="a"),
                    db=db, current_user=caller,
                )
        assert exc.value.status_code == 404
        assert db.added == [] and db.committed is False

    @pytest.mark.asyncio
    async def test_the_add_is_audited_as_a_step_not_as_the_task(self, caller, task):
        from api.evidence_tasks import add_task_checklist_item

        db = Session([(task, ORG), None, (0, None)])
        with _gate():
            await add_task_checklist_item(
                task_id=task.id, payload=EvidenceTaskChecklistItemCreate(text="Export it"),
                db=db, current_user=caller,
            )

        (row,) = _audit_rows(db)
        (item,) = [o for o in db.added if isinstance(o, EvidenceTaskChecklistItem)]
        assert row.entity_type == "evidence_task_checklist_item"
        assert row.entity_type != EVIDENCE_TASK_AUDIT_ENTITY_TYPE
        assert row.entity_id == item.id
        assert row.action == "create"
        assert row.organization_id == ORG
        assert row.changed_by_user_id == UUID(caller.db_id)
        assert json.loads(row.new_value) == {"task_id": str(task.id), "text": "Export it", "position": 1}


# ---------------------------------------------------------------------------
# PATCH /api/evidence-tasks/{task_id}/checklist/{item_id}
# ---------------------------------------------------------------------------

class TestChange:

    @pytest.mark.asyncio
    async def test_a_tick_records_who_and_when(self, caller, task):
        from api.evidence_tasks import update_task_checklist_item

        item = _item(task)
        me = MagicMock()
        me.display_name = "Ed Itor"
        me.email = caller.email
        # The task, the step, then the person who ticked it (for the answer).
        db = Session([(task, ORG), item, me])
        with _gate():
            body = await update_task_checklist_item(
                task_id=task.id, item_id=item.id,
                payload=EvidenceTaskChecklistItemUpdate(done=True),
                db=db, current_user=caller,
            )

        assert item.done is True
        assert item.done_by_user_id == UUID(caller.db_id)
        assert item.done_at is not None and item.done_at.tzinfo is None
        assert body["done_by_name"] == "Ed Itor"
        (row,) = _audit_rows(db)
        assert row.entity_type == EVIDENCE_TASK_CHECKLIST_AUDIT_ENTITY_TYPE
        assert (row.field_name, row.old_value, row.new_value) == ("done", "false", "true")
        assert db.committed is True

    @pytest.mark.asyncio
    async def test_an_untick_clears_who_and_when(self, caller, task):
        from datetime import datetime

        from api.evidence_tasks import update_task_checklist_item

        item = _item(task, done=True, done_by=uuid4())
        item.done_at = datetime(2026, 12, 1, 10, 0)
        db = Session([(task, ORG), item])
        with _gate():
            body = await update_task_checklist_item(
                task_id=task.id, item_id=item.id,
                payload=EvidenceTaskChecklistItemUpdate(done=False),
                db=db, current_user=caller,
            )

        assert item.done is False
        assert item.done_by_user_id is None and item.done_at is None
        assert body["done_by_name"] is None and body["done_at"] is None
        assert db.committed is True

    @pytest.mark.asyncio
    async def test_new_wording_is_saved_and_audited(self, caller, task):
        from api.evidence_tasks import update_task_checklist_item

        item = _item(task, text="Export the list")
        db = Session([(task, ORG), item])
        with _gate():
            await update_task_checklist_item(
                task_id=task.id, item_id=item.id,
                payload=EvidenceTaskChecklistItemUpdate(text="Export the joiners list"),
                db=db, current_user=caller,
            )

        assert item.text == "Export the joiners list"
        (row,) = _audit_rows(db)
        assert row.field_name == "text"
        assert json.loads(row.old_value) == "Export the list"

    @pytest.mark.asyncio
    @pytest.mark.parametrize("payload", [
        {"done": True},             # a tick on a ticked step
        {"text": "Export it"},      # the same words
        {},                         # nothing at all
        {"text": None, "done": None},
    ])
    async def test_a_change_that_changes_nothing_writes_nothing(self, caller, task, payload):
        from api.evidence_tasks import update_task_checklist_item

        ticker = uuid4()
        item = _item(task, text="Export it", done=True, done_by=ticker)
        db = Session([(task, ORG), item, None])
        with _gate():
            body = await update_task_checklist_item(
                task_id=task.id, item_id=item.id,
                payload=EvidenceTaskChecklistItemUpdate(**payload),
                db=db, current_user=caller,
            )

        assert db.added == []
        assert db.committed is False
        # The tick keeps the person who made it, not the person who re-sent it.
        assert item.done_by_user_id == ticker
        assert body["text"] == "Export it"

    @pytest.mark.asyncio
    async def test_a_step_on_another_task_is_not_found(self, caller, task):
        from api.evidence_tasks import CHECKLIST_ITEM_NOT_FOUND, update_task_checklist_item

        stranger = uuid4()
        db = Session([(task, ORG), None])
        with _gate():
            with pytest.raises(HTTPException) as exc:
                await update_task_checklist_item(
                    task_id=task.id, item_id=stranger,
                    payload=EvidenceTaskChecklistItemUpdate(done=True),
                    db=db, current_user=caller,
                )

        assert exc.value.status_code == 404
        assert exc.value.detail == CHECKLIST_ITEM_NOT_FOUND
        # The step is looked for on THIS task, not by its id alone.
        assert {str(stranger), str(task.id)} <= bind_values(db.statements[1])
        assert db.committed is False

    @pytest.mark.asyncio
    async def test_a_viewer_cannot_tick(self, caller, task):
        from api.evidence_tasks import update_task_checklist_item

        item = _item(task)
        db = Session([(task, ORG), item])
        with _gate(role="viewer"):
            with pytest.raises(HTTPException) as exc:
                await update_task_checklist_item(
                    task_id=task.id, item_id=item.id,
                    payload=EvidenceTaskChecklistItemUpdate(done=True),
                    db=db, current_user=caller,
                )
        assert exc.value.status_code == 403
        assert item.done is False
        assert db.committed is False


# ---------------------------------------------------------------------------
# DELETE /api/evidence-tasks/{task_id}/checklist/{item_id}
# ---------------------------------------------------------------------------

class TestRemove:

    @pytest.mark.asyncio
    async def test_an_editor_removes_a_step_and_it_is_audited(self, caller, task):
        from api.evidence_tasks import delete_task_checklist_item

        item = _item(task, position=4, text="Send it to HR")
        db = Session([(task, ORG), item])
        with _gate():
            response = await delete_task_checklist_item(
                task_id=task.id, item_id=item.id, db=db, current_user=caller,
            )

        assert response.status_code == 204
        assert db.deleted == [item]
        (row,) = _audit_rows(db)
        assert row.entity_type == EVIDENCE_TASK_CHECKLIST_AUDIT_ENTITY_TYPE
        assert row.action == "delete"
        assert json.loads(row.old_value) == {
            "task_id": str(task.id), "text": "Send it to HR", "position": 4, "done": False,
        }
        assert db.committed is True

    @pytest.mark.asyncio
    async def test_a_viewer_cannot_remove(self, caller, task):
        from api.evidence_tasks import delete_task_checklist_item

        item = _item(task)
        db = Session([(task, ORG), item])
        with _gate(role="viewer"):
            with pytest.raises(HTTPException) as exc:
                await delete_task_checklist_item(
                    task_id=task.id, item_id=item.id, db=db, current_user=caller,
                )
        assert exc.value.status_code == 403
        assert db.deleted == [] and db.committed is False

    @pytest.mark.asyncio
    async def test_a_step_on_another_task_is_not_found(self, caller, task):
        from api.evidence_tasks import delete_task_checklist_item

        db = Session([(task, ORG), None])
        with _gate():
            with pytest.raises(HTTPException) as exc:
                await delete_task_checklist_item(
                    task_id=task.id, item_id=uuid4(), db=db, current_user=caller,
                )
        assert exc.value.status_code == 404
        assert db.deleted == [] and db.committed is False


class TestTheActivityFeedDoesNotListSteps:

    def test_every_step_write_names_the_steps_entity_type(self):
        from api import evidence_tasks

        for handler in (
            evidence_tasks.add_task_checklist_item,
            evidence_tasks.update_task_checklist_item,
            evidence_tasks.delete_task_checklist_item,
        ):
            source = inspect.getsource(handler)
            assert "entity_type=EVIDENCE_TASK_CHECKLIST_AUDIT_ENTITY_TYPE" in source, handler.__name__
            assert "entity_type=EVIDENCE_TASK_AUDIT_ENTITY_TYPE" not in source, handler.__name__

    def test_the_two_types_differ(self):
        assert EVIDENCE_TASK_CHECKLIST_AUDIT_ENTITY_TYPE != EVIDENCE_TASK_AUDIT_ENTITY_TYPE


# ---------------------------------------------------------------------------
# Step counts on the task list and the task page
# ---------------------------------------------------------------------------

def _evidence():
    evidence = MagicMock()
    evidence.evidence_id = "E-1"
    evidence.frequency = None
    evidence.collecting_system = None
    evidence.method_of_collection = None
    evidence.owner_user = None
    return evidence


def _listed_task(org=ORG):
    task = MagicMock()
    task.id = uuid4()
    task.organization_id = org
    task.task_number = 1
    task.assigned_user_id = None
    task.due_date = date(2027, 1, 1)
    return task


class TestCounts:

    @pytest.mark.asyncio
    async def test_the_list_counts_every_task_in_one_query(self, caller):
        from api.evidence_tasks import list_evidence_tasks
        from tests.test_evidence_tasks_tenancy import accessible_orgs

        tasks = [_listed_task() for _ in range(3)]
        counts = [(tasks[0].id, 5, 2), (tasks[2].id, 1, 1)]
        # The tasks, an evidence row per task, then the one count.
        db = Session([tasks, _evidence(), _evidence(), _evidence(), counts])
        with patch("api.evidence_tasks.get_accessible_org_ids", accessible_orgs(ORG)):
            rows = await list_evidence_tasks(
                status_filter=None, assigned_user_id=None, overdue_only=False,
                frameworks=None, evidence_tracking_id=None, organization_id=None,
                task_type=None, assigned_to_me=False, db=db, current_user=caller,
            )

        assert [(r["checklist_total"], r["checklist_done"]) for r in rows] == [(5, 2), (0, 0), (1, 1)]
        count_queries = [s for s in db.statements if "evidence_task_checklist_items" in sql_text(s)]
        assert len(count_queries) == 1
        query = sql_text(count_queries[0])
        assert "GROUP BY evidence_task_checklist_items.task_id" in query
        # Ticked steps are counted with their own filter, not as all of them.
        assert "FILTER (WHERE evidence_task_checklist_items.done IS true)" in query
        assert {str(t.id) for t in tasks} <= bind_values(count_queries[0])

    @pytest.mark.asyncio
    async def test_an_empty_list_asks_nothing_more(self, caller):
        from api.evidence_tasks import _attach_checklist_counts

        db = Session()
        assert await _attach_checklist_counts(db, []) == []
        assert db.statements == []

    @pytest.mark.asyncio
    async def test_the_task_page_reads_the_same_counts(self, caller):
        from api.evidence_tasks import get_evidence_task

        task = _listed_task()
        db = Session([(task, ORG), _evidence(), [(task.id, 4, 3)]])
        with _gate(role="viewer"):
            row = await get_evidence_task(task_id=task.id, db=db, current_user=caller)

        assert (row["checklist_total"], row["checklist_done"]) == (4, 3)

    @pytest.mark.asyncio
    async def test_a_task_with_no_steps_reads_zero(self, caller):
        from api.evidence_tasks import get_evidence_task

        task = _listed_task()
        db = Session([(task, ORG), _evidence(), []])
        with _gate(role="viewer"):
            row = await get_evidence_task(task_id=task.id, db=db, current_user=caller)

        assert (row["checklist_total"], row["checklist_done"]) == (0, 0)


class TestCompletingWithStepsUnticked:

    @pytest.mark.asyncio
    async def test_the_task_route_does_not_look_at_the_steps(self, caller, task):
        """Decided 2026-12-04: the screens warn; the API does not refuse."""
        from api.evidence_tasks import update_evidence_task

        task.evidence_tracking_id = uuid4()
        task.task_type = "review"
        task.priority = "medium"
        task.description = None
        task.due_date = date(2027, 1, 1)
        task.completed_date = None
        task.completion_notes = None
        task.dependencies = []
        task.attachments = []
        task.auto_generated = False
        task.created_at = None
        task.assigned_user_id = None
        task.owning_team_id = None
        db = Session([(task, ORG)])
        with _gate():
            await update_evidence_task(
                task_id=task.id, task_update=EvidenceCollectionTaskUpdate(status="completed"),
                db=db, current_user=caller,
            )

        assert task.status == "completed"
        assert db.committed is True
        assert not any("evidence_task_checklist_items" in sql_text(s) for s in db.statements)

    def test_neither_completing_route_reads_the_steps(self):
        from api import evidence_tasks

        for handler in (evidence_tasks.update_evidence_task, evidence_tasks.complete_evidence_task):
            assert "EvidenceTaskChecklistItem" not in inspect.getsource(handler), handler.__name__


# ---------------------------------------------------------------------------
# Tenant export and restore
# ---------------------------------------------------------------------------

class TestExportAndRestore:

    def test_the_steps_are_exported_after_their_tasks(self):
        from api.database_stats import TENANT_EXPORT_TABLES

        order = list(TENANT_EXPORT_TABLES)
        assert order.index("evidence_task_checklist_items") == order.index("evidence_collection_tasks") + 1

    def test_the_steps_are_deleted_before_their_tasks(self):
        from api.database_stats import RESTORE_DELETE_ORDER

        order = list(RESTORE_DELETE_ORDER)
        assert order.index("evidence_task_checklist_items") < order.index("evidence_collection_tasks")

    def test_the_backup_reads_the_steps_of_the_exported_tasks(self):
        from api import database_stats

        source = inspect.getsource(database_stats.backup_database)
        assert (
            "fetch_rows_in(\n            db, EvidenceTaskChecklistItem, EvidenceTaskChecklistItem.task_id, task_ids\n        )"
            in source
        )
        assert '"evidence_task_checklist_items": evidence_task_checklist_items,' in source

    def test_the_restore_writes_the_steps_after_the_tasks_and_scopes_them_by_task(self):
        from api import database_stats

        source = inspect.getsource(database_stats.restore_database)
        tasks_written = source.index('record("evidence_collection_tasks"')
        steps_swept = source.index("deleted_counts[\"evidence_task_checklist_items\"] = await delete_rows_by_id(")
        steps_written = source.index('record("evidence_task_checklist_items"')
        # After the tasks; the steps no longer in the backup go before the
        # upsert, so a step added since cannot hold a place a restored one needs.
        assert tasks_written < steps_swept < steps_written
        assert '_indirect_ids("evidence_task_checklist_items", "task_id", task_scope)' in source
        assert '_direct_ids("evidence_task_checklist_items")' in source
