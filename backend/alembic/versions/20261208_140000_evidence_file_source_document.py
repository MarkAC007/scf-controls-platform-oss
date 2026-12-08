"""Record which generated document an evidence file was written from.

Revision ID: evfilesrcdoc001
Revises: defnum001
Create Date: 2026-12-08 14:00:00

A document linked to an evidence item is assessed the way an uploaded file
is (decided 2026-12-08): the platform writes each linked version into the
evidence as a Markdown file, and the existing per-file and window assessments
read it unchanged. These two columns say which document, and which stored
generation of it, a file was written from. Both are NULL for every upload and
webhook file, which is every row that exists today.

``ON DELETE SET NULL`` on both: deleting a document must not delete evidence a
reviewer may already have signed off; the file stays, its link to the source
goes. The partial index serves the one lookup the snapshot writer makes per
link: the latest live snapshot of a document on an evidence item.
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


revision = "evfilesrcdoc001"
down_revision = "defnum001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "evidence_files",
        sa.Column("source_document_id", postgresql.UUID(as_uuid=True), nullable=True),
    )
    op.add_column(
        "evidence_files",
        sa.Column("source_document_version_id", postgresql.UUID(as_uuid=True), nullable=True),
    )
    op.create_foreign_key(
        "fk_evidence_files_source_document",
        "evidence_files", "generated_documents",
        ["source_document_id"], ["id"],
        ondelete="SET NULL",
    )
    op.create_foreign_key(
        "fk_evidence_files_source_document_version",
        "evidence_files", "document_versions",
        ["source_document_version_id"], ["id"],
        ondelete="SET NULL",
    )
    op.create_index(
        "ix_evidence_files_source_document",
        "evidence_files",
        ["organization_id", "evidence_id", "source_document_id"],
        postgresql_where=sa.text("source_document_id IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index("ix_evidence_files_source_document", table_name="evidence_files")
    op.drop_constraint("fk_evidence_files_source_document_version", "evidence_files", type_="foreignkey")
    op.drop_constraint("fk_evidence_files_source_document", "evidence_files", type_="foreignkey")
    op.drop_column("evidence_files", "source_document_version_id")
    op.drop_column("evidence_files", "source_document_id")
