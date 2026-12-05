# SPDX-License-Identifier: AGPL-3.0-only
"""A removed member's open tasks go back to their teams.

A task that names a person is that person's alone, in "My Tasks" and in
notifications. Removing the person from the organisation must therefore let
go of their open tasks, in the same transaction, or each one waits on an
account that can no longer open it (the fault #822 was raised for).

Mock-based, no database: nothing here opens a connection.
"""
import json
import os
import sys
from unittest.mock import MagicMock, patch
from uuid import UUID, uuid4

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import catalog_models  # noqa: E402,F401 — registers mappers referenced by models.System
from models import CLOSED_TASK_STATUSES, AuditLog  # noqa: E402
from services.task_assignee import release_open_tasks  # noqa: E402
from tests.test_evidence_tasks_tenancy import (  # noqa: E402
    FakeSession,
    bind_values,
    sql_text,
)


def _task(person):
    task = MagicMock()
    task.id = uuid4()
    task.assigned_user_id = person
    return task


class TestReleaseOpenTasks:

    @pytest.mark.asyncio
    async def test_each_open_task_is_cleared_and_says_so_in_its_history(self):
        org, person, admin = uuid4(), uuid4(), uuid4()
        held = [_task(person), _task(person)]
        db = FakeSession([held])

        released = await release_open_tasks(
            db, org, person, changed_by_user_id=admin, action_source="ui",
        )

        assert released == 2
        assert all(task.assigned_user_id is None for task in held)
        rows = [row for row in db.added if isinstance(row, AuditLog)]
        assert [row.entity_id for row in rows] == [task.id for task in held]
        for row in rows:
            assert row.entity_type == "evidence_collection_task"
            assert row.action == "update"
            assert row.field_name == "assigned_user_id"
            assert json.loads(row.old_value) == str(person)
            assert json.loads(row.new_value) is None
            assert row.organization_id == org
            assert row.changed_by_user_id == admin
            assert row.action_source == "ui"

    @pytest.mark.asyncio
    async def test_it_does_not_commit(self):
        """The release belongs to the removal's transaction, not its own."""
        db = FakeSession([[_task(uuid4())]])
        await release_open_tasks(db, uuid4(), uuid4())
        assert db.committed is False

    @pytest.mark.asyncio
    async def test_it_asks_only_for_this_persons_open_tasks_in_this_organisation(self):
        org, person = uuid4(), uuid4()
        db = FakeSession([[]])

        assert await release_open_tasks(db, org, person) == 0

        assert db.added == []
        assert len(db.statements) == 1
        bound = bind_values(db.statements[0])
        assert {str(org), str(person)} <= bound
        # Closed tasks are the record of who did the work: they are left out.
        assert set(CLOSED_TASK_STATUSES) <= bound
        assert "NOT IN" in sql_text(db.statements[0])


class TestRemovingAMemberReleasesTheirTasks:

    @pytest.mark.asyncio
    async def test_the_release_runs_before_the_commit_that_removes_them(self):
        from api.users import remove_organization_member

        org, person = uuid4(), uuid4()
        member = MagicMock()
        member.id = uuid4()
        member.role = "editor"

        class _Session(FakeSession):
            def __init__(self, results):
                super().__init__(results)
                self.deleted = []

            async def delete(self, obj):
                self.deleted.append(obj)

        # The membership row, then the member's API keys (none).
        db = _Session([member, []])
        admin = MagicMock()
        admin.user.db_id = str(uuid4())
        seen = {}

        async def _release(db_, organization_id, user_id, **kwargs):
            seen.update(
                org=organization_id, user=user_id, by=kwargs.get("changed_by_user_id"),
                committed=db_.committed, deleted=list(db_.deleted),
            )
            return 3

        async def _noop(*args, **kwargs):
            return None

        with patch("api.users.release_open_tasks", new=_release), \
                patch("api.users.log_entity_changes", new=_noop), \
                patch("api.users.detect_action_source", new=lambda request: "ui"), \
                patch("api.users.get_request_id", new=lambda request: None):
            await remove_organization_member(
                org_id=org, user_id=person, request=MagicMock(), membership=admin, db=db,
            )

        assert seen == {
            "org": org, "user": person, "by": UUID(admin.user.db_id),
            "committed": False, "deleted": [],
        }
        assert db.deleted == [member]
        assert db.committed is True
