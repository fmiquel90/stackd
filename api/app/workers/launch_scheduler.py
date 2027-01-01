"""The `launch_workers` scheduler task (SPECS §7.5, §7.6) and the queue's view of on-demand pools
(§12).

One pass, under the task's advisory lock: age the launches (wake-up and register timeouts →
`failed`, a registered worker gone offline → `done`), create the launches each `on_demand` pool's
demand calls for — unless the pool is backing off after consecutive failed launches — delete the
one-shot workers offline for long, then stamp the wake-ups due. The
wake-ups themselves are sent once the lock is released (`send_wakeups`), concurrently and bounded
per pool: no DB transaction nor lock is held across a call to a launcher, and a slow launcher only
delays its own pool's wake-ups.
"""

from __future__ import annotations

import asyncio
import json
import logging
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta

from sqlalchemy import and_, delete, exists, func, or_, select, text
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from app.config import get_settings
from app.crypto import decrypt
from app.db import SessionLocal
from app.enums import (
    ACTIVE_LAUNCH_STATES,
    TERMINAL_STATES,
    AuditActorKind,
    LaunchState,
    WorkerStatus,
)
from app.logging import get_logger
from app.models.environment import Environment
from app.models.run import Run
from app.models.stack import Stack
from app.models.worker import Worker, WorkerLaunch, WorkerPool
from app.observability import metrics
from app.workers.claim import CLAIM_ORDER, CLAIMABLE_WHERE
from app.workers.launches import (
    create_launch,
    mark_done,
    mark_failed,
    record_wakeup_error,
    stamp_wakeups,
)
from app.workers.tools import can_run
from app.workers.wakeup import wakeup_request

_log = get_logger("stackd.scheduler")

# One wake-up in all (the production DNS vetting, every vetted address, the response), and how many
# of one pool's wake-ups are in flight at once.
WAKEUP_CALL_SECONDS = 10.0
_WAKEUP_POOL_CONCURRENCY = 4
_ERROR_MAX = 200

# The runs a worker of the pool could claim right now — the claim's own filters (`CLAIMABLE_WHERE`)
# for a worker with the pool's labels and tools that holds no affinity (`:wid` NULL) — one per
# environment (the claim takes one at a time: one active run per env), in claim order.
_DEMAND = text(
    f"""
    SELECT r.run_id FROM (
      SELECT DISTINCT ON (r.environment_id)
        r.id AS run_id, r.is_drift, r.bulk_plan_id, r.created_at
      FROM runs r
      JOIN environments e ON e.id = r.environment_id
      JOIN stacks s ON s.id = e.stack_id
      WHERE {CLAIMABLE_WHERE}
      ORDER BY r.environment_id, {CLAIM_ORDER}
    ) r
    ORDER BY {CLAIM_ORDER}
    """
)

# A pool's launches under way: starting (`pending | launched`), registered and not claimed yet
# (its worker holds no non-terminal run — literal states, matching ix_runs_non_terminal_state), and
# all active ones (what `max_launches` caps).
_SUPPLY = text(
    """
    SELECT
      count(*) FILTER (WHERE l.state IN ('pending', 'launched')) AS starting,
      count(*) FILTER (WHERE l.state = 'registered' AND NOT EXISTS (
        SELECT 1 FROM runs r
        WHERE r.worker_id = l.worker_id
          AND r.state NOT IN ('finished', 'failed', 'discarded', 'canceled')
      )) AS ready,
      count(*) AS active
    FROM worker_launches l
    WHERE l.pool_id = :pool AND l.state IN ('pending', 'launched', 'registered')
    """
)

# Launches whose wake-up is being sent by this process: not stamped again before it returns.
_in_flight: set[uuid.UUID] = set()
# Per pool, the failed launch whose backoff was last logged: logged once per failure, not per pass.
_backoff_logged: dict[uuid.UUID, uuid.UUID] = {}


@dataclass(frozen=True)
class Wakeup:
    launch_id: uuid.UUID
    pool_name: str
    url: str
    api_key_enc: bytes = field(repr=False)  # decrypted only to send it


def _count(pool_name: str, outcome: str) -> None:
    metrics.worker_launches.labels(pool=pool_name, outcome=outcome).inc()


@dataclass(frozen=True)
class Backoff:
    failures: int  # consecutive failed launches
    launch_id: uuid.UUID  # the latest of them
    failed_at: datetime
    error: str | None
    until: datetime  # no new launch for the pool before this


def backoff_delay(failures: int) -> timedelta:
    """`base * 2^(n-1)` after the n-th consecutive failure, capped at `max`."""
    settings = get_settings()
    base = settings.stackd_launch_backoff_base_seconds
    return timedelta(
        seconds=min(base * 2 ** min(failures - 1, 32), settings.stackd_launch_backoff_max_seconds)
    )


