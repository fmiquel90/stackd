"""worker launches: on-demand workers and their launcher protocol (SPECS §3.7, §7.6)

Revision ID: 0051
Revises: 0050
Create Date: 2026-11-29
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import UUID

revision: str = "0051"
down_revision: str | None = "0050"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _ts(name: str) -> sa.Column:
    return sa.Column(name, sa.DateTime(timezone=True), nullable=True)


def upgrade() -> None:
    op.create_table(
        "worker_launches",
        sa.Column("id", UUID(as_uuid=True), primary_key=True, server_default=sa.text("uuidv7()")),
        sa.Column(
            "pool_id",
            UUID(as_uuid=True),
            sa.ForeignKey("worker_pools.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("state", sa.String(), nullable=False, server_default="pending"),
        sa.Column(
            "run_id",
            UUID(as_uuid=True),
            sa.ForeignKey("runs.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("token_hash", sa.String(), nullable=True, unique=True),
        _ts("token_expires_at"),
        sa.Column("wakeups", sa.Integer(), nullable=False, server_default="0"),
        _ts("last_wakeup_at"),
        _ts("launched_at"),
        _ts("registered_at"),
        _ts("finished_at"),
        sa.Column("external_id", sa.String(), nullable=True),
        sa.Column(
            "worker_id",
            UUID(as_uuid=True),
            sa.ForeignKey("workers.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("error", sa.String(), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.CheckConstraint(
            "state IN ('pending', 'launched', 'registered', 'done', 'failed')",
            name=op.f("ck_worker_launches_state"),
        ),
    )
    # What the scheduler counts against `max_launches` (§7.6).
    op.create_index(
        "ix_worker_launches_active_pool",
        "worker_launches",
        ["pool_id"],
        postgresql_where=sa.text("state IN ('pending', 'launched', 'registered')"),
    )
    op.create_index("ix_worker_launches_pool_created", "worker_launches", ["pool_id", "created_at"])
    # Deleting a run or a worker nulls its references here: without these, a full scan each.
    op.create_index("ix_worker_launches_run_id", "worker_launches", ["run_id"])
    op.create_index("ix_worker_launches_worker_id", "worker_launches", ["worker_id"])
    op.add_column(
        "workers",
        sa.Column(
            "launch_id",
            UUID(as_uuid=True),
            sa.ForeignKey(
                "worker_launches.id",
                name=op.f("fk_workers_launch_id_worker_launches"),
                ondelete="SET NULL",
            ),
            nullable=True,
        ),
    )


def downgrade() -> None:
    op.drop_column("workers", "launch_id")
    op.drop_table("worker_launches")
