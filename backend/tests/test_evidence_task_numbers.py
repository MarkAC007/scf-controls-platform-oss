# SPDX-License-Identifier: AGPL-3.0-only
"""Task numbers: the short id a person reads (TSK-0142).

* how a number is printed;
* the statement that takes the next number, and that both ways of making a
  task use it;
* the schema: the column, the constraint, the counter, and the migration that
  numbers the tasks already there;
* the numbers a restore writes, for backups that have none or that clash.

The statement's behaviour under two creates at once is a property of the
database, not of this file: it is proved against PostgreSQL in the pull
request, not asserted here against a stand-in.
"""
import inspect
import os
import sys
from pathlib import Path
from uuid import UUID, uuid4

import pytest
from sqlalchemy.dialects import postgresql

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from models import EvidenceCollectionTask, EvidenceTaskCounter  # noqa: E402
from services import task_numbers  # noqa: E402
from services.task_numbers import (  # noqa: E402
    next_task_number,
    plan_restored_task_numbers,
    task_display_id,
)

MIGRATION = (
    Path(__file__).resolve().parent.parent
    / "alembic" / "versions" / "20261204_190000_evidence_task_numbers.py"
)

ORG = UUID("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")
OTHER_ORG = UUID("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb")


class TestDisplayId:

    def test_padded_to_four_digits(self):
        assert task_display_id(1) == "TSK-0001"
        assert task_display_id(142) == "TSK-0142"
        assert task_display_id(9999) == "TSK-9999"

    def test_a_number_past_four_digits_is_printed_whole(self):
        assert task_display_id(10000) == "TSK-10000"
        assert task_display_id(123456) == "TSK-123456"

    def test_no_number_is_no_id(self):
        assert task_display_id(None) is None


class _Result:
    def __init__(self, value):
        self._value = value

    def scalar_one(self):
        return self._value


class _Session:
    def __init__(self, value):
        self.value = value
        self.statements = []

    async def execute(self, statement):
        self.statements.append(statement)
        return _Result(self.value)


class TestNextTaskNumber:

    @pytest.mark.asyncio
    async def test_one_statement_that_inserts_or_adds_one_and_returns_the_number(self):
        db = _Session(8)
        assert await next_task_number(db, ORG) == 8
        assert len(db.statements) == 1

        compiled = db.statements[0].compile(dialect=postgresql.dialect())
        sql = " ".join(str(compiled).split())
        assert sql.startswith("INSERT INTO evidence_task_counters")
        assert "ON CONFLICT (organization_id) DO UPDATE SET last_number = (evidence_task_counters.last_number +" in sql
        assert sql.endswith("RETURNING evidence_task_counters.last_number")
        # The first task in an organisation is number 1, and the row is the organisation's.
        assert compiled.params["organization_id"] == ORG
        assert compiled.params["last_number"] == 1

    def test_both_ways_of_making_a_task_take_a_number(self):
        from api import evidence_tasks
        from services import task_generator

        create = inspect.getsource(evidence_tasks.create_evidence_task)
        assert "await next_task_number(db, evidence.organization_id)" in create
        # Taken after everything that can refuse the request, so a refused
        # create never holds the counter.
        assert create.index("next_task_number(") > create.index("Owning team is archived")
        assert create.index("next_task_number(") < create.index("db.add(task)")

        generate = inspect.getsource(task_generator.generate_task_for_tracking)
        assert "task_number=await next_task_number(db, evidence.organization_id)" in generate
        # After the duplicate check: a sweep that creates nothing takes no number.
        assert generate.index("next_task_number(") > generate.index("SKIP_DUPLICATE")

    def test_nothing_else_in_the_backend_builds_a_task_row(self):
        """A third place that inserts a task has to take a number too."""
        backend = Path(__file__).resolve().parent.parent
        builders = sorted(
            str(path.relative_to(backend))
            for path in backend.rglob("*.py")
            if "tests" not in path.parts and "alembic" not in path.parts
            and "EvidenceCollectionTask(" in path.read_text()
            and path.name != "models.py"
        )
        assert builders == ["api/evidence_tasks.py", "services/task_generator.py"]


