from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import BigInteger, DateTime, Integer, String, UniqueConstraint, text
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.dialects.postgresql import UUID as PGUUID
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base, created_at_col, pk_uuid, updated_at_col


class PullRequest(Base):
    """A GitHub pull request Stackd plans (SPECS §18.1): what is left to plan for its head, and the
    one comment that reports every plan. Keyed by repository, not by space: GitHub shows one
    comment and one `stackd/plan` status whatever the number of stacks behind them."""

    __tablename__ = "pull_requests"
    __table_args__ = (
        UniqueConstraint("owner", "repo", "number", name="uq_pull_requests_owner_repo_number"),
    )

    id: Mapped[uuid.UUID] = pk_uuid()
    owner: Mapped[str] = mapped_column(String)  # lower case, like `repo`: GitHub ignores the case
    repo: Mapped[str] = mapped_column(String)
    number: Mapped[int] = mapped_column(Integer)
    base_ref: Mapped[str] = mapped_column(String)
    head_sha: Mapped[str] = mapped_column(String)
    # GitHub's `updated_at` of the last event taken: one delivered late is ignored.
    event_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)

    # The stacks whose secret signed one of its deliveries: only they plan it and post on it.
    stack_ids: Mapped[list[uuid.UUID]] = mapped_column(ARRAY(PGUUID(as_uuid=True)), default=list)
    # Those not planned yet for `head_sha`: the PR's file list is still to be read (§18.3).
    pending_stack_ids: Mapped[list[uuid.UUID]] = mapped_column(
        ARRAY(PGUUID(as_uuid=True)), default=list
    )
    plan_attempts: Mapped[int] = mapped_column(Integer, default=0)
    next_plan_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=text("now()")
    )
    plan_error: Mapped[str | None] = mapped_column(String, default=None)

    comment_id: Mapped[int | None] = mapped_column(BigInteger, default=None)
    created_at: Mapped[datetime] = created_at_col()
    updated_at: Mapped[datetime] = updated_at_col()