async def launch_backoffs(
    session: AsyncSession, pool_ids: list[uuid.UUID]
) -> dict[uuid.UUID, Backoff]:
    """The pools whose latest launch outcomes are failures (§7.6): the launches that failed since
    the pool's last registration — a launch's worker registering is its success, `pending` and
    `launched` ones are not decided yet — and were created since its launch configuration last
    changed. Pools with none are left out."""
    if not pool_ids:
        return {}
    registered = aliased(WorkerLaunch)
    last_ok = (
        select(registered.pool_id, func.max(registered.registered_at).label("at"))
        .where(registered.pool_id.in_(pool_ids))
        .group_by(registered.pool_id)
        .subquery()
    )
    rows = await session.execute(
        select(
            WorkerLaunch.pool_id,
            WorkerLaunch.id,
            WorkerLaunch.finished_at,
            WorkerLaunch.error,
            func.count().over(partition_by=WorkerLaunch.pool_id).label("failures"),
        )
        .join(WorkerPool, WorkerPool.id == WorkerLaunch.pool_id)
        .join(last_ok, last_ok.c.pool_id == WorkerLaunch.pool_id)
        .where(
            WorkerLaunch.pool_id.in_(pool_ids),
            WorkerLaunch.state == LaunchState.failed.value,
            or_(
                WorkerPool.launch_config_changed_at.is_(None),
                WorkerLaunch.created_at > WorkerPool.launch_config_changed_at,
            ),
            or_(last_ok.c.at.is_(None), WorkerLaunch.finished_at > last_ok.c.at),
        )
        .distinct(WorkerLaunch.pool_id)
        .order_by(WorkerLaunch.pool_id, WorkerLaunch.finished_at.desc(), WorkerLaunch.id.desc())
    )
    return {
        r.pool_id: Backoff(
            failures=r.failures,
            launch_id=r.id,
            failed_at=r.finished_at,
            error=r.error,
            until=r.finished_at + backoff_delay(r.failures),
        )
        for r in rows
    }


def _log_backoff(pool: WorkerPool, backoff: Backoff) -> None:
    if _backoff_logged.get(pool.id) == backoff.launch_id:
        return
    _backoff_logged[pool.id] = backoff.launch_id
    _log.warning(
        "launches backing off",
        extra={
            "event": "scheduler.launch_backoff",
            "pool": pool.name,
            "failures": backoff.failures,
            "until": backoff.until.isoformat(),
            "error": backoff.error,
        },
    )


async def _age_launches(session: AsyncSession, now: datetime) -> None:
    """`pending` past the wake-up timeout → `failed (wakeup_unanswered: <last wake-up error>)`;
    `launched` and not registered past the register timeout → `failed (worker_never_registered)`;
    `registered` whose worker is offline (deregistered or silent) or gone → `done`. Each launch in a
    transaction of its own, guarded on the state it was seen in."""
    settings = get_settings()
    wakeup_cutoff = now - timedelta(seconds=settings.stackd_launch_wakeup_timeout_seconds)
    register_cutoff = now - timedelta(seconds=settings.stackd_launch_register_timeout_seconds)
    rows = (
        await session.execute(
            select(
                WorkerLaunch.id,
                WorkerLaunch.state,
                WorkerLaunch.last_wakeup_error,
                WorkerLaunch.wakeups,
                WorkerPool.name,
            )
            .join(WorkerPool, WorkerPool.id == WorkerLaunch.pool_id)
            .outerjoin(Worker, Worker.id == WorkerLaunch.worker_id)
            .where(
                or_(
                    and_(
                        WorkerLaunch.state == LaunchState.pending.value,
                        WorkerLaunch.created_at < wakeup_cutoff,
                    ),
                    and_(
                        WorkerLaunch.state == LaunchState.launched.value,
                        WorkerLaunch.launched_at < register_cutoff,
                    ),
                    and_(
                        WorkerLaunch.state == LaunchState.registered.value,
                        or_(Worker.id.is_(None), Worker.status == WorkerStatus.offline),
                    ),
                )
            )
        )
    ).all()
    await session.commit()

    for launch_id, state, error, wakeups, pool_name in rows:
        try:
            if state == LaunchState.registered:
                moved = await mark_done(session, launch_id)
                outcome = "done"
            elif state == LaunchState.pending:
                cause = error or f"no launch reported after {wakeups} wake-up(s)"
                moved = await mark_failed(
                    session,
                    launch_id,
                    f"wakeup_unanswered: {cause}",
                    actor_kind=AuditActorKind.system,
                    from_states=(LaunchState.pending,),
                )
                outcome = "failed_wakeup_unanswered"
            else:
                moved = await mark_failed(
                    session,
                    launch_id,
                    "worker_never_registered",
                    actor_kind=AuditActorKind.system,
                    from_states=(LaunchState.launched,),
                )
                outcome = "failed_worker_never_registered"
            await session.commit()
        except Exception as exc:  # one launch must not hold back the others
            await session.rollback()
            _log.warning(
                "launch not aged",
                extra={
                    "event": "scheduler.launch_skipped",
                    "launch_id": str(launch_id),
                    "error": str(exc) or type(exc).__name__,
                },
            )
            continue
        if moved is not None:
            _count(pool_name, outcome)
            _log.log(
                logging.INFO if outcome == "done" else logging.WARNING,
                f"launch {moved.state}",
                extra={
                    "event": f"worker.launch_{moved.state}",
                    "launch_id": str(launch_id),
                    "pool": pool_name,
                    "error": moved.error,
                },
            )