class TestSchema:

    def test_the_number_is_required_and_has_no_default(self):
        column = EvidenceCollectionTask.__table__.c.task_number
        assert column.nullable is False
        assert column.default is None and column.server_default is None

    def test_a_number_is_unique_inside_an_organisation(self):
        unique = {
            c.name: [col.name for col in c.columns]
            for c in EvidenceCollectionTask.__table__.constraints
            if c.__class__.__name__ == "UniqueConstraint"
        }
        assert unique["uq_evidence_collection_tasks_org_number"] == ["organization_id", "task_number"]

    def test_the_counter_is_one_row_per_organisation_and_goes_with_it(self):
        table = EvidenceTaskCounter.__table__
        assert [c.name for c in table.primary_key.columns] == ["organization_id"]
        (fk,) = table.c.organization_id.foreign_keys
        assert fk.target_fullname == "organizations.id"
        assert fk.ondelete == "CASCADE"
        assert table.c.last_number.nullable is False

    def test_the_counter_is_left_out_of_the_tenant_export_on_purpose(self):
        from api.database_stats import TENANT_EXPORT_TABLES, TENANT_SCOPED_EXCLUDED_TABLES

        assert "evidence_task_counters" not in TENANT_EXPORT_TABLES
        assert "rebuilt on restore" in TENANT_SCOPED_EXCLUDED_TABLES["evidence_task_counters"]


class TestMigration:

    @pytest.fixture(scope="class")
    def source(self):
        return MIGRATION.read_text()

    def test_it_follows_the_latest_revision(self, source):
        assert 'revision = "tasknum001"' in source
        assert 'down_revision = "subproc001"' in source

    def test_existing_tasks_are_numbered_per_organisation_in_creation_order(self, source):
        upgrade = source[source.index("def upgrade"):source.index("def downgrade")]
        assert "PARTITION BY organization_id ORDER BY created_at, id" in upgrade

    def test_the_order_is_add_number_seed_counters_then_constrain(self, source):
        upgrade = source[source.index("def upgrade"):source.index("def downgrade")]
        steps = [
            'op.create_table(\n        "evidence_task_counters"',
            'sa.Column("task_number", sa.Integer(), nullable=True)',
            "UPDATE evidence_collection_tasks AS t",
            "INSERT INTO evidence_task_counters (organization_id, last_number)",
            'op.alter_column("evidence_collection_tasks", "task_number", nullable=False)',
            "op.create_unique_constraint(",
        ]
        positions = [upgrade.index(step) for step in steps]
        assert positions == sorted(positions)

    def test_each_counter_starts_at_its_organisations_highest_number(self, source):
        assert "SELECT organization_id, max(task_number)" in source
        assert "GROUP BY organization_id" in source

    def test_the_upgrade_deletes_nothing(self, source):
        upgrade = source[source.index("def upgrade"):source.index("def downgrade")]
        assert "DELETE" not in upgrade.upper().replace("ONDELETE", "")

    def test_downgrade_takes_back_only_what_upgrade_added(self, source):
        downgrade = source[source.index("def downgrade"):]
        steps = [
            'op.drop_constraint(\n        "uq_evidence_collection_tasks_org_number"',
            'op.drop_column("evidence_collection_tasks", "task_number")',
            'op.drop_table("evidence_task_counters")',
        ]
        positions = [downgrade.index(step) for step in steps]
        assert positions == sorted(positions)
        assert downgrade.count("op.drop_") == 3


def _row(number=None, org=ORG, created="2026-11-20T09:00:00", row_id=None, **extra):
    row = {"id": str(row_id or uuid4()), "organization_id": str(org), "created_at": created, **extra}
    if number is not None:
        row["task_number"] = number
    return row


