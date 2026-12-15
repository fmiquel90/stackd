"""On-demand worker launches (SPECS §7.6).

A launch's state only changes here, each move an atomic `UPDATE … WHERE state IN (…)` guarded on
its from-states: a lost race changes nothing and returns None. Every change a pool's admins see (a
new launch, a move, a wake-up's outcome) sends a `launch_event` on the pool's WS channel in the same
transaction (§5.3). Lifecycle:

    pending → launched → registered → done
    pending | launched → failed

Nothing here commits: the caller owns the transaction (the audit of a failure is in it, §6.3).
"""

from __future__ import annotations

import json
import secrets
import uuid
from collections.abc import Collection
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import ColumnElement, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import record_audit
from app.config import get_settings
from app.enums import AuditActorKind, LaunchState
from app.models.worker import WorkerLaunch, WorkerPool
from app.security import hash_token

LAUNCH_TOKEN_PREFIX = "stkl_"
ERROR_MAX = 1000

_REGISTRABLE = (LaunchState.pending, LaunchState.launched)


def is_launch_token(raw: str) -> bool:
    return raw.startswith(LAUNCH_TOKEN_PREFIX)


async def _signal(session: AsyncSession, launch: WorkerLaunch) -> None:
    """WS fan-out (§5.3) on `pool_<id>`, delivered at commit: subscribers re-read the launches."""
    payload = json.dumps(
        {
            "kind": "launch_event",
            "launch_id": str(launch.id),
            "pool_id": str(launch.pool_id),
            "state": launch.state,
        }
    )
    await session.execute(
        text("SELECT pg_notify(:chan, :payload)").bindparams(
            chan=f"pool_{launch.pool_id}", payload=payload
        )
    )


async def create_launch(
    session: AsyncSession, pool: WorkerPool, run_id: uuid.UUID | None
) -> WorkerLaunch:
    """A `pending` launch of `pool`, motivated by `run_id` (informational: its worker may claim
    any compatible job). Flushed, not committed."""
    launch = WorkerLaunch(pool_id=pool.id, run_id=run_id, state=LaunchState.pending)
    session.add(launch)
    await session.flush()
    await _signal(session, launch)
    return launch


async def _move(
    session: AsyncSession,
    from_states: Collection[LaunchState],
    to_state: LaunchState,
    *where: ColumnElement[bool],
    **values: Any,
) -> WorkerLaunch | None:
    stmt = (
        update(WorkerLaunch)
        .where(WorkerLaunch.state.in_([s.value for s in from_states]), *where)
        .values(state=to_state.value, **values)
        .returning(WorkerLaunch)
        .execution_options(populate_existing=True)
    )
    launch = (await session.execute(stmt)).scalar_one_or_none()
    if launch is not None:
        await _signal(session, launch)
    return launch


async def issue_token(
    session: AsyncSession, launch_id: uuid.UUID, pool_id: uuid.UUID
) -> tuple[str, datetime] | None:
    """A fresh single-use registration token for a `pending | launched` launch, replacing any
    previous one (only its hash is stored). None if the launch is in no such state."""
    raw = LAUNCH_TOKEN_PREFIX + secrets.token_urlsafe(32)
    expires_at = datetime.now(UTC) + timedelta(
        seconds=get_settings().stackd_launch_register_timeout_seconds
    )
    issued = (
        await session.execute(
            update(WorkerLaunch)
            .where(
                WorkerLaunch.id == launch_id,
                WorkerLaunch.pool_id == pool_id,
                WorkerLaunch.state.in_([s.value for s in _REGISTRABLE]),
            )
            .values(token_hash=hash_token(raw), token_expires_at=expires_at)
            .returning(WorkerLaunch.id)
        )
    ).scalar_one_or_none()
    return None if issued is None else (raw, expires_at)


async def registrable_launch(session: AsyncSession, raw: str) -> WorkerLaunch | None:
    """The launch an unconsumed, unexpired token belongs to, while it may still register."""
    return (
        await session.execute(
            select(WorkerLaunch).where(
                WorkerLaunch.token_hash == hash_token(raw),
                WorkerLaunch.state.in_([s.value for s in _REGISTRABLE]),
                WorkerLaunch.token_expires_at > datetime.now(UTC),
            )
        )
    ).scalar_one_or_none()


