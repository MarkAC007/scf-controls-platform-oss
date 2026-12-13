"""Document generation is on by default and needs no acknowledgement.

Revision ID: docgenondefault001
Revises: docsignoff001
Create Date: 2026-12-13 10:00:00

Document generation now only fills documents from the organisation's own
records; the AI-written generators were removed in v1.16.0. Switching it on no
longer asks for an acknowledgement, and it is on unless an administrator
switches it off.

- Drops ``ck_doc_gen_settings_enabled_requires_acknowledgement``.
- ``doc_gen_settings.enabled`` defaults to true.
- Rows that are off and were never acknowledged are switched on: under the old
  rule such a row could not have been switched on, so ``enabled = false`` there
  was never a choice. Rows an administrator switched off after acknowledging
  stay off.

The ``licence_acknowledged_*`` columns are kept as history; no data is deleted.

Downgrade restores the old default and the constraint. Rows that are on
without an acknowledgement (any row this migration switched on, and any row
created since) are switched off first, so the constraint cannot fail on new
data.
"""
from alembic import op
import sqlalchemy as sa


revision = "docgenondefault001"
down_revision = "docsignoff001"
branch_labels = None
depends_on = None

_CONSTRAINT = "ck_doc_gen_settings_enabled_requires_acknowledgement"


def upgrade() -> None:
    op.drop_constraint(_CONSTRAINT, "doc_gen_settings", type_="check")
    op.alter_column(
        "doc_gen_settings", "enabled",
        existing_type=sa.Boolean(), existing_nullable=False,
        server_default=sa.text("true"),
    )
    op.execute(
        "UPDATE doc_gen_settings SET enabled = true "
        "WHERE enabled = false AND licence_acknowledged_at IS NULL"
    )


def downgrade() -> None:
    op.execute(
        "UPDATE doc_gen_settings SET enabled = false "
        "WHERE enabled = true AND licence_acknowledged_at IS NULL"
    )
    op.alter_column(
        "doc_gen_settings", "enabled",
        existing_type=sa.Boolean(), existing_nullable=False,
        server_default=sa.text("false"),
    )
    op.create_check_constraint(
        _CONSTRAINT, "doc_gen_settings",
        "NOT (enabled AND licence_acknowledged_at IS NULL)",
    )
