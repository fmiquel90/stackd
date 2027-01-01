"""The state of a whole space in one read (SPECS §12, `GET /spaces/{id}/overview`): its stacks, its
environments, and for each the few runs that decide what the environment shows. A fixed number of
queries whatever the size of the space. Which of those runs stands for the environment stays the
front's rule (DESIGN §2.3): this module only leaves out the runs that never can."""

from __future__ import annotations

import uuid
from typing import Annotated, Any

from fastapi import APIRouter, Depends
from pydantic import BaseModel
from sqlalchemy import ColumnElement, Select, literal, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import InstrumentedAttribute, defer

from app.auth.deps import CurrentUser
from app.db import get_session
from app.enums import ACTIVE_STATES, RunState, RunType, TriggeredBy
from app.environments.schemas import EnvironmentOut
from app.environments.service import environments_out
from app.errors import ProblemException
from app.models.environment import Environment
from app.models.run import Run
from app.models.space import Space
from app.models.stack import Stack
from app.runs.relations import run_relations
from app.runs.schemas import RunSummaryOut
from app.spaces.service import accessible_space_ids, require_space_access
from app.stacks.schemas import StackOut

router = APIRouter(prefix="/api/v1/spaces", tags=["spaces"])
DbSession = Annotated[AsyncSession, Depends(get_session)]


class EnvironmentOverviewOut(EnvironmentOut):
    # Newest first: every run not yet over (queued included), the last real outcome and the last
    # finished tracked run — one to three runs, not the history (`GET /environments/{id}/runs`).
    runs: list[RunSummaryOut]


class SpaceOverviewOut(BaseModel):
    stacks: list[StackOut]
    environments: list[EnvironmentOverviewOut]


def _state_in(*states: RunState) -> ColumnElement[bool]:
    """Literal states, so that even a generic plan matches the partial indexes on `runs`."""
    return Run.state.in_([literal(s, Run.state.type, literal_execute=True) for s in states])


def _last_run(
    *where: ColumnElement[bool], by: InstrumentedAttribute[Any]
) -> Select[tuple[uuid.UUID]]:
    return (
        select(Run.id)
        .where(Run.environment_id == Environment.id, *where)
        .order_by(by.desc(), Run.id.desc())
        .limit(1)
        .correlate(Environment)
    )


async def _deciding_runs(session: AsyncSession, space_id: uuid.UUID) -> list[Run]:
    in_space = (
        select(Environment.id)
        .join(Stack, Stack.id == Environment.stack_id)
        .where(Stack.space_id == space_id)
    )
    # The last outcome that says something of the env (DESIGN §2.3 rule 2): not a plan-only run or
    # a command, not a run someone discarded or canceled.
    last_outcome = _last_run(
        Run.type.in_([RunType.tracked, RunType.destroy]),
        Run.triggered_by != TriggeredBy.schedule,
        Run.state.in_([RunState.finished, RunState.failed]),
        by=Run.created_at,
    )
    # The deployed commit: one probe per env of ix_runs_last_finished_tracked.
    last_finished = _last_run(
        Run.type == literal(RunType.tracked, Run.type.type, literal_execute=True),
        Run.state == literal(RunState.finished, Run.state.type, literal_execute=True),
        by=Run.finished_at,
    )
    last = await session.execute(
        select(last_outcome.scalar_subquery(), last_finished.scalar_subquery())
        .select_from(Environment)
        .where(Environment.id.in_(in_space))
    )
    live = await session.execute(
        select(Run.id).where(
            _state_in(*ACTIVE_STATES, RunState.queued), Run.environment_id.in_(in_space)
        )
    )
    ids = {i for row in last for i in row if i is not None} | set(live.scalars())
    if not ids:
        return []
    # Columns the response never carries stay in the database.
    unread = (
        Run.resolved_inputs,
        Run.secret_overrides_encrypted,
        Run.check_results,
        Run.variable_provenance,
    )
    rows = await session.execute(
        select(Run)
        .options(*(defer(c) for c in unread))
        .where(Run.id.in_(ids))
        .order_by(Run.created_at.desc(), Run.id.desc())
    )
    return list(rows.scalars())


@router.get("/{space_id}/overview", response_model=SpaceOverviewOut)
async def space_overview(
    space_id: uuid.UUID, user: CurrentUser, session: DbSession
) -> SpaceOverviewOut:
    await require_space_access(session, user, space_id)
    if await session.get(Space, space_id) is None:
        raise ProblemException(404, "Space not found", None)
    stacks = (
        await session.execute(select(Stack).where(Stack.space_id == space_id).order_by(Stack.name))
    ).scalars()
    envs = (
        (
            await session.execute(
                select(Environment)
                .join(Stack, Stack.id == Environment.stack_id)
                .where(Stack.space_id == space_id)
                .order_by(Stack.name, Environment.position, Environment.name)
            )
        )
        .scalars()
        .all()
    )
    runs = await _deciding_runs(session, space_id)
    relations = await run_relations(session, runs, await accessible_space_ids(session, user))
    by_env: dict[uuid.UUID, list[RunSummaryOut]] = {e.id: [] for e in envs}
    for run in runs:
        out = RunSummaryOut.model_validate(run)
        out.set_relations(relations[run.id])
        # An environment created between the two reads has its runs at the next one.
        if run.environment_id in by_env:
            by_env[run.environment_id].append(out)
    return SpaceOverviewOut(
        stacks=[StackOut.of(s) for s in stacks],
        environments=[
            EnvironmentOverviewOut(**dict(e), runs=by_env[e.id])
            for e in await environments_out(session, envs)
        ],
    )
