"""Saved views for the Control Library canvas.

Revision ID: libraryviews001
Revises: docgenondefault001
Create Date: 2026-12-16 10:00:00

Adds ``library_views``: one row per saved canvas view. A view is a name plus
the settings the canvas reads (rows, filters, grouping, columns, sort). It is
private to the person who saved it unless ``is_shared`` is set, in which case
everybody in the organisation can open it.

No existing table is changed and no data is moved. Downgrade drops the table;
saved views are lost, nothing else is.
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


revision = "libraryviews001"
down_revision = "docgenondefault001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "library_views",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True,
                  server_default=sa.text("gen_random_uuid()")),
        sa.Column("organization_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False),
        sa.Column("owner_user_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True),
        sa.Column("name", sa.String(length=120), nullable=False),
        sa.Column("is_shared", sa.Boolean(), nullable=False,
                  server_default=sa.text("false")),
        sa.Column("config", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=False),
                  server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=False),
                  server_default=sa.func.now(), nullable=False),
    )
    op.create_index(
        "ix_library_views_org_owner", "library_views",
        ["organization_id", "owner_user_id"],
    )


def downgrade() -> None:
    op.drop_index("ix_library_views_org_owner", table_name="library_views")
    op.drop_table("library_views")
