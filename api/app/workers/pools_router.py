from __future__ import annotations

import secrets
import uuid
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import record_audit
from app.auth.deps import CurrentUser, require_role
from app.config import get_settings
from app.crypto import encrypt
from app.db import get_session
from app.enums import ACTIVE_STATES, AuditActorKind, Role, RunState, WorkerStatus
from app.errors import ProblemException
from app.models.environment import Environment
from app.models.run import Run
from app.models.stack import Stack
from app.models.worker import Worker, WorkerLaunch, WorkerPool
from app.models.worker_command import WorkerCommand
from app.notifications.dispatcher import ensure_url_safe
from app.ratelimit import rate_limit
from app.security import hash_token
from app.spaces import accessible_space_ids, resolve_target_space
from app.workers.launch_scheduler import launch_reason, on_demand_pools
from app.workers.schemas import (
    LaunchOut,
    PoolCreate,
    PoolCreated,
    PoolOut,
    PoolUpdate,
    QueueEntry,
    WakeupProbeOut,
    WorkerOut,
    check_launch_config,
)
from app.workers.tools import can_run
from app.workers.wakeup import probe

router = APIRouter(prefix="/api/v1", tags=["worker-admin"])
DbSession = Annotated[AsyncSession, Depends(get_session)]
Admin = Depends(require_role(Role.admin))


_LAUNCH_FIELDS = ("launch_mode", "wakeup_url", "max_launches", "tools")


async def _check_production_egress(wakeup_url: str | None) -> None:
    # A production API only calls public hosts (§13): refused at save time too, not only at the
    # first wake-up.
    if wakeup_url is not None and get_settings().is_production:
        await ensure_url_safe(wakeup_url, loc=("body", "wakeup_url"))


@router.post("/worker-pools", response_model=PoolCreated, status_code=201, dependencies=[Admin])
async def create_pool(body: PoolCreate, user: CurrentUser, session: DbSession) -> PoolCreated:
    check_launch_config(
        body.launch_mode, body.wakeup_url, body.wakeup_api_key is not None, body.tools
    )
    space_id = await resolve_target_space(session, user, body.space_id, min_role=Role.admin)
    await _check_production_egress(body.wakeup_url)
    token = secrets.token_urlsafe(32)
    pool = WorkerPool(
        space_id=space_id,
        name=body.name,
        labels=body.labels,
        token_hash=hash_token(token),
        launch_mode=body.launch_mode,
        wakeup_url=body.wakeup_url,
        wakeup_api_key_enc=encrypt(body.wakeup_api_key) if body.wakeup_api_key else None,
        max_launches=body.max_launches,
        tools=body.tools,
    )
    session.add(pool)
    await session.flush()
    context: dict[str, Any] = {"name": pool.name, "launch_mode": pool.launch_mode}
    if pool.launch_mode == "on_demand":
        context.update(wakeup_url=pool.wakeup_url, max_launches=pool.max_launches, tools=pool.tools)
    if body.wakeup_api_key:
        context["wakeup_api_key"] = "set"
    await record_audit(
        session,
        action="worker_pool.created",
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
        target_kind="worker_pool",
        target_id=pool.id,
        context=context,
    )
    await session.commit()
    await session.refresh(pool)
    # Token returned once — only its hash is stored.
    return PoolCreated(**PoolOut.of(pool).model_dump(), token=token)


@router.get("/worker-pools", response_model=list[PoolOut], dependencies=[Admin])
async def list_pools(session: DbSession) -> list[PoolOut]:
    pools = (await session.execute(select(WorkerPool).order_by(WorkerPool.name))).scalars()
    return [PoolOut.of(p) for p in pools]


async def _get_pool(session: AsyncSession, pool_id: uuid.UUID) -> WorkerPool:
    pool = await session.get(WorkerPool, pool_id)
    if pool is None:
        raise ProblemException(404, "Pool not found", None)
    return pool