async def mark_launched(
    session: AsyncSession, launch_id: uuid.UUID, external_id: str | None
) -> WorkerLaunch | None:
    """pending → launched: the launcher started its task (`external_id`, e.g. the task ARN)."""
    return await _move(
        session,
        (LaunchState.pending,),
        LaunchState.launched,
        WorkerLaunch.id == launch_id,
        launched_at=datetime.now(UTC),
        external_id=external_id,
    )


async def mark_registered(
    session: AsyncSession, raw: str, worker_id: uuid.UUID
) -> WorkerLaunch | None:
    """pending | launched → registered, consuming the token: a second use finds nothing."""
    now = datetime.now(UTC)
    return await _move(
        session,
        _REGISTRABLE,
        LaunchState.registered,
        WorkerLaunch.token_hash == hash_token(raw),
        WorkerLaunch.token_expires_at > now,
        token_hash=None,
        registered_at=now,
        worker_id=worker_id,
    )


async def mark_done(session: AsyncSession, launch_id: uuid.UUID) -> WorkerLaunch | None:
    """registered → done: the launch's worker went offline (deregistered, or silent)."""
    return await _move(
        session,
        (LaunchState.registered,),
        LaunchState.done,
        WorkerLaunch.id == launch_id,
        finished_at=datetime.now(UTC),
    )


async def mark_failed(
    session: AsyncSession,
    launch_id: uuid.UUID,
    error: str,
    *,
    actor_kind: AuditActorKind,
    external_id: str | None = None,
    from_states: Collection[LaunchState] = _REGISTRABLE,
) -> WorkerLaunch | None:
    """pending | launched → failed, with the launcher's error or the scheduler's reason
    (`wakeup_unanswered`, `worker_never_registered`). Any outstanding token stops working.
    Audited `worker.launch_failed` (target the pool) in the caller's transaction. A timeout narrows
    `from_states` to the state it saw expire, so a launch that moved on meanwhile is left alone."""
    extra = {} if external_id is None else {"external_id": external_id}
    launch = await _move(
        session,
        [s for s in from_states if s in _REGISTRABLE],
        LaunchState.failed,
        WorkerLaunch.id == launch_id,
        token_hash=None,
        finished_at=datetime.now(UTC),
        error=error[:ERROR_MAX],
        **extra,
    )
    if launch is not None:
        await record_audit(
            session,
            action="worker.launch_failed",
            actor_kind=actor_kind,
            target_kind="worker_pool",
            target_id=launch.pool_id,
            context={
                "launch_id": str(launch.id),
                "error": launch.error,
                "external_id": launch.external_id,
            },
        )
    return launch


async def stamp_wakeups(
    session: AsyncSession, launch_ids: Collection[uuid.UUID], now: datetime
) -> list[uuid.UUID]:
    """Count a wake-up for each launch still `pending` (`wakeups`, `last_wakeup_at`), before it is
    sent: no later pass — on any replica — sends it again within the retry period. Returns the
    launches stamped."""
    if not launch_ids:
        return []
    rows = await session.execute(
        update(WorkerLaunch)
        .where(WorkerLaunch.id.in_(launch_ids), WorkerLaunch.state == LaunchState.pending.value)
        .values(wakeups=WorkerLaunch.wakeups + 1, last_wakeup_at=now)
        .returning(WorkerLaunch.id)
    )
    return list(rows.scalars())


async def record_wakeup_error(
    session: AsyncSession, launch_id: uuid.UUID, error: str | None
) -> None:
    """The outcome of a `pending` launch's last wake-up, in `last_wakeup_error`: its failure
    (`HTTP 403`, a timeout…), or None once the launcher accepted one. Listed with the launch, shown
    by the queue (`launching`), and the cause of a `wakeup_unanswered` failure; `error` stays for
    the terminal reason."""
    launch = (
        await session.execute(
            update(WorkerLaunch)
            .where(WorkerLaunch.id == launch_id, WorkerLaunch.state == LaunchState.pending.value)
            .values(last_wakeup_error=None if error is None else error[:ERROR_MAX])
            .returning(WorkerLaunch)
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    if launch is not None:
        await _signal(session, launch)
