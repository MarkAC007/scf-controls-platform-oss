"""Document sign-off with separation of duties, and live publications.

Revision ID: docsignoff001
Revises: evfilesrcdoc001
Create Date: 2026-12-08 16:00:00

Issues #1405 and #1404.

#1405: one person could generate, edit, approve and publish a document. Four
changes carry the fix:

- ``document_approval_requests``: who asked for approval, of whom, with what
  note, and how it ended. At most one open request per document (partial
  unique index), because "the open request" is what the approve rule names.
- Signature columns on ``document_transitions``. The approval *is* a
  transition, the transition log is already append-only and already mirrored
  into the audit log, and the history endpoint already reads it. A separate
  signatures table would be a second record of the same event that could
  disagree with the first.
- ``doc_gen_settings.allow_self_approval``, off by default. An absent row reads
  as off, so this moves no existing organisation.

#1404: editing a published document used to require taking it out of
publication. ``document_publications`` holds the exact text at each publish so
the published copy stays live while a new draft is worked on. One live row per
document (partial unique index on ``superseded_at IS NULL``).

Backfill: every document whose ``lifecycle_status`` is ``published`` gets
publication 1 from its current ``merged_content``. Its label is the display
version of its generation (``display_doc_version``: stored generation N is
``1.(N-1)``), its publisher and approver are the actors of the latest
``published`` and ``approved`` transitions where those exist. The content hash
is computed the way the application computes it: sha256 of the UTF-8 text.
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


revision = "docsignoff001"
down_revision = "evfilesrcdoc001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "doc_gen_settings",
        sa.Column("allow_self_approval", sa.Boolean(), nullable=False,
                  server_default=sa.text("false")),
    )

    op.create_table(
        "document_approval_requests",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column("organization_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False),
        sa.Column("document_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("generated_documents.id", ondelete="CASCADE"), nullable=False),
        sa.Column("requested_by_user_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True),
        sa.Column("requested_by_email", sa.String(255), nullable=True),
        sa.Column("approver_user_ids", postgresql.JSONB(), nullable=False,
                  server_default=sa.text("'[]'::jsonb")),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("status", sa.String(24), nullable=False, server_default="open"),
        sa.Column("resolution_reason", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(), server_default=sa.func.now(), nullable=False),
        sa.Column("resolved_at", sa.DateTime(), nullable=True),
        sa.Column("resolved_by_user_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True),
        sa.Column("resolved_by_email", sa.String(255), nullable=True),
        sa.CheckConstraint(
            "status IN ('open', 'approved', 'changes_requested', 'withdrawn')",
            name="ck_document_approval_requests_status",
        ),
    )
    op.create_index(
        "ix_document_approval_requests_doc",
        "document_approval_requests", ["organization_id", "document_id", "created_at"],
    )
    op.create_index(
        "uq_document_approval_requests_one_open",
        "document_approval_requests", ["document_id"],
        unique=True,
        postgresql_where=sa.text("status = 'open'"),
    )

    op.add_column("document_transitions", sa.Column(
        "approval_request_id", postgresql.UUID(as_uuid=True), nullable=True))
    op.create_foreign_key(
        "fk_document_transitions_approval_request",
        "document_transitions", "document_approval_requests",
        ["approval_request_id"], ["id"], ondelete="SET NULL",
    )
    op.add_column("document_transitions", sa.Column("actor_role", sa.String(20), nullable=True))
    op.add_column("document_transitions", sa.Column("attestation", sa.Boolean(), nullable=True))
    op.add_column("document_transitions", sa.Column("signature_name", sa.String(255), nullable=True))
    op.add_column("document_transitions", sa.Column("content_sha256", sa.String(64), nullable=True))
    op.add_column("document_transitions", sa.Column(
        "self_approved", sa.Boolean(), nullable=False, server_default=sa.text("false")))

    op.create_table(
        "document_publications",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column("organization_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False),
        sa.Column("document_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("generated_documents.id", ondelete="CASCADE"), nullable=False),
        sa.Column("publication_number", sa.Integer(), nullable=False),
        sa.Column("version_label", sa.String(20), nullable=False),
        sa.Column("generation_version", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("title", sa.String(500), nullable=False),
        sa.Column("merged_content", sa.Text(), nullable=False),
        sa.Column("content_sha256", sa.String(64), nullable=False),
        sa.Column("published_at", sa.DateTime(), nullable=False),
        sa.Column("published_by_user_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True),
        sa.Column("published_by_email", sa.String(255), nullable=True),
        sa.Column("approved_at", sa.DateTime(), nullable=True),
        sa.Column("approved_by_user_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True),
        sa.Column("approved_by_email", sa.String(255), nullable=True),
        sa.Column("signature_name", sa.String(255), nullable=True),
        sa.Column("self_approved", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("prepared_by_user_id", postgresql.UUID(as_uuid=True),
                  sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True),
        sa.Column("prepared_by_email", sa.String(255), nullable=True),
        sa.Column("superseded_at", sa.DateTime(), nullable=True),
        sa.Column("created_at", sa.DateTime(), server_default=sa.func.now(), nullable=False),
        sa.UniqueConstraint("document_id", "publication_number",
                            name="uq_document_publications_doc_number"),
    )
    op.create_index(
        "ix_document_publications_doc",
        "document_publications", ["organization_id", "document_id"],
    )
    op.create_index(
        "uq_document_publications_one_live",
        "document_publications", ["document_id"],
        unique=True,
        postgresql_where=sa.text("superseded_at IS NULL"),
    )

    # Backfill: the documents published today become publication 1.
    op.execute(sa.text("""
        INSERT INTO document_publications (
            id, organization_id, document_id, publication_number, version_label,
            generation_version, title, merged_content, content_sha256,
            published_at, published_by_user_id, published_by_email,
            approved_at, approved_by_user_id, approved_by_email,
            prepared_by_user_id, prepared_by_email
        )
        SELECT
            gen_random_uuid(), d.organization_id, d.id, 1,
            '1.' || GREATEST(COALESCE(d.generation_version, 0) - 1, 0),
            COALESCE(d.generation_version, 0), d.title, d.merged_content,
            encode(sha256(convert_to(d.merged_content, 'UTF8')), 'hex'),
            COALESCE(pub.created_at, d.updated_at, now()), pub.actor_user_id, pub.actor_email,
            appr.created_at, appr.actor_user_id, appr.actor_email,
            rev.actor_user_id, rev.actor_email
        FROM generated_documents d
        LEFT JOIN LATERAL (
            SELECT t.created_at, t.actor_user_id, t.actor_email FROM document_transitions t
            WHERE t.document_id = d.id AND t.to_status = 'published'
            ORDER BY t.created_at DESC LIMIT 1
        ) pub ON true
        LEFT JOIN LATERAL (
            SELECT t.created_at, t.actor_user_id, t.actor_email FROM document_transitions t
            WHERE t.document_id = d.id AND t.to_status = 'approved'
            ORDER BY t.created_at DESC LIMIT 1
        ) appr ON true
        LEFT JOIN LATERAL (
            SELECT t.actor_user_id, t.actor_email FROM document_transitions t
            WHERE t.document_id = d.id AND t.to_status = 'in_review'
            ORDER BY t.created_at DESC LIMIT 1
        ) rev ON true
        WHERE d.lifecycle_status = 'published'
    """))


def downgrade() -> None:
    op.drop_index("uq_document_publications_one_live", table_name="document_publications")
    op.drop_index("ix_document_publications_doc", table_name="document_publications")
    op.drop_table("document_publications")

    op.drop_column("document_transitions", "self_approved")
    op.drop_column("document_transitions", "content_sha256")
    op.drop_column("document_transitions", "signature_name")
    op.drop_column("document_transitions", "attestation")
    op.drop_column("document_transitions", "actor_role")
    op.drop_constraint("fk_document_transitions_approval_request",
                       "document_transitions", type_="foreignkey")
    op.drop_column("document_transitions", "approval_request_id")

    op.drop_index("uq_document_approval_requests_one_open",
                  table_name="document_approval_requests")
    op.drop_index("ix_document_approval_requests_doc", table_name="document_approval_requests")
    op.drop_table("document_approval_requests")

    op.drop_column("doc_gen_settings", "allow_self_approval")
