"""Read-side context of a run (SPECS §3.5, "Run relations"): who ended it, which runs it caused,
and how it sits on its environment's single active slot. Computed for a page of runs in a fixed
number of queries — never per run — and never stored: each value is derived from rows that
already exist (`run_events`, `audit_events`, `runs`)."""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from dataclasses import dataclass, field

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.enums import ACTIVE_STATES, AuditActorKind, RunEventActor, RunState
from app.models.audit import AuditEvent
from app.models.environment import Environment
from app.models.run import Run, RunEvent
from app.models.stack import Stack

_ENDED_BY_HUMAN = (RunState.discarded, RunState.canceled)


@dataclass
class RunRelations:
    # The human actor of the discard / cancel that ended the run: the user of the `→ discarded` /
    # `→ canceled` transition, or — a stop the worker carried out (§4.1) — the user who asked it
    # (`run.cancel_requested`). None for any other run, or a system cancel.
    ended_by_user_id: uuid.UUID | None = None
    # Runs whose parent_run_id is this run (a cascade's downstream plans, §9.2), oldest first —
    # only those the caller may read.
    triggered_run_ids: list[uuid.UUID] = field(default_factory=list)
    # A queued run: the run holding its environment's active slot (§3.5), which it waits behind.
    blocked_by_run_id: uuid.UUID | None = None
    # A run holding the active slot: the queued runs of the same environment behind it, oldest
    # first (the claim's FIFO, §7.2).
    waiting_run_ids: list[uuid.UUID] = field(default_factory=list)


async def run_relations(
    session: AsyncSession, runs: Sequence[Run], spaces: set[uuid.UUID] | None
) -> dict[uuid.UUID, RunRelations]:
    """The relations of each run in `runs`. `spaces`: the caller's readable spaces (None = all,
    an instance admin) — a cascade crosses spaces (§9.2), a triggered run outside them is left out.
    """
    out = {r.id: RunRelations() for r in runs}
    if not runs:
        return out
    ids = list(out)

    ended = [r.id for r in runs if r.state in _ENDED_BY_HUMAN]
    if ended:
        rows = await session.execute(
            select(RunEvent.run_id, RunEvent.actor_id).where(
                RunEvent.run_id.in_(ended),
                RunEvent.to_state.in_(_ENDED_BY_HUMAN),
                RunEvent.actor == RunEventActor.user,
            )
        )
        for run_id, actor_id in rows:
            out[run_id].ended_by_user_id = actor_id
        # A stop carried out by the worker: its transition's actor is the worker; the human is the
        # one who asked for it (§4.1). The first request is the one audited.
        stopped = [
            r.id
            for r in runs
            if r.state == RunState.canceled and out[r.id].ended_by_user_id is None
        ]
        if stopped:
            rows = await session.execute(
                select(AuditEvent.target_id, AuditEvent.actor_id)
                .where(
                    AuditEvent.target_kind == "run",
                    AuditEvent.target_id.in_(stopped),
                    AuditEvent.action == "run.cancel_requested",
                    AuditEvent.actor_kind == AuditActorKind.user,
                )
                .order_by(AuditEvent.created_at)
            )
            for target_id, actor_id in rows:
                if target_id is not None and out[target_id].ended_by_user_id is None:
                    out[target_id].ended_by_user_id = actor_id

    children = select(Run.id, Run.parent_run_id).where(Run.parent_run_id.in_(ids))
    if spaces is not None:
        children = (
            children.join(Environment, Environment.id == Run.environment_id)
            .join(Stack, Stack.id == Environment.stack_id)
            .where(Stack.space_id.in_(spaces))
        )
    for child_id, parent_id in await session.execute(children.order_by(Run.created_at, Run.id)):
        if parent_id is not None:
            out[parent_id].triggered_run_ids.append(child_id)

    # The single active slot (§3.5): who holds it on each environment of the page, and who waits.
    env_ids = {
        r.environment_id for r in runs if r.state == RunState.queued or r.state in ACTIVE_STATES
    }
    if env_ids:
        slot: dict[uuid.UUID, uuid.UUID] = {}
        queued: dict[uuid.UUID, list[uuid.UUID]] = {}
        rows = await session.execute(
            select(Run.id, Run.environment_id, Run.state)
            .where(
                Run.environment_id.in_(env_ids),
                Run.state.in_([*ACTIVE_STATES, RunState.queued]),
            )
            .order_by(Run.created_at, Run.id)
        )
        for run_id, env_id, state in rows:
            if state == RunState.queued:
                queued.setdefault(env_id, []).append(run_id)
            else:
                slot[env_id] = run_id
        for r in runs:
            holder = slot.get(r.environment_id)
            if r.state == RunState.queued and holder is not None and holder != r.id:
                out[r.id].blocked_by_run_id = holder
            elif r.state in ACTIVE_STATES and holder == r.id:
                out[r.id].waiting_run_ids = list(queued.get(r.environment_id, []))
    return out
