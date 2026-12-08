"""Short deficiency numbers (DEF-0031), unique inside an organisation.

Revision ID: defnum001
Revises: evdoclinks001
Create Date: 2026-12-08 10:00:00

A deficiency is known to people by a UUID nobody can read out. It gains a
number, the way a task did (revision ``tasknum001``).

* ``vendor_action_items`` gains ``deficiency_number`` (integer), unique with
  ``organization_id``. Deficiencies share the table with vendor action items,
  so the column cannot be NOT NULL: a check says a row has a number exactly
  when it has no vendor. The UUID stays the key.
* ``deficiency_counters`` holds the last number handed out in each
  organisation, as ``evidence_task_counters`` does for tasks.
* A BEFORE INSERT trigger takes the next number for a deficiency inserted
  without one, with the same counter upsert a task create runs. The counter
  row stays locked until the inserting transaction ends, so two deficiencies
  raised at once cannot take the same number, one that rolls back gives its
  number back, and a deleted one's number is not given out again. It is a
  trigger rather than a call in each caller because deficiencies are inserted
  from five places (the API, capability test findings twice, the automatic
  raise and the composite worker's synchronous session); none can forget. An
  insert that brings its own number keeps it, and the counter is raised to at
  least that number so the next one does not collide.

Existing deficiencies are numbered per organisation in the order they were
raised (``created_at``, then ``id`` so the order is the same on every run),
and each organisation's counter starts at its highest number. Vendor action
items are not numbered. No row is deleted or merged. Downgrade drops the
trigger, the constraints, the column and the counter table; the numbers are
not kept.
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


revision = "defnum001"
down_revision = "evdoclinks001"
branch_labels = None
depends_on = None


NUMBER_FN = """
CREATE OR REPLACE FUNCTION vendor_action_items_number_deficiency() RETURNS trigger AS $fn$
BEGIN
    IF NEW.vendor_id IS NOT NULL THEN
        RETURN NEW;
    END IF;
    IF NEW.deficiency_number IS NULL THEN
        INSERT INTO deficiency_counters AS c (organization_id, last_number)
        VALUES (NEW.organization_id, 1)
        ON CONFLICT (organization_id) DO UPDATE SET last_number = c.last_number + 1
        RETURNING c.last_number INTO NEW.deficiency_number;
    ELSE
        INSERT INTO deficiency_counters AS c (organization_id, last_number)
        VALUES (NEW.organization_id, NEW.deficiency_number)
        ON CONFLICT (organization_id)
        DO UPDATE SET last_number = greatest(c.last_number, EXCLUDED.last_number);
    END IF;
    RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;
"""

NUMBER_TRIGGER = """
CREATE TRIGGER trg_vendor_action_items_number_deficiency
BEFORE INSERT ON vendor_action_items
FOR EACH ROW EXECUTE FUNCTION vendor_action_items_number_deficiency();
"""


def upgrade() -> None:
    op.create_table(
        "deficiency_counters",
        sa.Column(
            "organization_id", postgresql.UUID(as_uuid=True),
            sa.ForeignKey("organizations.id", ondelete="CASCADE"), primary_key=True,
        ),
        sa.Column("last_number", sa.Integer(), nullable=False),
    )

    op.add_column("vendor_action_items", sa.Column("deficiency_number", sa.Integer(), nullable=True))

    op.execute(
        """
        UPDATE vendor_action_items AS d
        SET deficiency_number = numbered.n
        FROM (
            SELECT id,
                   row_number() OVER (
                       PARTITION BY organization_id ORDER BY created_at, id
                   ) AS n
            FROM vendor_action_items
            WHERE vendor_id IS NULL
        ) AS numbered
        WHERE numbered.id = d.id
        """
    )
    op.execute(
        """
        INSERT INTO deficiency_counters (organization_id, last_number)
        SELECT organization_id, max(deficiency_number)
        FROM vendor_action_items
        WHERE vendor_id IS NULL
        GROUP BY organization_id
        """
    )

    op.create_check_constraint(
        "ck_vendor_action_items_deficiency_number",
        "vendor_action_items",
        "(vendor_id IS NULL) = (deficiency_number IS NOT NULL)",
    )
    op.create_unique_constraint(
        "uq_vendor_action_items_org_deficiency_number",
        "vendor_action_items",
        ["organization_id", "deficiency_number"],
    )
    op.execute(NUMBER_FN)
    op.execute(NUMBER_TRIGGER)


def downgrade() -> None:
    op.execute("DROP TRIGGER IF EXISTS trg_vendor_action_items_number_deficiency ON vendor_action_items")
    op.execute("DROP FUNCTION IF EXISTS vendor_action_items_number_deficiency()")
    op.drop_constraint(
        "uq_vendor_action_items_org_deficiency_number", "vendor_action_items", type_="unique",
    )
    op.drop_constraint(
        "ck_vendor_action_items_deficiency_number", "vendor_action_items", type_="check",
    )
    op.drop_column("vendor_action_items", "deficiency_number")
    op.drop_table("deficiency_counters")