@router.patch("/worker-pools/{pool_id}", response_model=PoolOut, dependencies=[Admin])
async def update_pool(
    pool_id: uuid.UUID, body: PoolUpdate, user: CurrentUser, session: DbSession
) -> PoolOut:
    """Edit the launch configuration (§7.6) and the routing labels (§3.7). Audited with the
    changed fields — the key only as `changed`/`cleared`, never its value."""
    pool = await _get_pool(session, pool_id)
    sent = body.model_fields_set
    new = {f: getattr(body, f) if f in sent else getattr(pool, f) for f in _LAUNCH_FIELDS}
    key_cleared = "wakeup_api_key" in sent and body.wakeup_api_key is None
    key_set = body.wakeup_api_key is not None or (
        pool.wakeup_api_key_enc is not None and not key_cleared
    )
    check_launch_config(new["launch_mode"], new["wakeup_url"], key_set, new["tools"])
    if "wakeup_url" in sent:
        await _check_production_egress(new["wakeup_url"])

    changes: dict[str, Any] = {f: new[f] for f in _LAUNCH_FIELDS if new[f] != getattr(pool, f)}
    for f, v in changes.items():
        setattr(pool, f, v)
    if body.wakeup_api_key is not None:
        pool.wakeup_api_key_enc = encrypt(body.wakeup_api_key)
        changes["wakeup_api_key"] = "changed"
    elif key_cleared and pool.wakeup_api_key_enc is not None:
        pool.wakeup_api_key_enc = None
        changes["wakeup_api_key"] = "cleared"
    if changes:
        # The launches that failed under the previous configuration no longer hold the pool
        # back (§7.6).
        pool.launch_config_changed_at = datetime.now(UTC)
    if "labels" in sent and (body.labels or None) != (pool.labels or None):
        # Routing, not launch configuration: no backoff reset. The pool's registered workers get
        # the new labels now, not at their next registration (§3.7).
        old_labels = pool.labels or {}
        pool.labels = body.labels or None
        await _relabel_workers(session, pool.id, old_labels, pool.labels or {})
        changes["labels"] = {"before": old_labels or None, "after": pool.labels}
    if changes:
        await record_audit(
            session,
            action="worker_pool.updated",
            actor_kind=AuditActorKind.user,
            actor_id=user.id,
            actor_email=user.email,
            target_kind="worker_pool",
            target_id=pool.id,
            context={"name": pool.name, "fields": sorted(changes), **changes},
        )
        await session.commit()
        await session.refresh(pool)
    return PoolOut.of(pool)


async def _relabel_workers(
    session: AsyncSession,
    pool_id: uuid.UUID,
    old: dict[str, Any],
    new: dict[str, Any],
) -> None:
    """Recompute the effective labels of the pool's workers (§3.7) after its labels changed: the
    old pool keys are dropped, the new ones laid on top. A key the worker had declared itself and
    the old pool overrode is not restored until it registers again — it matches fewer
    environments meanwhile, never more."""
    workers = (await session.execute(select(Worker).where(Worker.pool_id == pool_id))).scalars()
    for w in workers:
        own = {k: v for k, v in (w.labels or {}).items() if k not in old}
        w.labels = {**own, **new} or None


@router.post("/worker-pools/{pool_id}/token", response_model=PoolCreated, dependencies=[Admin])
async def rotate_pool_token(
    pool_id: uuid.UUID, user: CurrentUser, session: DbSession
) -> PoolCreated:
    """Rotate the pool token (§3.7): a new one, returned once; the old one stops working at once
    (only the new hash is stored). Workers already registered keep their own worker tokens; a new
    registration and the on-demand launcher's calls (§7.6) need the new token."""
    pool = await _get_pool(session, pool_id)
    token = secrets.token_urlsafe(32)
    pool.token_hash = hash_token(token)
    await record_audit(
        session,
        action="worker_pool.token_rotated",
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
        target_kind="worker_pool",
        target_id=pool.id,
        context={"name": pool.name},
    )
    await session.commit()
    await session.refresh(pool)
    return PoolCreated(**PoolOut.of(pool).model_dump(), token=token)


@router.post(
    "/worker-pools/{pool_id}/wakeup-probe",
    response_model=WakeupProbeOut,
    dependencies=[Admin, Depends(rate_limit("wakeup_probe", per_minute=10, burst=5))],
)
async def wakeup_probe(pool_id: uuid.UUID, session: DbSession) -> WakeupProbeOut:
    """`GET {wakeup_url}/probe` with the pool's key (§7.6): the launcher answers and accepts the
    key, without starting anything. Always a 200 carrying the outcome; never the key nor the
    launcher's response body."""
    pool = await _get_pool(session, pool_id)
    if pool.wakeup_url is None or pool.wakeup_api_key_enc is None:
        raise ProblemException(409, "Wake-up not configured", "Set wakeup_url and wakeup_api_key.")
    # No DB transaction held across the outbound call.
    await session.commit()
    return WakeupProbeOut(**await probe(pool))


