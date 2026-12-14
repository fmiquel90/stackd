from __future__ import annotations

import uuid
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, Query, Response
from fastapi.responses import StreamingResponse
from pydantic import TypeAdapter
from sqlalchemy import literal, select, tuple_
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import defer

from app.auth.deps import CurrentUser
from app.db import get_session
from app.dependencies.service import group_status
from app.enums import Role, RunEventActor, RunState, TriggeredBy
from app.errors import ProblemException
from app.models.run import Run, RunEvent
from app.models.user import User
from app.models.vcs import VcsOutbox
from app.runs.logs_archive import iter_text, list_phases, load_chunks, valid_phase
from app.runs.relations import run_relations
from app.runs.schemas import (
    CommandTriggerIn,
    LogChunkOut,
    PromoteIn,
    RunGroupOut,
    RunOut,
    RunSummaryOut,
    TriggerRunIn,
)
from app.runs.service import (
    cancel_run,
    confirm_run,
    discard_run,
    promote_run,
    trigger_command_run,
    trigger_run,
)
from app.spaces import accessible_space_ids, guard_env_id, guard_run_id

router = APIRouter(prefix="/api/v1", tags=["runs"])
DbSession = Annotated[AsyncSession, Depends(get_session)]


@router.post(
    "/environments/{env_id}/runs",
    response_model=RunOut,
    status_code=201,
)
async def create_run(
    env_id: uuid.UUID, body: TriggerRunIn, user: CurrentUser, session: DbSession
) -> RunOut:
    env = await guard_env_id(session, user, env_id, min_role=Role.writer)
    run = await trigger_run(
        session,
        env,
        run_type=body.type,
        triggered_by=TriggeredBy.manual,
        user=user,
        commit_sha=body.commit_sha,
        group_root=body.with_downstream,
        secret_overrides=body.secret_overrides,
        plan_options=body.plan_options(),
    )
    return await run_out(session, user, run)


@router.post(
    "/environments/{env_id}/commands",
    response_model=RunOut,
    status_code=201,
)
async def run_command(
    env_id: uuid.UUID, body: CommandTriggerIn, user: CurrentUser, session: DbSession
) -> RunOut:
    """Run a one-off allowlisted tofu/terraform subcommand (import, state rm, …) as a `command`
    run. Read-only commands need writer; mutating ones additionally require can_apply, and
    `force-unlock` the admin role (§4.3)."""
    env = await guard_env_id(session, user, env_id, min_role=Role.writer)
    run = await trigger_command_run(
        session, env, user, command=body.command, args=body.args, commit_sha=body.commit_sha
    )
    return await run_out(session, user, run)


@router.post(
    "/environments/{env_id}/promote",
    response_model=RunOut,
    status_code=201,
)
async def promote(
    env_id: uuid.UUID, body: PromoteIn, user: CurrentUser, session: DbSession
) -> RunOut:
    """Promote the commit currently applied on `from_environment_id` to this environment (same
    stack). Creates a tracked run pinned to that commit; the apply is gated as usual at confirm."""
    target = await guard_env_id(session, user, env_id, min_role=Role.writer)
    source = await guard_env_id(
        session,
        user,
        body.from_environment_id,
        min_role=Role.writer,
        not_found="Source environment not found",
    )
    return await run_out(session, user, await promote_run(session, source, target, user))


RUN_LIST_DEFAULT_LIMIT = 200
RUN_LIST_MAX_LIMIT = 500
_RUN_LIST_ADAPTERS: dict[str, TypeAdapter[Any]] = {
    "full": TypeAdapter(list[RunOut]),
    "summary": TypeAdapter(list[RunSummaryOut]),
}


@router.get(
    "/environments/{env_id}/runs",
    response_class=Response,
    responses={200: {"model": list[RunOut], "content": {"application/json": {}}}},
)
async def list_runs(
    env_id: uuid.UUID,
    user: CurrentUser,
    session: DbSession,
    limit: Annotated[int, Query(ge=1, le=RUN_LIST_MAX_LIMIT)] = RUN_LIST_DEFAULT_LIMIT,
    before: uuid.UUID | None = None,
    view: Literal["full", "summary"] = "full",
) -> Response:
    """Newest first, `limit` per page (§3.5). More pages: `X-Next-Cursor` holds the id of the
    page's last run, passed back as `before`. `view=summary` drops `check_results` and
    `variable_provenance`."""
    await guard_env_id(session, user, env_id)
    stmt = select(Run).where(Run.environment_id == env_id)
    if before is not None:
        cursor = (
            await session.execute(
                select(Run.created_at).where(Run.id == before, Run.environment_id == env_id)
            )
        ).scalar_one_or_none()
        if cursor is None:
            raise ProblemException(400, "Bad cursor", "`before` is no run of this environment.")
        stmt = stmt.where(tuple_(Run.created_at, Run.id) < tuple_(literal(cursor), literal(before)))
    # Columns the response never carries stay in the database.
    unread = [Run.resolved_inputs, Run.secret_overrides_encrypted]
    if view == "summary":
        unread += [Run.check_results, Run.variable_provenance]
    rows = list(
        (
            await session.execute(
                stmt.options(*(defer(c) for c in unread))
                .order_by(Run.created_at.desc(), Run.id.desc())
                .limit(limit + 1)
            )
        )
        .scalars()
        .all()
    )
    headers = {}
    if len(rows) > limit:
        rows = rows[:limit]
        headers["X-Next-Cursor"] = str(rows[-1].id)
    adapter = _RUN_LIST_ADAPTERS[view]
    outs = adapter.validate_python(rows)
    relations = await run_relations(session, rows, await accessible_space_ids(session, user))
    for out in outs:
        out.set_relations(relations[out.id])
    return Response(
        adapter.dump_json(outs),
        media_type="application/json",
        headers=headers,
    )


