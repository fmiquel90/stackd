"""bulk plans: read-only plans of several environments, asked for at once (SPECS §24)

Revision ID: 0058
Revises: 0057
Create Date: 2027-01-01
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import UUID

revision: str = "0058"
down_revision: str | None = "0057"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "bulk_plans",
        sa.Column("id", UUID(as_uuid=True), primary_key=True, server_default=sa.text("uuidv7()")),
        sa.Column(
            "space_id",
            UUID(as_uuid=True),
            sa.ForeignKey("spaces.id", ondelete="RESTRICT"),
            nullable=False,
        ),
        sa.Column(
            "created_by_user_id",
            UUID(as_uuid=True),
            sa.ForeignKey("users.id", ondelete="RESTRICT"),
            nullable=False,
        ),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
    )
    op.create_index("ix_bulk_plans_space_id", "bulk_plans", ["space_id", "created_at"])
    op.add_column(
        "runs",
        sa.Column(
            "bulk_plan_id",
            UUID(as_uuid=True),
            sa.ForeignKey("bulk_plans.id", ondelete="SET NULL"),
            nullable=True,
        ),
    )
    op.create_index(
        "ix_runs_bulk_plan_id",
        "runs",
        ["bulk_plan_id"],
        postgresql_where=sa.text("bulk_plan_id IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index("ix_runs_bulk_plan_id", table_name="runs")
    op.drop_column("runs", "bulk_plan_id")
    op.drop_table("bulk_plans")
