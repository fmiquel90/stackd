"""Bulk plans (SPECS §24): one read-only plan per chosen environment of a space, and what came out
of them. The runs are ordinary `proposed` runs: they never apply, and the claim takes them after
everyone else's (§7.2)."""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import ColumnElement, and_, case, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import record_audit
from app.enums import AuditActorKind, RunEventActor, RunState, RunType, TriggeredBy
from app.errors import ProblemException
from app.models.bulk_plan import BulkPlan
from app.models.environment import Environment
from app.models.run import Run, RunEvent
from app.models.stack import Stack
from app.models.user import User
from app.runs.service import trigger_run
from app.runs.transition import transition

MAX_ENVIRONMENTS = 500


def _finished_with(has_changes: str) -> ColumnElement[bool]:
    """The plan's end recorded that it had changes, or had none (`run_events.payload`). Not read off
    `plan_summary`: a plan that only changes outputs counts no resource."""
    return (
        select(RunEvent.id)
        .where(
            RunEvent.run_id == Run.id,
            RunEvent.to_state == RunState.finished,
            RunEvent.payload["has_changes"].astext == has_changes,
        )
        .exists()
    )


HAS_CHANGES = _finished_with("true")

# What a run says to whoever asked for the bulk plan: the one definition behind the counts and the
# detail. "unchanged" is a promise, so it must be proven: an empty plan computed with every real
# input and no warning. Anything else that finished is for a human to look at.
OUTCOME: ColumnElement[str] = case(
    (Run.state == RunState.queued, "waiting"),
    (Run.state == RunState.failed, "failed"),
    (Run.state.in_([RunState.canceled, RunState.discarded]), "canceled"),
    (
        and_(
            Run.state == RunState.finished,
            or_(
                ~_finished_with("false"),
                Run.used_mocks,
                Run.used_secret_fallback,
                func.coalesce(func.jsonb_array_length(Run.check_results["checks"]), 0) > 0,
            ),
        ),
        "review",
    ),
    (Run.state == RunState.finished, "unchanged"),
    else_="running",
)
OUTCOMES = ("waiting", "running", "review", "failed", "unchanged", "canceled")


async def create_batch(
    session: AsyncSession, user: User, space_id: uuid.UUID, environment_ids: list[uuid.UUID]
) -> BulkPlan:
    """All or nothing, in the caller's transaction."""
    wanted = list(dict.fromkeys(environment_ids))
    envs = {
        e.id: e
        for e in (
            await session.execute(
                select(Environment)
                .join(Stack, Stack.id == Environment.stack_id)
                .where(Environment.id.in_(wanted), Stack.space_id == space_id)
            )
        ).scalars()
    }
    unknown = [str(i) for i in wanted if i not in envs]
    if unknown:
        raise ProblemException(
            422, "Unknown environment", f"Not in this space: {', '.join(unknown)}."
        )
    batch = BulkPlan(space_id=space_id, created_by_user_id=user.id)
    session.add(batch)
    await session.flush()
    await record_audit(
        session,
        action="bulk_plan.created",
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
        target_kind="bulk_plan",
        target_id=batch.id,
        context={"space_id": str(space_id), "environments": len(wanted)},
    )
    for env_id in wanted:
        await trigger_run(
            session,
            envs[env_id],
            run_type=RunType.proposed,
            triggered_by=TriggeredBy.manual,
            user=user,
            bulk_plan_id=batch.id,
            commit=False,
        )
    return batch


async def cancel_batch(session: AsyncSession, user: User, batch: BulkPlan) -> None:
    """Cancel the runs no worker took yet; those executing finish on their own — they change
    nothing. Idempotent: with nothing left to cancel, nothing is written."""
    # Locked first, in one order: a run claimed meanwhile is re-read, no longer queued, left alone.
    queued = (
        (
            await session.execute(
                select(Run)
                .where(Run.bulk_plan_id == batch.id, Run.state == RunState.queued)
                .order_by(Run.id)
                .with_for_update()
            )
        )
        .scalars()
        .all()
    )
    if not queued:
        return
    await record_audit(
        session,
        action="bulk_plan.canceled",
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
        target_kind="bulk_plan",
        target_id=batch.id,
        context={"space_id": str(batch.space_id), "canceled_runs": len(queued)},
    )
    for run in queued:
        await transition(
            session,
            run,
            RunState.canceled,
            actor=RunEventActor.user,
            actor_id=user.id,
            actor_email=user.email,
            audit_action="run.canceled",
            audit_context={"via": "bulk_plan", "bulk_plan_id": str(batch.id)},
        )


async def outcome_counts(
    session: AsyncSession, batch_ids: list[uuid.UUID]
) -> dict[uuid.UUID, dict[str, int]]:
    out = {i: dict.fromkeys(OUTCOMES, 0) for i in batch_ids}
    if batch_ids:
        outcome = OUTCOME.label("outcome")
        rows = select(Run.bulk_plan_id, outcome).where(Run.bulk_plan_id.in_(batch_ids)).subquery()
        for batch_id, name, n in await session.execute(
            select(rows.c.bulk_plan_id, rows.c.outcome, func.count()).group_by(
                rows.c.bulk_plan_id, rows.c.outcome
            )
        ):
            out[batch_id][name] = n
    return out


async def batch_runs(session: AsyncSession, batch_id: uuid.UUID) -> list[dict[str, Any]]:
    """The batch's runs with their environment, by stack then environment."""
    rows = await session.execute(
        select(Run, Environment, Stack.name, OUTCOME, HAS_CHANGES)
        .join(Environment, Environment.id == Run.environment_id)
        .join(Stack, Stack.id == Environment.stack_id)
        .where(Run.bulk_plan_id == batch_id)
        .order_by(Stack.name, Environment.position, Environment.name)
    )
    return [
        {
            "run_id": run.id,
            "environment_id": env.id,
            "stack_name": stack_name,
            "env_name": env.name,
            "tier": env.tier,
            "autodeploy": env.autodeploy and not env.protected,
            "state": run.state,
            "outcome": outcome,
            "has_changes": has_changes if run.state == RunState.finished else None,
            "plan_summary": run.plan_summary,
            "used_mocks": run.used_mocks,
            "used_secret_fallback": run.used_secret_fallback,
            "warned_checks": [
                c.get("name") for c in (run.check_results or {}).get("checks") or [] if c
            ],
            "error": run.error,
            "commit_sha": run.commit_sha,
            "finished_at": run.finished_at,
        }
        for run, env, stack_name, outcome, has_changes in rows
    ]
