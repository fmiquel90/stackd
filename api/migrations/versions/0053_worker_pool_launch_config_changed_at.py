"""worker pools: when the launch configuration last changed, which resets the launch backoff
(SPECS §3.7, §7.6)

Revision ID: 0053
Revises: 0052
Create Date: 2026-11-29
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0053"
down_revision: str | None = "0052"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "worker_pools",
        sa.Column("launch_config_changed_at", sa.DateTime(timezone=True), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("worker_pools", "launch_config_changed_at")