async def pool_demand(session: AsyncSession, pool: WorkerPool) -> list[uuid.UUID]:
    """The runs a worker of `pool` could claim now, one per environment, in claim order (§7.6)."""
    rows = await session.execute(
        _DEMAND.bindparams(
            space=pool.space_id,
            labels=json.dumps(pool.labels or {}),
            tools=json.dumps(pool.tools) if pool.tools is not None else None,
            wid=None,
            affinity=get_settings().stackd_apply_affinity_seconds,
        )
    )
    return list(rows.scalars())


async def _launch_for_pool(session: AsyncSession, pool: WorkerPool, now: datetime) -> int:
    """Create the launches the pool's demand calls for: its claimable runs not already motivating
    another pool's active launch, minus what will take them without a new launch — its idle online
    workers (one-shot ones are counted by their launch), its launches starting, its registered
    launches whose worker has not claimed yet — capped at `max_launches` active launches. Each
    launch is motivated by the oldest run left unserved. After consecutive failed launches: none
    before the backoff ends, then one at a time until a launch's worker registers."""
    claimed = select(WorkerLaunch.run_id).where(
        WorkerLaunch.pool_id != pool.id,
        WorkerLaunch.state.in_([s.value for s in ACTIVE_LAUNCH_STATES]),
        WorkerLaunch.run_id.is_not(None),
    )
    taken = set((await session.execute(claimed)).scalars())
    demand = [run_id for run_id in await pool_demand(session, pool) if run_id not in taken]
    if not demand:
        return 0
    backoff = (await launch_backoffs(session, [pool.id])).get(pool.id)
    if backoff is not None and now < backoff.until:
        _log_backoff(pool, backoff)
        return 0
    online_since = now - timedelta(seconds=get_settings().stackd_worker_offline_seconds)
    idle = (
        await session.execute(
            select(func.count(Worker.id)).where(
                Worker.pool_id == pool.id,
                Worker.launch_id.is_(None),
                Worker.status == WorkerStatus.idle,
                Worker.last_heartbeat_at >= online_since,
            )
        )
    ).scalar_one()
    starting, ready, active = (await session.execute(_SUPPLY.bindparams(pool=pool.id))).one()
    served = idle + starting + ready
    room = max(0, pool.max_launches - active)
    if backoff is not None:
        room = min(room, max(0, 1 - starting))
    unserved = demand[served : served + room]
    for run_id in unserved:
        await create_launch(session, pool, run_id)
    return len(unserved)


async def _delete_one_shot_workers(session: AsyncSession, now: datetime) -> int:
    """One-shot workers offline past the retention, referenced by no non-terminal run. A run keeps
    its `worker_id` (no foreign key) and the launch drops its link (`ON DELETE SET NULL`): history
    is unchanged, only the worker's row goes."""
    cutoff = now - timedelta(seconds=get_settings().stackd_launch_worker_retention_seconds)
    result = await session.execute(
        delete(Worker).where(
            Worker.launch_id.is_not(None),
            Worker.status == WorkerStatus.offline,
            Worker.last_heartbeat_at < cutoff,
            ~exists().where(Run.worker_id == Worker.id, Run.state.notin_(TERMINAL_STATES)),
        )
    )
    await session.commit()
    return result.rowcount or 0  # type: ignore[attr-defined]


