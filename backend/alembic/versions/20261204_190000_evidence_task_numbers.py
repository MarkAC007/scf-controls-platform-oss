"""Short task numbers (TSK-0142), unique inside an organisation.

Revision ID: tasknum001
Revises: subproc001
Create Date: 2026-12-04 19:00:00

A task is known to people by a UUID nobody can read out. It gains a number.

* ``evidence_collection_tasks`` gains ``task_number`` (integer, NOT NULL),
  unique with ``organization_id``. The UUID stays the key.
* ``evidence_task_counters`` holds the last number handed out in each
  organisation. A create increments it in its own transaction, so two creates
  at once cannot take the same number, and a deleted task's number is not
  given out again.

Existing tasks are numbered per organisation in the order they were created
(``created_at``, then ``id`` so the order is the same on every run), and each
organisation's counter starts at its highest number. No row is deleted or
merged. Downgrade drops the constraint, the column and the counter table; the
numbers are not kept.
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


revision = "tasknum001"
down_revision = "subproc001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "evidence_task_counters",
        sa.Column(
            "organization_id", postgresql.UUID(as_uuid=True),
            sa.ForeignKey("organizations.id", ondelete="CASCADE"), primary_key=True,
        ),
        sa.Column("last_number", sa.Integer(), nullable=False),
    )

    op.add_column("evidence_collection_tasks", sa.Column("task_number", sa.Integer(), nullable=True))

    op.execute(
        """
        UPDATE evidence_collection_tasks AS t
        SET task_number = numbered.n
        FROM (
            SELECT id,
                   row_number() OVER (
                       PARTITION BY organization_id ORDER BY created_at, id
                   ) AS n
            FROM evidence_collection_tasks
        ) AS numbered
        WHERE numbered.id = t.id
        """
    )
    op.execute(
        """
        INSERT INTO evidence_task_counters (organization_id, last_number)
        SELECT organization_id, max(task_number)
        FROM evidence_collection_tasks
        GROUP BY organization_id
        """
    )

    op.alter_column("evidence_collection_tasks", "task_number", nullable=False)
    op.create_unique_constraint(
        "uq_evidence_collection_tasks_org_number",
        "evidence_collection_tasks",
        ["organization_id", "task_number"],
    )


def downgrade() -> None:
    op.drop_constraint(
        "uq_evidence_collection_tasks_org_number", "evidence_collection_tasks", type_="unique",
    )
    op.drop_column("evidence_collection_tasks", "task_number")
    op.drop_table("evidence_task_counters")