class TestRestoredNumbers:

    def test_a_task_already_here_keeps_its_number_whatever_the_backup_says(self):
        here = uuid4()
        rows, floors = plan_restored_task_numbers(
            [_row(99, row_id=here)], {here: (ORG, 5)}, {ORG: {5}}, {ORG: 5},
        )
        assert rows[0]["task_number"] == 5
        assert floors == {ORG: 5}

    def test_a_task_already_here_is_never_written_without_a_number(self):
        """PostgreSQL checks the row it would insert before it finds the one already there."""
        here = uuid4()
        row = _row(row_id=here)
        rows, _ = plan_restored_task_numbers([row], {here: (ORG, 5)}, {}, {})
        assert rows[0]["task_number"] == 5

    def test_a_task_the_backup_files_under_another_organisation_is_numbered_there(self):
        here = uuid4()
        rows, floors = plan_restored_task_numbers(
            [_row(5, row_id=here, org=OTHER_ORG)],
            {here: (ORG, 5)}, {OTHER_ORG: {5}}, {OTHER_ORG: 5},
        )
        assert rows[0]["task_number"] == 6
        assert floors == {OTHER_ORG: 6}

    def test_a_backup_row_does_not_take_the_number_of_a_task_already_here(self):
        here = uuid4()
        rows, _ = plan_restored_task_numbers(
            [_row(5, row_id=here), _row(5)], {here: (ORG, 5)}, {ORG: {5}}, {ORG: 5},
        )
        assert [row["task_number"] for row in rows] == [5, 6]

    def test_a_task_put_back_keeps_the_backups_number_when_it_is_free(self):
        rows, floors = plan_restored_task_numbers([_row(142)], {}, {ORG: {1, 2, 3}}, {ORG: 150})
        assert rows[0]["task_number"] == 142
        # The counter never goes back.
        assert floors == {ORG: 150}

    def test_a_number_another_task_now_has_is_replaced_by_the_next_one(self):
        rows, floors = plan_restored_task_numbers([_row(2)], {}, {ORG: {1, 2, 3}}, {ORG: 3})
        assert rows[0]["task_number"] == 4
        assert floors == {ORG: 4}

    def test_two_backup_rows_with_one_number_do_not_both_keep_it(self):
        rows, _ = plan_restored_task_numbers(
            [_row(7, created="2026-01-01T00:00:00"), _row(7, created="2026-01-02T00:00:00")],
            {}, {ORG: set()}, {ORG: 0},
        )
        assert sorted(row["task_number"] for row in rows) == [7, 8]

    def test_a_backup_from_before_numbering_is_numbered_in_creation_order(self):
        late = _row(created="2026-03-01T00:00:00")
        early = _row(created="2026-01-01T00:00:00")
        middle = _row(created="2026-02-01T00:00:00")
        rows, floors = plan_restored_task_numbers([late, early, middle], {}, {ORG: set()}, {ORG: 0})
        by_id = {row["id"]: row["task_number"] for row in rows}
        assert [by_id[early["id"]], by_id[middle["id"]], by_id[late["id"]]] == [1, 2, 3]
        assert floors == {ORG: 3}

    def test_new_numbers_start_above_the_counter_not_above_the_survivors(self):
        """Tasks 4 and 5 were deleted: their numbers are not handed to the restored rows."""
        rows, floors = plan_restored_task_numbers([_row()], {}, {ORG: {1, 2, 3}}, {ORG: 5})
        assert rows[0]["task_number"] == 6
        assert floors == {ORG: 6}

    def test_new_numbers_start_above_every_kept_number_too(self):
        rows, _ = plan_restored_task_numbers([_row(40), _row()], {}, {ORG: {1}}, {ORG: 1})
        assert sorted(row["task_number"] for row in rows) == [40, 41]

    def test_each_organisation_is_numbered_on_its_own(self):
        rows, floors = plan_restored_task_numbers(
            [_row(org=ORG), _row(org=OTHER_ORG), _row(1, org=OTHER_ORG)],
            {}, {ORG: {1, 2}, OTHER_ORG: set()}, {ORG: 2, OTHER_ORG: 0},
        )
        assert [row["task_number"] for row in rows] == [3, 2, 1]
        assert floors == {ORG: 3, OTHER_ORG: 2}

    @pytest.mark.parametrize("bad", [0, -3, "abc", True, float("inf"), 1.5, 7.0, 2**31, "-4", " 4", None, ""])
    def test_a_number_that_is_not_a_positive_whole_number_is_replaced(self, bad):
        row = _row()
        row["task_number"] = bad
        rows, _ = plan_restored_task_numbers([row], {}, {ORG: set()}, {ORG: 0})
        assert rows[0]["task_number"] == 1

    def test_a_number_written_as_digits_is_read_as_that_number(self):
        row = _row()
        row["task_number"] = "0142"
        rows, _ = plan_restored_task_numbers([row], {}, {ORG: set()}, {ORG: 0})
        assert rows[0]["task_number"] == 142

    def test_a_row_naming_no_organisation_or_one_not_held_is_left_as_it_came(self):
        no_org = {"id": str(uuid4()), "task_number": 9}
        stranger = _row(9, org=OTHER_ORG)
        rows, floors = plan_restored_task_numbers([no_org, stranger], {}, {ORG: set()}, {ORG: 0})
        assert rows == [no_org, stranger]
        assert floors == {ORG: 0}

    def test_the_backups_own_rows_are_not_changed(self):
        original = _row()
        plan_restored_task_numbers([original], {}, {ORG: set()}, {ORG: 0})
        assert "task_number" not in original

    def test_the_restore_numbers_the_rows_before_it_writes_them(self):
        from api import database_stats

        source = inspect.getsource(database_stats.restore_database)
        assert 'await number_restored_tasks(db, backup_table_rows(data, "evidence_collection_tasks"))' in source

    def test_the_counters_are_locked_before_the_numbers_in_use_are_read(self):
        source = inspect.getsource(task_numbers.number_restored_tasks)
        # The read of every number in use, not the earlier read of the rows' own stored numbers.
        in_use = source.index("EvidenceCollectionTask.organization_id.in_(orgs)")
        assert source.index("_lock_counters(") < in_use
        assert "func.greatest(EvidenceTaskCounter.last_number, floor)" in source
