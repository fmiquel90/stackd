"""worker launches: the last wake-up's failure apart from the terminal error (SPECS §3.7, §7.6)

Revision ID: 0052
Revises: 0051
Create Date: 2026-11-29
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0052"
down_revision: str | None = "0051"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("worker_launches", sa.Column("last_wakeup_error", sa.String(), nullable=True))
    # A pending launch held its last wake-up failure in `error`, now only the terminal reason.
    op.execute(
        "UPDATE worker_launches SET last_wakeup_error = error, error = NULL"
        " WHERE state = 'pending' AND error IS NOT NULL"
    )


def downgrade() -> None:
    op.execute(
        "UPDATE worker_launches SET error = last_wakeup_error"
        " WHERE state = 'pending' AND error IS NULL"
    )
    op.drop_column("worker_launches", "last_wakeup_error")
