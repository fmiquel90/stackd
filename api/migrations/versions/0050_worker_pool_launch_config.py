"""worker pools: on-demand launch configuration (SPECS §3.7, §7.6)

Revision ID: 0050
Revises: 0049
Create Date: 2026-11-29
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision: str = "0050"
down_revision: str | None = "0049"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_CHECKS = {
    "ck_worker_pools_launch_mode": "launch_mode IN ('manual', 'on_demand')",
    "ck_worker_pools_max_launches_range": "max_launches BETWEEN 1 AND 100",
    # An on-demand pool can be woken up and its launches matched to runs: the API refuses the
    # incomplete config (422); the constraint keeps a hand-written row from slipping through.
    "ck_worker_pools_on_demand_config": (
        "launch_mode = 'manual' OR (wakeup_url IS NOT NULL"
        " AND wakeup_api_key_enc IS NOT NULL AND tools IS NOT NULL)"
    ),
}


def upgrade() -> None:
    op.add_column(
        "worker_pools",
        sa.Column("launch_mode", sa.String(), nullable=False, server_default="manual"),
    )
    op.add_column("worker_pools", sa.Column("wakeup_url", sa.String(), nullable=True))
    op.add_column("worker_pools", sa.Column("wakeup_api_key_enc", sa.LargeBinary(), nullable=True))
    op.add_column(
        "worker_pools",
        sa.Column("max_launches", sa.Integer(), nullable=False, server_default="5"),
    )
    op.add_column("worker_pools", sa.Column("tools", JSONB(), nullable=True))
    for name, condition in _CHECKS.items():
        op.create_check_constraint(op.f(name), "worker_pools", condition)


def downgrade() -> None:
    for name in reversed(_CHECKS):
        op.drop_constraint(op.f(name), "worker_pools", type_="check")
    for column in ("tools", "max_launches", "wakeup_api_key_enc", "wakeup_url", "launch_mode"):
        op.drop_column("worker_pools", column)
