"""Checklist steps on a task.

Revision ID: taskcheck001
Revises: tasknum001
Create Date: 2026-12-05 09:00:00

A task gains an ordered list of steps, each ticked or not (decided
2026-12-04: a task can be completed with steps unticked; the screens warn
first, nothing refuses).

* ``evidence_task_checklist_items`` holds the steps. ``task_id`` cascades from
  the task, so deleting a task deletes its steps; ``organization_id`` is
  copied from the task and cascades from the organisation. Who ticked a step
  and who added it are kept as user ids that go to NULL when the user is
  deleted. ``(task_id, position)`` is unique, so two steps added at once
  cannot take the same place.

Additive only: a new table and its indexes. Nothing existing is altered and
there is nothing to backfill. Downgrade drops the table, and the steps with
it.
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


revision = "taskcheck001"
down_revision = "tasknum001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "evidence_task_checklist_items",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "task_id", postgresql.UUID(as_uuid=True),
            sa.ForeignKey("evidence_collection_tasks.id", ondelete="CASCADE"), nullable=False,
        ),
        sa.Column(
            "organization_id", postgresql.UUID(as_uuid=True),
            sa.ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False,
        ),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("text", sa.String(length=255), nullable=False),
        sa.Column("done", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column(
            "done_by_user_id", postgresql.UUID(as_uuid=True),
            sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True,
        ),
        sa.Column("done_at", sa.DateTime(timezone=False), nullable=True),
        sa.Column(
            "created_by_user_id", postgresql.UUID(as_uuid=True),
            sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True,
        ),
        sa.Column("created_at", sa.DateTime(timezone=False), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=False), server_default=sa.func.now(), nullable=False),
        sa.UniqueConstraint("task_id", "position", name="uq_evidence_task_checklist_items_task_position"),
    )
    op.create_index(
        "ix_evidence_task_checklist_items_organization_id",
        "evidence_task_checklist_items",
        ["organization_id"],
    )


def downgrade() -> None:
    op.drop_index(
        "ix_evidence_task_checklist_items_organization_id",
        table_name="evidence_task_checklist_items",
    )
    op.drop_table("evidence_task_checklist_items")