async def _due_wakeups(session: AsyncSession, now: datetime) -> list[Wakeup]:
    """Stamp and return the `pending` launches of `on_demand` pools whose wake-up is due: never
    sent, or last sent a retry period ago. A pool switched back to `manual` wakes nothing up — its
    launches age out."""
    settings = get_settings()
    # Half a pass of slack: a wake-up stamped by one pass is due again at the first pass past the
    # retry period, not at the one after it.
    due_before = now - timedelta(
        seconds=settings.stackd_launch_wakeup_retry_seconds
        - settings.stackd_launch_interval_seconds / 2
    )
    rows = (
        await session.execute(
            select(
                WorkerLaunch.id,
                WorkerPool.name,
                WorkerPool.wakeup_url,
                WorkerPool.wakeup_api_key_enc,
            )
            .join(WorkerPool, WorkerPool.id == WorkerLaunch.pool_id)
            .where(
                WorkerLaunch.state == LaunchState.pending.value,
                WorkerPool.launch_mode == "on_demand",
                WorkerPool.wakeup_url.is_not(None),
                WorkerPool.wakeup_api_key_enc.is_not(None),
                or_(
                    WorkerLaunch.last_wakeup_at.is_(None), WorkerLaunch.last_wakeup_at <= due_before
                ),
            )
            .order_by(WorkerLaunch.created_at)
        )
    ).all()
    rows = [r for r in rows if r.id not in _in_flight]
    stamped = set(await stamp_wakeups(session, [r.id for r in rows], now))
    await session.commit()
    return [
        Wakeup(launch_id=r.id, pool_name=r.name, url=r.wakeup_url, api_key_enc=r.wakeup_api_key_enc)
        for r in rows
        if r.id in stamped
    ]


async def launch_workers(session: AsyncSession, now: datetime) -> list[Wakeup]:
    """The `launch_workers` pass (§7.5, §7.6); returns the wake-ups to send once the lock is
    released. Each pool's launches are created in a transaction of their own: one pool failing is
    logged and skipped. Pools go by name: a run two pools can take is launched for by the first,
    the second's demand leaving out the runs that motivate another pool's active launch."""
    await _age_launches(session, now)
    pools = (
        await session.execute(
            select(WorkerPool.id, WorkerPool.name)
            .where(WorkerPool.launch_mode == "on_demand")
            .order_by(WorkerPool.name)
        )
    ).all()
    await session.commit()
    for pool_id, name in pools:
        try:
            # Read afresh in the pool's own transaction (a rollback expires what was loaded).
            pool = await session.get(WorkerPool, pool_id, populate_existing=True)
            created = 0
            if pool is not None and pool.launch_mode == "on_demand":
                created = await _launch_for_pool(session, pool, now)
            await session.commit()
        except Exception as exc:
            await session.rollback()
            _log.warning(
                "launches not created",
                extra={
                    "event": "scheduler.launch_failed",
                    "pool": name,
                    "error": str(exc) or type(exc).__name__,
                },
            )
            continue
        if created:
            _log.info(
                "workers launched",
                extra={"event": "scheduler.launches_created", "pool": name, "count": created},
            )
    if deleted := await _delete_one_shot_workers(session, now):
        _log.info(
            "one-shot workers deleted",
            extra={"event": "scheduler.one_shot_workers_deleted", "count": deleted},
        )
    return await _due_wakeups(session, now)


def _short(text_: str) -> str:
    return text_ if len(text_) <= _ERROR_MAX else text_[: _ERROR_MAX - 1] + "…"


async def _wake(wakeup: Wakeup) -> str | None:
    """`POST {wakeup_url}/launches/{id}` with the pool's key, no body. Returns None when the
    launcher accepted it (2xx), else what went wrong — never the key, nor the response body."""
    try:
        async with asyncio.timeout(WAKEUP_CALL_SECONDS):
            resp = await wakeup_request(
                "POST", wakeup.url, f"/launches/{wakeup.launch_id}", decrypt(wakeup.api_key_enc)
            )
    except TimeoutError:
        return "timeout"
    except Exception as exc:  # the launcher's endpoint: its failure is the wake-up's outcome
        return _short(str(exc) or type(exc).__name__)
    if resp.is_success:
        return None
    if resp.is_redirect:
        return f"HTTP {resp.status_code} (redirect not followed)"
    return f"HTTP {resp.status_code}"


async def _send_one(wakeup: Wakeup, bound: asyncio.Semaphore) -> None:
    try:
        async with bound:
            error = await _wake(wakeup)
        _log.log(
            logging.INFO if error is None else logging.WARNING,
            "launch wake-up sent" if error is None else "launch wake-up failed",
            extra={
                "event": "worker.launch_wakeup" if error is None else "worker.launch_wakeup_failed",
                "launch_id": str(wakeup.launch_id),
                "pool": wakeup.pool_name,
                "error": error,
            },
        )
        async with SessionLocal() as session:
            await record_wakeup_error(session, wakeup.launch_id, error)
            await session.commit()
    except Exception:
        _log.exception(
            "launch wake-up not recorded",
            extra={"event": "worker.launch_wakeup_failed", "launch_id": str(wakeup.launch_id)},
        )
    finally:
        _in_flight.discard(wakeup.launch_id)


