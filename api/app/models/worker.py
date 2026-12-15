from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import CheckConstraint, Enum, ForeignKey, Index, Integer, LargeBinary, String, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.dialects.postgresql import UUID as PGUUID
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base, created_at_col, pk_uuid
from app.enums import WorkerStatus


class WorkerPool(Base):
    __tablename__ = "worker_pools"
    __table_args__ = (
        CheckConstraint("launch_mode IN ('manual', 'on_demand')", name="launch_mode"),
        CheckConstraint("max_launches BETWEEN 1 AND 100", name="max_launches_range"),
        CheckConstraint(
            "launch_mode = 'manual' OR (wakeup_url IS NOT NULL"
            " AND wakeup_api_key_enc IS NOT NULL AND tools IS NOT NULL)",
            name="on_demand_config",
        ),
    )

    id: Mapped[uuid.UUID] = pk_uuid()
    space_id: Mapped[uuid.UUID] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("spaces.id", ondelete="RESTRICT")
    )
    name: Mapped[str] = mapped_column(String, unique=True)
    labels: Mapped[dict | None] = mapped_column(JSONB(none_as_null=True), default=None)
    token_hash: Mapped[str] = mapped_column(String)  # SHA-256 of the pool registration token
    # On-demand launches (§7.6): `manual` pools only get the workers their operators start;
    # `on_demand` ones are woken up through `wakeup_url` when a run needs a worker.
    launch_mode: Mapped[str] = mapped_column(String, default="manual", server_default="manual")
    wakeup_url: Mapped[str | None] = mapped_column(String, default=None)
    wakeup_api_key_enc: Mapped[bytes | None] = mapped_column(
        LargeBinary, default=None
    )  # write-only
    max_launches: Mapped[int] = mapped_column(Integer, default=5, server_default="5")
    # What a launched worker will be able to run, declared ahead of its registration — same shape
    # as `workers.tools` (§7.4).
    tools: Mapped[dict[str, list[str]] | None] = mapped_column(
        JSONB(none_as_null=True), default=None
    )
    # Set by a PATCH that changes the launch configuration: the launches failed before it no
    # longer count towards the pool's launch backoff (§7.6).
    launch_config_changed_at: Mapped[datetime | None] = mapped_column(default=None)
    created_at: Mapped[datetime] = created_at_col()


class Worker(Base):
    __tablename__ = "workers"

    id: Mapped[uuid.UUID] = pk_uuid()
    pool_id: Mapped[uuid.UUID] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("worker_pools.id", ondelete="CASCADE")
    )
    name: Mapped[str] = mapped_column(String)
    status: Mapped[WorkerStatus] = mapped_column(
        Enum(WorkerStatus, name="worker_status"), default=WorkerStatus.idle
    )
    labels: Mapped[dict | None] = mapped_column(JSONB(none_as_null=True), default=None)
    version: Mapped[str | None] = mapped_column(String, default=None)
    # Execution runner the agent declared at registration (§7.4): `local` | `docker` | `isolated`.
    runner: Mapped[str | None] = mapped_column(String, default=None)
    # Tool versions the agent can run (§7.4): {"opentofu": ["1.12.2"], "terraform": [...]}.
    tools: Mapped[dict | None] = mapped_column(JSONB(none_as_null=True), default=None)
    last_heartbeat_at: Mapped[datetime | None] = mapped_column(default=None)
    registered_at: Mapped[datetime] = created_at_col()
    # Set on a one-shot worker: the launch whose registration token it registered with (§7.6).
    launch_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True),
        # The two tables reference each other: added after both exist.
        ForeignKey("worker_launches.id", ondelete="SET NULL", use_alter=True),
        default=None,
    )


class WorkerLaunch(Base):
    """One on-demand worker started for an `on_demand` pool (SPECS §7.6). Lifecycle:
    pending → launched → registered → done; pending | launched → failed. Its state only changes
    through `app/workers/launches.py`."""

    __tablename__ = "worker_launches"
    __table_args__ = (
        CheckConstraint(
            "state IN ('pending', 'launched', 'registered', 'done', 'failed')", name="state"
        ),
        Index(
            "ix_worker_launches_active_pool",
            "pool_id",
            postgresql_where=text("state IN ('pending', 'launched', 'registered')"),
        ),
        Index("ix_worker_launches_pool_created", "pool_id", "created_at"),
        Index("ix_worker_launches_run_id", "run_id"),
        Index("ix_worker_launches_worker_id", "worker_id"),
    )

    id: Mapped[uuid.UUID] = pk_uuid()
    pool_id: Mapped[uuid.UUID] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("worker_pools.id", ondelete="CASCADE")
    )
    state: Mapped[str] = mapped_column(String, default="pending")
    # The run that motivated it — informational: the worker may claim any compatible job.
    run_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("runs.id", ondelete="SET NULL"), default=None
    )
    # SHA-256 of the single-use registration token (`stkl_…`); cleared when consumed.
    token_hash: Mapped[str | None] = mapped_column(String, unique=True, default=None)
    token_expires_at: Mapped[datetime | None] = mapped_column(default=None)
    wakeups: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    last_wakeup_at: Mapped[datetime | None] = mapped_column(default=None)
    launched_at: Mapped[datetime | None] = mapped_column(default=None)
    registered_at: Mapped[datetime | None] = mapped_column(default=None)
    finished_at: Mapped[datetime | None] = mapped_column(default=None)
    external_id: Mapped[str | None] = mapped_column(String, default=None)  # e.g. the ECS task ARN
    worker_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("workers.id", ondelete="SET NULL"), default=None
    )
    # Why it failed (terminal). The last wake-up's failure while `pending` is `last_wakeup_error`.
    error: Mapped[str | None] = mapped_column(String, default=None)
    last_wakeup_error: Mapped[str | None] = mapped_column(String, default=None)
    created_at: Mapped[datetime] = created_at_col()