@router.get(
    "/worker-pools/{pool_id}/launches", response_model=list[LaunchOut], dependencies=[Admin]
)
async def list_launches(
    pool_id: uuid.UUID, session: DbSession, limit: int = Query(default=50, ge=1, le=200)
) -> list[WorkerLaunch]:
    """The pool's recent on-demand launches (§7.6), newest first."""
    await _get_pool(session, pool_id)
    rows = await session.execute(
        select(WorkerLaunch)
        .where(WorkerLaunch.pool_id == pool_id)
        .order_by(WorkerLaunch.created_at.desc(), WorkerLaunch.id.desc())
        .limit(limit)
    )
    return list(rows.scalars())


@router.delete("/worker-pools/{pool_id}", status_code=204, dependencies=[Admin])
async def delete_pool(pool_id: uuid.UUID, user: CurrentUser, session: DbSession) -> None:
    pool = await session.get(WorkerPool, pool_id)
    if pool is None:
        raise ProblemException(404, "Pool not found", None)
    await session.delete(pool)
    await record_audit(
        session,
        action="worker_pool.deleted",
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
        target_kind="worker_pool",
        target_id=pool_id,
    )
    await session.commit()


@router.get("/workers", response_model=list[WorkerOut])
async def list_workers(user: CurrentUser, session: DbSession) -> list[WorkerOut]:
    q = (
        select(Worker, WorkerPool.space_id)
        .join(WorkerPool, WorkerPool.id == Worker.pool_id)
        .order_by(Worker.registered_at)
    )
    ids = await accessible_space_ids(session, user)  # None = instance admin → all pools
    if ids is not None:
        q = q.where(WorkerPool.space_id.in_(ids))
    return [WorkerOut.of(worker, space_id) for worker, space_id in await session.execute(q)]


@router.post("/workers/{worker_id}/diagnostics", status_code=202, dependencies=[Admin])
async def request_diagnostics(worker_id: uuid.UUID, user: CurrentUser, session: DbSession) -> dict:
    """Queue a read-only diagnostics bundle; the worker runs it on its next heartbeat (§7.1)."""
    if await session.get(Worker, worker_id) is None:
        raise ProblemException(404, "Worker not found", None)
    cmd = WorkerCommand(worker_id=worker_id, type="diagnostics")
    session.add(cmd)
    await session.flush()
    await record_audit(
        session,
        action="worker.diagnostics_requested",
        actor_kind=AuditActorKind.user,
        actor_id=user.id,
        actor_email=user.email,
        target_kind="worker",
        target_id=worker_id,
    )
    await session.commit()
    return {"command_id": str(cmd.id)}


