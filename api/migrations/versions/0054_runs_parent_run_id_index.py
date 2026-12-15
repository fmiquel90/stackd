"""read-path index: the runs a run triggered (SPECS §3.5, run relations)

Revision ID: 0054
Revises: 0053
Create Date: 2026-12-13
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0054"
down_revision: str | None = "0053"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # Every run response lists the runs it triggered (`parent_run_id`, §3.5): only cascade runs
    # carry one, so the non-null rows are indexed (`parent_run_id IN (…)` implies it).
    op.create_index(
        "ix_runs_parent_run_id",
        "runs",
        ["parent_run_id"],
        postgresql_where=sa.text("parent_run_id IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index("ix_runs_parent_run_id", table_name="runs")