async def run_out(session: AsyncSession, user: User, run: Run) -> RunOut:
    """A single run as every single-run endpoint returns it: the run, its relations (§3.5), its
    group and how it was confirmed."""
    out = RunOut.model_validate(run)
    spaces = await accessible_space_ids(session, user)
    out.set_relations((await run_relations(session, [run], spaces))[run.id])
    # The group: the one it carries, or the one it roots (a run whose apply cascaded, §9.4).
    group_id = run.run_group_id
    if (
        group_id is None
        and (
            await session.execute(select(Run.id).where(Run.run_group_id == run.id).limit(1))
        ).scalar_one_or_none()
    ):
        group_id = run.id
    if group_id is not None:
        # A group can cross spaces (dependency edges do): its status counts the runs the caller
        # may read only (§9.2).
        out.run_group = RunGroupOut(
            id=group_id, status=await group_status(session, group_id, spaces)
        )
    if run.confirmed_at is not None:
        actor = (
            await session.execute(
                select(RunEvent.actor)
                .where(RunEvent.run_id == run.id, RunEvent.to_state == RunState.confirmed)
                .limit(1)
            )
        ).scalar_one_or_none()
        if actor == RunEventActor.user:
            out.confirmed_via = "user"
        elif actor is not None:
            out.confirmed_via = "rollout" if run.rollout_id is not None else "autodeploy"
    return out


@router.get("/runs/{run_id}", response_model=RunOut)
async def get_run(run_id: uuid.UUID, user: CurrentUser, session: DbSession) -> RunOut:
    return await run_out(session, user, await guard_run_id(session, user, run_id))


@router.post("/runs/{run_id}/confirm", response_model=RunOut)
async def confirm(run_id: uuid.UUID, user: CurrentUser, session: DbSession) -> RunOut:
    run = await confirm_run(session, await guard_run_id(session, user, run_id), user)
    return await run_out(session, user, run)


@router.post(
    "/runs/{run_id}/discard",
    response_model=RunOut,
)
async def discard(run_id: uuid.UUID, user: CurrentUser, session: DbSession) -> RunOut:
    run = await guard_run_id(session, user, run_id, min_role=Role.writer)
    return await run_out(session, user, await discard_run(session, run, user))


@router.post(
    "/runs/{run_id}/cancel",
    response_model=RunOut,
)
async def cancel(run_id: uuid.UUID, user: CurrentUser, session: DbSession) -> RunOut:
    run = await guard_run_id(session, user, run_id, min_role=Role.writer)
    return await run_out(session, user, await cancel_run(session, run, user))


@router.post(
    "/runs/{run_id}/vcs/resync",
    status_code=202,
)
async def vcs_resync(run_id: uuid.UUID, user: CurrentUser, session: DbSession) -> dict:
    """Re-enqueue the VCS post-back for this run's current state (manual recovery, §18)."""
    run = await guard_run_id(session, user, run_id, min_role=Role.writer)
    if not run.vcs_provider:
        raise ProblemException(400, "Not a VCS run", "This run has no linked pull request.")
    session.add(VcsOutbox(run_id=run.id, to_state=run.state.value))
    await session.commit()
    return {"queued": True}


@router.get("/runs/{run_id}/logs", response_model=list[LogChunkOut])
async def get_logs(
    run_id: uuid.UUID,
    user: CurrentUser,
    session: DbSession,
    phase: str | None = None,
    after_seq: int | None = None,
    limit: Annotated[int | None, Query(ge=1)] = None,
) -> list[LogChunkOut]:
    """Hot or cold tier, transparently (§5.2). `limit` caps the chunks, ordered by (phase, seq):
    page one phase with `phase` + `after_seq` = the last seq received."""
    run = await guard_run_id(session, user, run_id)
    chunks = await load_chunks(session, run, phase=phase, after_seq=after_seq, limit=limit)
    return [LogChunkOut(**c) for c in chunks]


@router.get("/runs/{run_id}/logs/download")
async def download_logs(
    run_id: uuid.UUID, user: CurrentUser, session: DbSession, phase: str = "all"
) -> StreamingResponse:
    """The run's logs as plain text (`phase=all` or one phase), ANSI preserved (§5.2), streamed
    one phase at a time."""
    run = await guard_run_id(session, user, run_id)
    if phase != "all" and not valid_phase(phase):
        raise ProblemException(400, "Bad phase", "Unknown phase name.")
    phases = await list_phases(session, run)
    if phase != "all":
        phases = [p for p in phases if p == phase]
    if not phases:
        raise ProblemException(404, "No logs", "This run has no logs for that phase.")
    suffix = "all" if phase == "all" else phase
    return StreamingResponse(
        iter_text(session, run, phases),
        media_type="text/plain; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="run-{run_id}-{suffix}.log"'},
    )


@router.get("/runs/{run_id}/plan")
async def get_plan(run_id: uuid.UUID, user: CurrentUser, session: DbSession) -> dict:
    run = await guard_run_id(session, user, run_id)
    return {"plan_summary": run.plan_summary, "used_mocks": run.used_mocks}


@router.get("/runs/{run_id}/checks")
async def get_checks(run_id: uuid.UUID, user: CurrentUser, session: DbSession) -> dict:
    run = await guard_run_id(session, user, run_id)
    return {"check_results": run.check_results}