@router.get("/workers/{worker_id}/diagnostics", dependencies=[Admin])
async def latest_diagnostics(worker_id: uuid.UUID, session: DbSession) -> dict:
    cmd = (
        await session.execute(
            select(WorkerCommand)
            .where(WorkerCommand.worker_id == worker_id, WorkerCommand.type == "diagnostics")
            .order_by(WorkerCommand.created_at.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    if cmd is None:
        return {"status": "none", "result": None}
    return {
        "status": cmd.status,
        "result": cmd.result,
        "requested_at": cmd.created_at.isoformat(),
        "completed_at": cmd.completed_at.isoformat() if cmd.completed_at else None,
    }


def _blocking_reason(
    run: Run,
    active_by_env: dict[uuid.UUID, set[uuid.UUID]],
    env_locked: bool,
    compatible: bool = True,
    affinity_seconds: int = 0,
    now: datetime | None = None,
    plan_worker_online: bool = True,
) -> str | None:
    """Why a waiting run is not claimed yet (§12) — the claim's own filters (§7.2), in order."""
    if run.state not in (RunState.queued, RunState.confirmed):
        return None
    if env_locked:
        return "env_locked"
    if active_by_env.get(run.environment_id, set()) - {run.id}:
        return "active_run"
    now = now or datetime.now(UTC)
    if run.claimable_after is not None and run.claimable_after > now:
        return "claim_backoff"
    if run.state == RunState.confirmed and run.confirmed_at is not None and plan_worker_online:
        # Reserved for the plan's worker until the affinity window ends, unless that worker is
        # offline, as the claim does (§7.2): past it, any compatible worker takes it.
        held_until = run.confirmed_at + timedelta(seconds=affinity_seconds)
        if now < held_until:
            return "apply_affinity_hold"
    if not compatible:
        return "no_compatible_worker"
    return None


async def online_workers(session: AsyncSession) -> list[tuple[Worker, uuid.UUID]]:
    """The online workers, each with the space its pool serves."""
    since = datetime.now(UTC) - timedelta(seconds=get_settings().stackd_worker_offline_seconds)
    rows = await session.execute(
        select(Worker, WorkerPool.space_id)
        .join(WorkerPool, WorkerPool.id == Worker.pool_id)
        .where(Worker.status != WorkerStatus.offline, Worker.last_heartbeat_at >= since)
    )
    return [(worker, space_id) for worker, space_id in rows]


def compatible(env: Environment, stack: Stack, workers: list[tuple[Worker, uuid.UUID]]) -> bool:
    """True when an online worker could claim a run of `env` (§7.2/§7.4): its pool serves the
    stack's space, its labels cover the env's and it can run the stack's tool version — the claim's
    own filters, evaluated in Python."""
    wanted = env.labels or {}
    return any(
        space_id == stack.space_id
        and all((w.labels or {}).get(k) == v for k, v in wanted.items())
        and can_run(w.tools, stack.tool.value, stack.tool_version)
        for w, space_id in workers
    )


@router.get("/queue", response_model=list[QueueEntry])
async def queue(user: CurrentUser, session: DbSession) -> list[QueueEntry]:
    # Runs in progress (claimed/active) + waiting (queued/confirmed, unclaimed) with a reason.
    q = select(Run).where(Run.state.in_([*ACTIVE_STATES, RunState.queued])).order_by(Run.created_at)
    ids = await accessible_space_ids(session, user)  # None = instance admin → all spaces
    if ids is not None:
        q = (
            q.join(Environment, Environment.id == Run.environment_id)
            .join(Stack, Stack.id == Environment.stack_id)
            .where(Stack.space_id.in_(ids))
        )
    runs = (await session.execute(q)).scalars().all()

    # Active runs per env (to flag a waiting run blocked by ANOTHER active one; a `confirmed` run
    # is itself in ACTIVE_STATES and keeps its plan worker's id, so it must not block itself).
    active_by_env: dict[uuid.UUID, set[uuid.UUID]] = {}
    for r in runs:
        if r.state in ACTIVE_STATES and r.worker_id is not None:
            active_by_env.setdefault(r.environment_id, set()).add(r.id)

    # Online workers, and each waiting run's env + stack, for `env_locked`/`no_compatible_worker`.
    online = await online_workers(session)
    waiting_envs = {
        r.environment_id for r in runs if r.state in (RunState.queued, RunState.confirmed)
    }
    env_stack = {
        env.id: (env, stack)
        for env, stack in (
            await session.execute(
                select(Environment, Stack)
                .join(Stack, Stack.id == Environment.stack_id)
                .where(Environment.id.in_(waiting_envs))
            )
        ).all()
    }

    # The plan workers the affinity hold still waits for: those not offline, as the claim (§7.2).
    plan_workers = {r.worker_id for r in runs if r.state == RunState.confirmed and r.worker_id}
    not_offline = set(
        (
            await session.execute(
                select(Worker.id).where(
                    Worker.id.in_(plan_workers), Worker.status != WorkerStatus.offline
                )
            )
        )
        .scalars()
        .all()
    )

    affinity = get_settings().stackd_apply_affinity_seconds
    now = datetime.now(UTC)
    # A one-shot worker that claimed its job takes no other (§7.6): it cannot take a waiting run.
    online = [
        (w, space_id)
        for w, space_id in online
        if w.launch_id is None or w.status == WorkerStatus.idle
    ]
    on_demand = await on_demand_pools(session, now)
    out: list[QueueEntry] = []
    for r in runs:
        pair = env_stack.get(r.environment_id)
        can_take = pair is None or compatible(pair[0], pair[1], online)
        locked = pair is not None and pair[0].locked
        reason = _blocking_reason(
            r,
            active_by_env,
            env_locked=locked,
            compatible=can_take,
            affinity_seconds=affinity,
            now=now,
            plan_worker_online=r.worker_id in not_offline,
        )
        launch_error = None
        if reason == "no_compatible_worker" and pair is not None:
            # An on-demand pool can take it: a worker is being (or failed to be) launched (§12).
            launch = launch_reason(pair[0], pair[1], on_demand)
            if launch is not None:
                reason, launch_error = launch
        out.append(
            QueueEntry(
                run_id=r.id,
                environment_id=r.environment_id,
                type=r.type,
                bulk_plan_id=r.bulk_plan_id,
                state=r.state.value,
                created_at=r.created_at,
                claimed_at=r.claimed_at,
                worker_id=r.worker_id,
                claimable_after=r.claimable_after,
                claim_attempts=r.claim_attempts,
                blocking_reason=reason,
                launch_error=launch_error,
            )
        )
    return out