async def send_wakeups(wakeups: list[Wakeup]) -> None:
    """Send the wake-ups, every pool at once, at most `_WAKEUP_POOL_CONCURRENCY` of one pool at a
    time: a slow or hung launcher holds up its own pool only."""
    _in_flight.update(w.launch_id for w in wakeups)
    bounds: dict[str, asyncio.Semaphore] = {}
    await asyncio.gather(
        *(
            _send_one(
                w, bounds.setdefault(w.pool_name, asyncio.Semaphore(_WAKEUP_POOL_CONCURRENCY))
            )
            for w in wakeups
        )
    )


# --- The queue's view (§12) -----------------------------------------------------------------------


@dataclass(frozen=True)
class OnDemandPool:
    space_id: uuid.UUID
    labels: dict[str, str]
    tools: dict[str, list[str]] | None
    active: bool  # a launch is pending, launched or registered
    active_error: str | None  # the latest active launch's last wake-up failure
    failed: tuple[datetime, str | None] | None  # backing off: its latest failure and its error


async def on_demand_pools(session: AsyncSession, now: datetime) -> list[OnDemandPool]:
    pools = (
        (await session.execute(select(WorkerPool).where(WorkerPool.launch_mode == "on_demand")))
        .scalars()
        .all()
    )
    if not pools:
        return []
    ids = [p.id for p in pools]
    active = {
        launch.pool_id: launch
        for launch in (
            await session.execute(
                select(WorkerLaunch)
                .where(
                    WorkerLaunch.pool_id.in_(ids),
                    WorkerLaunch.state.in_([s.value for s in ACTIVE_LAUNCH_STATES]),
                )
                .distinct(WorkerLaunch.pool_id)
                .order_by(
                    WorkerLaunch.pool_id, WorkerLaunch.created_at.desc(), WorkerLaunch.id.desc()
                )
            )
        ).scalars()
    }
    backoffs = await launch_backoffs(session, ids)
    out = []
    for pool in pools:
        backoff = backoffs.get(pool.id)
        current = active.get(pool.id)
        out.append(
            OnDemandPool(
                space_id=pool.space_id,
                labels=pool.labels or {},
                tools=pool.tools,
                active=current is not None,
                active_error=current.last_wakeup_error if current is not None else None,
                failed=(
                    (backoff.failed_at, backoff.error)
                    if backoff is not None and now < backoff.until
                    else None
                ),
            )
        )
    return out


def launch_reason(
    env: Environment, stack: Stack, pools: list[OnDemandPool]
) -> tuple[str, str | None] | None:
    """For a run no online worker can take (§12): `launching` when an on-demand pool can take it —
    a launch of it is active (with its last wake-up failure, if any), or one is due at the next
    pass — `launch_failed` (with the latest error) when every such pool is backing off after
    failed launches and none has one active. None when no on-demand pool can take it either
    (`no_compatible_worker`)."""
    wanted = env.labels or {}
    matching = [
        p
        for p in pools
        if p.space_id == stack.space_id
        and all(p.labels.get(k) == v for k, v in wanted.items())
        and can_run(p.tools, stack.tool.value, stack.tool_version)
    ]
    if not matching:
        return None
    active = [p for p in matching if p.active]
    if active:
        return "launching", next((p.active_error for p in active if p.active_error), None)
    failed = [p.failed for p in matching if p.failed is not None]
    if len(failed) == len(matching):
        return "launch_failed", max(failed, key=lambda f: f[0])[1]
    return "launching", None


async def launch_wait_seconds(
    session: AsyncSession, run_id: uuid.UUID | None, launch_created_at: datetime, now: datetime
) -> float:
    """What the launch's motivating run waited for its worker, up to `now` (its registration) —
    `stackd_worker_launch_seconds`. Claimable since its confirmation when it was an apply waiting
    at launch time, else since its creation; since the launch's creation if the run is gone."""
    since = launch_created_at
    if run_id is not None:
        row = (
            await session.execute(select(Run.created_at, Run.confirmed_at).where(Run.id == run_id))
        ).first()
        if row is not None:
            confirmed = row.confirmed_at
            since = confirmed if confirmed and confirmed <= launch_created_at else row.created_at
    return max(0.0, (now - since).total_seconds())
