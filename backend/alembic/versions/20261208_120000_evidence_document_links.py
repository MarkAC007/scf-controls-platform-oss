"""Link managed documents to evidence; retire the control's procedure link.

Revision ID: evdoclinks001
Revises: taskcheck001
Create Date: 2026-12-08 12:00:00

An evidence item links to any number of generated documents, of any type and
in any lifecycle status (decided 2026-12-08). The control's single procedure
link (``scoped_controls.procedure_document_id``, PIG R6 step 2d), which
accepted only an approved or published procedure, is retired.

* ``evidence_document_links`` holds the links. ``(organization_id,
  evidence_tracking_id)`` is a composite foreign key to
  ``uq_evidence_tracking_org_id``, so a link cannot name another tenant's
  evidence item; it cascades from the evidence item. ``document_id`` cascades
  from the document, and the service checks the document is the same
  organisation's. ``source`` is ``manual``, ``suggested`` or ``migrated``.
  ``(evidence_tracking_id, document_id)`` is unique. The status is never
  stored on the link: every read joins the document.
* Each existing control link is copied onto every tracked evidence item the
  catalogue maps to that control, marked ``migrated`` (decision 1). Only
  documents of the control's own organisation are copied.
* ``scoped_controls.procedure_document_id`` and its index are dropped.

Downgrade drops the link table and re-adds the column empty: a one-to-many
copy cannot be folded back to one value per control.
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


revision = "evdoclinks001"
down_revision = "taskcheck001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "evidence_document_links",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "organization_id", postgresql.UUID(as_uuid=True),
            sa.ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False,
        ),
        sa.Column("evidence_tracking_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "document_id", postgresql.UUID(as_uuid=True),
            sa.ForeignKey("generated_documents.id", ondelete="CASCADE"), nullable=False,
        ),
        sa.Column("source", sa.String(length=16), nullable=False, server_default="manual"),
        sa.Column(
            "created_by_user_id", postgresql.UUID(as_uuid=True),
            sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True,
        ),
        sa.Column("created_at", sa.DateTime(timezone=False), server_default=sa.func.now(), nullable=False),
        sa.ForeignKeyConstraint(
            ["organization_id", "evidence_tracking_id"],
            ["evidence_tracking.organization_id", "evidence_tracking.id"],
            name="fk_evidence_document_links_evidence_org", ondelete="CASCADE",
        ),
        sa.UniqueConstraint(
            "evidence_tracking_id", "document_id",
            name="uq_evidence_document_links_evidence_document",
        ),
        sa.CheckConstraint(
            "source IN ('manual', 'suggested', 'migrated')",
            name="ck_evidence_document_links_source",
        ),
    )
    op.create_index(
        "ix_evidence_document_links_document_id", "evidence_document_links", ["document_id"],
    )

    op.execute(
        """
        INSERT INTO evidence_document_links
            (id, organization_id, evidence_tracking_id, document_id, source, created_at)
        SELECT gen_random_uuid(), sc.organization_id, et.id, sc.procedure_document_id,
               'migrated', now()
        FROM scoped_controls sc
        JOIN generated_documents gd
          ON gd.id = sc.procedure_document_id
         AND gd.organization_id = sc.organization_id
        JOIN scf_catalog_evidence ce
          ON ce.control_mappings ? sc.scf_id
        JOIN evidence_tracking et
          ON et.organization_id = sc.organization_id
         AND et.evidence_id = ce.evidence_id
         AND et.is_tracked IS TRUE
        WHERE sc.procedure_document_id IS NOT NULL
        ON CONFLICT (evidence_tracking_id, document_id) DO NOTHING
        """
    )

    op.drop_index("ix_scoped_controls_procedure_document_id", table_name="scoped_controls")
    op.drop_column("scoped_controls", "procedure_document_id")


def downgrade() -> None:
    op.add_column(
        "scoped_controls",
        sa.Column(
            "procedure_document_id", postgresql.UUID(as_uuid=True),
            sa.ForeignKey("generated_documents.id", ondelete="SET NULL"), nullable=True,
        ),
    )
    op.create_index(
        "ix_scoped_controls_procedure_document_id", "scoped_controls", ["procedure_document_id"],
    )
    op.drop_index("ix_evidence_document_links_document_id", table_name="evidence_document_links")
    op.drop_table("evidence_document_links")
