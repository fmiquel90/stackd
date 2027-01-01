"""Bulk plans API (SPECS §24)."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.deps import CurrentUser
from app.bulk_plans.service import (
    MAX_ENVIRONMENTS,
    batch_runs,
    cancel_batch,
    create_batch,
    outcome_counts,
)
from app.db import get_session
from app.enums import Role, RunState
from app.errors import ProblemException
from app.models.bulk_plan import BulkPlan
from app.models.user import User
from app.spaces import require_space_access

router = APIRouter(prefix="/api/v1/bulk-plans", tags=["bulk-plans"])
DbSession = Annotated[AsyncSession, Depends(get_session)]

LIST_LIMIT = 20


class BulkPlanCreate(BaseModel):
    space_id: uuid.UUID
    environment_ids: list[uuid.UUID] = Field(min_length=1, max_length=MAX_ENVIRONMENTS)


class PersonOut(BaseModel):
    id: uuid.UUID
    email: str


class OutcomeCounts(BaseModel):
    waiting: int
    running: int
    review: int
    failed: int
    unchanged: int
    canceled: int


class BulkPlanSummaryOut(BaseModel):
    id: uuid.UUID
    space_id: uuid.UUID
    created_by: PersonOut
    created_at: datetime
    counts: OutcomeCounts


class BulkPlanRunOut(BaseModel):
    run_id: uuid.UUID
    environment_id: uuid.UUID
    stack_name: str
    env_name: str
    tier: str
    # A tracked run there applies by itself once planned (§4.2), if nothing holds it back.
    autodeploy: bool
    state: RunState
    outcome: Literal["waiting", "running", "review", "failed", "unchanged", "canceled"]
    # None until the plan finished. True with every counter at 0: only outputs change.
    has_changes: bool | None
    plan_summary: dict[str, int] | None
    used_mocks: bool
    used_secret_fallback: bool
    warned_checks: list[str | None]
    error: str | None
    commit_sha: str | None
    finished_at: datetime | None


class BulkPlanOut(BulkPlanSummaryOut):
    runs: list[BulkPlanRunOut]


async def _load(
    session: AsyncSession, user: User, batch_id: uuid.UUID, min_role: Role = Role.reader
) -> BulkPlan:
    batch = await session.get(BulkPlan, batch_id)
    if batch is None:
        raise ProblemException(404, "Bulk plan not found", None)
    await require_space_access(session, user, batch.space_id, min_role=min_role)
    return batch


async def _summaries(session: AsyncSession, batches: list[BulkPlan]) -> list[BulkPlanSummaryOut]:
    counts = await outcome_counts(session, [b.id for b in batches])
    emails = {
        user_id: email
        for user_id, email in await session.execute(
            select(User.id, User.email).where(User.id.in_({b.created_by_user_id for b in batches}))
        )
    }
    return [
        BulkPlanSummaryOut(
            id=b.id,
            space_id=b.space_id,
            created_by=PersonOut(id=b.created_by_user_id, email=emails[b.created_by_user_id]),
            created_at=b.created_at,
            counts=OutcomeCounts(**counts[b.id]),
        )
        for b in batches
    ]


async def _detail(session: AsyncSession, batch: BulkPlan) -> BulkPlanOut:
    [summary] = await _summaries(session, [batch])
    runs = [BulkPlanRunOut(**r) for r in await batch_runs(session, batch.id)]
    return BulkPlanOut(**summary.model_dump(), runs=runs)


@router.post("", response_model=BulkPlanOut, status_code=201)
async def create(body: BulkPlanCreate, user: CurrentUser, session: DbSession) -> BulkPlanOut:
    await require_space_access(session, user, body.space_id, min_role=Role.writer)
    batch = await create_batch(session, user, body.space_id, body.environment_ids)
    await session.commit()
    return await _detail(session, batch)


@router.get("", response_model=list[BulkPlanSummaryOut])
async def list_batches(
    space_id: uuid.UUID, user: CurrentUser, session: DbSession
) -> list[BulkPlanSummaryOut]:
    """The space's latest bulk plans, newest first."""
    await require_space_access(session, user, space_id)
    rows = await session.execute(
        select(BulkPlan)
        .where(BulkPlan.space_id == space_id)
        .order_by(BulkPlan.created_at.desc(), BulkPlan.id.desc())
        .limit(LIST_LIMIT)
    )
    return await _summaries(session, list(rows.scalars()))


@router.get("/{batch_id}", response_model=BulkPlanOut)
async def get_batch(batch_id: uuid.UUID, user: CurrentUser, session: DbSession) -> BulkPlanOut:
    return await _detail(session, await _load(session, user, batch_id))


@router.post("/{batch_id}/cancel", response_model=BulkPlanOut)
async def cancel(batch_id: uuid.UUID, user: CurrentUser, session: DbSession) -> BulkPlanOut:
    batch = await _load(session, user, batch_id, Role.writer)
    await cancel_batch(session, user, batch)
    await session.commit()
    return await _detail(session, batch)
